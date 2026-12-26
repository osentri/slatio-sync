import { describe, expect, it } from 'vitest';
import { b32, newVaultId } from '../../packages/sync-format/src/index.js';
import { createRuntime } from '../src/runtime.js';
import { ChangeQueue } from '../src/watcher.js';
import { allFileRecords, makeDevice, queue, settle, world } from '../test-support/devices.js';
import type { Device } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';

// Audit F-06: the pull restored the remote edit at the old name of a rename this device had not sent yet. The rename
// then moved the record with the old text, and the edit became a second note at the old name on every device.
describe('a local rename and a remote edit of the same note', () => {
  async function editedRemotely(prefix: string) {
    const { slatio, fake, a, b } = await world(prefix, { instant: true });
    a.io.setText('a.md', 'one\ntwo\n'); queue(a, { kind: 'upsert', path: 'a.md' });
    await settle([a, b], slatio);
    a.io.setText('a.md', 'one\ntwo\nedit from A\n');
    expect((await a.runtime.push({ kind: 'upsert', path: 'a.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    return { slatio, fake, a, b };
  }
  // B's runtime as main.ts wires it: the queue reports the rename it has not sent yet.
  async function withQueuedRename(device: Device, fake: FakeCouch, slatio: SimSlatio, rename: { from: string; to: string }) {
    const custody = await slatio.custody();
    return createRuntime({
      settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
      secrets: { get: key => key === 'password' ? 'simulated-password' : key === 'vaultKeys' ? custody.vaultKeys : key === 'authorityPublic' ? custody.authorityPublic : null },
      files: device.files, io: device.io, transport: fake, now: () => Date.now(), deviceId: b32(newVaultId()), maxFileBytes: 1e9,
      pendingRenameTo: from => from === rename.from ? rename.to : undefined,
    });
  }
  const expectOneNote = async (slatio: SimSlatio, devices: Device[], text: string) => {
    expect((await allFileRecords(slatio.fake, slatio)).map(record => record.p)).toEqual(['b.md']);
    for (const device of devices) {
      expect(device.io.list()).toEqual(['b.md']);
      expect(device.io.text('b.md')).toBe(text);
    }
  };

  it('keeps one note at the new name with the edit when the rename push pulls first', async () => {
    const { slatio, a, b } = await editedRemotely('f6-push');
    await b.io.rename('a.md', 'b.md');
    // b.md has no sync entry, so the rename's push pulls first.
    expect((await b.runtime.push({ kind: 'rename', from: 'a.md', to: 'b.md' })).status).toBe('pushed');
    await settle([a, b], slatio);
    await expectOneNote(slatio, [a, b], 'one\ntwo\nedit from A\n');
  });

  it('merges at the new name when a pull runs while the rename is still queued', async () => {
    const { slatio, fake, a, b } = await editedRemotely('f6-queued');
    await b.io.rename('a.md', 'b.md');
    const runtime = await withQueuedRename(b, fake, slatio, { from: 'a.md', to: 'b.md' });
    const pulled = await runtime.pull();
    expect(pulled.status).toBe('ok');
    expect(pulled.merged).toEqual(['b.md']);
    expect(b.io.list()).toEqual(['b.md']);
    expect(b.io.text('b.md')).toBe('one\ntwo\nedit from A\n');
    expect((await runtime.push({ kind: 'rename', from: 'a.md', to: 'b.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    expect((await a.runtime.pull()).status).toBe('ok');
    await expectOneNote(slatio, [a, b], 'one\ntwo\nedit from A\n');
  });

  it('merges a local edit made after the rename with the remote edit', async () => {
    const { slatio, fake, a, b } = await editedRemotely('f6-both');
    await b.io.rename('a.md', 'b.md');
    b.io.setText('b.md', 'one B\ntwo\n');
    const runtime = await withQueuedRename(b, fake, slatio, { from: 'a.md', to: 'b.md' });
    expect((await runtime.pull()).merged).toEqual(['b.md']);
    expect((await runtime.push({ kind: 'rename', from: 'a.md', to: 'b.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    expect((await a.runtime.pull()).status).toBe('ok');
    await expectOneNote(slatio, [a, b], 'one B\ntwo\nedit from A\n');
  });
});

describe('ChangeQueue.renameTarget', () => {
  it('names the new name of a queued rename by its old name', async () => {
    const queue = new ChangeQueue({ handler: async () => ({ status: 'pushed' }), timers: { set: () => 0 as unknown as ReturnType<typeof setTimeout>, clear: () => undefined, now: () => 0 } });
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(queue.renameTarget('a.md')).toBe('b.md');
    expect(queue.renameTarget('b.md')).toBeUndefined();
    queue.dispose();
  });
});

describe('a rename whose answer was lost, then a remote edit at the new name', () => {
  // Found by chaos seed 2 phase 2: the entry still named the old path, the record and the file the new one, so the
  // pull's restore was held as local-changed on every pass and the rename's retry got a 409 every time.
  it('merges at the new name and settles to one note', async () => {
    const { slatio, a, b } = await world('f6-lost-rename', { instant: true });
    a.io.setText('e.md', 'one\ntwo\n'); queue(a, { kind: 'upsert', path: 'e.md' });
    await settle([a, b], slatio);
    const stateBefore = (await a.files.read('sync-state.json'))!;
    const recordsBefore = (await a.files.read('records.json'))!;
    await a.io.rename('e.md', 'c.md');
    expect((await a.runtime.push({ kind: 'rename', from: 'e.md', to: 'c.md' })).status).toBe('pushed');
    // A kill after the PUT and before the state save.
    await a.files.write('sync-state.json', stateBefore);
    await a.files.write('records.json', recordsBefore);
    await slatio.checkpoint();
    expect((await b.runtime.pull()).status).toBe('ok');
    b.io.setText('c.md', 'one\ntwo\nedit from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'c.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    const restarted = await makeDevice('A', slatio.fake, slatio, undefined, undefined, { files: a.files, io: a.io });
    const pulled = await restarted.runtime.pull();
    expect(pulled.status).toBe('ok');
    expect(a.io.list()).toEqual(['c.md']);
    expect(a.io.text('c.md')).toBe('one\ntwo\nedit from B\n');
    expect((await restarted.runtime.push({ kind: 'rename', from: 'e.md', to: 'c.md' })).status).toBe('unchanged');
    expect((await allFileRecords(slatio.fake, slatio)).map(record => record.p)).toEqual(['c.md']);
  });
});
