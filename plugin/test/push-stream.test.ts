import { describe, expect, it } from 'vitest';
import { sealFileChunks } from '../../packages/sync-format/src/chunks.js';
import { deriveKeySet } from '../../packages/sync-format/src/index.js';
import { world } from '../test-support/devices.js';
import { seededBytes } from '../test-support/seeded.js';

const keys = await deriveKeySet(new Uint8Array(32).fill(5), new Uint8Array(16).fill(6), 'v1');

describe('chunks go up as they are sealed (P4b)', () => {
  it('hands each sealed chunk to the callback and keeps none, so the peak is one chunk', async () => {
    const bytes = seededBytes(3, 2 * 1024 * 1024);
    const all = await sealFileChunks(keys, bytes);
    expect(all.chunks.length).toBeGreaterThan(5);
    const seen: string[] = [];
    let held = 0;
    let maxHeld = 0;
    const streamed = await sealFileChunks(keys, bytes, { onChunk: async chunk => { held++; maxHeld = Math.max(maxHeld, held); seen.push(chunk.cid); held--; } });
    expect(streamed.chunks).toEqual([]);
    expect(streamed.ch).toEqual(all.ch);
    expect(seen).toEqual(all.chunks.map(chunk => chunk.cid));
    expect(maxHeld).toBe(1);
  });

  it('stops sealing when the callback returns false', async () => {
    const bytes = seededBytes(3, 2 * 1024 * 1024);
    let calls = 0;
    await sealFileChunks(keys, bytes, { onChunk: async () => { calls++; return false; } });
    expect(calls).toBe(1);
  });

  it('a push puts every chunk before the record and a second device pulls the same bytes', async () => {
    const { fake, slatio, a, b } = await world('push-stream', { instant: true });
    const bytes = seededBytes(9, 2 * 1024 * 1024);
    await a.io.write('assets/big.bin', bytes, 1_000);
    const before = fake.calls.length;
    const result = await a.runtime.push({ kind: 'upsert', path: 'assets/big.bin' });
    expect(result.status).toBe('pushed');
    const puts = fake.calls.slice(before).filter(call => call.method === 'PUT').map(call => decodeURIComponent(call.path));
    const chunkPuts = puts.filter(path => path.includes('/c:'));
    expect(chunkPuts.length).toBeGreaterThan(5);
    expect(puts.at(-1)).toMatch(/\/f:/);
    expect(result).toMatchObject({ records: chunkPuts.length + 1 });
    await slatio.checkpoint();
    expect(await b.runtime.pull()).toMatchObject({ status: 'ok', written: 1 });
    const got = await b.io.read('assets/big.bin');
    expect(got.length === bytes.length && got.every((v, i) => v === bytes[i])).toBe(true);
  });
});
