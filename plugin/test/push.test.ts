import { describe, expect, it } from 'vitest';
import { checkCoverage, entryDigest } from '../../packages/sync-format/src/checkpoint.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { b32, deriveKeySet, newVaultId, newVaultKey } from '../../packages/sync-format/src/index.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { openFileRecord, sealFileRecord } from '../../packages/sync-format/src/records.js';
import { sealChunk } from '../../packages/sync-format/src/chunks.js';
import type { HeaderBody } from '../../packages/sync-format/src/signed.js';
import { CouchError } from '../src/couch.js';
import { RecordStore, acceptRecord } from '../src/records-state.js';
import { PushEngine } from '../src/push.js';
import { DEFAULT_SYNC_STATE, type SyncState } from '../src/sync-state.js';
import { chooseDeviceId } from '../src/settings.js';

const vid = newVaultId();
const oldKeys = await deriveKeySet(newVaultKey(), vid, 'v1');
const activeKeys = await deriveKeySet(newVaultKey(), vid, 'v2');
const deviceId = b32(Uint8Array.from([9, ...Array(15).fill(0)]));
const header = (kid = 'v2'): HeaderBody => ({ vid: b32(vid), gen: 2, at: 1, keys: [{ kid, state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } });
const fid = b32(Uint8Array.from([1, ...Array(15).fill(0)]));

const fid2 = b32(Uint8Array.from([2, ...Array(15).fill(0)]));
function setup(options: { caseInsensitive?: boolean; deviceName?: () => string; state?: SyncState; files?: Record<string, Uint8Array>; bases?: Record<string, string>; trustFails?: boolean; putError?: (doc: Doc) => unknown; keys?: Record<string, KeySet>; differentChunk?: boolean; newFids?: string[]; removeFails?: boolean; reportedSize?: number | null; stat?: { mtime: number; ctime: number; size: number }; maxFileBytes?: number; fetchError?: unknown; conflictDoc?: (doc: Doc) => Doc | Promise<Doc> } = {}) {
  const state: SyncState = structuredClone(options.state ?? DEFAULT_SYNC_STATE);
  const saved: SyncState[] = [];
  const docs: Doc[] = [];
  const calls: string[] = [];
  const events: string[] = [];
  const remote = new Map<string, Doc>();
  const files = options.files ?? { 'notes/a.md': new TextEncoder().encode('hello') };
  const store = new RecordStore();
  const bases = new Map<string, string>();
  let rev = 0;
  let newFidCalls = 0;
  const engine = new PushEngine({
    deviceName: options.deviceName ?? (() => 'Desk'),
    client: {
      async getDoc<T extends { _id: string } = { _id: string }>(id: string): Promise<T | null> { if (options.fetchError) throw options.fetchError; return (await remote.get(id) as T | undefined) ?? null; },
      async putDoc(doc) {
        calls.push(doc._id);
        events.push('putDoc:start');
        const error = options.putError?.(doc as Doc);
        if (error) {
          if (doc.t === 'c') remote.set(doc._id, await options.conflictDoc?.(doc as Doc) ?? (options.differentChunk ? { ...doc, ct: 'different-ciphertext' } as Doc : doc as Doc));
          throw error;
        }
        docs.push(doc as Doc);
        remote.set(doc._id, doc as Doc);
        events.push('putDoc:success');
        return { rev: `rev-${++rev}` };
      },
    },
    trust: { assertMayChange() { if (options.trustFails) throw new Error('latched'); } },
    header: () => header(),
    keysFor: kid => options.keys?.[kid] ?? ({ v1: oldKeys, v2: activeKeys }[kid] ?? (() => { throw new Error('unknown kid'); })()),
    stateStore: { async load() { return state; }, async save(next) { Object.assign(state, structuredClone(next)); saved.push(structuredClone(next)); } },
    recordStore: store,
    baseStore: {
      async get(id) { return bases.get(id) ?? null; },
      async set(id, text) { events.push('baseStore:set'); bases.set(id, text); return true; },
      async remove(id) { events.push('baseStore:remove'); if (options.removeFails) throw new Error('remove failed'); bases.delete(id); },
    },
    maxFileBytes: options.maxFileBytes ?? 200 * 1024 * 1024,
    io: { async size() { return options.reportedSize ?? null; }, async stat(path) { return files[path] ? { ...(options.stat ?? { mtime: 4321, ctime: 1000, size: 0 }), size: files[path]!.length } : null; }, async fileCount() { return Object.keys(files).length; }, async listFiles() { return Object.keys(files); }, async exists(path) { return options.caseInsensitive ? Object.keys(files).some(key => key.toLowerCase() === path.toLowerCase()) : path in files; }, async read(path) { const file = files[path] ?? (options.caseInsensitive ? Object.entries(files).find(([key]) => key.toLowerCase() === path.toLowerCase())?.[1] : undefined); if (!file) throw new Error('missing file'); return file.slice(); }, async rename(from: string, to: string) { files[to] = files[from]!; delete files[from]; }, async write() {}, async trash() {}, async trashLocal() { throw new Error('unused'); } },
    now: () => 1234,
    deviceId,
    newFid: () => { newFidCalls++; return options.newFids?.shift() ?? fid; },
  });
  for (const [id, text] of Object.entries(options.bases ?? {})) bases.set(id, text);
  return { engine, state, saved, docs, calls, events, store, bases, remote, get newFidCalls() { return newFidCalls; } };
}

describe('PushEngine', () => {
  it('uploads new file chunks before a generation 1 record without _rev', async () => {
    const f = setup();
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.calls).toEqual(['c:' + (f.docs[0]!._id as string).slice(2), `f:${fid}`]);
    expect(f.docs.at(-1)).not.toHaveProperty('_rev');
    expect((await openFileRecord(f.docs.at(-1)!, kid => kid === 'v2' ? activeKeys : oldKeys)).record).toMatchObject({ g: 1, p: 'notes/a.md', k: 'text', d: false, dv: deviceId });
  });

  it('pushes a new note whose dv is the chosen device id, not the device name', async () => {
    // Paired device: deviceName 'Obsidian on macOS' is display only; dv must still be a device id.
    expect(chooseDeviceId({ settingsId: deviceId, storedId: '', random: fid2 })).toBe(deviceId);
    const f = setup();
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect((await openFileRecord(f.docs.at(-1)!, kid => kid === 'v2' ? activeKeys : oldKeys)).record).toMatchObject({ dv: deviceId });
  });

  it('skips a reported 201 MB file without reading or calling CouchDB', async () => {
    const f = setup({ reportedSize: 201 * 1024 * 1024 });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'skipped-large' });
    expect(f.calls).toEqual([]);
    expect(f.saved).toEqual([]);
  });

  it('syncs a file exactly at the configured limit', async () => {
    const limit = 8;
    const f = setup({ files: { 'notes/a.md': new Uint8Array(limit) }, reportedSize: limit, maxFileBytes: limit });
    expect((await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
  });

  it('stores the exact text sent as the merge base after a successful push', async () => {
    const f = setup({ files: { 'notes/a.md': new TextEncoder().encode('pushed text') } });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect(f.bases.get(fid)).toBe('pushed text');
  });

  it('stores a merge base only after the record put succeeds', async () => {
    const f = setup();
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect(f.events.at(-2)).toBe('putDoc:success');
    expect(f.events.at(-1)).toBe('baseStore:set');
  });

  it('updates an existing record with the next generation and prior revision', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: '' } } } });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.docs.at(-1)).toMatchObject({ _rev: 'old-rev' });
    expect((await openFileRecord(f.docs.at(-1)!, () => activeKeys)).record.g).toBe(5);
  });

  it('skips unchanged active-key content without remote calls', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const hash = await contentHash(activeKeys, new TextEncoder().encode('hello'));
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: hash } } } });
    f.store.set({ fid, record: { g: 1, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'unchanged', fid });
    expect(f.calls).toEqual([]);
  });

  it('pushes identical content when the accepted record still has the old path', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const hash = await contentHash(activeKeys, new TextEncoder().encode('hello'));
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/copy.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: hash } } },
      files: { 'notes/copy.md': new TextEncoder().encode('hello') } });
    f.store.set({ fid, record: { g: 4, p: 'notes/shared.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/copy.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.docs.at(-1)).toMatchObject({ _rev: 'old-rev' });
    expect((await openFileRecord(f.docs.at(-1)!, () => activeKeys)).record).toMatchObject({ g: 5, p: 'notes/copy.md' });
  });

  it('holds an old-path upsert when it is the same content as a pulled rename', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const bytes = new TextEncoder().encode('same renamed bytes');
    const hash = await contentHash(activeKeys, bytes);
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/old.md', rev: 'old-rev', g: 2, kid: 'v2', syncedHash: hash } } },
      files: { 'notes/old.md': bytes }, newFids: [fid2] });
    f.store.set({ fid, record: { g: 3, p: 'notes/new.md', d: false, h: hash } as never, kid: 'v2', ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) } as never);
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/old.md' })).toEqual({ status: 'conflict', fid, reason: 'rename-pending' });
    expect(f.calls).toEqual([]);
    expect(f.newFidCalls).toBe(0);
  });

  it('allocates a new fid at the old path when its content differs from the pulled rename', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const remoteBytes = new TextEncoder().encode('remote renamed bytes');
    const localBytes = new TextEncoder().encode('independent local file');
    const hash = await contentHash(activeKeys, remoteBytes);
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/old.md', rev: 'old-rev', g: 2, kid: 'v2', syncedHash: hash } } },
      files: { 'notes/old.md': localBytes }, newFids: [fid2] });
    f.store.set({ fid, record: { g: 3, p: 'notes/new.md', d: false, h: hash } as never, kid: 'v2', ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) } as never);
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/old.md' })).toMatchObject({ status: 'pushed', fid: fid2 });
    expect(f.newFidCalls).toBe(1);
  });

  it('reports record conflict without changing local state', async () => {
    const state = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: '' } } };
    const f = setup({ state, bases: { [fid]: 'unchanged base' }, putError: doc => doc.t === 'f' ? new CouchError('conflict', 409) : undefined });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.state).toEqual(state);
    expect(f.saved).toEqual([]);
    expect(f.bases.get(fid)).toBe('unchanged base');
  });

  it('treats a chunk conflict as already present', async () => {
    const f = setup({ putError: doc => doc.t === 'c' ? new CouchError('conflict', 409) : undefined, conflictDoc: async doc => ({ ...(await sealChunk(activeKeys, new TextEncoder().encode('hello'))).doc, _id: doc._id }) as unknown as Doc });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.calls).toHaveLength(2);
  });

  it('does not write a record when a conflicting chunk differs', async () => {
    const f = setup({ differentChunk: true, putError: doc => doc.t === 'c' ? new CouchError('conflict', 409) : undefined });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'chunk-mismatch' });
    expect(f.calls).toHaveLength(1);
    expect(f.docs).toEqual([]);
  });

  it('returns transient when the chunk verification fetch fails transiently', async () => {
    const f = setup({ fetchError: new CouchError('server', 503), putError: doc => doc.t === 'c' ? new CouchError('conflict', 409) : undefined });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'transient', reason: expect.any(String) });
    expect(f.calls).toHaveLength(1);
  });

  it('conflicts if state lost a path that still has an accepted record', async () => {
    const f = setup();
    f.store.set({ fid, record: { g: 2, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'path-held' });
    expect(f.calls).toEqual([]);
  });

  it('marks base files as text', async () => {
    const f = setup({ files: { 'notes/board.base': new TextEncoder().encode('hello') } });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/board.base' })).toMatchObject({ status: 'pushed' });
    expect((await openFileRecord(f.docs.at(-1)!, () => activeKeys)).record.k).toBe('text');
  });

  it('uses the active kid when local state was sealed under an older kid', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old', g: 3, kid: 'v1', syncedHash: 'same-content-hash' } } } });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.docs.at(-1)?.kid).toBe('v2');
  });

  it('stops before remote calls when trust is latched or a path traverses', async () => {
    const alarm = setup({ trustFails: true });
    expect(await alarm.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'alarm', reason: expect.any(String) });
    const traversal = setup();
    expect(await traversal.engine.push({ kind: 'upsert', path: '../outside' })).toMatchObject({ status: 'refused', reason: 'path:dot-segment' });
    expect(alarm.calls).toEqual([]);
    expect(traversal.calls).toEqual([]);
  });

  it('renames using the prior fid and moves its state path', async () => {
    const f = setup({ files: { 'notes/new.md': new TextEncoder().encode('renamed') }, state: { seq: 0, files: { [fid]: { path: 'notes/old.md', rev: 'old', g: 2, kid: 'v2', syncedHash: '' } } } });
    expect(await f.engine.push({ kind: 'rename', from: 'notes/old.md', to: 'notes/new.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.state.files).toEqual({ [fid]: expect.objectContaining({ path: 'notes/new.md', g: 3 }) });
    expect((await openFileRecord(f.docs.at(-1)!, () => activeKeys)).fid).toBe(fid);
  });

  it('treats a case-only rename already reflected in state as unchanged', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const bytes = new TextEncoder().encode('same');
    const f = setup({ files: { 'notes/foo.md': bytes }, state: { seq: 0, files: { [fid]: { path: 'notes/foo.md', rev: 'rev', g: 2, kid: 'v2', syncedHash: await contentHash(activeKeys, bytes) } } } });
    expect(await f.engine.push({ kind: 'rename', from: 'notes/Foo.md', to: 'notes/foo.md' })).toEqual({ status: 'unchanged', fid });
    expect(f.calls).toEqual([]);
  });

  it.each([
    ['the state already has the new case', 'notes/foo.md', 'notes/Foo.md', true],
    ['the state already has the new case and no record is held', 'notes/foo.md', 'notes/Foo.md', false],
    ['the state has a third spelling', 'notes/Foo.md', 'notes/FOO.md', true],
  ])('sends an edit that rides in a case-only rename when %s', async (_name, tracked, from, held) => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const syncedHash = await contentHash(activeKeys, new TextEncoder().encode('before edit'));
    const f = setup({ caseInsensitive: true, files: { 'notes/foo.md': new TextEncoder().encode('after edit') }, state: { seq: 0, files: { [fid]: { path: tracked, rev: 'old', g: 3, kid: 'v2', syncedHash } } } });
    if (held) f.store.set({ fid, record: { g: 3, p: tracked, d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'rename', from, to: 'notes/foo.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.state.files).toEqual({ [fid]: expect.objectContaining({ path: 'notes/foo.md', g: 4, syncedHash: await contentHash(activeKeys, new TextEncoder().encode('after edit')) }) });
    expect(f.newFidCalls).toBe(0);
  });

  it('pushes a rename whose destination was edited after the state path changed', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const original = new TextEncoder().encode('before edit');
    const edited = new TextEncoder().encode('after edit');
    const syncedHash = await contentHash(activeKeys, original);
    const f = setup({ files: { 'notes/new.md': edited }, state: { seq: 0, files: { [fid]: { path: 'notes/new.md', rev: 'old', g: 3, kid: 'v2', syncedHash } } } });
    f.store.set({ fid, record: { g: 3, p: 'notes/new.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'rename', from: 'notes/old.md', to: 'notes/new.md' })).toMatchObject({ status: 'pushed', fid });
  });

  it('a rename with no tracked old name still sends the bytes edited at the tracked new name', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const syncedHash = await contentHash(activeKeys, new TextEncoder().encode('old'));
    const f = setup({ files: { 'notes/q.md': new TextEncoder().encode('new') }, state: { seq: 0, files: { [fid]: { path: 'notes/q.md', rev: 'old', g: 3, kid: 'v2', syncedHash } } } });
    expect(await f.engine.push({ kind: 'rename', from: 'notes/x.md', to: 'notes/q.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.state.files[fid]!.syncedHash).toBe(await contentHash(activeKeys, new TextEncoder().encode('new')));
  });

  it('returns transient and leaves state untouched on server failure', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: '' } } };
    const f = setup({ state: original, bases: { [fid]: 'unchanged base' }, putError: () => new CouchError('server', 503) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'transient', reason: expect.any(String) });
    expect(f.state).toEqual(original);
    expect(f.saved).toEqual([]);
    expect(f.bases.get(fid)).toBe('unchanged base');
  });

  it('registers successful writes in RecordStore for checkpoint coverage', async () => {
    const f = setup();
    await f.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    const doc = f.docs.at(-1)!;
    const digest = await entryDigest(doc);
    expect(f.store.localRecords().get(fid)).toEqual({ g: 1, digest });
    checkCoverage(new Map([[fid, { fid, g: 1, digest }]]), f.store.localRecords());
  });

  it('writes a tombstone for a deleted file and removes its state entry', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original, bases: { [fid]: 'old base' }, files: {} });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'pushed', fid });
    expect(f.calls).toEqual([`f:${fid}`]);
    expect(f.docs).toHaveLength(1);
    expect(f.docs[0]).toMatchObject({ _id: `f:${fid}`, _rev: 'old-rev' });
    const opened = await openFileRecord(f.docs[0]!, () => activeKeys);
    expect(opened.fid).toBe(fid);
    expect(opened.record).toMatchObject({ d: true, ch: [], s: 0, g: 5 });
    expect(f.state.files).toEqual({});
    expect(f.bases.has(fid)).toBe(false);
    expect(f.store.get(fid)?.record.d).toBe(true);
    const digest = await entryDigest(f.docs[0]!);
    expect(f.store.localRecords().get(fid)).toEqual({ g: 5, digest });
    checkCoverage(new Map([[fid, { fid, g: 5, digest }]]), f.store.localRecords());
  });

  it('refuses a tombstone while the deleted path still exists on disk', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'skipped', reason: 'still-exists', fid });
    expect(f.docs).toHaveLength(0);
    expect(f.state.files).toEqual(original.files);
  });

  it('skips a tombstone while an iCloud placeholder stands in for the deleted path', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original, files: { 'notes/.a.md.icloud': new TextEncoder().encode('placeholder') } });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'skipped', reason: 'still-exists', fid });
    expect(f.docs).toHaveLength(0);
    expect(f.state.files).toEqual(original.files);
  });

  it('skips a tombstone when the deleted path exists in another case', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ caseInsensitive: true, state: original, files: { 'notes/A.md': new TextEncoder().encode('hello') } });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'skipped', reason: 'still-exists', fid });
    expect(f.docs).toHaveLength(0);
  });

  it('does not push a case-only create as the held fid when another live record holds the exact path', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original, files: { 'notes/A.md': new TextEncoder().encode('hello') } });
    f.store.set({ fid, record: { g: 4, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    f.store.set({ fid: fid2, record: { g: 1, p: 'notes/A.md', d: false }, ctDigest: 'B'.repeat(43), digest: '1'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/A.md' })).toEqual({ status: 'conflict', reason: 'path-held' });
    expect(f.docs).toHaveLength(0);
    expect(f.state.files[fid]?.path).toBe('notes/a.md');
  });

  it.each([false, true])('sends a respelled note as a rename of the same record (caseInsensitive=%s)', async caseInsensitive => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ caseInsensitive, state: original, files: { 'notes/A.md': new TextEncoder().encode('hello') } });
    f.store.set({ fid, record: { g: 4, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/A.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.state.files).toEqual({ [fid]: expect.objectContaining({ path: 'notes/A.md', g: 5 }) });
    expect(f.newFidCalls).toBe(0);
  });

  it('renames a second note aside while the tracked spelling still exists as a placeholder', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original, newFids: [fid2], files: { 'notes/A.md': new TextEncoder().encode('hello'), 'notes/.a.md.icloud': new TextEncoder().encode('placeholder') } });
    f.store.set({ fid, record: { g: 4, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/A.md' })).toMatchObject({ status: 'pushed', fid: fid2, caseRenamed: { from: 'notes/A.md', to: expect.stringMatching(/^notes\/A \(case conflict [^)]+\)\.md$/) } });
    expect(f.state.files[fid]!.path).toBe('notes/a.md');
  });

  it('uses a fresh fid when a deleted path is later upserted', async () => {
    const files: Record<string, Uint8Array> = {};
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old', g: 1, kid: 'v2', syncedHash: '' } } }, newFids: [fid2], files });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    files['notes/a.md'] = new TextEncoder().encode('recreated');
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid: fid2 });
    expect(f.docs.at(-1)?._id).toBe(`f:${fid2}`);
  });

  it('preserves other file state entries when deleting one path', async () => {
    const otherFid = b32(Uint8Array.from([2, ...Array(15).fill(0)]));
    const f = setup({ files: {}, state: { seq: 0, files: {
      [fid]: { path: 'notes/a.md', rev: 'rev-a', g: 1, kid: 'v2', syncedHash: '' },
      [otherFid]: { path: 'notes/b.md', rev: 'rev-b', g: 3, kid: 'v2', syncedHash: '' },
    } } });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.state.files).toEqual({ [otherFid]: { path: 'notes/b.md', rev: 'rev-b', g: 3, kid: 'v2', syncedHash: '' } });
  });

  it('does nothing for an unknown delete path', async () => {
    const f = setup();
    expect(await f.engine.push({ kind: 'delete', path: 'notes/missing.md' })).toEqual({ status: 'unchanged' });
    expect(f.calls).toEqual([]);
  });

  it('stops a delete before remote calls when trust is latched', async () => {
    const f = setup({ trustFails: true, state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: '' } } } });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'alarm', reason: expect.any(String) });
    expect(f.calls).toEqual([]);
  });

  it('refuses a traversal delete before remote calls', async () => {
    const f = setup();
    expect(await f.engine.push({ kind: 'delete', path: '../outside' })).toMatchObject({ status: 'refused', reason: 'path:dot-segment' });
    expect(f.calls).toEqual([]);
  });

  it('keeps state when the tombstone write conflicts', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 2, kid: 'v2', syncedHash: '' } } };
    const f = setup({ state: original, bases: { [fid]: 'old base' }, putError: () => new CouchError('conflict', 409), files: {} });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.state).toEqual(original);
    expect(f.saved).toEqual([]);
    expect(f.bases.get(fid)).toBe('old base');
  });

  it('seals a tombstone under the active kid when state has an older kid', async () => {
    const f = setup({ files: {}, state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 3, kid: 'v1', syncedHash: '' } } } });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', fid });
    expect(f.docs[0]?.kid).toBe('v2');
    expect((await openFileRecord(f.docs[0]!, () => activeKeys)).record.d).toBe(true);
  });

  it('keeps state when the tombstone write fails transiently', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 2, kid: 'v2', syncedHash: '' } } };
    const f = setup({ state: original, bases: { [fid]: 'old base' }, putError: () => new CouchError('server', 503), files: {} });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'transient', reason: expect.any(String) });
    expect(f.state).toEqual(original);
    expect(f.saved).toEqual([]);
    expect(f.bases.get(fid)).toBe('old base');
  });

  it('keeps the accepted tombstone when removing its base fails', async () => {
    const original = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'old-rev', g: 4, kid: 'v2', syncedHash: 'hash' } } };
    const f = setup({ state: original, bases: { [fid]: 'old base' }, removeFails: true, files: {} });
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toEqual({ status: 'pushed', fid });
    expect(f.store.get(fid)?.record).toMatchObject({ d: true, g: 5 });
    expect(f.events.slice(-2)).toEqual(['putDoc:success', 'baseStore:remove']);
  });

  it('names the refusal reason for a key-set mismatch', async () => {
    const f = setup({ keys: { v2: oldKeys } });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'refused', reason: 'key-mismatch', detail: expect.any(String) });
    expect(f.calls).toEqual([]);
  });

  it('reports an unexpected exception as refused with its sanitized detail and no note text', async () => {
    // Every property except kid throws, so hashing and sealing fail with a TypeError.
    const exploding = new Proxy({ kid: 'v2' } as unknown as KeySet, { get(target, prop) { if (prop === 'kid') return 'v2'; throw new TypeError('boom at x'); } });
    const f = setup({ keys: { v2: exploding } });
    const result = await f.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(result).toMatchObject({ status: 'refused', reason: 'error' });
    const detail = (result as { detail: string }).detail;
    expect(detail).toContain('TypeError: boom at x');
    expect(detail).not.toContain('hello');
    expect(f.calls).toEqual([]);
  });
});

describe('PushEngine stamps', () => {
  it('records the mtime and size of the uploaded bytes so the next scan can skip reading them', async () => {
    const f = setup();
    await f.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(f.state.files[fid]).toMatchObject({ mtime: 4321, size: 5 });
  });
});

describe('PushEngine record times and extension fields', () => {
  it('writes the file times, not the push time, as mt and ctm', async () => {
    const f = setup();
    await f.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    expect((await openFileRecord(f.docs.at(-1)!, kid => kid === 'v2' ? activeKeys : oldKeys)).record).toMatchObject({ mt: 4321, ctm: 1000 });
  });

  it('keeps the x extension fields of the accepted record in the next device write', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } } });
    f.store.set({ fid, record: { g: 1, p: 'notes/a.md', d: false, x: { ext: 'kept' } } as never, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect((await openFileRecord(f.docs.at(-1)!, kid => kid === 'v2' ? activeKeys : oldKeys)).record).toMatchObject({ x: { ext: 'kept' } });
  });
});

describe('PushEngine x across writes and time hardening', () => {
  const x = { ext: 'kept' };
  const decode = async (doc: Doc) => (await openFileRecord(doc, kid => kid === 'v2' ? activeKeys : oldKeys)).record;
  it('keeps x on the second consecutive write from this device', async () => {
    const files: Record<string, Uint8Array> = { 'notes/a.md': new TextEncoder().encode('one') };
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } }, files });
    f.store.set({ fid, record: { g: 1, p: 'notes/a.md', d: false, x } as never, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect((await decode(f.docs.at(-1)!)).x).toEqual({ ...x, dn: 'Desk' });
    files['notes/a.md'] = new TextEncoder().encode('two');
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect((await decode(f.docs.at(-1)!))).toMatchObject({ g: 3, x });
  });
  it('keeps x in a tombstone that follows a write', async () => {
    const files: Record<string, Uint8Array> = { 'notes/a.md': new TextEncoder().encode('one') };
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } }, files });
    f.store.set({ fid, record: { g: 1, p: 'notes/a.md', d: false, x } as never, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    delete files['notes/a.md'];
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect(await decode(f.docs.at(-1)!)).toMatchObject({ d: true, x });
  });
  it('uses whole seconds from the file, clamped to safe integers, and the push time when a time is not finite', async () => {
    const fractional = setup({ stat: { mtime: 4321.7, ctime: Number.NaN, size: 5 } });
    await fractional.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(await decode(fractional.docs.at(-1)!)).toMatchObject({ mt: 4321, ctm: 1234 });
    const negative = setup({ stat: { mtime: -3, ctime: Number.POSITIVE_INFINITY, size: 5 } });
    await negative.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(await decode(negative.docs.at(-1)!)).toMatchObject({ mt: 0, ctm: 1234 });
  });
});

describe('PushEngine x.dn is the device name, cleaned and capped like conflict labels', () => {
  const decode = async (doc: Doc) => (await openFileRecord(doc, kid => kid === 'v2' ? activeKeys : oldKeys)).record;
  it('writes x.dn cleaned and capped at 32 code points', async () => {
    const f = setup({ deviceName: () => 'DeskLab*:  abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect((await decode(f.docs.at(-1)!)).x).toEqual({ dn: 'DeskLab abcdefghijklmnopqrstuvwx' });
  });
  it('a device-name change alone causes no push', async () => {
    const { contentHash } = await import('../../packages/sync-format/src/records.js');
    const hash = await contentHash(activeKeys, new TextEncoder().encode('hello'));
    let name = 'Desk';
    const f = setup({ deviceName: () => name, state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: hash } } } });
    f.store.set({ fid, record: { g: 1, p: 'notes/a.md', d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    name = 'Lab';
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'unchanged', fid });
    expect(f.calls).toEqual([]);
  });
});

describe('PushEngine x over 1 MiB is dropped from the write, never a skip', () => {
  const big = { big: 'a'.repeat(1024 * 1024 + 10) };
  const decode = async (doc: Doc) => (await openFileRecord(doc, kid => kid === 'v2' ? activeKeys : oldKeys)).record;
  const stored = (store: RecordStore, path: string) => store.set({ fid, record: { g: 1, p: path, d: false, x: big } as never, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });

  it('an upsert writes the record with only x.dn and reports the drop', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } } });
    stored(f.store, 'notes/a.md');
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', xDropped: true });
    expect((await decode(f.docs.at(-1)!)).x).toEqual({ dn: 'Desk' });
  });

  it('a delete writes a tombstone without x and reports the drop', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } }, files: {} });
    stored(f.store, 'notes/a.md');
    expect(await f.engine.push({ kind: 'delete', path: 'notes/a.md' })).toMatchObject({ status: 'pushed', xDropped: true });
    expect(await decode(f.docs.at(-1)!)).toMatchObject({ d: true });
    expect(await decode(f.docs.at(-1)!)).not.toHaveProperty('x');
  });

  it('a rename writes the record at the new path with only x.dn and reports the drop', async () => {
    const f = setup({ state: { seq: 0, files: { [fid]: { path: 'notes/old.md', rev: 'rev-0', g: 1, kid: 'v2', syncedHash: 'stale' } } }, files: { 'notes/a.md': new TextEncoder().encode('moved') } });
    stored(f.store, 'notes/old.md');
    expect(await f.engine.push({ kind: 'rename', from: 'notes/old.md', to: 'notes/a.md' })).toMatchObject({ status: 'pushed', xDropped: true });
    expect(await decode(f.docs.at(-1)!)).toMatchObject({ p: 'notes/a.md' });
    expect((await decode(f.docs.at(-1)!)).x).toEqual({ dn: 'Desk' });
  });
});

describe('repair of an implausible record (F136)', () => {
  const text = new TextEncoder().encode('hello');
  const tracked: SyncState = { ...structuredClone(DEFAULT_SYNC_STATE), files: { [fid]: { path: 'notes/a.md', rev: 'rev-old', g: 5, syncedHash: 'stale', kid: 'v2' } } };
  const record = (g: number, extra: object = {}) => ({ g, p: 'notes/a.md', k: 'text' as const, s: 0, mt: 1, ctm: 1, h: 'A'.repeat(43), ch: [], d: false, dv: deviceId, at: 1, ...extra });
  const hostileDoc = async () => ({ ...await sealFileRecord(activeKeys, fid, record(9007199254740991, { x: { evil: 'yes' } })), _rev: '9-hostile' } as Doc);
  async function hostile(options: { listedG?: number; marked?: boolean; always409?: boolean; files?: Record<string, Uint8Array> } = {}) {
    const attempts: Doc[] = [];
    const f = setup({
      state: tracked,
      files: options.files ?? { 'notes/a.md': text },
      putError: doc => {
        if (doc.t !== 'f') return undefined;
        attempts.push(doc);
        return options.always409 || doc._rev !== '9-hostile' ? new CouchError('conflict', 409) : undefined;
      },
    });
    f.store.set({ fid, record: { g: 5, p: 'notes/a.md', d: false }, ctDigest: 'c', digest: 'd' });
    f.remote.set(`f:${fid}`, await hostileDoc());
    if (options.marked !== false) f.store.markImplausible(fid, options.listedG ?? 5);
    return { ...f, attempts };
  }
  const written = async (doc: Doc) => (await openFileRecord(doc, () => activeKeys)).record;

  it.each([
    ['edit', { kind: 'upsert', path: 'notes/a.md' } as const, { 'notes/a.md': text }, false, 'notes/a.md'],
    ['delete', { kind: 'delete', path: 'notes/a.md' } as const, {}, true, 'notes/a.md'],
    ['rename', { kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' } as const, { 'notes/b.md': text }, false, 'notes/b.md'],
  ])('repairs on %s with g = accepted + 4096 and takes nothing from the hostile record', async (_name, change, files, deleted, path) => {
    const f = await hostile({ files });
    expect(await f.engine.push(change)).toMatchObject({ status: 'pushed', fid });
    expect(f.attempts.map(doc => doc._rev)).toEqual(['rev-old', '9-hostile']);
    const out = await written(f.attempts[1]!);
    expect(out).toMatchObject({ g: 4101, d: deleted, p: path });
    expect(out.x ?? {}).not.toHaveProperty('evil');
    expect(f.store.get(fid)?.record.g).toBe(4101);
    expect(f.store.implausibleListedG(fid)).toBeUndefined();
    expect(f.state.files[fid]?.g).toBe(deleted ? undefined : 4101);
  });

  it('does not repair from a device behind the listed g', async () => {
    const f = await hostile({ listedG: 6 });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.attempts).toHaveLength(1);
    expect(f.store.implausibleListedG(fid)).toBe(6);
  });

  it('does not repair when the record store holds a higher accepted g than the applied sync-state g', async () => {
    const f = await hostile({ marked: false });
    f.store.set({ fid, record: { g: 7, p: 'notes/a.md', d: false }, ctDigest: 'c', digest: 'd' });
    f.store.markImplausible(fid, 5);
    expect(f.store.implausibleListedG(fid)).toBe(5);
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.attempts).toHaveLength(1);
  });

  it('leaves an unmarked 409 unchanged', async () => {
    const f = await hostile({ marked: false });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.attempts).toHaveLength(1);
  });

  it('retries only once when the repair also gets 409', async () => {
    const f = await hostile({ always409: true });
    expect(await f.engine.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(f.attempts).toHaveLength(2);
    expect(f.state.files[fid]?.g).toBe(5);
    expect(f.store.implausibleListedG(fid)).toBe(5);
  });

  it('is accepted without alarm by a device that had a version missing from the checkpoint', async () => {
    const f = await hostile();
    await f.engine.push({ kind: 'upsert', path: 'notes/a.md' });
    const other = new RecordStore();
    other.set({ fid, record: { g: 8, p: 'notes/a.md', d: false }, ctDigest: 'c', digest: 'd' });
    expect(await acceptRecord(f.attempts[1]!, { header: header(), keysFor: () => activeKeys, store: other })).toMatchObject({ status: 'accepted' });
    expect(other.get(fid)?.record.g).toBe(4101);
  });
});
