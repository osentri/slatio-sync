import { describe, expect, it } from 'vitest';
import { CouchClient } from '../src/couch.js';
import { world, type Device } from '../test-support/devices.js';

type State = { files: Record<string, { path: string }> };
const state = async (d: Device) => JSON.parse(await d.files.read('sync-state.json') ?? '{"files":{}}') as State;
const tracked = async (d: Device) => Object.values((await state(d)).files).map(file => file.path).sort();
const records = async (d: Device) => (JSON.parse(await d.files.read('records.json') ?? '[]') as Array<{ path: string; d?: boolean }>).filter(r => !r.d).map(r => r.path).sort();
let n = 0;
async function setup(...paths: string[]) {
  const w = await world(`purge-${++n}`, { instant: true });
  for (const path of paths) await w.slatio.agentWrite(path, `text of ${path}`);
  await w.slatio.checkpoint();
  expect((await w.a.runtime.pull()).status).toBe('ok');
  w.a.changed.splice(0);
  return w;
}

describe('purge guard', () => {
  it('trashes an unchanged note whose record was purged, persists that, and frees the name', async () => {
    const { a, slatio } = await setup('n.md');
    await slatio.purge('n.md');
    const result = await a.runtime.pull();
    expect(result).toMatchObject({ status: 'ok', trashed: 1 });
    expect(a.io.text('n.md')).toBeUndefined();
    expect(a.io.trashList.map(f => f.path)).toEqual(['n.md']);
    expect(await tracked(a)).toEqual([]);
    expect(await records(a)).toEqual([]);
    a.io.setText('n.md', 'a new note');
    expect((await a.runtime.push({ kind: 'upsert', path: 'n.md' })).status).toBe('pushed');
  });

  it('keeps an edited note and sends it as a new note', async () => {
    const { a, slatio } = await setup('n.md');
    const old = Object.keys((await state(a)).files)[0]!;
    a.io.setText('n.md', 'edited here');
    await slatio.purge('n.md');
    const result = await a.runtime.pull();
    expect(result).toMatchObject({ status: 'ok', trashed: 0, restored: ['n.md'] });
    expect(a.changed).toContain('n.md');
    const sent = await a.runtime.push({ kind: 'upsert', path: 'n.md' });
    expect(sent.status).toBe('pushed');
    expect(sent.fid).not.toBe(old);
    await slatio.checkpoint();
    expect(await slatio.currentText('n.md')).toBe('edited here');
  });

  it('leaves an own new note that no checkpoint lists yet', async () => {
    const { a, slatio } = await setup();
    await slatio.setCutOff(5);
    await slatio.checkpoint();
    a.io.setText('mine.md', 'mine');
    expect((await a.runtime.push({ kind: 'upsert', path: 'mine.md' })).status).toBe('pushed');
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', trashed: 0 });
    expect(a.io.text('mine.md')).toBe('mine');
    expect(await tracked(a)).toEqual(['mine.md']);
  });

  it('removes a purged record that has no sync entry, so the name is free', async () => {
    const { a, slatio } = await setup('n.md');
    await a.files.write('sync-state.json', JSON.stringify({ ...await state(a), files: {} }));
    a.io.remove('n.md');
    await slatio.purge('n.md');
    expect((await a.runtime.pull()).status).toBe('ok');
    expect(await records(a)).toEqual([]);
    a.io.setText('n.md', 'a new note');
    expect((await a.runtime.push({ kind: 'upsert', path: 'n.md' })).status).toBe('pushed');
  });

  it('keeps a renamed copy and sends it as a new note', async () => {
    const { a, slatio } = await setup('n.md');
    await a.io.rename('n.md', 'm.md');
    await slatio.purge('n.md');
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', trashed: 0 });
    expect(await tracked(a)).toEqual([]);
    expect((await a.runtime.push({ kind: 'rename', from: 'n.md', to: 'm.md' })).status).toBe('pushed');
    expect(a.io.text('m.md')).toBe('text of n.md');
  });

  it('keeps the entry and record of an iCloud placeholder', async () => {
    const { a, slatio } = await setup('n.md');
    a.io.remove('n.md');
    a.io.setText('.n.md.icloud', '');
    await slatio.purge('n.md');
    expect((await a.runtime.pull()).status).toBe('ok');
    expect(await tracked(a)).toEqual(['n.md']);
    expect(await records(a)).toEqual(['n.md']);
  });

  it('leaves a record that is unlisted but still stored, and everything on a fetch error', async () => {
    const { a, slatio, fake } = await setup('n.md');
    const id = `f:${Object.keys((await state(a)).files)[0]!}`;
    await slatio.setCutOff(5);
    fake.withhold(id);
    await slatio.checkpoint();
    fake.reveal(id);
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', trashed: 0 });
    expect(await tracked(a)).toEqual(['n.md']);
    fake.purge(id);
    fake.faults.failNext(3, '500', req => (req.body ?? '').includes('"f:'));
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', trashed: 0 });
    expect(a.io.text('n.md')).toBe('text of n.md');
    expect(await records(a)).toEqual(['n.md']);
  });

  it('does not report a deleted stub or an error row as missing', async () => {
    const rows = [{ key: 'f:stub', id: 'f:stub', value: { rev: '2-a', deleted: true }, doc: null }, { key: 'f:gone', error: 'not_found' }, { key: 'f:live', id: 'f:live', value: { rev: '1-a' } }];
    const client = new CouchClient({ baseUrl: 'https://couch.test', db: 'x', username: 'u', password: 'p', transport: { request: async () => ({ status: 200, json: { rows }, text: '' }) } });
    expect([...await client.missingIds(['f:stub', 'f:gone', 'f:live'])]).toEqual(['f:gone']);
  });

  it('counts purged notes in the brake; nothing changes until approved, and other sends go on', async () => {
    const paths = Array.from({ length: 30 }, (_, i) => `n${i}.md`);
    const { a, slatio } = await setup(...paths);
    await slatio.purge(...paths);
    const held = await a.runtime.pull();
    expect(held.status).toBe('brake');
    expect(held.brakeItems).toHaveLength(30);
    expect(held.brakeItems!.every(item => item.action === 'delete')).toBe(true);
    expect(a.io.trashList).toHaveLength(0);
    expect(await tracked(a)).toHaveLength(30);
    expect(await records(a)).toHaveLength(30);
    a.io.setText('n0.md', 'edited while held');
    expect(await a.runtime.push({ kind: 'upsert', path: 'n0.md' })).toMatchObject({ status: 'conflict', reason: 'record-409' });
    a.io.setText('other.md', 'other');
    expect((await a.runtime.push({ kind: 'upsert', path: 'other.md' })).status).toBe('pushed');
    const applied = await a.runtime.pull(new Set(held.brakeItems!.map(item => item.key)));
    expect(applied).toMatchObject({ status: 'ok', trashed: 29, restored: ['n0.md'] });
    expect(a.io.text('n0.md')).toBe('edited while held');
    expect((await a.runtime.push({ kind: 'upsert', path: 'n0.md' })).status).toBe('pushed');
  }, 60_000);

  it('writes a remote new note at a purged note\'s name to that name', async () => {
    const { a, slatio } = await setup('n.md');
    await slatio.purge('n.md');
    await slatio.agentWrite('n.md', 'second life');
    await slatio.checkpoint();
    const result = await a.runtime.pull();
    expect(result).toMatchObject({ status: 'ok', trashed: 1, conflicts: [] });
    expect(a.io.text('n.md')).toBe('second life');
    expect(a.io.list()).toEqual(['n.md']);
  });

  it('a queued delete of a purged note does nothing', async () => {
    const { a, slatio } = await setup('n.md');
    a.io.remove('n.md');
    await slatio.purge('n.md');
    expect((await a.runtime.pull()).status).toBe('ok');
    expect((await a.runtime.push({ kind: 'delete', path: 'n.md' })).status).toBe('unchanged');
  });

  it('makes no extra request while the cut-off is 0', async () => {
    const { a, slatio, fake } = await setup('n.md');
    a.io.setText('mine.md', 'mine');
    await a.runtime.push({ kind: 'upsert', path: 'mine.md' });
    await slatio.checkpoint();
    await a.runtime.pull();
    a.io.setText('later.md', 'not listed yet');
    await a.runtime.push({ kind: 'upsert', path: 'later.md' });
    const from = fake.calls.length;
    await a.runtime.pull();
    expect(fake.calls.slice(from).filter(c => c.path.endsWith('_all_docs'))).toEqual([]);
  });
});
