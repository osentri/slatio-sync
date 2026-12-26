import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/index.js';
import { createRuntime } from '../src/runtime.js';
import type { PullResult } from '../src/pull.js';
import type { Device } from '../test-support/devices.js';
import { queue, settle, world } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';
import { seededBytes } from '../test-support/seeded.js';

const RESTART_DEVICE_ID = b32(seededBytes(0x4150, 16));
const noSleep = async (_ms: number) => undefined;
const notePath = (index: number) => `notes/n${index}.md`;
const notePaths = (from: number, to: number) => Array.from({ length: to - from }, (_, offset) => notePath(from + offset)).sort();
const notesOn = (device: Device) => device.io.list().filter(path => path.startsWith('notes/')).sort();

// 26 notes on both devices. A deletes n0..n24 unless a test says otherwise, so B's pull brakes on 25 deletes.
async function twentySixNotes(slatio: SimSlatio, a: Device, b: Device) {
  for (let index = 0; index < 26; index++) {
    a.io.setText(notePath(index), `note ${index}\n`);
    queue(a, { kind: 'upsert', path: notePath(index) });
  }
  await settle([a, b], slatio);
  expect(notesOn(b)).toHaveLength(26);
}

async function deleteOnA(a: Device, paths: string[]) {
  for (const path of paths) {
    a.io.remove(path);
    expect((await a.runtime.push({ kind: 'delete', path })).status).toBe('pushed');
  }
}

// A new runtime over the same files and vault adapter, as after a plugin restart.
async function restart(device: Device, fake: FakeCouch, slatio: SimSlatio): Promise<Device> {
  const custody = await slatio.custody();
  let clock = 1_900_000_000_000;
  const runtime = createRuntime({
    settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
    secrets: {
      get(key) {
        if (key === 'password') return 'simulated-password';
        if (key === 'vaultKeys') return custody.vaultKeys;
        if (key === 'authorityPublic') return custody.authorityPublic;
        return null;
      },
    },
    files: device.files,
    io: device.io,
    transport: fake,
    now: () => ++clock,
    deviceId: RESTART_DEVICE_ID,
    maxFileBytes: 200 * 1024 * 1024,
    scanSleep: noSleep,
    onChanged: () => undefined,
  });
  return { ...device, runtime };
}

const keysOf = (result: PullResult) => new Set((result.brakeItems ?? []).map(item => item.key));

describe('pull brake approval', () => {
  it('brakes on mass delete without approval and applies nothing, same as a pull with an empty approval', async () => {
    const { slatio, a, b } = await world('pa-none');
    await twentySixNotes(slatio, a, b);
    await deleteOnA(a, notePaths(0, 25));

    const plain = await b.runtime.pull();
    expect(plain.status).toBe('brake');
    expect(plain.written).toBe(0);
    expect(plain.brakeItems).toHaveLength(25);
    expect(plain.brakeItems!.every(item => item.action === 'delete')).toBe(true);
    expect(plain.brakeItems!.map(item => item.path).sort()).toEqual(notePaths(0, 25));
    expect(notesOn(b)).toHaveLength(26);
    expect(b.io.trashList).toHaveLength(0);

    const empty = await b.runtime.pull(new Set());
    expect(empty.status).toBe('brake');
    expect([...keysOf(empty)].sort()).toEqual([...keysOf(plain)].sort());
  });

  it('apply makes B match A, moves the deleted notes to .trash, and clears the brake', async () => {
    const { slatio, a, b } = await world('pa-apply');
    await twentySixNotes(slatio, a, b);
    await deleteOnA(a, notePaths(0, 25));
    const braked = await b.runtime.pull();
    expect(braked.status).toBe('brake');

    const applied = await b.runtime.pull(keysOf(braked));
    expect(applied.status).toBe('ok');
    expect(notesOn(b)).toEqual([notePath(25)]);
    expect(b.io.trashList.map(file => file.path).sort()).toEqual(notePaths(0, 25));
    expect(notesOn(a)).toEqual(notesOn(b));
    expect((await b.runtime.pull()).status).toBe('ok');
  });

  it('applies nothing when a listed revision changed after it was viewed', async () => {
    const { slatio, a, b } = await world('pa-rev');
    await twentySixNotes(slatio, a, b);
    // n25 is edited before the view, so the view lists its revision as a change too.
    a.io.setText(notePath(25), 'edit one\n');
    expect((await a.runtime.push({ kind: 'upsert', path: notePath(25) })).status).toBe('pushed');
    await deleteOnA(a, notePaths(0, 25));
    const viewed = await b.runtime.pull();
    expect(viewed.status).toBe('brake');
    expect(viewed.brakeItems).toHaveLength(26);

    a.io.setText(notePath(25), 'edit two\n');
    expect((await a.runtime.push({ kind: 'upsert', path: notePath(25) })).status).toBe('pushed');
    const again = await b.runtime.pull(keysOf(viewed));
    expect(again.status).toBe('brake');
    expect(again.brakeItems!.some(item => item.path === notePath(25) && !keysOf(viewed).has(item.key))).toBe(true);
    expect(again.written).toBe(0);
    expect(notesOn(b)).toHaveLength(26);
    expect(b.io.trashList).toHaveLength(0);
  });

  it('applies nothing when a destructive record appears after the view', async () => {
    const { slatio, a, b } = await world('pa-extra');
    await twentySixNotes(slatio, a, b);
    await deleteOnA(a, notePaths(0, 25));
    const viewed = await b.runtime.pull();
    expect(viewed.status).toBe('brake');

    await deleteOnA(a, [notePath(25)]);
    const again = await b.runtime.pull(keysOf(viewed));
    expect(again.status).toBe('brake');
    expect(again.brakeItems).toHaveLength(26);
    expect(again.written).toBe(0);
    expect(notesOn(b)).toHaveLength(26);
    expect(b.io.trashList).toHaveLength(0);
  });

  it('keeps a locally edited note on B when Apply runs', async () => {
    const { slatio, a, b } = await world('pa-local');
    await twentySixNotes(slatio, a, b);
    b.io.setText(notePath(3), 'B local edit\n');
    await deleteOnA(a, notePaths(0, 25));
    const braked = await b.runtime.pull();
    expect(braked.status).toBe('brake');
    expect(braked.brakeItems).toHaveLength(24);

    const applied = await b.runtime.pull(keysOf(braked));
    expect(applied.status).not.toBe('brake');
    expect(b.io.text(notePath(3))).toBe('B local edit\n');
    expect(notesOn(b)).toContain(notePath(3));
    expect(b.io.trashList.map(file => file.path)).not.toContain(notePath(3));
  });

  it('offers the braked records again after a restart, and Apply still works', async () => {
    const { fake, slatio, a, b } = await world('pa-restart');
    await twentySixNotes(slatio, a, b);
    await deleteOnA(a, notePaths(0, 25));
    const braked = await b.runtime.pull();
    expect(braked.status).toBe('brake');

    const restarted = await restart(b, fake, slatio);
    const offered = await restarted.runtime.pull();
    expect(offered.status).toBe('brake');
    expect([...keysOf(offered)].sort()).toEqual([...keysOf(braked)].sort());
    expect(notesOn(restarted)).toHaveLength(26);

    expect((await restarted.runtime.pull(keysOf(offered))).status).toBe('ok');
    expect(notesOn(restarted)).toEqual([notePath(25)]);
    expect(restarted.io.trashList).toHaveLength(25);
  });
});
