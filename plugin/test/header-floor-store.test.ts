import { describe, expect, it } from 'vitest';
import { b64u } from '../../packages/sync-format/src/index.js';
import { memoryFileStore, seenStore } from '../src/file-store.js';

const digest = (n: number) => b64u(new Uint8Array(32).fill(n));

describe('seen store: digest-less header floor (written red first)', () => {
  it('a digest-less header round-trips through seen.json', async () => {
    const files = memoryFileStore();
    const store = seenStore(files);
    await store.save({ header: { gen: 7 } } as Parameters<typeof store.save>[0]);
    expect(await store.load()).toStrictEqual({ header: { gen: 7 } });
  });

  it('a digest-less header never overwrites a stored digest at the same generation', async () => {
    const files = memoryFileStore();
    const store = seenStore(files);
    await store.save({ header: { gen: 7, digest: digest(7) } });
    await store.save({ header: { gen: 7 } } as Parameters<typeof store.save>[0]);
    expect(await store.load()).toStrictEqual({ header: { gen: 7, digest: digest(7) } });
  });

  it('a higher digest-less header replaces a lower one', async () => {
    const files = memoryFileStore();
    const store = seenStore(files);
    await store.save({ header: { gen: 6, digest: digest(6) } });
    await store.save({ header: { gen: 7 } } as Parameters<typeof store.save>[0]);
    expect(await store.load()).toStrictEqual({ header: { gen: 7 } });
  });

  it('a header with a bad or null digest is still refused', async () => {
    for (const bad of ['not-a-digest', null]) {
      const files = memoryFileStore();
      await files.write('seen.json', JSON.stringify({ header: { gen: 7, digest: bad } }));
      await expect(seenStore(files).load()).rejects.toThrow();
    }
  });

  it('a digest-less checkpoint entry is refused', async () => {
    const files = memoryFileStore();
    await files.write('seen.json', JSON.stringify({ checkpoint: { gen: 5, v: 1 } }));
    await expect(seenStore(files).load()).rejects.toThrow();
  });
});
