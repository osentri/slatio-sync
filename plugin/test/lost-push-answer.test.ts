import { describe, expect, it } from 'vitest';
import { makeDevice, queue, settle, world } from '../test-support/devices.js';

describe('a pull after a push whose answer was lost', () => {
  // Audit F-05: the merge branch never compared the local bytes with the remote ones, so a binary
  // (or a text with no base) got a conflict copy holding the same bytes as the note itself.
  it('adopts the record without a conflict copy when the local bytes equal the remote bytes', async () => {
    const { slatio, a, b } = await world('f5', { instant: true });
    const image = (fill: number) => { const bytes = new Uint8Array(3000).fill(fill); bytes[0] = 0x89; bytes[1] = 0xff; return bytes; };
    await a.io.write('pic.png', image(1), 1); queue(a, { kind: 'upsert', path: 'pic.png' });
    await settle([a, b], slatio);
    const stateBefore = (await a.files.read('sync-state.json'))!;
    const recordsBefore = (await a.files.read('records.json'))!;
    await a.io.write('pic.png', image(2), 2);
    expect((await a.runtime.push({ kind: 'upsert', path: 'pic.png' })).status).toBe('pushed');
    // A kill after the PUT and before the state save leaves the device stores as they were before the push.
    await a.files.write('sync-state.json', stateBefore);
    await a.files.write('records.json', recordsBefore);
    const restarted = await makeDevice('A', slatio.fake, slatio, undefined, undefined, { files: a.files, io: a.io });
    await slatio.checkpoint();
    const pulled = await restarted.runtime.pull();
    expect(pulled.status).toBe('ok');
    expect(pulled.conflicts).toEqual([]);
    expect(a.io.list()).toEqual(['pic.png']);
    expect([...await a.io.read('pic.png')]).toEqual([...image(2)]);
    const state = JSON.parse((await a.files.read('sync-state.json'))!) as { files: Record<string, { rev: string; g: number }> };
    const [fid, entry] = Object.entries(state.files)[0]!;
    expect(entry.g).toBe(2);
    expect(entry.rev).toBe(slatio.fake.snapshot()[`f:${fid}`]!._rev);
  });
});
