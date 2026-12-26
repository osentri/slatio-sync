import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/encoding.js';
import { allFileRecords, queue, settle, useRealQueue, world } from '../test-support/devices.js';
import type { Device } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';

// Live (not tombstoned) record fids at one path, read from the fake couch.
async function liveAt(fake: FakeCouch, slatio: SimSlatio, path: string): Promise<string[]> {
  return (await allFileRecords(fake, slatio)).filter(record => record.p === path).map(record => record.fid.slice(0, 6));
}

const textOf = async (device: Device, path: string): Promise<string> => new TextDecoder().decode(await device.io.read(path));
// Every text kept for one name on a device: the name itself and its conflict copies, sorted.
const keptTexts = async (device: Device, name: string): Promise<string[]> => {
  const stem = name.replace(/\.md$/, '');
  const paths = device.io.list().filter(path => path === name || path.startsWith(`${stem} (conflict, `));
  return (await Promise.all(paths.map(path => textOf(device, path)))).sort();
};

describe('two devices creating one new file name', () => {
  // Chaos seed 5, op 29: A had never pulled B's notes/a.md record. A's push of its own file at that path
  // found no holder in its local record store, so it created a second live record at the same path.
  it('device A pushes a new notes/a.md before pulling B\'s live notes/a.md', async () => {
    const { fake, slatio, a, b } = await world('dup-upsert', { seed: 5 });
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/a.md', 'from A\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
  });

  // Same shape as chaos seed 5 ops 17, 19, 29: A creates notes/f.md, renames it to notes/a.md without pushing,
  // then pushes the rename while B's live notes/a.md is unknown to A.
  it('device A pushes a rename onto notes/a.md that B already holds, without pulling', async () => {
    const { fake, slatio, a, b } = await world('dup-rename', { seed: 5 });
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/f.md', 'from A\n');
    await a.io.rename('notes/f.md', 'notes/a.md');
    await a.runtime.push({ kind: 'rename', from: 'notes/f.md', to: 'notes/a.md' });
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
  });

  // Harness artifact, not product code: SimSlatio.agentWrite (test-support/sim-slatio.ts:96) takes the first
  // record at the path from findRecord (sim-slatio.ts:177), tombstones included, and writes g+1 live onto it.
  // Here the first record is A's deleted notes/a.md tombstone, so the agent revives it beside B's live record.
  it('agent write on a path with a live record and an older tombstone revives the tombstone', async () => {
    const { fake, slatio, a, b } = await world('dup-agent', { seed: 5 });
    a.io.setText('notes/a.md', 'first\n');
    expect((await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.remove('notes/a.md');
    expect((await a.runtime.push({ kind: 'delete', path: 'notes/a.md' })).status).toBe('pushed');
    await b.runtime.pull();
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    await slatio.agentWrite('notes/a.md', 'from agent\n');
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
  });

  it('the same new name on both devices ends as one live record, with both contents kept on both devices', async () => {
    const { fake, slatio, a, b } = await world('dup-both', { seed: 5 });
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/a.md', 'from A\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
    for (const device of [a, b]) expect(await keptTexts(device, 'notes/a.md')).toEqual(['from A\n', 'from B\n']);
  });

  // The pull reports the conflict copy to onChanged, so the queue pushes it like a local create.
  it('a conflict copy written by the pull inside a new-name push is pushed like a local create', async () => {
    const { fake, slatio, a, b } = await world('dup-copy-queued', { seed: 5 });
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/a.md', 'from A\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    const copies = a.io.list().filter(path => path.startsWith('notes/a (conflict, '));
    expect(copies).toHaveLength(1);
    expect((await a.runtime.push({ kind: 'upsert', path: copies[0]! })).status).toBe('pushed');
    await settle([a, b], slatio);
    expect(await keptTexts(b, 'notes/a.md')).toEqual(['from A\n', 'from B\n']);
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
  });

  it('a new name created while A is offline is resolved once A is back online', async () => {
    const { fake, slatio, a, b } = await world('dup-offline', { seed: 5 });
    b.io.setText('notes/a.md', 'from B\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/a.md', 'from A\n');
    let online = false;
    fake.failNext(1_000_000, 'network', () => !online);
    expect((await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('transient');
    online = true;
    await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(1);
    expect(await keptTexts(a, 'notes/a.md')).toEqual(['from A\n', 'from B\n']);
  });

  it('a burst of new names pulls once within 2 s, not once per file', async () => {
    const { fake, a } = await world('dup-burst', { seed: 5 });
    const pulls = () => fake.calls.filter(call => call.path.includes('/_changes')).length;
    const before = pulls();
    for (let index = 0; index < 10; index++) {
      a.io.setText(`notes/new-${index}.md`, `${index}\n`);
      expect((await a.runtime.push({ kind: 'upsert', path: `notes/new-${index}.md` })).status).toBe('pushed');
    }
    expect(pulls() - before).toBeLessThanOrEqual(2);
  });

  it('a lost answer on a new-name push does not mint a second record on retry', async () => {
    const { fake, slatio, a } = await world('dup-lost', { seed: 5 });
    a.io.setText('notes/other.md', 'o\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/other.md' });
    a.io.setText('notes/x.md', 'x\n');
    fake.dropResponseNext(1, request => request.method === 'PUT' && /\/f%3A/i.test(new URL(request.url).pathname));
    await a.runtime.push({ kind: 'upsert', path: 'notes/x.md' });
    await a.runtime.push({ kind: 'upsert', path: 'notes/x.md' });
    expect(await liveAt(fake, slatio, 'notes/x.md')).toHaveLength(1);
  });

  it('a remote rename of an edited file converges when a new record takes the old name', async () => {
    const { fake, slatio, a, b } = await world('dup-moved', { seed: 5 });
    a.io.setText('notes/p.md', 'one\ntwo\nthree\nfour\nfive\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/p.md' });
    await settle([a, b], slatio);
    await b.io.rename('notes/p.md', 'notes/q.md');
    await b.runtime.push({ kind: 'rename', from: 'notes/p.md', to: 'notes/q.md' });
    b.io.setText('notes/p.md', 'new note\n');
    await b.runtime.push({ kind: 'upsert', path: 'notes/p.md' });
    a.io.setText('notes/p.md', 'one mine\ntwo\nthree\nfour\nfive\n');
    await settle([a, b], slatio);
    for (const device of [a, b]) {
      expect(await textOf(device, 'notes/p.md')).toBe('new note\n');
      expect(await textOf(device, 'notes/q.md')).toBe('one mine\ntwo\nthree\nfour\nfive\n');
      expect(device.io.list().sort()).toEqual(['notes/p.md', 'notes/q.md']);
    }
    expect(await liveAt(fake, slatio, 'notes/p.md')).toHaveLength(1);
  });

  it('an upsert of a synced note that was deleted meanwhile sends the delete', async () => {
    const { fake, slatio, a } = await world('dup-gone', { seed: 5 });
    const cq = useRealQueue(a);
    a.io.setText('notes/n.md', 'n\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/n.md' });
    await a.io.trash('notes/n.md');
    queue(a, { kind: 'upsert', path: 'notes/n.md' });
    // The notify is stamped at the first run, so each send takes one further run.
    for (let run = 0; run < 3; run++) await cq.run();
    expect(a.pushResults.map(result => result.status)).toEqual(['skipped', 'pushed']);
    expect(await liveAt(fake, slatio, 'notes/n.md')).toHaveLength(0);
  });

  it('a rename made while the upsert of the old name is being sent stays a rename', async () => {
    const { fake, slatio, a } = await world('dup-gone-rename', { seed: 5 });
    const cq = useRealQueue(a);
    a.io.setText('notes/a.md', 'n\n');
    const fid = (await a.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).fid;
    a.io.setText('notes/a.md', 'n edited\n');
    cq.hooks.before = change => {
      if (change.kind !== 'upsert' || change.path !== 'notes/a.md') return;
      cq.hooks.before = () => {};
      void a.io.rename('notes/a.md', 'notes/b.md');
      queue(a, { kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' });
    };
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    // The notify is stamped at the first run, so each send takes one further run.
    for (let run = 0; run < 3; run++) await cq.run();
    expect(await liveAt(fake, slatio, 'notes/a.md')).toHaveLength(0);
    expect(await liveAt(fake, slatio, 'notes/b.md')).toEqual([expect.stringContaining(fid!.slice(0, 6))]);
  });

  it.each([['higher', 1], ['lower', 9]])('another device creates the name inside the 2 s window with a %s fid than ours, and keeps being written: one record, both contents', async (_label, ours) => {
    const ids = (first: number) => { let n = 0; return () => b32(Uint8Array.from([first, ++n, ...Array(14).fill(0)])); };
    const { fake, slatio, a, b } = await world('dup-window', { seed: 5, fids: { a: ids(Number(ours)), b: ids(5) } });
    a.io.setText('notes/other.md', 'o\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/other.md' });
    b.io.setText('notes/d.md', 'from B\n');
    await b.runtime.push({ kind: 'upsert', path: 'notes/d.md' });
    a.io.setText('notes/d.md', 'from A\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/d.md' });
    expect(await liveAt(fake, slatio, 'notes/d.md')).toHaveLength(2);
    for (let write = 1; write <= 3; write++) {
      await slatio.agentWrite('notes/d.md', `agent ${write}\n`);
      await settle([a, b], slatio);
      // Later agent writes replace whatever then holds the name, so A's own text is checked after the first resolution.
      if (write === 1) expect((await Promise.all(a.io.list().map(path => textOf(a, path)))).join('')).toContain('from A');
    }
    expect(await liveAt(fake, slatio, 'notes/d.md')).toHaveLength(1);
    expect(a.io.list().sort()).toEqual(b.io.list().sort());
    for (const path of a.io.list()) expect(await textOf(a, path)).toBe(await textOf(b, path));
    const all = (await Promise.all(a.io.list().map(path => textOf(a, path)))).join('');
    expect(all).toContain('agent 3');
  });

  it.each([['unchanged', 'five'], ['edited', 'five theirs']])('a remote rename (content %s) onto a name that holds a new local file, with the source edited, converges and keeps every edit', async (_label, last) => {
    const { fake, slatio, a, b } = await world('dup-occupied', { seed: 5 });
    a.io.setText('notes/p.md', 'one\ntwo\nthree\nfour\nfive\n');
    await a.runtime.push({ kind: 'upsert', path: 'notes/p.md' });
    await settle([a, b], slatio);
    await b.io.rename('notes/p.md', 'notes/q.md');
    b.io.setText('notes/q.md', `one\ntwo\nthree\nfour\n${last}\n`);
    await b.runtime.push({ kind: 'rename', from: 'notes/p.md', to: 'notes/q.md' });
    a.io.setText('notes/p.md', 'one mine\ntwo\nthree\nfour\nfive\n');
    a.io.setText('notes/q.md', 'local q\n');
    await settle([a, b], slatio, new Map([[a, [{ kind: 'upsert', path: 'notes/q.md' }, { kind: 'upsert', path: 'notes/p.md' }]]]));
    expect(a.io.list().sort()).toEqual(b.io.list().sort());
    for (const path of a.io.list()) expect(await textOf(a, path)).toBe(await textOf(b, path));
    const all = (await Promise.all(a.io.list().map(path => textOf(a, path)))).join('');
    expect(all).toContain('one mine');
    expect(all).toContain('local q');
    expect(all).toContain(last);
    for (const path of a.io.list()) expect(await liveAt(fake, slatio, path)).toHaveLength(1);
  });
});
