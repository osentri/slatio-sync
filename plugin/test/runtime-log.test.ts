import { describe, expect, it } from 'vitest';
import { b32, newVaultId } from '../../packages/sync-format/src/index.js';
import { createLogger, type LogIO, type Logger } from '../src/log.js';
import { createRuntime } from '../src/runtime.js';
import type { Transport } from '../src/transport.js';
import { ChangeQueue } from '../src/watcher.js';
import { type Device, queue, settle, world } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';

const NOTE = 'SECRET-NOTE-BODY alpha beta';

function memoryLogIO(): { io: LogIO; text: () => string; events: () => Array<Record<string, unknown>> } {
  const files = new Map<string, string>();
  const io: LogIO = {
    async append(path, text) { files.set(path, (files.get(path) ?? '') + text); },
    async size(path) { const text = files.get(path); return text === undefined ? null : new TextEncoder().encode(text).length; },
    async rename(from, to) { files.set(to, files.get(from) ?? ''); files.delete(from); },
    async remove(path) { files.delete(path); },
    async mkdirp() {},
  };
  const text = () => [...files.values()].join('');
  return { io, text, events: () => text().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) };
}

function newLogger(io: LogIO): Logger {
  return createLogger({ io, dir: 'logs', level: 'debug', flushMs: 100_000 });
}

// Same runtime wiring as test-support makeDevice, but with a logger and an optional transport override.
async function loggedRuntime(device: Device, fake: FakeCouch, slatio: SimSlatio, log: Logger, transport: Transport = fake): Promise<Device['runtime']> {
  const custody = await slatio.custody();
  return createRuntime({
    settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
    secrets: { get: key => key === 'password' ? 'simulated-password' : key === 'vaultKeys' ? custody.vaultKeys : key === 'authorityPublic' ? custody.authorityPublic : null },
    files: device.files, io: device.io, transport, now: () => Date.now(), deviceId: b32(newVaultId()),
    maxFileBytes: 200 * 1024 * 1024, log,
  });
}

describe('runtime log events', () => {
  it('create, pull and push emit cycle spans with numeric counts and no note text', async () => {
    const { fake, slatio, a, b } = await world('log', { instant: true });
    const memory = memoryLogIO();
    const log = newLogger(memory.io);
    const logged: Device = { ...a, runtime: await loggedRuntime(a, fake, slatio, log) };

    const path = 'notes/hello.md';
    logged.io.setText(path, `${NOTE}\n`);
    queue(logged, { kind: 'upsert', path });
    await settle([logged, b], slatio);
    expect(b.io.text(path)).toBe(`${NOTE}\n`);

    b.io.setText('notes/from-b.md', 'reply\n');
    queue(b, { kind: 'upsert', path: 'notes/from-b.md' });
    await settle([logged, b], slatio);
    expect(logged.io.text('notes/from-b.md')).toBe('reply\n');
    await log.close();

    const events = memory.events();
    const byEv = (ev: string) => events.filter(e => e.ev === ev);

    expect(byEv('runtime.start')[0]).toMatchObject({ lvl: 'info', mode: 'serial' });

    const pushes = byEv('sync.push');
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    expect(pushes[0]).toMatchObject({ lvl: 'info', status: 'pushed', events: 1, uploaded: 1, renamed: 0, deleted: 0, conflicts409: 0 });
    expect(pushes[0]!.records).toBe(2); // one chunk plus the record doc
    expect(typeof pushes[0]!.dur).toBe('number');
    expect(String(pushes[0]!.cid)).toMatch(/^[0-9a-f]{8}$/);

    const pulls = byEv('sync.pull');
    expect(pulls.length).toBeGreaterThanOrEqual(1);
    for (const pull of pulls) {
      for (const key of ['applied', 'skipped', 'conflicts', 'merged', 'deleted', 'retry', 'held', 'changes', 'dur']) expect(typeof pull[key]).toBe('number');
      expect(pull.alarm).toBe(false);
      expect(pull).toHaveProperty('seqBefore');
      expect(pull).toHaveProperty('seqAfter');
      expect(String(pull.cid)).toMatch(/^[0-9a-f]{8}$/);
    }
    expect(pulls.some(pull => (pull.applied as number) >= 1)).toBe(true);

    const trust = byEv('trust.check');
    expect(trust.some(t => t.kind === 'full' && t.ok === true && typeof t.headerGen === 'number' && typeof t.checkpointGen === 'number' && typeof t.parts === 'number' && typeof t.dur === 'number')).toBe(true);
    expect(trust.some(t => t.kind === 'header' && t.ok === true && typeof t.headerGen === 'number')).toBe(true);

    expect(JSON.stringify(events)).not.toContain('SECRET-NOTE-BODY');
    expect(memory.text()).not.toMatch(/[A-Za-z0-9_-]{43,}/);
  });

  // runtime passes no sleep, so the real re-read delay runs.
  it('an integrity failure emits trust.alarm at warn with a reason code', async () => {
    const { fake, slatio, a } = await world('alarm', { instant: true });
    const memory = memoryLogIO();
    const log = newLogger(memory.io);
    // Checkpoint reads answer 404, so the trust check latches missing-root.
    const broken: Transport = {
      request: req => /checkpoint/.test(req.url)
        ? Promise.resolve({ status: 404, json: { error: 'not_found' }, text: '{"error":"not_found"}' })
        : fake.request(req as Parameters<FakeCouch['request']>[0]),
    };
    const runtime = await loggedRuntime(a, fake, slatio, log, broken);

    const result = await runtime.pull();
    expect(result.status).toBe('alarm');
    expect(runtime.trustStatus().alarmed).toBe(true);
    await log.close();

    const events = memory.events();
    const alarms = events.filter(e => e.ev === 'trust.alarm');
    expect(alarms.length).toBeGreaterThanOrEqual(1);
    expect(alarms[0]).toMatchObject({ lvl: 'warn', reason: 'missing-root' });
    expect(events.some(e => e.ev === 'trust.check' && e.ok === false)).toBe(true);
    expect(events.some(e => e.ev === 'sync.pull' && e.alarm === true)).toBe(true);
    expect(memory.text()).not.toMatch(/[A-Za-z0-9_-]{43,}/);
  }, 15000);

  it('queue notify, enqueue and retry emit debug and warn events', async () => {
    const memory = memoryLogIO();
    const log = newLogger(memory.io);
    let now = 0;
    const queueUnderTest = new ChangeQueue<{ status: string }>({
      handler: async () => ({ status: 'transient' }),
      timers: { set: () => 0 as never, clear: () => {}, now: () => now },
      log,
    });
    queueUnderTest.notify({ kind: 'create', path: 'notes/q.md' });
    await queueUnderTest.flush(); // accepts the event; not yet due at now=0
    now = 10_000;
    await queueUnderTest.flush(); // drains: handler answers transient, so retry is logged
    await log.close();

    const events = memory.events();
    expect(events.find(e => e.ev === 'watch.event')).toMatchObject({ lvl: 'debug', type: 'create', path: 'notes/q.md' });
    expect(events.find(e => e.ev === 'queue.enqueue')).toMatchObject({ lvl: 'debug', kind: 'create', path: 'notes/q.md' });
    expect(events.find(e => e.ev === 'queue.retry')).toMatchObject({ lvl: 'warn', attempt: 1, delayMs: 5000, errorClass: 'transient' });
  });
});

// Audit F-13: the log lives in the vault folder, so vault paths go only to debug level.
describe('vault paths in the log', () => {
  async function scenario(level: 'info' | 'debug'): Promise<string> {
    const { fake, slatio, a, b } = await world(`f13-${level}`, { instant: true });
    const memory = memoryLogIO();
    const log = createLogger({ io: memory.io, dir: 'logs', level, flushMs: 100_000 });
    const custody = await slatio.custody();
    const runtime = createRuntime({
      settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: 'B', deviceId: '', ovid: '' },
      secrets: { get: key => key === 'password' ? 'simulated-password' : key === 'vaultKeys' ? custody.vaultKeys : key === 'authorityPublic' ? custody.authorityPublic : null },
      files: b.files, io: b.io, transport: fake, now: () => Date.now(), deviceId: b32(newVaultId()), maxFileBytes: 1000, log,
    });
    a.io.setText('PRIVATE-merge.md', 'one\ntwo\nthree\n'); queue(a, { kind: 'upsert', path: 'PRIVATE-merge.md' });
    await a.io.write('PRIVATE-pic.png', new Uint8Array(100).fill(1), 1); queue(a, { kind: 'upsert', path: 'PRIVATE-pic.png' });
    await settle([a, b], slatio);
    // merge: both devices edit the text; conflict.copy: both edit the binary.
    a.io.setText('PRIVATE-merge.md', 'one A\ntwo\nthree\n');
    await a.io.write('PRIVATE-pic.png', new Uint8Array(100).fill(2), 2);
    for (const path of ['PRIVATE-merge.md', 'PRIVATE-pic.png']) expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    await slatio.checkpoint();
    b.io.setText('PRIVATE-merge.md', 'one\ntwo\nthree B\n');
    await b.io.write('PRIVATE-pic.png', new Uint8Array(100).fill(3), Date.now() + 60_000);
    const pulled = await runtime.pull();
    expect(pulled.merged).toEqual(['PRIVATE-merge.md']);
    expect(pulled.conflicts).toEqual(['PRIVATE-pic.png']);
    // file.skip.size and file.skip.exists.
    b.io.setText('PRIVATE-large.md', 'x'.repeat(2000));
    expect((await runtime.push({ kind: 'upsert', path: 'PRIVATE-large.md' })).status).toBe('skipped-large');
    expect((await runtime.push({ kind: 'delete', path: 'PRIVATE-merge.md' })).status).toBe('skipped');
    // queue.stuck.
    let clock = 0;
    const stuck = new ChangeQueue({ handler: async () => ({ status: 'refused', reason: 'error', detail: 'x' }), log, timers: { set: () => 0 as unknown as ReturnType<typeof setTimeout>, clear: () => undefined, now: () => clock } });
    stuck.notify({ kind: 'modify', path: 'PRIVATE-stuck.md' }, { force: true });
    await stuck.flush();
    clock += 2000;
    await stuck.flush();
    expect(stuck.stuckCount()).toBe(1);
    stuck.dispose();
    await log.flush();
    return memory.text();
  }

  it('logs no vault path at info level', async () => {
    const text = await scenario('info');
    // The events still appear, without their paths.
    for (const ev of ['file.skip.size', 'file.skip.exists', 'queue.stuck']) expect(text).toContain(ev);
    expect(text).not.toContain('PRIVATE');
  });

  it('keeps the paths at debug level', async () => {
    const text = await scenario('debug');
    for (const path of ['PRIVATE-merge.md', 'PRIVATE-pic.png', 'PRIVATE-large.md', 'PRIVATE-stuck.md']) expect(text).toContain(path);
  });
});
