import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/index.js';
import { CouchError } from '../src/couch.js';
import { syncStateStore } from '../src/file-store.js';
import { createRuntime, giveUpRestore, type RestoreOutcome } from '../src/runtime.js';
import type { Logger } from '../src/log.js';
import type { ScanApproval, ScanOutcome } from '../src/startup-scan.js';
import { ChangeQueue } from '../src/watcher.js';
import type { PushResult } from '../src/push.js';
import type { Device } from '../test-support/devices.js';
import { allFileRecords, queue, settle, world } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';
import { seededBytes } from '../test-support/seeded.js';

const RESTART_DEVICE_ID = b32(seededBytes(0x5245, 16));
const noSleep = async (_ms: number) => undefined;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sorted = (paths: string[]) => [...paths].sort();

// A new runtime over the same files and vault adapter, as after a plugin restart. Deletes it reports go to device.deleted.
async function restart(device: Device, fake: FakeCouch, slatio: SimSlatio, options: { vaultKeys?: string; transport?: FakeCouch; log?: Logger } = {}): Promise<Device> {
  const custody = await slatio.custody();
  let clock = 1_900_000_000_000;
  const deleted: string[] = [];
  const runtime = createRuntime({
    ...(options.log ? { log: options.log } : {}),
    settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
    secrets: {
      get(key) {
        if (key === 'password') return 'simulated-password';
        if (key === 'vaultKeys') return options.vaultKeys ?? custody.vaultKeys;
        if (key === 'authorityPublic') return custody.authorityPublic;
        return null;
      },
    },
    files: device.files,
    io: device.io,
    transport: options.transport ?? fake,
    now: () => ++clock,
    deviceId: RESTART_DEVICE_ID,
    maxFileBytes: 200 * 1024 * 1024,
    scanSleep: noSleep,
    onChanged: (_paths, gone = []) => { deleted.push(...gone); },
  });
  return { ...device, runtime, deleted };
}

// Restarted device, first pull, then one startup scan: the brake the dialog would show.
async function braked(device: Device, fake: FakeCouch, slatio: SimSlatio) {
  const restarted = await restart(device, fake, slatio);
  expect((await restarted.runtime.pull()).status).toBe('ok');
  return { device: restarted, first: await restarted.runtime.scanLocal() };
}

// Approves the lists the dialog drew, each path with the content hash the dialog showed.
const hashed = (paths: string[], hashes: ReadonlyMap<string, string>) => new Map(paths.flatMap(path => hashes.has(path) ? [[path, hashes.get(path)!] as const] : []));
const approvalOf = (held: ScanOutcome['held']): ScanApproval =>
  ({ deleted: new Set(held.deleted), edited: hashed(held.edited, held.hashes), added: hashed(held.added, held.hashes) });

// Live notes and tombstones on the server. A restore must leave both as they were.
async function serverCounts(fake: FakeCouch, slatio: SimSlatio) {
  const live = (await allFileRecords(fake, slatio)).length;
  const docs = Object.values(fake.snapshot()).filter(doc => doc._id.startsWith('f:')).length;
  return { live, tombstones: docs - live };
}

// Every server file record as written: a restore or a recovery must leave each one unchanged.
const serverDocs = (fake: FakeCouch) => JSON.stringify(Object.values(fake.snapshot()).filter(doc => doc._id.startsWith('f:')).sort((a, b) => a._id.localeCompare(b._id)));

const notePaths = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `notes/${prefix}-${i}.md`);

async function settled(name: string, prefix: string, n: number) {
  const w = await world(name);
  const paths = notePaths(prefix, n);
  for (const path of paths) { w.a.io.setText(path, `${path}\n`); queue(w.a, { kind: 'upsert', path }); }
  await settle([w.a, w.b], w.slatio);
  return { ...w, paths };
}

function done(outcome: RestoreOutcome): Extract<RestoreOutcome, { status: 'done' }> {
  if (outcome.status !== 'done') throw new Error(`expected done, got ${JSON.stringify(outcome)}`);
  return outcome;
}

describe('Restore from Slatio', () => {
  it('puts back 12 deleted notes and sends nothing to the server', async () => {
    const w = await settled('rs-del', 'rd', 40);
    for (const path of w.paths.slice(0, 12)) w.a.io.remove(path);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.brake).toBe(true);
    const from = w.fake.calls.length;

    const out = done(await device.runtime.restoreHeld(approvalOf(first.held)));

    expect(sorted(out.restored)).toEqual(sorted(w.paths.slice(0, 12)));
    expect(out.notRestored).toEqual([]);
    for (const path of w.paths.slice(0, 12)) expect(w.a.io.text(path)).toBe(`${path}\n`);
    expect(w.a.io.trashList).toEqual([]);
    expect(w.fake.calls.slice(from).filter(call => (call.method as string) === 'PUT')).toEqual([]);
    expect(await serverCounts(w.fake, w.slatio)).toEqual(before);
    const after = await device.runtime.scanLocal();
    expect(after.brake).toBe(false);
    expect(after.changes).toEqual([]);
  });

  it('mass edit: server copies come back, local versions go to .trash, a new note is kept and still syncs', async () => {
    const w = await settled('rs-edit', 're', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    w.a.io.setText('notes/fresh.md', 'fresh\n');
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.brake).toBe(true);
    expect(first.held.added).toEqual(['notes/fresh.md']);

    done(await device.runtime.restoreHeld(approvalOf(first.held)));

    for (const path of w.paths.slice(0, 25)) expect(w.a.io.text(path)).toBe(`${path}\n`);
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25)));
    for (const item of w.a.io.trashList) expect(text(item.bytes)).toBe(`${item.path} edited\n`);
    expect(w.a.io.text('notes/fresh.md')).toBe('fresh\n');

    queue(device, { kind: 'upsert', path: 'notes/fresh.md' });
    await settle([device, w.b], w.slatio);
    expect(w.b.io.text('notes/fresh.md')).toBe('fresh\n');
    expect(await serverCounts(w.fake, w.slatio)).toEqual({ live: before.live + 1, tombstones: before.tombstones });
  });

  it('restores a moved note without leaving a duplicate copy', async () => {
    const w = await settled('rs-move', 'rm', 40);
    for (const path of w.paths.slice(0, 12)) w.a.io.remove(path);
    w.a.io.setText('moved/rm-0.md', `${w.paths[0]}\n`);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.held.moved).toEqual(['moved/rm-0.md']);

    const out = done(await device.runtime.restoreHeld(approvalOf(first.held)));

    expect(sorted(out.restored)).toEqual(sorted(w.paths.slice(0, 12)));
    expect(w.a.io.text(w.paths[0]!)).toBe(`${w.paths[0]}\n`);
    expect(w.a.io.text('moved/rm-0.md')).toBeUndefined();
    expect(w.a.io.trashList.map(item => item.path)).toEqual(['moved/rm-0.md']);
    const after = await device.runtime.scanLocal();
    expect(after.brake).toBe(false);
    expect(after.changes).toEqual([]);
    expect(await serverCounts(w.fake, w.slatio)).toEqual(before);
  });

  it('offline: nothing is changed', async () => {
    const w = await settled('rs-off', 'ro', 40);
    for (const path of w.paths.slice(0, 12)) w.a.io.remove(path);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const stateBefore = await syncStateStore(device.files).load();
    const listBefore = w.a.io.list();
    w.fake.faults.failNext(1000, 'network');

    const out = await device.runtime.restoreHeld(approvalOf(first.held));

    expect(out.status).toBe('aborted');
    expect(w.a.io.list()).toEqual(listBefore);
    expect(w.a.io.trashList).toEqual([]);
    expect(await syncStateStore(device.files).load()).toEqual(stateBefore);
  });

  it('list changed between view and press: nothing is changed and the new lists come back', async () => {
    const w = await settled('rs-list', 'rl', 40);
    for (const path of w.paths.slice(0, 12)) w.a.io.remove(path);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    w.a.io.remove(w.paths[12]!);
    const stateBefore = await syncStateStore(device.files).load();

    const out = await device.runtime.restoreHeld(approvalOf(first.held));

    expect(out.status).toBe('list-changed');
    if (out.status !== 'list-changed') return;
    expect(out.scan.held.deleted).toContain(w.paths[12]);
    expect(w.a.io.trashList).toEqual([]);
    expect(w.a.io.text(w.paths[0]!)).toBeUndefined();
    expect(await syncStateStore(device.files).load()).toEqual(stateBefore);
  });

  it('empty vault: nothing is changed', async () => {
    const w = await settled('rs-empty', 're2', 40);
    for (const path of w.paths) w.a.io.remove(path);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.canSend).toBe(false);

    const out = await device.runtime.restoreHeld(approvalOf(first.held));

    expect(out).toEqual({ status: 'aborted', reason: 'cannot-send' });
    expect(w.a.io.trashList).toEqual([]);
  });

  it('crash after the state save, before any move: restart, scan and pull send no delete and lose nothing', async () => {
    const w = await settled('rs-crash4', 'c4', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.brake).toBe(true);
    // Simulated crash: the first move never happens, so the process "dies" right after the state save.
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async () => { throw new Error('simulated crash'); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    device.io.trashLocal = real;

    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    const scan = await restarted.runtime.scanLocal();
    expect(scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
    // The restart finishes the restore: each edit is in .trash, none is lost.
    const contents = [...w.a.io.list().map(path => w.a.io.text(path)), ...w.a.io.trashList.map(item => text(item.bytes))];
    for (const path of w.paths.slice(0, 25)) expect(contents).toContain(`${path} edited\n`);
    expect((await serverCounts(w.fake, w.slatio)).tombstones).toBe(before.tombstones);
  });

  it('crash during the moves: restart, scan and pull send no delete and lose nothing', async () => {
    const w = await settled('rs-crash5', 'c5', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    let moves = 0;
    device.io.trashLocal = async path => { if (++moves === 3) throw new Error('simulated crash'); return real(path); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    expect(w.a.io.trashList).toHaveLength(2);
    device.io.trashLocal = real;

    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    const scan = await restarted.runtime.scanLocal();
    expect(scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
    const contents = [...w.a.io.list().map(path => w.a.io.text(path)), ...w.a.io.trashList.map(item => text(item.bytes))];
    for (const path of w.paths.slice(0, 25)) expect(contents).toContain(`${path} edited\n`);
    expect((await serverCounts(w.fake, w.slatio)).tombstones).toBe(before.tombstones);
  });

  it('note deleted on another device: not restored, the local version is in .trash, nothing is pushed', async () => {
    const w = await settled('rs-gone', 'rg', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    w.b.io.remove(w.paths[0]!);
    queue(w.b, { kind: 'delete', path: w.paths[0]! });
    await settle([w.b], w.slatio);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.brake).toBe(true);

    const out = done(await device.runtime.restoreHeld(approvalOf(first.held)));

    expect(out.notRestored).toContain(w.paths[0]);
    expect(w.a.io.text(w.paths[0]!)).toBeUndefined();
    const local = w.a.io.trashList.find(item => item.path === w.paths[0]);
    expect(local && text(local.bytes)).toBe(`${w.paths[0]} edited\n`);
    expect(await serverCounts(w.fake, w.slatio)).toEqual(before);
  });

  it('a queued change for a discarded path does not get stuck or push a delete', async () => {
    const w = await settled('rs-queue', 'rq', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const before = await serverCounts(w.fake, w.slatio);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    // A test clock: the queue's 1.5 s and 3 s delays are only due once the clock moves past them.
    const clock = { at: Date.now() };
    const timers = { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>), now: () => clock.at };
    const changeQueue = new ChangeQueue<PushResult>({ handler: change => device.runtime.push(change), timers });
    changeQueue.notify({ kind: 'modify', path: w.paths[0]! });

    done(await device.runtime.restoreHeld(approvalOf(first.held)));
    // What main.ts does with the runtime's delete reports: the vault delete events for trashed files reach the same queue.
    for (const path of device.deleted) changeQueue.notify({ kind: 'delete', path }, { force: true });
    await changeQueue.flush(); // accepts the notifications; nothing is due yet
    clock.at += 60_000;
    await changeQueue.flush();

    expect(changeQueue.stuckCount()).toBe(0);
    expect(changeQueue.pendingCount()).toBe(0);
    expect(await serverCounts(w.fake, w.slatio)).toEqual(before);
  });

  it('quit after the state save, then restart: local edits end in .trash, server copies come back, the server is unchanged', async () => {
    const w = await settled('rs-quit4', 'q4', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const before = serverDocs(w.fake);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async () => { throw new Error('simulated quit'); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    device.io.trashLocal = real;

    const restarted = await restart(device, w.fake, w.slatio);
    // A queued push for a discarded path runs only after the recovery, so it sends nothing.
    await restarted.runtime.push({ kind: 'upsert', path: w.paths[0]! });
    expect((await restarted.runtime.pull()).status).toBe('ok');
    await settle([restarted, w.b], w.slatio);
    for (const path of w.paths.slice(0, 25)) expect(w.a.io.text(path)).toBe(`${path}\n`);
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25)));
    for (const item of w.a.io.trashList) expect(text(item.bytes)).toBe(`${item.path} edited\n`);
    expect(serverDocs(w.fake)).toBe(before);
    expect(w.b.io.text(w.paths[0]!)).toBe(`${w.paths[0]}\n`);
  });

  it('quit during the recovery itself: the next start finishes it and sends nothing', async () => {
    const w = await settled('rs-quitrec', 'qr', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const before = serverDocs(w.fake);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async () => { throw new Error('simulated quit'); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    // The recovery fails at its first move: the pull does nothing and says so.
    const failing = await restart(device, w.fake, w.slatio);
    expect((await failing.runtime.pull()).status).not.toBe('ok');
    expect(serverDocs(w.fake)).toBe(before);
    expect(w.a.io.trashList).toEqual([]);
    expect(w.a.io.text(w.paths[0]!)).toBe(`${w.paths[0]} edited\n`);

    device.io.trashLocal = real;
    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25)));
    expect(serverDocs(w.fake)).toBe(before);
  });

  it('a discarded note changed after the quit is left alone; the others go to .trash', async () => {
    const w = await settled('rs-chg', 'ch', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async () => { throw new Error('simulated quit'); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    device.io.trashLocal = real;
    w.a.io.setText(w.paths[0]!, 'typed after the quit\n');

    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(1, 25)));
    const contents = [...w.a.io.list().map(path => w.a.io.text(path)), ...w.a.io.trashList.map(item => text(item.bytes))];
    expect(contents).toContain('typed after the quit\n');
  });

  it('stop during the moves: no further move happens, and the next start finishes', async () => {
    const w = await settled('rs-stop', 'st', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async path => { device.runtime.stop(); return real(path); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    expect(w.a.io.trashList).toHaveLength(1);
    device.io.trashLocal = real;

    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(w.a.io.trashList).toHaveLength(25);
  });

  it('a held note edited again after the dialog was drawn: Send sends nothing and Restore changes nothing', async () => {
    const w = await settled('rs-view', 'vw', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    expect(first.brake).toBe(true);
    w.a.io.setText(w.paths[0]!, 'edited again\n');
    const before = serverDocs(w.fake);

    const send = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(send.brake).toBe(true);
    expect(send.changes).toEqual([]);

    const out = await device.runtime.restoreHeld(approvalOf(first.held));
    expect(out.status).toBe('list-changed');
    expect(w.a.io.trashList).toEqual([]);
    expect(w.a.io.text(w.paths[0]!)).toBe('edited again\n');
    expect(serverDocs(w.fake)).toBe(before);
  });
});

// A restore stopped at its first move: restore.json stays pending, as after a quit.
async function pendingRestore(name: string, prefix: string) {
  const w = await settled(name, prefix, 40);
  for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
  const { device, first } = await braked(w.a, w.fake, w.slatio);
  const real = device.io.trashLocal.bind(device.io);
  device.io.trashLocal = async () => { throw new Error('simulated quit'); };
  expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
  device.io.trashLocal = real;
  return { ...w, device };
}

describe('Restore recovery that cannot finish', () => {
  it('a damaged restore record stops sync: nothing is pushed or moved, and the reason is named', async () => {
    const w = await pendingRestore('rc-bad', 'rb');
    await w.device.files.write('restore.json', '{"kid":');
    const before = serverDocs(w.fake);
    const restarted = await restart(w.device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).not.toBe('ok');
    expect(restarted.runtime.restoreFailure()).toBe('the restore record is damaged');
    w.a.io.setText('notes/new-after.md', 'new\n');
    expect((await restarted.runtime.push({ kind: 'upsert', path: 'notes/new-after.md' })).status).not.toBe('pushed');
    expect(serverDocs(w.fake)).toBe(before);
    expect(w.a.io.trashList).toEqual([]);
  });

  it('a damaged restore record logs the error kind only: no part of the record reaches the log', async () => {
    const w = await pendingRestore('rc-log', 'rl');
    await w.device.files.write('restore.json', '{"kid":"notes/SECRETFRAG.md" x');
    const lines: string[] = [];
    const sink = (level: string) => (ev: string, fields?: unknown) => {
      lines.push(JSON.stringify({ level, ev, fields }, (_key, value) => value instanceof Error ? { name: value.name, message: value.message } : value));
    };
    const logger = {
      log: (level: string, ev: string, fields?: unknown) => sink(level)(ev, fields),
      debug: sink('debug'), info: sink('info'), warn: sink('warn'), error: sink('error'),
      child() { return logger; },
      span: () => ({ end() {}, fail() {} }),
      flush: async () => undefined,
    } as unknown as Logger;
    const restarted = await restart(w.device, w.fake, w.slatio, { log: logger });
    expect((await restarted.runtime.pull()).status).not.toBe('ok');
    expect(lines.some(line => line.includes('the restore record is damaged'))).toBe(true);
    expect(lines.some(line => line.includes('"error":"SyntaxError"'))).toBe(true);
    expect(lines.join('\n')).not.toContain('SECRETFRAG');
  });

  it('a missing vault key stops sync with its reason, and nothing is moved', async () => {
    const w = await pendingRestore('rc-key', 'rk');
    const before = serverDocs(w.fake);
    const restarted = await restart(w.device, w.fake, w.slatio, { vaultKeys: '{}' });
    expect((await restarted.runtime.pull()).status).not.toBe('ok');
    expect(restarted.runtime.restoreFailure()).toBe('a vault key is missing');
    expect(serverDocs(w.fake)).toBe(before);
    expect(w.a.io.trashList).toEqual([]);
  });

  it('one failed move does not stop the others: they move, the stop is reported, and the next pull finishes', async () => {
    const w = await pendingRestore('rc-one', 'ro');
    const failing = w.paths[0]!;
    let failNow = true;
    const real = w.device.io.trashLocal.bind(w.device.io);
    w.device.io.trashLocal = async path => { if (path === failing && failNow) throw new Error('simulated denied'); return real(path); };
    const restarted = await restart(w.device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).not.toBe('ok');
    expect(restarted.runtime.restoreFailure()).toBe('a file could not be moved to .trash');
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25).filter(path => path !== failing)));
    failNow = false;
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(restarted.runtime.restoreFailure()).toBeNull();
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25)));
  });

  // runtime passes no sleep, so the real re-read delay runs.
  it('an alarmed runtime moves no file and does not reset the sync state', async () => {
    const w = await settled('rc-alarm', 'ra', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async () => { throw new Error('simulated quit'); };
    expect((await device.runtime.restoreHeld(approvalOf(first.held))).status).toBe('stopped');
    device.io.trashLocal = real;
    const stateBefore = await device.files.read('sync-state.json');
    const pendingBefore = await device.files.read('restore.json');
    // The server's header no longer matches its signature: the trust check alarms before recovery could move anything.
    const header = w.fake.snapshot()['vault:header']!;
    w.fake.replayOld('vault:header', { ...header, at: Number(header.at) + 1 });
    const restarted = await restart(device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('alarm');
    expect(restarted.runtime.trustStatus().alarmed).toBe(true);
    expect(w.a.io.trashList).toEqual([]);
    expect(await device.files.read('restore.json')).toBe(pendingBefore);
    expect(await device.files.read('sync-state.json')).toBe(stateBefore);
  }, 15000);

  it('giving up the restore lets sync run again; the local versions are not moved', async () => {
    const w = await pendingRestore('rc-give', 'rg');
    const stuck = await restart(w.device, w.fake, w.slatio, { vaultKeys: '{}' });
    expect((await stuck.runtime.pull()).status).not.toBe('ok');
    await giveUpRestore(w.device.files);
    const restarted = await restart(w.device, w.fake, w.slatio);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(restarted.runtime.restoreFailure()).toBeNull();
    expect(w.a.io.trashList).toEqual([]);
    expect(w.a.io.text(w.paths[0]!)).toBe(`${w.paths[0]} edited\n`);
  });

  it('server unreachable with a pending restore: nothing moves, state and server stay, and the next start with the server back finishes', async () => {
    const w = await pendingRestore('rc-down', 'rd');
    const pendingBefore = await w.device.files.read('restore.json');
    const stateBefore = await w.device.files.read('sync-state.json');
    const before = serverDocs(w.fake);
    const down = new Proxy(w.fake, { get: () => () => Promise.reject(new CouchError('network')) });
    const offline = await restart(w.device, w.fake, w.slatio, { transport: down });
    expect((await offline.runtime.pull()).status).not.toBe('ok');
    w.a.io.setText('notes/new-down.md', 'new\n');
    await offline.runtime.push({ kind: 'upsert', path: 'notes/new-down.md' }).catch(() => undefined);
    expect(w.a.io.trashList).toEqual([]);
    expect(await w.device.files.read('restore.json')).toBe(pendingBefore);
    expect(await w.device.files.read('sync-state.json')).toBe(stateBefore);
    expect(serverDocs(w.fake)).toBe(before);
    const back = await restart(w.device, w.fake, w.slatio);
    expect((await back.runtime.pull()).status).toBe('ok');
    expect(back.runtime.restoreFailure()).toBeNull();
    expect(sorted(w.a.io.trashList.map(item => item.path))).toEqual(sorted(w.paths.slice(0, 25)));
  });

  it('give up requested while a recovery pull is running: no move happens after give up resolves', async () => {
    const w = await pendingRestore('rc-gq', 'rq');
    const restarted = await restart(w.device, w.fake, w.slatio);
    const real = restarted.io.trashLocal.bind(restarted.io);
    let entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    restarted.io.trashLocal = async path => { if (first) { first = false; entered(); await gate; } return real(path); };
    const pull = restarted.runtime.pull();
    await reached;
    const give = restarted.runtime.giveUp().then(() => w.a.io.trashList.length);
    release();
    const movedAtGiveUp = await give;
    await pull;
    expect(movedAtGiveUp).toBe(25);
    expect(w.a.io.trashList.length).toBe(25);
    expect(await restarted.files.read('restore.json')).toBeNull();
  });

  it('a held note edited after the scan and before its move stays in place and is counted, not discarded', async () => {
    const w = await settled('rs-move', 'mv', 40);
    for (const path of w.paths.slice(0, 25)) w.a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(w.a, w.fake, w.slatio);
    const firstPath = first.held.edited[0]!;
    const target = first.held.edited[1]!;
    const real = device.io.trashLocal.bind(device.io);
    device.io.trashLocal = async path => { if (path === firstPath) device.io.setText(target, 'edited after the scan\n'); return real(path); };
    const out = done(await device.runtime.restoreHeld(approvalOf(first.held)));
    expect(out.changed).toBe(1);
    expect(device.io.text(target)).toBe('edited after the scan\n');
    expect(device.io.trashList.map(item => item.path)).not.toContain(target);
    expect(device.io.trashList.length).toBe(24);
  });
});
