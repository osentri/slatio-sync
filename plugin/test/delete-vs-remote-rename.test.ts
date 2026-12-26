import { describe, expect, it } from 'vitest';
import { allFileRecords, queue, settle, world } from '../test-support/devices.js';

describe('a local delete of a note another device renamed', () => {
  // Audit F-12: the unchanged-content restore safeguard moved the entry to the new name but queued the delete
  // under the old name, which no entry named, so the tombstone waited for the next startup scan.
  it('sends the tombstone in the same settle, under the renamed path', async () => {
    const { slatio, a, b } = await world('f12', { instant: true });
    a.io.setText('a.md', 'same\n'); queue(a, { kind: 'upsert', path: 'a.md' });
    await settle([a, b], slatio);
    await a.io.rename('a.md', 'c.md');
    expect((await a.runtime.push({ kind: 'rename', from: 'a.md', to: 'c.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    b.io.remove('a.md');
    const pulled = await b.runtime.pull();
    expect(pulled.pendingDeletes).toEqual(['c.md']);
    // B's own queued delete names the old path: no entry has it any more.
    expect((await b.runtime.push({ kind: 'delete', path: 'a.md' })).status).toBe('unchanged');
    expect((await b.runtime.push({ kind: 'delete', path: 'c.md' })).status).toBe('pushed');
    await settle([a, b], slatio);
    expect((await allFileRecords(slatio.fake, slatio)).map(record => record.p)).toEqual([]);
    expect(a.io.list()).toEqual([]);
    expect(b.io.list()).toEqual([]);
  });
});
