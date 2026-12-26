import { describe, expect, it } from 'vitest';
import { allFileRecords, queue, settle, world } from '../test-support/devices.js';

// Audit F-02: a remote rename onto a name where this device had a new, unsent note was held as target-occupied on
// every pull, and the local note's push got path-held every time: neither note ever moved.
describe('a remote rename onto the name of an unsent local note', () => {
  it('keeps both notes on both devices, the local one under a conflict copy name', async () => {
    const { slatio, a, b } = await world('f2', { instant: true });
    a.io.setText('x.md', 'x\n'); queue(a, { kind: 'upsert', path: 'x.md' });
    await settle([a, b], slatio);
    b.io.setText('y.md', 'my own y\n');
    await a.io.rename('x.md', 'y.md');
    expect((await a.runtime.push({ kind: 'rename', from: 'x.md', to: 'y.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    // B's create was queued before the pull; its push pulls first because y.md has no sync entry yet.
    const pushed = await b.runtime.push({ kind: 'upsert', path: 'y.md' });
    expect(pushed.status).toBe('unchanged');
    expect(b.changed).toHaveLength(1);
    const copy = b.changed[0]!;
    expect(copy).toMatch(/^y \(conflict, A .*\)\.md$/);
    await settle([a, b], slatio);
    expect((await allFileRecords(slatio.fake, slatio)).map(record => record.p).sort()).toEqual([copy, 'y.md']);
    for (const device of [a, b]) {
      expect(device.io.list()).toEqual([copy, 'y.md']);
      expect(device.io.text('y.md')).toBe('x\n');
      expect(device.io.text(copy)).toBe('my own y\n');
    }
  });
});
