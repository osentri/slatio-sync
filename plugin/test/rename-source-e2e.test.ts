import { expect, it } from 'vitest';
import { ChangeQueue } from '../src/watcher.js';
import type { PushChange } from '../src/push.js';
import { allFileRecords, world } from '../test-support/devices.js';

// Drives a real ChangeQueue into device A's runtime, then pulls device B and checks what each side holds.
async function run(name: string, script: (io: { setText: (p: string, s: string) => void; remove: (p: string) => void }, q: ChangeQueue<unknown>, advance: (ms: number) => Promise<void>) => Promise<void>) {
  const { fake, slatio, a, b } = await world(`rs-${name}`, { seed: 1, instant: true });
  let now = 0;
  const timers: Array<{ due: number; fn: () => void; cleared: boolean }> = [];
  const clock = {
    set: (fn: () => void, ms: number) => { const t = { due: now + ms, fn, cleared: false }; timers.push(t); return t as never; },
    clear: (t: unknown) => { (t as { cleared: boolean }).cleared = true; },
    now: () => now,
  };
  // notify() accepts asynchronously: let pending accepts run before the clock moves.
  const settleEvents = () => new Promise(resolve => setTimeout(resolve, 0));
  const advance = async (ms: number) => {
    await settleEvents();
    now += ms;
    for (const t of timers.filter(x => !x.cleared && x.due <= now)) { t.cleared = true; t.fn(); }
    await settleEvents();
  };
  const q = new ChangeQueue<unknown>({ handler: async (change: PushChange) => a.runtime.push(change), timers: clock });
  a.io.setText('notes/a.md', 'one');
  q.notify({ kind: 'modify', path: 'notes/a.md' });
  await q.flush(); await advance(1500); await q.flush();
  await script(a.io as never, q, advance);
  await q.flush();
  await b.runtime.pull();
  const records = (await allFileRecords(fake, slatio)).map(record => record.p).sort();
  return { a, b, records, q };
}

it('keeps the rename and the new note at the old name, one record each, on the server and device B', async () => {
  const r = await run('src', async (io, q, advance) => {
    io.remove('notes/a.md'); io.setText('notes/b.md', 'one');
    q.notify({ kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' });
    await advance(300);
    io.setText('notes/a.md', 'fresh new note');
    q.notify({ kind: 'create', path: 'notes/a.md' });
    await advance(3000); await q.flush();
  });
  expect(r.records).toEqual(['notes/a.md', 'notes/b.md']);
  expect(r.b.io.text('notes/b.md')).toBe('one');
  expect(r.b.io.text('notes/a.md')).toBe('fresh new note');
  expect(r.b.io.list().sort()).toEqual(['notes/a.md', 'notes/b.md']);
});

it('a->b then b->c leaves one note at c and no ghost at a on the server', async () => {
  const r = await run('chain', async (io, q, advance) => {
    io.remove('notes/a.md'); io.setText('notes/b.md', 'one');
    q.notify({ kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' });
    await advance(500);
    io.remove('notes/b.md'); io.setText('notes/c.md', 'one');
    q.notify({ kind: 'rename', from: 'notes/b.md', to: 'notes/c.md' });
    await advance(3000); await q.flush();
  });
  expect(r.records).toEqual(['notes/c.md']);
  expect(r.b.io.list()).toEqual(['notes/c.md']);
});

it('a->b->a with an edit in between leaves the edited note at a and one record', async () => {
  const r = await run('back', async (io, q, advance) => {
    io.remove('notes/a.md'); io.setText('notes/b.md', 'one');
    q.notify({ kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' });
    await advance(300);
    io.setText('notes/b.md', 'one edited');
    q.notify({ kind: 'modify', path: 'notes/b.md' });
    await advance(300);
    io.remove('notes/b.md'); io.setText('notes/a.md', 'one edited');
    q.notify({ kind: 'rename', from: 'notes/b.md', to: 'notes/a.md' });
    await advance(3000); await q.flush();
  });
  expect(r.records).toEqual(['notes/a.md']);
  expect(r.b.io.text('notes/a.md')).toBe('one edited');
});
