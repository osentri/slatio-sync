import { describe, expect, it } from 'vitest';
import type { Device } from '../test-support/devices.js';
import { allFileRecords, queue, recordPullChanges, settle, world } from '../test-support/devices.js';
import { FakeCouch } from '../test-support/fake-couch.js';
import { SimSlatio } from '../test-support/sim-slatio.js';
import { seededFid } from '../test-support/seeded.js';
import { openFileRecord } from '../../packages/sync-format/src/records.js';

async function initialNote(a: Device, b: Device, slatio: SimSlatio, path: string, text: string): Promise<void> {
  a.io.setText(path, text);
  queue(a, { kind: 'upsert', path });
  await settle([a, b], slatio);
  expect(a.io.text(path)).toBe(text);
  expect(b.io.text(path)).toBe(text);
}

describe('scripted two-device acceptance', () => {
  it('a) transfers a created note to the other device', async () => {
    const { slatio, a, b } = await world('a');
    await initialNote(a, b, slatio, 'notes/new.md', 'new note\n');
  });

  it('b) merges edits to separate lines while devices are offline from each other', async () => {
    const { slatio, a, b } = await world('b');
    const path = 'notes/shared.md';
    await initialNote(a, b, slatio, path, 'one\ntwo\nthree\nfour\nfive\n');
    a.io.setText(path, 'A one\ntwo\nthree\nfour\nfive\n');
    b.io.setText(path, 'one\ntwo\nthree\nfour\nB five\n');
    queue(a, { kind: 'upsert', path });
    queue(b, { kind: 'upsert', path });
    await settle([a, b], slatio);
    const expected = 'A one\ntwo\nthree\nfour\nB five\n';
    expect(a.io.text(path)).toBe(expected);
    expect(b.io.text(path)).toBe(expected);
    expect(a.io.list().filter(candidate => candidate !== path)).toEqual([]);
    expect(b.io.list().filter(candidate => candidate !== path)).toEqual([]);
  });

  it('c) retains both edits to the same line in one conflict copy on both devices', async () => {
    const { slatio, a, b } = await world('c');
    const path = 'notes/shared.md';
    await initialNote(a, b, slatio, path, 'same\nother\n');
    a.io.setText(path, 'A version\nother\n');
    b.io.setText(path, 'B version\nother\n');
    queue(a, { kind: 'upsert', path });
    queue(b, { kind: 'upsert', path });
    await settle([a, b], slatio);
    for (const device of [a, b]) {
      const files = device.io.list();
      const copies = files.filter(candidate => candidate.startsWith('notes/shared (conflict,') && candidate !== path);
      expect(copies).toHaveLength(1);
      const content = `${device.io.text(path)}${device.io.text(copies[0]!)}`;
      expect(content).toContain('A version');
      expect(content).toContain('B version');
    }
  });

  it('d) restores a note with the surviving edit when the other device deletes it', async () => {
    const { slatio, a, b } = await world('d');
    const path = 'notes/survive.md';
    await initialNote(a, b, slatio, path, 'original\n');
    a.io.remove(path);
    b.io.setText(path, 'B kept this edit\n');
    queue(a, { kind: 'delete', path });
    queue(b, { kind: 'upsert', path });
    await settle([a, b], slatio);
    expect(a.io.text(path)).toBe('B kept this edit\n');
    expect(b.io.text(path)).toBe('B kept this edit\n');
  });

  it('e) converges on authority agent writes and deletes', async () => {
    const { slatio, a, b } = await world('e');
    await initialNote(a, b, slatio, 'notes/remove.md', 'remove me\n');
    await slatio.agentDelete('notes/remove.md');
    await slatio.agentWrite('notes/agent.md', 'written by the authority\n');
    await settle([a, b], slatio);
    for (const device of [a, b]) {
      expect(device.io.text('notes/agent.md')).toBe('written by the authority\n');
      expect(device.io.text('notes/remove.md')).toBeUndefined();
    }
  });

  it('f) renames unchanged content without creating a duplicate record', async () => {
    const { slatio, a, b } = await world('f');
    const content = 'same content\n';
    await initialNote(a, b, slatio, 'notes/old.md', content);
    await a.io.rename('notes/old.md', 'notes/new.md');
    const result = await a.runtime.push({ kind: 'rename', from: 'notes/old.md', to: 'notes/new.md' });
    expect(result.status).toBe('pushed');
    await settle([a, b], slatio);
    expect(a.io.text('notes/new.md')).toBe(content);
    expect(b.io.text('notes/new.md')).toBe(content);
    expect(b.io.text('notes/old.md')).toBeUndefined();
    expect(b.io.trashList.map(file => file.path)).toContain('notes/old.md');
  });

  it('sends a local delete after preserving it through a same-content remote rewrite', async () => {
    const { fake, slatio, a, b } = await world('preserved-delete-rewrite');
    const path = 'notes/preserved-delete.md';
    const content = 'same content\n';
    await initialNote(a, b, slatio, path, content);
    a.io.remove(path);
    await slatio.agentWrite(path, content);
    await slatio.checkpoint();

    const preserved = await a.runtime.pull();
    expect(preserved).toMatchObject({ status: 'ok', written: 0, restored: [], pendingDeletes: [path] });
    const pulledState = JSON.parse((await a.files.read('sync-state.json'))!) as { files: Record<string, { rev: string; g: number; syncedHash: string }> };
    const [fid, entry] = Object.entries(pulledState.files)[0]!;
    expect(entry).toMatchObject({ rev: expect.stringContaining('-'), g: 2, syncedHash: expect.any(String) });
    await settle([a, b], slatio);
    expect(a.io.text(path)).toBeUndefined();
    expect(b.io.text(path)).toBeUndefined();
    const tombstoneDoc = fake.snapshot()[`f:${fid}`]!;
    const tombstone = await openFileRecord(tombstoneDoc, kid => a.keySets.get(kid)!);
    expect(tombstone.record.d).toBe(true);
    await settle([a, b], slatio);
    expect(a.io.text(path)).toBeUndefined();
    expect(b.io.text(path)).toBeUndefined();
  });

  it('g) retries a lost record acknowledgement without creating duplicate live records', async () => {
    const { fake, slatio, a, b } = await world('g');
    const path = 'notes/lost-ack.md';
    a.io.setText(path, 'written once\n');
    fake.dropResponseNext(1, req => req.method === 'PUT' && new URL(req.url).pathname.includes('/f%3A'));
    const first = await a.runtime.push({ kind: 'upsert', path });
    expect(first.status).toBe('transient');
    queue(a, { kind: 'upsert', path });
    await settle([a, b], slatio);
    expect((await allFileRecords(fake, slatio)).filter(record => record.p === path)).toHaveLength(1);
    expect(a.io.text(path)).toBe('written once\n');
    expect(b.io.text(path)).toBe('written once\n');
  });

  it('h) keeps five offline notes when the other device creates one at the same path', async () => {
    const { slatio, a, b } = await world('h');
    const paths = Array.from({ length: 5 }, (_, index) => `notes/offline-${index + 1}.md`);
    for (const [index, path] of paths.entries()) {
      a.io.setText(path, `A note ${index + 1}\n`);
      queue(a, { kind: 'upsert', path });
    }
    b.io.setText(paths[2]!, 'B same-path note\n');
    queue(b, { kind: 'upsert', path: paths[2]! });
    await settle([a, b], slatio);
    for (const device of [a, b]) {
      expect(device.io.text(paths[0]!)).toBe('A note 1\n');
      expect(device.io.text(paths[1]!)).toBe('A note 2\n');
      expect(device.io.text(paths[3]!)).toBe('A note 4\n');
      expect(device.io.text(paths[4]!)).toBe('A note 5\n');
      const copies = device.io.list().filter(path => path.startsWith('notes/offline-3 (conflict,'));
      expect(copies).toHaveLength(1);
      expect(`${device.io.text(paths[2]!)}${device.io.text(copies[0]!)}`).toContain('A note 3');
      expect(`${device.io.text(paths[2]!)}${device.io.text(copies[0]!)}`).toContain('B same-path note');
    }
  });

  // runtime passes no sleep, so the real re-read delay runs.
  it('i) holds the local vault unchanged when the signed checkpoint root is withheld', async () => {
    const { fake, slatio, a, b } = await world('i');
    const path = 'notes/protected.md';
    await initialNote(a, b, slatio, path, 'safe bytes\n');
    a.io.setText(path, 'local unsynced edit\n');
    queue(a, { kind: 'upsert', path });
    await settle([a, b], slatio);
    await slatio.agentWrite(path, 'new trusted remote bytes\n');
    await slatio.checkpoint();
    const root = fake.snapshot()['vault:checkpoint'];
    expect(root).toBeDefined();
    const before = a.io.text(path);
    fake.withhold('vault:checkpoint');
    const result = await a.runtime.pull();
    expect(['ok', 'alarm']).toContain(result.status);
    if (result.status === 'alarm') expect(a.runtime.trustStatus().reason).toBe('missing-root');
    expect(a.io.text(path)).toBe(before);
    fake.reveal('vault:checkpoint');
    await settle([a, b], slatio);
    expect(a.io.text(path)).toBe('new trusted remote bytes\n');
    expect(b.io.text(path)).toBe('new trusted remote bytes\n');
  }, 15000);

  it('j) alarms on replay of an older record body and leaves local bytes unchanged', async () => {
    const { fake, slatio, a, b } = await world('j');
    const path = 'notes/rollback.md';
    await initialNote(a, b, slatio, path, 'generation one\n');
    const oldDoc = Object.values(fake.snapshot()).find(doc => doc._id.startsWith('f:'))!;
    await slatio.agentWrite(path, 'generation two\n');
    await slatio.checkpoint();
    expect((await a.runtime.pull()).status).toBe('ok');
    expect(a.io.text(path)).toBe('generation two\n');
    const bytesBefore = await a.io.read(path);
    const syncState = JSON.parse((await a.files.read('sync-state.json'))!) as { seq: string | number };
    await a.files.write('sync-state.json', JSON.stringify({ ...syncState, seq: 0 }));
    fake.replayOld(oldDoc!._id, oldDoc!);
    const result = await a.runtime.pull();
    expect(result.status).toBe('alarm');
    expect(a.runtime.trustStatus().reason).toBe('record-rollback');
    expect(await a.io.read(path)).toEqual(bytesBefore);
    expect(b.io.text(path)).toBe('generation one\n');
  });

  it.each([
    ['k1) A has the smaller fid', 'a', false],
    ['k2) B has the smaller fid', 'b', false],
    ['k3) the loser edits its copy after collision resolution', 'a', true],
  ] as const)('%s', async (_label, winnerDevice, editLoser) => {
    const [smallFid, largeFid] = [seededFid(1)(), seededFid(2)()].sort();
    const fidA = winnerDevice === 'a' ? smallFid! : largeFid!;
    const fidB = winnerDevice === 'a' ? largeFid! : smallFid!;
    const { fake, slatio, a, b } = await world('k', {
      fids: { a: () => fidA, b: () => fidB },
    });
    const path = 'notes/x.md';
    a.io.setText(path, 'created by A\n');
    b.io.setText(path, 'created by B\n');
    // Both creates must race: A's record is withheld from B's pull, so B cannot see it and creates its own live record.
    const pushedA = await a.runtime.push({ kind: 'upsert', path });
    fake.withhold(`f:${fidA}`);
    const pushedB = await b.runtime.push({ kind: 'upsert', path });
    fake.reveal(`f:${fidA}`);
    expect(pushedA.status).toBe('pushed');
    expect(pushedB.status).toBe('pushed');

    const winnerFid = winnerDevice === 'a' ? fidA : fidB;
    const loserFid = winnerDevice === 'a' ? fidB : fidA;
    const loserDevice = winnerDevice === 'a' ? b : a;
    const loserEdit = 'edited by loser after collision\n';
    if (editLoser) {
      await slatio.checkpoint();
      const pulled = await loserDevice.runtime.pull();
      loserDevice.pullResults.push(pulled);
      expect(pulled.status, `${loserDevice.name} collision pull: ${JSON.stringify(pulled)}`).toBe('ok');
      await recordPullChanges(loserDevice);
      const state = JSON.parse((await loserDevice.files.read('sync-state.json'))!) as { files: Record<string, { path: string }> };
      const copy = state.files[loserFid]?.path;
      expect(copy).toMatch(/^notes\/x \(conflict,/);
      loserDevice.io.setText(copy!, loserEdit);
      queue(loserDevice, { kind: 'upsert', path: copy! });
    }

    let lastPullStatuses: string[] = [];
    let converged = false;
    let firstDivergence: string | undefined;
    for (let round = 0; round < 12; round++) {
      await slatio.checkpoint();
      const records = await allFileRecords(fake, slatio);
      let pending = 0;
      let writes = 0;
      const pullStatuses: string[] = [];
      for (const device of [a, b]) {
        const pulled = await device.runtime.pull();
        device.pullResults.push(pulled);
        pullStatuses.push(pulled.status);
        expect(['ok', 'retry'], `${device.name} pull round ${round}: ${JSON.stringify(pulled)} state=${await device.files.read('sync-state.json')} local=${JSON.stringify(device.io.list())}`).toContain(pulled.status);
        await recordPullChanges(device);
      }
      for (const device of [a, b]) {
        const stateText = await device.files.read('sync-state.json');
        const state = JSON.parse(stateText!) as { files: Record<string, { path: string }> };
        for (const record of records) {
          const local = state.files[record.fid];
          if (local && local.path !== record.p && device.io.list().includes(local.path)) queue(device, { kind: 'rename', from: record.p, to: local.path });
        }
      }
      for (const device of [a, b]) {
        for (const [key, change] of [...device.dirty]) {
          const result = await device.runtime.push(change);
          device.pushResults.push(result);
          if (result.status === 'pushed') { writes++; device.dirty.delete(key); }
          else if (result.status === 'unchanged' || result.status === 'skipped-large') device.dirty.delete(key);
          else pending++;
        }
      }
      lastPullStatuses = pullStatuses;
      if (!firstDivergence && (pullStatuses.some(status => status !== 'ok') || writes || pending || a.dirty.size || b.dirty.size)) {
        firstDivergence = `round ${round}: pulls=${JSON.stringify(pullStatuses)} pullResults=${JSON.stringify([a.pullResults.at(-1), b.pullResults.at(-1)])} writes=${writes} pending=${pending} dirtyA=${JSON.stringify([...a.dirty.values()])} dirtyB=${JSON.stringify([...b.dirty.values()])} stateA=${await a.files.read('sync-state.json')} stateB=${await b.files.read('sync-state.json')} filesA=${JSON.stringify(a.io.list())} filesB=${JSON.stringify(b.io.list())}`;
      }
      if (!writes && !pending && a.dirty.size === 0 && b.dirty.size === 0 && pullStatuses.every(status => status === 'ok')) {
        converged = true;
        break;
      }
    }

    expect(converged, `same-path create sync did not converge; first divergence: ${firstDivergence ?? 'none recorded'}`).toBe(true);
    expect(lastPullStatuses).toEqual(['ok', 'ok']);

    const accepted = await allFileRecords(fake, slatio);
    expect(accepted).toHaveLength(2);
    expect(new Set(accepted.map(record => record.p)).size).toBe(2);
    const winner = [...accepted].sort((left, right) => left.fid.localeCompare(right.fid))[0]!;
    const loser = accepted.find(record => record.fid !== winner.fid)!;
    expect(winner.fid).toBe(winnerFid);
    expect(loser.fid).toBe(loserFid);
    expect(winner.p).toBe(path);
    expect(loser.p).toMatch(/^notes\/x \(conflict, .+\)\.md$/);
    for (const device of [a, b]) {
      expect(device.io.list().sort()).toEqual([path, loser.p].sort());
      expect(device.io.text(path)).toBe(winnerDevice === 'a' ? 'created by A\n' : 'created by B\n');
      expect(device.io.text(loser.p)).toBe(editLoser ? loserEdit : winnerDevice === 'a' ? 'created by B\n' : 'created by A\n');
      expect(device.io.list().filter(candidate => candidate.startsWith('notes/x (conflict,'))).toEqual([loser.p]);
      expect(device.pullResults.at(-1)?.status).toBe('ok');
    }
    expect(Array.from(await a.io.read(path))).toEqual(Array.from(await b.io.read(path)));
    expect(Array.from(await a.io.read(loser.p))).toEqual(Array.from(await b.io.read(loser.p)));
  });

  it('restores an advanced conflict copy when its remote bytes match the prior base', async () => {
    const [smallFid, largeFid] = [seededFid(11)(), seededFid(12)()].sort();
    const { fake, slatio, a, b } = await world('restore-conflict-copy', { fids: { a: () => smallFid!, b: () => largeFid! } });
    const path = 'notes/shared.md';
    a.io.setText(path, 'A version\n');
    b.io.setText(path, 'B version\n');
    expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    // A's record is withheld from B's pull so B creates its own live record at the same path.
    fake.withhold(`f:${smallFid}`);
    expect((await b.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    fake.reveal(`f:${smallFid}`);
    await slatio.checkpoint();

    const loser = b;
    const consumer = a;
    const resolved = await loser.runtime.pull();
    loser.pullResults.push(resolved);
    expect(resolved.status).toBe('ok');
    await recordPullChanges(loser);
    const loserState = JSON.parse((await loser.files.read('sync-state.json'))!) as { files: Record<string, { path: string }> };
    const copyPath = loserState.files[largeFid!]?.path;
    expect(copyPath).toMatch(/^notes\/shared \(conflict,/);
    const baseBytes = await loser.io.read(copyPath!);
    const consumerInitial = await consumer.runtime.pull();
    consumer.pullResults.push(consumerInitial);
    expect(consumerInitial.status).toBe('ok');
    await recordPullChanges(consumer);
    const consumerState = JSON.parse((await consumer.files.read('sync-state.json'))!) as { files: Record<string, { path: string }> };
    expect(consumerState.files[largeFid!]?.path).toBe(copyPath);

    loser.io.setText(copyPath!, 'temporary generation\n');
    expect((await loser.runtime.push({ kind: 'upsert', path: copyPath! })).status).toBe('pushed');
    loser.io.setText(copyPath!, new TextDecoder().decode(baseBytes));
    expect((await loser.runtime.push({ kind: 'upsert', path: copyPath! })).status).toBe('pushed');
    await slatio.checkpoint();

    consumer.io.remove(copyPath!);
    const pulled = await consumer.runtime.pull();
    consumer.pullResults.push(pulled);
    expect(pulled.status).toBe('ok');
    expect(pulled.restored).toContain(copyPath);
    expect(await consumer.io.read(copyPath!)).toEqual(baseBytes);
    const state = JSON.parse((await consumer.files.read('sync-state.json'))!) as { files: Record<string, { rev: string; g: number }> };
    const live = fake.snapshot()[`f:${largeFid}`]!;
    expect(state.files[largeFid!]).toMatchObject({ rev: live._rev, g: 3 });
  });
});

describe('conflict winner by file time', () => {
  // Both devices edit the same line of one note offline. The copy whose mt is later keeps the path; both copies are kept.
  async function clash(localMtime: number, remoteMtime: number, remoteRecordMt?: number) {
    const { slatio, a, b } = await world(`winner-${localMtime}-${remoteMtime}`);
    await initialNote(a, b, slatio, 'notes/w.md', 'base\n');
    a.io.setText('notes/w.md', 'A edit\n', localMtime);
    b.io.setText('notes/w.md', 'B edit\n', remoteMtime);
    if (remoteRecordMt !== undefined) {
      // An older record: its mt is the push time, which can be later than the file's mtime.
      const stat = b.io.stat.bind(b.io);
      b.io.stat = async path => ({ ...(await stat(path))!, mtime: remoteRecordMt });
    }
    await b.runtime.push({ kind: 'upsert', path: 'notes/w.md' });
    await a.runtime.pull();
    await settle([a, b], slatio);
    for (const device of [a, b]) {
      const texts = [device.io.text('notes/w.md'), device.io.text(device.io.list().find(path => path.startsWith('notes/w (conflict,'))!)];
      expect([...texts].sort()).toEqual(['A edit\n', 'B edit\n']);
    }
    return a.io.text('notes/w.md');
  }

  it('a remote copy with a later file time keeps the path', async () => {
    expect(await clash(1_000, 9_000)).toBe('B edit\n');
  });
  it('a local copy with a later file time keeps the path', async () => {
    expect(await clash(9_500, 9_000)).toBe('A edit\n');
  });
  it('an older remote record whose mt is a push time later than the edit still wins the path, and both copies are kept', async () => {
    expect(await clash(1_000, 500, 9_000)).toBe('B edit\n');
  });
  it('an older remote record with a push time before the local edit does not win the path, and both copies are kept', async () => {
    expect(await clash(9_500, 500, 9_000)).toBe('A edit\n');
  });
  it('an emptied note reaches the other device as an empty file: nothing is trashed and no conflict copy appears', async () => {
    const { slatio, a, b } = await world('empty');
    const path = 'notes/emptied.md';
    await initialNote(a, b, slatio, path, 'keep me\n');
    a.io.setText(path, '');
    queue(a, { kind: 'upsert', path });
    await settle([a, b], slatio);
    expect(b.io.text(path)).toBe('');
    expect(a.io.trashList).toEqual([]);
    expect(b.io.trashList).toEqual([]);
    expect(b.io.list()).toEqual([path]);
  });
});
