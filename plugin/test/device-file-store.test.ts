import { describe, expect, it, vi } from 'vitest';
import { b64u } from '../../packages/sync-format/src/index.js';
import { indexedDbFileStore, memoryFileStore, openDeviceDb, seenStore, type FileStore } from '../src/file-store.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';

const OVID = 'o'.repeat(26);
const FID = 'a'.repeat(26);
const digest = (n: number) => b64u(new Uint8Array(32).fill(n));
const checkpoint = (gen: number) => ({ checkpoint: { gen, digest: digest(gen), v: 2 as const } });

// The same contract runs on the in-memory store and on the IndexedDB store (through the fake).
const stores: Array<[string, () => FileStore]> = [
  ['memoryFileStore', () => memoryFileStore()],
  ['indexedDbFileStore', () => indexedDbFileStore('app', OVID, new FakeIndexedDb().asFactory())],
];

describe.each(stores)('%s contract', (_name, make) => {
  it('reads null for a missing file and the text after a write', async () => {
    const files = make();
    expect(await files.read('seen.json')).toBeNull();
    await files.write('seen.json', '{"gen":1}');
    expect(await files.read('seen.json')).toBe('{"gen":1}');
  });

  it('keeps the second write', async () => {
    const files = make();
    await files.write('seen.json', '{"gen":1}');
    await files.write('seen.json', '{"gen":2}');
    expect(await files.read('seen.json')).toBe('{"gen":2}');
  });

  it('removes a file and tolerates removing a missing one', async () => {
    const files = make();
    await files.write('records.json', '[]');
    await files.remove('records.json');
    await files.remove('records.json');
    expect(await files.read('records.json')).toBeNull();
  });

  it('keeps each name separate', async () => {
    const files = make();
    await files.write('seen.json', 'a');
    await files.write('pending.json', 'b');
    await files.write(`bases/${FID}.txt`, 'c');
    expect([await files.read('seen.json'), await files.read('pending.json'), await files.read(`bases/${FID}.txt`)]).toEqual(['a', 'b', 'c']);
  });

  it('rejects names outside the state set', async () => {
    const files = make();
    for (const name of ['data.json', 'logs/slatio-sync.log', `bases/${FID.toUpperCase()}.txt`, `bases/${FID}.md`, '../seen.json', 'bases/../seen.json']) {
      await expect(files.write(name, 'x')).rejects.toThrow('invalid plugin data file');
      await expect(files.read(name)).rejects.toThrow('invalid plugin data file');
    }
  });

  it('round-trips a 5 MB base file', async () => {
    const files = make();
    const big = 'x'.repeat(5 * 1024 * 1024);
    await files.write(`bases/${FID}.txt`, big);
    expect(await files.read(`bases/${FID}.txt`)).toBe(big);
  });

  it('serializes concurrent writes to one name: the last one started wins, none is lost', async () => {
    const files = make();
    await Promise.all([files.write('seen.json', '1'), files.write('seen.json', '2'), files.write('seen.json', '3')]);
    expect(await files.read('seen.json')).toBe('3');
  });

  it('serializes read-modify-writes: no increment is lost', async () => {
    const files = make();
    await Promise.all(Array.from({ length: 10 }, () => files.update('seen.json', text => String(Number(text ?? 0) + 1))));
    expect(await files.read('seen.json')).toBe('10');
  });

  it('keeps the old value when the change function throws', async () => {
    const files = make();
    await files.write('seen.json', 'old');
    await expect(files.update('seen.json', () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await files.read('seen.json')).toBe('old');
  });
});

describe('indexedDbFileStore', () => {
  it('a failed write leaves the previous value', async () => {
    const idb = new FakeIndexedDb();
    const files = indexedDbFileStore('app', OVID, idb.asFactory());
    await files.write('seen.json', '{"gen":1}');
    idb.failWrite = new Error('QuotaExceededError');
    await expect(files.write('seen.json', '{"gen":2}')).rejects.toThrow('QuotaExceededError');
    expect(await files.read('seen.json')).toBe('{"gen":1}');
  });

  it('a version change closes the connection; the next use reconnects and keeps the data', async () => {
    const idb = new FakeIndexedDb();
    const files = indexedDbFileStore('app', OVID, idb.asFactory());
    await files.write('seen.json', 'kept');
    idb.versionChange();
    expect(await files.read('seen.json')).toBe('kept');
    expect(idb.opens).toBe(2);
  });

  it('a failed open stays failed for the session: no retry without a close', async () => {
    const idb = new FakeIndexedDb();
    idb.failOpen = new Error('no IndexedDB');
    const files = indexedDbFileStore('app', OVID, idb.asFactory());
    await expect(files.write('seen.json', 'x')).rejects.toThrow('no IndexedDB');
    idb.failOpen = null;
    await expect(files.write('seen.json', 'x')).rejects.toThrow('no IndexedDB');
    expect(idb.opens).toBe(0);
  });

  it('a failed update leaves the previous value', async () => {
    const idb = new FakeIndexedDb();
    const files = indexedDbFileStore('app', OVID, idb.asFactory());
    await files.write('seen.json', 'old');
    idb.failWrite = new Error('QuotaExceededError');
    await expect(files.update('seen.json', () => 'new')).rejects.toThrow('QuotaExceededError');
    expect(await files.read('seen.json')).toBe('old');
  });

  it('keys by vault id: another ovid never sees the value', async () => {
    const idb = new FakeIndexedDb();
    await indexedDbFileStore('app', OVID, idb.asFactory()).write('seen.json', 'mine');
    expect(await indexedDbFileStore('app', 'p'.repeat(26), idb.asFactory()).read('seen.json')).toBeNull();
  });

  it('fails closed without a vault id', async () => {
    const files = indexedDbFileStore('app', '', new FakeIndexedDb().asFactory());
    await expect(files.write('seen.json', 'x')).rejects.toThrow('no vault id');
  });

  // Two JS contexts on one origin: each has its own lock table, so only the transaction keeps an update from being lost.
  it('two JS contexts on one origin lose no update', async () => {
    const idb = new FakeIndexedDb();
    vi.resetModules();
    const contextA = await import('../src/file-store.js');
    vi.resetModules();
    const contextB = await import('../src/file-store.js');
    const a = contextA.indexedDbFileStore('app', OVID, idb.asFactory());
    const b = contextB.indexedDbFileStore('app', OVID, idb.asFactory());
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).update('seen.json', text => String(Number(text ?? 0) + 1))));
    expect(await a.read('seen.json')).toBe('20');
  });

  it('two stores on the same vault share one lock: concurrent floor saves never lower the floor', async () => {
    const idb = new FakeIndexedDb();
    const replicaA = seenStore(indexedDbFileStore('app', OVID, idb.asFactory()));
    const replicaB = seenStore(indexedDbFileStore('app', OVID, idb.asFactory()));
    await Promise.all([replicaA.save(checkpoint(9)), replicaB.save(checkpoint(3)), replicaA.save(checkpoint(4)), replicaB.save(checkpoint(12))]);
    expect((await seenStore(indexedDbFileStore('app', OVID, idb.asFactory())).load()).checkpoint?.gen).toBe(12);
    await replicaA.save(checkpoint(5));
    expect((await replicaB.load()).checkpoint?.gen).toBe(12);
  });
});

describe('seen floor after a reset (written red first)', () => {
  it('a header loaded before a reset is not written back after it', async () => {
    const files = memoryFileStore();
    const store = seenStore(files);
    await store.save({ header: { gen: 1, digest: digest(1) } });
    const loaded = await store.load();
    await files.remove('seen.json'); // reset lands during the check
    await store.save({ header: { gen: 2, digest: digest(2) } }, loaded);
    expect(await store.load()).toEqual({});
  });

  it('a save with no prior load still writes the header', async () => {
    const store = seenStore(memoryFileStore());
    await store.save({ header: { gen: 2, digest: digest(2) } }, {});
    expect(await store.load()).toEqual({ header: { gen: 2, digest: digest(2) } });
  });
});

describe('device database open after a blocked open (written red first)', () => {
  it('a late open success after blocked is closed, not kept open', async () => {
    const db = { close: vi.fn(), objectStoreNames: { contains: () => true }, createObjectStore: vi.fn() };
    let request: { result: unknown; onsuccess?: () => void; onblocked?: () => void } = { result: db };
    const factory = { open: () => { request = { result: db }; return request; } } as unknown as Pick<IDBFactory, 'open'>;
    const opened = openDeviceDb(factory);
    request.onblocked?.();
    await expect(opened).rejects.toThrow('blocked');
    request.onsuccess?.();
    expect(db.close).toHaveBeenCalledTimes(1);
  });
});
