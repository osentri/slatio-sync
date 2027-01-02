import { describe, expect, it } from 'vitest';
import { syncStateStore } from '../src/file-store.js';
import { createRuntime } from '../src/runtime.js';
import { allFileRecords, queue, settle, world, type Device } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';

// Code audit 2026-12-28, plugin side.
type World = Awaited<ReturnType<typeof world>>;
const live = async (w: Pick<World, 'fake' | 'slatio'>) => (await allFileRecords(w.fake, w.slatio)).map(record => record.p).sort();
const contents = (device: Device) => Object.fromEntries(device.io.list().map(path => [path, device.io.text(path)]));
const pull = async (device: Device, slatio: SimSlatio) => { await slatio.checkpoint(); return device.runtime.pull(); };
const stateOf = (device: Device) => syncStateStore(device.files).load();

/** The same device after a plugin restart, with its own size limit and clock. */
async function restarted(device: Device, fake: FakeCouch, slatio: SimSlatio, options: { maxFileBytes?: number; now?: () => number } = {}): Promise<Device> {
  const custody = await slatio.custody();
  let clock = 1_900_000_000_000;
  const runtime = createRuntime({
    settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
    secrets: { get: key => key === 'password' ? 'simulated-password' : key === 'vaultKeys' ? custody.vaultKeys : key === 'authorityPublic' ? custody.authorityPublic : null },
    files: device.files, io: device.io, transport: fake, now: options.now ?? (() => ++clock),
    deviceId: 'restarteddeviceaaaaaaaaaaa', maxFileBytes: options.maxFileBytes ?? 200 * 1024 * 1024, scanSleep: async () => undefined,
  });
  return { ...device, runtime };
}

describe('CA-02 a vault_move that only changes letter case', () => {
  // vault_move writes the note under the new name, then deletes the old record.
  async function start(name: string, caseInsensitive: boolean) {
    const w = await world(name);
    w.a.io.caseInsensitive = w.b.io.caseInsensitive = caseInsensitive;
    await w.slatio.agentWrite('notes/plan.md', 'one\ntwo\n');
    for (const device of [w.a, w.b]) expect((await pull(device, w.slatio)).status).toBe('ok');
    return w;
  }
  for (const caseInsensitive of [true, false]) {
    const disk = caseInsensitive ? 'case-insensitive disk' : 'case-sensitive disk';
    it(`respells the file on every device (${disk})`, async () => {
      const w = await start(`ca02-both-${caseInsensitive}`, caseInsensitive);
      await w.slatio.agentWrite('notes/Plan.md', 'one\ntwo\n');
      await w.slatio.agentDelete('notes/plan.md');
      for (const device of [w.a, w.b]) {
        expect(await pull(device, w.slatio)).toMatchObject({ status: 'ok', conflicts: [], pendingDeletes: [] });
        expect(contents(device)).toEqual({ 'notes/Plan.md': 'one\ntwo\n' });
        expect(device.io.trashList).toEqual([]);
        expect((await device.runtime.scanLocal()).changes).toEqual([]);
      }
      await settle([w.a, w.b], w.slatio);
      expect(await live(w)).toEqual(['notes/Plan.md']);
    });

    it(`waits for the delete when it arrives in a later pull (${disk})`, async () => {
      const w = await start(`ca02-split-${caseInsensitive}`, caseInsensitive);
      await w.slatio.agentWrite('notes/Plan.md', 'one\ntwo\nlink updated\n');
      expect(await pull(w.a, w.slatio)).toMatchObject({ status: 'retry', conflicts: [], moved: [] });
      expect(contents(w.a)).toEqual({ 'notes/plan.md': 'one\ntwo\n' });
      await w.slatio.agentDelete('notes/plan.md');
      expect((await pull(w.a, w.slatio)).status).toBe('ok');
      expect(contents(w.a)).toEqual({ 'notes/Plan.md': 'one\ntwo\nlink updated\n' });
      expect((await pull(w.a, w.slatio)).status).toBe('ok');
    });

    it(`merges an edit made on the device (${disk})`, async () => {
      const w = await start(`ca02-edit-${caseInsensitive}`, caseInsensitive);
      w.a.io.setText('notes/plan.md', 'one\ntwo\nmine\n');
      queue(w.a, { kind: 'upsert', path: 'notes/plan.md' });
      await w.slatio.agentWrite('notes/Plan.md', 'zero\none\ntwo\n');
      await w.slatio.agentDelete('notes/plan.md');
      await settle([w.a, w.b], w.slatio);
      for (const device of [w.a, w.b]) expect(contents(device)).toEqual({ 'notes/Plan.md': 'zero\none\ntwo\nmine\n' });
      expect(await live(w)).toEqual(['notes/Plan.md']);
    });
  }

  for (const caseInsensitive of [true, false]) {
    it(`follows a rename there and back with a pull between each write and delete (case-${caseInsensitive ? 'in' : ''}sensitive disk)`, async () => {
      const w = await start(`ca02-back-${caseInsensitive}`, caseInsensitive);
      for (const [from, to] of [['plan', 'Plan'], ['Plan', 'plan'], ['plan', 'Plan']]) {
        await w.slatio.agentWrite(`notes/${to}.md`, 'one\ntwo\n');
        expect(await pull(w.a, w.slatio)).toMatchObject({ status: 'retry', conflicts: [], moved: [] });
        expect(contents(w.a)).toEqual({ [`notes/${from}.md`]: 'one\ntwo\n' });
        await w.slatio.agentDelete(`notes/${from}.md`);
        expect(await pull(w.a, w.slatio)).toMatchObject({ status: 'ok', conflicts: [], moved: [], trashed: 0 });
        expect(contents(w.a)).toEqual({ [`notes/${to}.md`]: 'one\ntwo\n' });
      }
      w.a.io.setText('notes/Plan.md', 'one\ntwo\nmine\n');
      expect((await w.a.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' })).status).toBe('pushed');
      await settle([w.a, w.b], w.slatio);
      for (const device of [w.a, w.b]) expect(contents(device)).toEqual({ 'notes/Plan.md': 'one\ntwo\nmine\n' });
      expect(await live(w)).toEqual(['notes/Plan.md']);
    });
  }

  it.each([['unedited', 'one\ntwo\n'], ['edited', 'one\ntwo\nmine\n']])('keeps an unsynced note that already has the new spelling on a case-sensitive disk (%s note)', async (label, text) => {
    const w = await start(`ca02-taken-${label}`, false);
    w.a.io.setText('notes/plan.md', text);
    w.a.io.setText('notes/Plan.md', 'a different note\n');
    await w.slatio.agentWrite('notes/Plan.md', 'one\ntwo\n');
    await w.slatio.agentDelete('notes/plan.md');
    const result = await pull(w.a, w.slatio);
    expect(result).toMatchObject({ status: 'ok', trashed: 0 });
    const aside = result.caseRenamed![0]!.to;
    expect(aside).toMatch(/^notes\/Plan \(case conflict .+\)\.md$/);
    expect(contents(w.a)).toEqual({ 'notes/Plan.md': text, [aside]: 'a different note\n' });
    expect((await stateOf(w.a)).held).toBeUndefined();
    for (const path of ['notes/Plan.md', aside]) queue(w.a, { kind: 'upsert', path });
    await settle([w.a, w.b], w.slatio);
    expect(contents(w.b)).toEqual({ 'notes/Plan.md': text, [aside]: 'a different note\n' });
  });

  it('settles two notes that stay live as a name collision after the wait', async () => {
    const w = await start('ca02-timeout', true);
    let time = 1_900_000_000_000;
    const a = await restarted(w.a, w.fake, w.slatio, { now: () => time });
    await w.slatio.agentWrite('notes/Plan.md', 'a second note\n');
    expect((await pull(a, w.slatio)).status).toBe('retry');
    time += 3 * 60_000;
    await pull(a, w.slatio);
    expect(Object.values(contents(a)).sort()).toEqual(['a second note\n', 'one\ntwo\n']);
  });

  it('gives an identical unsynced note the synced spelling', async () => {
    const w = await world('ca02-first');
    w.a.io.caseInsensitive = true;
    w.a.io.setText('Plan.md', 'same\n');
    await w.slatio.agentWrite('plan.md', 'same\n');
    expect((await pull(w.a, w.slatio)).status).toBe('ok');
    expect(contents(w.a)).toEqual({ 'plan.md': 'same\n' });
    expect((await w.a.runtime.scanLocal()).changes).toEqual([]);
  });
});

describe('CA-04 first pairing of a folder that already has notes', () => {
  it.each([['newer', Date.now() + 86_400_000], ['older', 1_000]])('the server copy keeps the name when the local file date is %s', async (_label, mtime) => {
    const w = await world(`ca04-${mtime}`);
    await w.slatio.agentWrite('note.md', 'current\n');
    w.a.io.setText('note.md', 'old copy\n', mtime);
    expect(await pull(w.a, w.slatio)).toMatchObject({ status: 'ok', conflicts: ['note.md'] });
    expect(w.a.io.text('note.md')).toBe('current\n');
    const copies = w.a.io.list().filter(path => path !== 'note.md');
    expect(copies).toEqual([expect.stringMatching(/^note \(conflict, .+\)\.md$/)]);
    expect(w.a.io.text(copies[0]!)).toBe('old copy\n');
    await settle([w.a, w.b], w.slatio);
    expect(w.b.io.text('note.md')).toBe('current\n');
  });
});

describe('CA-08 a record that cannot be applied', () => {
  it('does not hold back the sync position, and is applied once it can be', async () => {
    const w = await world('ca08');
    await w.slatio.agentWrite('stuck.md', 'later\n');
    const write = w.a.io.write.bind(w.a.io);
    w.a.io.write = async (path, bytes, mtime) => { if (path === 'stuck.md') throw new Error('EIO'); return write(path, bytes, mtime); };
    expect((await pull(w.a, w.slatio)).status).toBe('retry');
    const { seq, held } = await stateOf(w.a);
    expect(seq).not.toBe(0);
    expect(held).toHaveLength(1);
    // Nothing changed since: the next pull reads no feed rows, only the held record.
    expect(await w.a.runtime.pull()).toMatchObject({ status: 'retry', changes: 0 });
    // The held record survives a restart.
    w.a.io.write = write;
    const a = await restarted(w.a, w.fake, w.slatio);
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', changes: 0, written: 1 });
    expect(a.io.text('stuck.md')).toBe('later\n');
    expect((await stateOf(a)).held).toBeUndefined();
  });
});

describe('a restore in progress', () => {
  it('stays marked for the records that are still held', async () => {
    const w = await world('restoring-held');
    await w.slatio.agentWrite('stuck.md', 'later\n');
    await w.slatio.agentWrite('fine.md', 'now\n');
    const write = w.a.io.write.bind(w.a.io);
    w.a.io.write = async (path, bytes, mtime) => { if (path === 'stuck.md') throw new Error('EIO'); return write(path, bytes, mtime); };
    const restoring = (await allFileRecords(w.fake, w.slatio)).map(record => record.fid);
    await syncStateStore(w.a.files).save({ seq: 0, files: {}, restoring });
    expect((await pull(w.a, w.slatio)).status).toBe('retry');
    const state = await stateOf(w.a);
    expect(state.held).toHaveLength(1);
    expect(state.restoring).toEqual(state.held);
  });
});

describe('CA-10 an edit to a note whose server version is over the size limit', () => {
  async function start(name: string) {
    const w = await world(name);
    await w.slatio.agentWrite('big.md', 'small\n');
    expect((await pull(w.a, w.slatio)).status).toBe('ok');
    const a = await restarted(w.a, w.fake, w.slatio, { maxFileBytes: 100 });
    await w.slatio.agentWrite('big.md', 'x'.repeat(500));
    expect(await pull(a, w.slatio)).toMatchObject({ status: 'ok', skippedLarge: 1 });
    return { ...w, a };
  }
  it('is sent as a conflict copy, and the large version stays', async () => {
    const w = await start('ca10');
    w.a.io.setText('big.md', 'small\nmy edit\n');
    expect(await w.a.runtime.push({ kind: 'upsert', path: 'big.md' })).toMatchObject({ status: 'pushed' });
    const [copy] = w.a.io.list();
    expect(contents(w.a)).toEqual({ [copy!]: 'small\nmy edit\n' });
    expect(copy).toMatch(/^big \(conflict, .+\)\.md$/);
    expect(await live(w)).toEqual([copy, 'big.md'].sort());
    expect(await w.slatio.currentText('big.md')).toBe('x'.repeat(500));
    // The rename event Obsidian raises for the move sends nothing more, and no delete goes out.
    expect(await w.a.runtime.push({ kind: 'rename', from: 'big.md', to: copy! })).toMatchObject({ status: 'unchanged' });
    expect((await w.a.runtime.scanLocal()).changes).toEqual([]);
  });
  it('a delete of the old version here leaves the large version on the server', async () => {
    const w = await start('ca10-delete');
    w.a.io.remove('big.md');
    expect(await w.a.runtime.push({ kind: 'delete', path: 'big.md' })).toMatchObject({ status: 'unchanged' });
    expect(await live(w)).toEqual(['big.md']);
  });
});

describe('CA-25 the app is killed while it writes a new note', () => {
  it('the full text takes the name on the next pull', async () => {
    const w = await world('ca25');
    await w.slatio.agentWrite('new.md', 'the whole text\n');
    // Killed mid-write: half the file is on disk and no state was saved.
    w.a.io.setText('new.md', 'the wh');
    const a = await restarted(w.a, w.fake, w.slatio);
    expect((await pull(a, w.slatio)).status).toBe('ok');
    expect(a.io.text('new.md')).toBe('the whole text\n');
  });
});

describe('CA-26 a note renamed while the plugin was off and edited elsewhere', () => {
  async function start(name: string) {
    const w = await world(name);
    await w.slatio.agentWrite('old.md', 'one\n');
    for (const device of [w.a, w.b]) expect((await pull(device, w.slatio)).status).toBe('ok');
    return w;
  }
  it('stays one note, with the new name and the new text', async () => {
    const w = await start('ca26');
    await w.a.io.rename('old.md', 'new.md');
    await w.slatio.agentWrite('old.md', 'one\ntwo\n');
    const a = await restarted(w.a, w.fake, w.slatio);
    expect((await pull(a, w.slatio)).status).toBe('ok');
    expect(contents(a)).toEqual({ 'new.md': 'one\ntwo\n' });
    const scan = await a.runtime.scanLocal();
    expect(scan.changes).toEqual([{ kind: 'rename', from: 'old.md', to: 'new.md' }]);
    expect((await a.runtime.push(scan.changes[0]!)).status).toBe('pushed');
    expect(await live(w)).toEqual(['new.md']);
    expect((await pull(w.b, w.slatio)).status).toBe('ok');
    expect(contents(w.b)).toEqual({ 'new.md': 'one\ntwo\n' });
  });
  it('is not matched when two files hold the old text', async () => {
    const w = await start('ca26-two');
    await w.a.io.rename('old.md', 'new.md');
    w.a.io.setText('copy.md', 'one\n');
    await w.slatio.agentWrite('old.md', 'one\ntwo\n');
    const a = await restarted(w.a, w.fake, w.slatio);
    expect((await pull(a, w.slatio)).status).toBe('ok');
    expect(contents(a)).toEqual({ 'copy.md': 'one\n', 'new.md': 'one\n', 'old.md': 'one\ntwo\n' });
  });
});

describe('a queued rename whose old name a pull has filled with another note', () => {
  it('leaves that note at its name and sends the renamed file as its own note', async () => {
    const w = await world('stale-rename');
    // The user renamed an unsent note c.md to e.md; before that is sent, a pull writes the server's c.md.
    w.a.io.setText('e.md', 'mine\n');
    await w.slatio.agentWrite('c.md', 'from the server\n');
    expect((await pull(w.a, w.slatio)).status).toBe('ok');
    expect(await w.a.runtime.push({ kind: 'rename', from: 'c.md', to: 'e.md' })).toMatchObject({ status: 'pushed' });
    expect(await live(w)).toEqual(['c.md', 'e.md']);
    expect(Object.values((await stateOf(w.a)).files).map(file => file.path).sort()).toEqual(['c.md', 'e.md']);
    expect(await w.slatio.currentText('c.md')).toBe('from the server\n');
  });
  it('is still a rename when the user made a new note at the old name', async () => {
    const w = await world('real-rename');
    await w.slatio.agentWrite('c.md', 'one\n');
    expect((await pull(w.a, w.slatio)).status).toBe('ok');
    const [fid] = Object.keys((await stateOf(w.a)).files);
    await w.a.io.rename('c.md', 'e.md');
    w.a.io.setText('c.md', 'a new note\n');
    expect(await w.a.runtime.push({ kind: 'rename', from: 'c.md', to: 'e.md' })).toMatchObject({ status: 'pushed', fid });
  });
});
