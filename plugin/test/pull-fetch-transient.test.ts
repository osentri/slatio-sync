import { describe, expect, it } from 'vitest';
import { world } from '../test-support/devices.js';

// Audit F-07: a transient error fetching one file aborted the whole pull, so on a slow link a large note
// that never downloads in time blocked every record after it in the feed.
describe('a transient error fetching one file during a pull', () => {
  async function bigAndSmall(prefix: string) {
    const { slatio, fake, a, b } = await world(prefix, { instant: true });
    const big = Array.from({ length: 30000 }, (_, i) => `row ${i} ${(i * 7919) % 104729} ${'y'.repeat(40)}`).join('\n');
    a.io.setText('a-big.md', big);
    expect((await a.runtime.push({ kind: 'upsert', path: 'a-big.md' })).status).toBe('pushed');
    for (const path of ['m1.md', 'm2.md', 'm3.md']) {
      a.io.setText(path, path);
      expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    }
    await slatio.checkpoint();
    return { fake, b, big };
  }
  const chunkBatch = (request: { url: string; body?: string }) => request.url.includes('_all_docs') && (request.body ?? '').includes('"c:');

  it('holds that file and applies the records after it', async () => {
    const { fake, b, big } = await bigAndSmall('f7-hold');
    const fetches: number[] = [];
    fake.failNext(1, 'network', request => chunkBatch(request) && (request.body ?? '').split('"c:').length - 1 > 10);
    const transport = fake.request.bind(fake);
    fake.request = async request => {
      if (chunkBatch(request)) fetches.push((request.body ?? '').split('"c:').length - 1);
      return transport(request);
    };
    const pulled = await b.runtime.pull();
    expect(pulled.status).toBe('retry');
    expect(Object.values(pulled.heldReasons ?? {})).toEqual(['fetch-transient']);
    expect(b.io.list()).toEqual(['m1.md', 'm2.md', 'm3.md']);
    // Chunk reads go in batches of at most 16.
    expect(Math.max(...fetches)).toBe(16);
    expect((await b.runtime.pull()).status).toBe('ok');
    expect(b.io.text('a-big.md')).toBe(big);
  });

  it('stops the pass as transient after three failures in a row', async () => {
    const { fake, b } = await bigAndSmall('f7-stop');
    fake.failNext(10, 'network', chunkBatch);
    expect((await b.runtime.pull()).status).toBe('transient');
    expect(b.io.list()).toEqual([]);
  });
});
