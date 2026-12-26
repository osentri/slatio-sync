import { describe, expect, it } from 'vitest';
import { resetTrustMemory } from '../src/device-session.js';
import { deviceStoreOpens, indexedDbFileStore, memoryFileStore, type FileStore } from '../src/file-store.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';

const FID = 'a'.repeat(26);
const OVID = 'o'.repeat(26);

const stores: Array<[string, () => FileStore]> = [
  ['memoryFileStore', () => memoryFileStore()],
  ['indexedDbFileStore', () => indexedDbFileStore('app', OVID, new FakeIndexedDb().asFactory())],
];

describe.each(stores)('Reset trust memory (recovery action) on %s', (_name, make) => {
  it('deletes only seen.json from the device store', async () => {
    const files = make();
    await files.write('seen.json', '{"checkpoint":{"gen":99,"digest":"x","v":2}}');
    await files.write('records.json', '[]');
    await files.write('sync-state.json', '{"seq":"5","files":{}}');
    await files.write('pending.json', '["notes/a.md"]');
    await files.write(`bases/${FID}.txt`, 'base');
    await resetTrustMemory(files);
    expect(await files.read('seen.json')).toBeNull();
    expect(await files.read('records.json')).toBe('[]');
    expect(await files.read('sync-state.json')).toBe('{"seq":"5","files":{}}');
    expect(await files.read('pending.json')).toBe('["notes/a.md"]');
    expect(await files.read(`bases/${FID}.txt`)).toBe('base');
  });

  it('is a no-op when there is no trust memory to reset', async () => {
    const files = make();
    await resetTrustMemory(files);
    expect(await files.read('seen.json')).toBeNull();
  });
});

describe('device storage unavailable', () => {
  it('reports not ready, and a failed state write leaves the device store exactly as it was', async () => {
    const idb = new FakeIndexedDb();
    expect(await deviceStoreOpens(idb.asFactory())).toBe(true);
    await indexedDbFileStore('app', OVID, idb.asFactory()).write('seen.json', 'committed');
    const before = structuredClone(idb.data);
    // A later session whose open fails, over the same stored data.
    const broken = new FakeIndexedDb();
    broken.data = idb.data;
    broken.failOpen = new Error('IndexedDB unavailable');
    expect(await deviceStoreOpens(broken.asFactory())).toBe(false);
    await expect(indexedDbFileStore('app', OVID, broken.asFactory()).write('seen.json', 'new')).rejects.toThrow('IndexedDB unavailable');
    expect(idb.data).toEqual(before);
    expect(await indexedDbFileStore('app', OVID, idb.asFactory()).read('seen.json')).toBe('committed');
  });

  it('reports ready when the database opens', async () => {
    expect(await deviceStoreOpens(new FakeIndexedDb().asFactory())).toBe(true);
  });
});
