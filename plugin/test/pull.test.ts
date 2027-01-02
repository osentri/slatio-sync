import { describe, expect, it } from 'vitest';
import { sealChunk, sealFileChunks } from '../../packages/sync-format/src/chunks.js';
import { type Doc } from '../../packages/sync-format/src/envelope.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { b32, b64u, fromB64u, deriveKeySet, entryDigest, generateAuthorityKey, newVaultId, newVaultKey, sealFileRecord, sealPart, signCheckpoint, signHeader } from '../../packages/sync-format/src/index.js';
import { contentHash, type FileRecord } from '../../packages/sync-format/src/records.js';
import type { HeaderBody, SeenSigned } from '../../packages/sync-format/src/signed.js';
import type { VerifiedParts } from '../../packages/sync-format/src/checkpoint.js';
import { CouchError, type CouchClient } from '../src/couch.js';
import type { Logger } from '../src/log.js';
import { compareFids, PullEngine } from '../src/pull.js';
import { PushEngine } from '../src/push.js';
import { applyCandidates } from '../src/pull-apply.js';
import type { PullContext } from '../src/pull-context.js';
import { acceptRecord, RecordStore } from '../src/records-state.js';
import { type SyncState, type SyncStateStore } from '../src/sync-state.js';

const damageCiphertext = (ct: string) => { const bytes = fromB64u(ct); bytes[Math.floor(bytes.length / 2)]! ^= 1; return b64u(bytes); };
import { TrustChecker, type AlarmReason } from '../src/trust.js';
import { type VaultIO } from '../src/vault-io.js';

const vidBytes = newVaultId();
const vid = b32(vidBytes);
const authority = await generateAuthorityKey();
const vaultKey = newVaultKey();
const keys = await deriveKeySet(vaultKey, vidBytes, 'v1');
const activeKeys = await deriveKeySet(vaultKey, vidBytes, 'v2');
const keysFor = (kid: string) => { if (kid === 'v1') return keys; if (kid === 'v2') return activeKeys; throw new Error('unknown key'); };
const header: HeaderBody = { vid, gen: 1, at: 1, keys: [{ kid: 'v1', state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } };

async function remote(fidNo: number, path: string, text: string, g = 1, deleted = false, kid = 'v1', kind: FileRecord['k'] = /\.(md|txt|json|canvas|base)$/i.test(path) ? 'text' : 'binary', rawBytes?: Uint8Array) {
  const fid = b32(Uint8Array.from([3, fidNo, ...Array(14).fill(0)]));
  const recordKeys = keysFor(kid);
  const bytes = deleted ? new Uint8Array() : rawBytes ?? new TextEncoder().encode(text);
  const hash = await contentHash(recordKeys, bytes);
  const chunk = deleted ? undefined : await sealChunk(recordKeys, bytes);
  const record: FileRecord = { g, p: path, k: kind, s: bytes.length, mt: 123, ctm: 1, h: hash, ch: chunk ? [chunk.cid] : [], d: deleted, dv: 'slatio', at: 1 };
  const doc = await sealFileRecord(recordKeys, fid, record) as Doc & { _id: string; _rev: string };
  doc._rev = `${g}-remote`;
  return { fid, path, bytes, hash, record, doc, ...(chunk ? { chunk: chunk.doc as Doc & { _id: string } } : {}) };
}

async function signedRoots(records: Awaited<ReturnType<typeof remote>>[], signedHeader: HeaderBody = header) {
  const entries = await Promise.all(records.map(async item => ({ fid: item.fid, g: item.record.g, digest: await entryDigest(item.doc) })));
  const part = await sealPart(keys, 3, entries);
  const parts = Array<string>(256).fill('');
  parts[3] = part.id;
  return {
    headerDoc: await signHeader(authority.privateKey, signedHeader),
    checkpointDoc: await signCheckpoint(authority.privateKey, { vid, gen: 1, headerGen: 1, at: 1, count: records.length, parts }),
    partDoc: part.doc,
  };
}

function fakeIO(initial: Record<string, Uint8Array> = {}, count = Object.keys(initial).length) {
  const files = new Map(Object.entries(initial).map(([p, b]) => [p, b.slice()]));
  const writes: string[] = [];
  const trashes: string[] = [];
  const io: VaultIO = {
    fileCount: async () => count,
    exists: async p => files.has(p),
    read: async p => files.get(p)!.slice(),
    write: async (p, b) => { writes.push(p); files.set(p, b.slice()); },
    rename: async (from, to) => { const bytes = files.get(from); if (!bytes || files.has(to)) throw new Error('rename precondition'); files.set(to, bytes); files.delete(from); },
    trash: async p => { trashes.push(p); files.delete(p); },
    trashLocal: async p => { throw new Error(`unused ${p}`); },
  };
  return { io, files, writes, trashes };
}

function fakeTrust(status: 'ok' | 'transient' | 'alarm' = 'ok', verified?: VerifiedParts, verifiedHeader = header) {
  const alarms: AlarmReason[] = [];
  const trust = {
    get alarmed() { return alarms.length > 0; },
    reportAlarm: (reason: AlarmReason) => alarms.push(reason),
    assertMayChange: () => { if (alarms.length) throw new Error('integrity alarm'); },
    async run(hooks?: { onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void> }) {
      const parts = verified ?? { legacy: true as const };
      if (status === 'ok' && parts.legacy === false) {
        try { await hooks?.onVerified?.(parts as VerifiedParts, verifiedHeader); }
        catch (error) {
          if (error instanceof CouchError && error.kind === 'network') return { status: 'transient' as const };
          return { status: 'alarm' as const, reason: 'unexpected' as const };
        }
      }
      return status === 'ok' ? alarms.length ? { status: 'alarm' as const, reason: alarms[0]! } : { status: 'ok' as const, header: verifiedHeader, checkpoint: {} as never, verified: parts } : status === 'transient' ? { status: 'transient' as const } : { status: 'alarm' as const, reason: 'checkpoint-signature' as const };
    },
  };
  return { trust: trust as unknown as TrustChecker, alarms };
}

function setup(options: {
  docs?: Array<Doc & { _id: string }>;
  trust?: TrustChecker;
  io?: VaultIO;
  state?: SyncState;
  recordStore?: RecordStore;
  changes?: (options: { since: string | number; timeoutMs?: number; limit?: number }) => Promise<{ results: unknown[]; last_seq: string | number }>;
  clientDocs?: (ids: string[]) => Array<Doc | null>;
  header?: HeaderBody;
  keysFor?: (kid: string) => KeySet;
  baseTexts?: Record<string, string>;
}) {
  const recordStore = options.recordStore ?? new RecordStore();
  const current = options.state ?? { seq: 0, files: {} };
  const saved: SyncState[] = [];
  const stateStore: SyncStateStore = { load: async () => current, save: async s => { saved.push(structuredClone(s)); Object.assign(current, s); } };
  const docs = new Map((options.docs ?? []).map(d => [d._id, d]));
  let firstChanges = true;
  const client = {
    changes: options.changes ?? (async ({ since }) => {
      if (!firstChanges) return { results: [], last_seq: since };
      firstChanges = false;
      return { results: (options.docs ?? []).map(doc => ({ id: doc._id, doc })), last_seq: '1-abc' };
    }),
    docsByIds: async (ids: string[]) => options.clientDocs ? options.clientDocs(ids) : ids.map(id => docs.get(id) ?? null),
  } as Pick<CouchClient, 'changes' | 'docsByIds' | 'missingIds'>;
  const { trust: defaultTrust } = fakeTrust('ok', undefined, options.header ?? header);
  const io = options.io ?? fakeIO().io;
  const baseTexts = new Map(Object.entries(options.baseTexts ?? {}));
  const baseStore = {
    async get(fid: string) { return baseTexts.get(fid) ?? null; },
    async set(fid: string, text: string) {
      if (new TextEncoder().encode(text).length > 5 * 1024 * 1024) return false;
      baseTexts.set(fid, text); return true;
    },
    async remove(fid: string) { baseTexts.delete(fid); },
  };
  const engine = new PullEngine({ maxFileBytes: 200 * 1024 * 1024, client, trust: options.trust ?? defaultTrust, recordStore, stateStore, io, keysFor: options.keysFor ?? keysFor, baseStore });
  return { engine, recordStore, current, saved, client, io, baseStore };
}

function setupWithRealTrust(options: { docs: Array<Doc & { _id: string }>; roots: { headerDoc: Doc; checkpointDoc: Doc; partDoc: Doc }; header: HeaderBody; recordStore?: RecordStore; changes?: (since: string | number) => Promise<{ results: unknown[]; last_seq: string | number }>; calls?: string[]; clientDocs?: (ids: string[]) => Array<Doc | null>; log?: Logger }) {
  const recordStore = options.recordStore ?? new RecordStore();
  const current: SyncState = { seq: 0, files: {} };
  const saved: SyncState[] = [];
  const io = fakeIO();
  const docs = new Map<string, Doc & { _id: string }>([
    ...options.docs.map(doc => [doc._id, doc] as const),
    [options.roots.partDoc._id as string, options.roots.partDoc as Doc & { _id: string }],
  ]);
  let first = true;
  const client = {
    async changes({ since }: { since: string | number }) {
      options.calls?.push('changes');
      if (options.changes) return options.changes(since);
      if (!first) return { results: [], last_seq: since };
      first = false;
      return { results: options.docs.map(doc => ({ id: doc._id, doc })), last_seq: '1-abc' };
    },
    async docsByIds(ids: string[]) { return options.clientDocs ? options.clientDocs(ids) : ids.map(id => docs.get(id) ?? null); },
    async getDoc(id: string) { options.calls?.push(`GET ${id}`); return id === 'vault:header' ? options.roots.headerDoc : id === 'vault:checkpoint' ? options.roots.checkpointDoc : null; },
  } as Pick<CouchClient, 'changes' | 'docsByIds' | 'missingIds' | 'getDoc'>;
  const trust = new TrustChecker({
    client, vid, authorityPublic: authority.publicKey, keysFor,
    store: { async load() { return {}; }, async save() {} },
    localRecords: () => Promise.resolve(recordStore.localRecords()),
    sleep: async () => {},
    ...(options.log ? { log: options.log } : {}),
  });
  const stateStore: SyncStateStore = { async load() { return current; }, async save(state) { saved.push(structuredClone(state)); Object.assign(current, state); } };
  const engine = new PullEngine({ maxFileBytes: 200 * 1024 * 1024, client, trust, recordStore, stateStore, io: io.io, keysFor });
  return { engine, recordStore, current, saved, io, trust };
}

describe('PullEngine', () => {
  it('skips oversized record content, advances seq, and does not fetch chunks or add state', async () => {
    const fid = b32(Uint8Array.from([3, 201, ...Array(14).fill(0)]));
    const bytes = new Uint8Array();
    const template = await remote(201, 'notes/huge.bin', 'x', 1, false, 'v1', 'binary');
    const record: FileRecord = { ...template.record, s: 201 * 1024 * 1024 };
    const doc = await sealFileRecord(keys, fid, record) as Doc & { _id: string; _rev: string };
    doc._rev = '1-remote';
    const fetched: string[][] = [];
    const f = setup({ docs: [doc], clientDocs: ids => { fetched.push(ids); return ids.map(() => null); } });
    const result = await f.engine.pull();
    expect(result).toMatchObject({ status: 'ok', skippedLarge: 1 });
    expect(fetched).toEqual([]);
    expect(f.current.seq).toBe('1-abc');
    expect(f.current.files[fid]).toBeUndefined();
  });

  it('merges edits in separate places and advances the base and remote revision', async () => {
    const previous = await remote(90, 'notes/merge.md', 'one\ntwo\nthree\nfour\nfive\n');
    const updated = await remote(90, previous.path, 'one\ntwo\nthree\nfour\nfive remote\n', 2);
    const localText = 'one local\ntwo\nthree\nfour\nfive\n';
    const io = fakeIO({ [previous.path]: new TextEncoder().encode(localText) });
    const { engine, current, baseStore } = setup({
      docs: [updated.doc], io: io.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'one\ntwo\nthree\nfour\nfive\n' },
      clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null),
    });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'ok', merged: [previous.path], localChanged: [], conflicts: [] });
    expect(new TextDecoder().decode(io.files.get(previous.path))).toBe('one local\ntwo\nthree\nfour\nfive remote\n');
    expect(current.files[previous.fid]).toMatchObject({ rev: updated.doc._rev, g: 2, kid: 'v1', syncedHash: updated.hash });
    expect(await baseStore.get(previous.fid)).toBe('one\ntwo\nthree\nfour\nfive remote\n');
  });

  it('preserves a UTF-8 BOM while merging separate edits', async () => {
    const base = '\uFEFFone\ntwo\n';
    const previous = await remote(89, 'notes/bom.md', base);
    const updated = await remote(89, previous.path, '\uFEFFone\ntwo remote\n', 2);
    const io = fakeIO({ [previous.path]: new TextEncoder().encode('\uFEFFone local\ntwo\n') });
    const f = setup({ docs: [updated.doc], io: io.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: base }, clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', merged: [previous.path], conflicts: [] });
    expect(io.files.get(previous.path)?.slice(0, 3)).toEqual(Uint8Array.of(0xef, 0xbb, 0xbf));
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(io.files.get(previous.path))).toBe('\uFEFFone local\ntwo remote\n');
    expect([...io.files.keys()].some(path => path.includes('(conflict, '))).toBe(false);
  });

  it('removes an existing merge base when a text update exceeds 5 MiB', async () => {
    const previous = await remote(88, 'notes/large.md', 'prior');
    const bytes = new TextEncoder().encode('x'.repeat(5 * 1024 * 1024 + 1));
    const { ch, chunks } = await sealFileChunks(keys, bytes);
    const hash = await contentHash(keys, bytes);
    const record: FileRecord = { g: 2, p: previous.path, k: 'text', s: bytes.length, mt: 124, ctm: 1, h: hash, ch, d: false, dv: 'slatio', at: 2 };
    const doc = await sealFileRecord(keys, previous.fid, record) as Doc & { _id: string; _rev: string };
    doc._rev = '2-remote';
    const io = fakeIO({ [previous.path]: previous.bytes });
    const f = setup({ docs: [doc], io: io.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'prior base' }, clientDocs: ids => ids.map(id => chunks.find(chunk => chunk.doc._id === id)?.doc ?? null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', written: 1 });
    expect(await f.baseStore.get(previous.fid)).toBeNull();
  });

  it('keeps same-line local edits and copies the remote text', async () => {
    const previous = await remote(91, 'notes/conflict.md', 'base\n');
    const updated = await remote(91, previous.path, 'remote\n', 2);
    const io = fakeIO({ [previous.path]: new TextEncoder().encode('local\n') });
    const { engine } = setup({ docs: [updated.doc], io: io.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'base\n' }, clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'ok', conflicts: [previous.path], localChanged: [] });
    expect(new TextDecoder().decode(io.files.get(previous.path))).toBe('local\n');
    const copy = [...io.files.keys()].find(path => path.startsWith('notes/conflict (conflict, device slat, ') && path.endsWith('.md'))!;
    expect(new TextDecoder().decode(io.files.get(copy))).toBe('remote\n');
  });

  it('uses a newer remote mtime for the note and keeps local text in the copy', async () => {
    const previous = await remote(92, 'notes/newer.md', 'base\n');
    const updated = await remote(92, previous.path, 'remote\n', 2);
    const backing = fakeIO({ [previous.path]: new TextEncoder().encode('local\n') });
    const io: VaultIO & { mtime(path: string): Promise<number> } = { ...backing.io, async mtime() { return 100; } };
    const { engine } = setup({ docs: [updated.doc], io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'base\n' }, clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    await engine.pull();
    expect(new TextDecoder().decode(backing.files.get(previous.path))).toBe('remote\n');
    const copy = [...backing.files.keys()].find(path => path.startsWith('notes/newer (conflict, device slat, ') && path.endsWith('.md'))!;
    expect(new TextDecoder().decode(backing.files.get(copy))).toBe('local\n');
  });

  it('restores a locally edited file after a remote tombstone and records the tombstone base', async () => {
    const previous = await remote(101, 'notes/edited-delete.md', 'base');
    const deleted = await remote(101, previous.path, '', 2, true);
    const local = new TextEncoder().encode('local edit');
    const io = fakeIO({ [previous.path]: local });
    const state: SyncState = { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } };
    const { engine, current } = setup({ docs: [deleted.doc], io: io.io, state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', restored: [previous.path], trashed: 0 });
    expect(io.files.get(previous.path)).toEqual(local);
    expect(current.files[previous.fid]).toMatchObject({ rev: deleted.doc._rev, g: 2, kid: 'v1', syncedHash: '' });
  });

  it('restores a locally deleted file when the remote has an update', async () => {
    const previous = await remote(102, 'notes/deleted-local.md', 'base');
    const updated = await remote(102, previous.path, 'remote update', 2);
    const io = fakeIO();
    const state: SyncState = { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } };
    const { engine, current } = setup({ docs: [updated.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', restored: [previous.path], written: 1 });
    expect(io.files.get(previous.path)).toEqual(updated.bytes);
    expect(current.files[previous.fid]).toMatchObject({ rev: updated.doc._rev, g: 2, syncedHash: updated.hash });
  });

  it('does not restore a locally deleted note for a no-op epoch update', async () => {
    const previous = await remote(122, 'notes/deleted-noop.md', 'same content');
    const updated = await remote(122, previous.path, 'same content', 2);
    const state: SyncState = { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } };
    const f = setup({ docs: [updated.doc], io: fakeIO().io, state, baseTexts: { [previous.fid]: 'same content' },
      clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', written: 0, restored: [] });
    expect(f.current.files[previous.fid]).toMatchObject({ rev: updated.doc._rev, g: 2, kid: 'v1', syncedHash: updated.hash });
    expect(await f.baseStore.get(previous.fid)).toBeNull();
  });

  it('does not account a matching nextFiles revision without a terminal outcome', async () => {
    const saved: SyncState[] = [];
    const acceptedFid = b32(Uint8Array.from([7, ...Array(15).fill(0)]));
    const acceptedRev = '2-accepted';
    const ctx = {
      deps: {
        stateStore: { async save(state: SyncState) { saved.push(structuredClone(state)); } },
        trust: { reportAlarm() {} },
      },
      result: { status: 'ok', written: 0, skippedLarge: 0, trashed: 0, localChanged: [], retry: [], heldReasons: {}, damaged: [], collisions: [] },
      state: { seq: 4, files: {} }, seq: '5-next', candidates: [], acceptedLive: [{ fid: acceptedFid, rev: acceptedRev }],
      skippedLargeFids: new Set(), preservedLocalDeletes: new Set(),
      nextFiles: { [acceptedFid]: { path: 'notes/dropped.md', rev: acceptedRev, g: 2, kid: 'v1', syncedHash: 'x' } },
      hold() {}, async storeBase() {}, async removeBase() {}, baseStore: undefined, occupied: new Set(),
      helpers: { conflictCopyPath() { return ''; }, compareFids, caseKey: (path: string) => path.toLowerCase() },
    } as unknown as PullContext;
    const result = await applyCandidates(ctx, [], new Map(), new Map());
    expect(result.status).toBe('retry');
    expect(result.retry).toEqual([acceptedFid]);
    expect(result.heldReasons?.[acceptedFid]).toBe('dropped-unaccounted');
    expect(saved.at(-1)).toMatchObject({ seq: '5-next', held: [acceptedFid] });
  });

  it('restores a locally deleted renamed note only when remote content changed', async () => {
    const previous = await remote(123, 'notes/old-deleted.md', 'base text');
    const renamed = await remote(123, 'notes/new-deleted.md', 'base text', 2);
    const same = setup({ docs: [renamed.doc], io: fakeIO().io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'base text' }, clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await same.engine.pull()).toMatchObject({ status: 'ok', restored: [] });
    expect(same.current.files[previous.fid]).toMatchObject({ path: renamed.path, rev: renamed.doc._rev, g: 2, syncedHash: renamed.hash });

    const changed = await remote(124, 'notes/renamed-deleted.md', 'old', 1);
    const changedRename = await remote(124, 'notes/renamed-restored.md', 'new', 2);
    const restoreIO = fakeIO();
    const restore = setup({ docs: [changedRename.doc], io: restoreIO.io,
      state: { seq: 0, files: { [changed.fid]: { path: changed.path, rev: changed.doc._rev, g: 1, kid: 'v1', syncedHash: changed.hash } } },
      clientDocs: ids => ids.map(id => id === changedRename.chunk?._id ? changedRename.chunk! : null) });
    expect(await restore.engine.pull()).toMatchObject({ status: 'ok', restored: [changedRename.path], written: 1 });
    expect(restoreIO.files.get(changedRename.path)).toEqual(changedRename.bytes);
  });

  it('keeps both different new files and adopts identical new content without writing', async () => {
    const item = await remote(103, 'notes/new.md', 'remote note');
    const local = new TextEncoder().encode('local note');
    const backing = fakeIO({ [item.path]: local });
    const { engine, current } = setup({ docs: [item.doc], io: backing.io,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', conflicts: [item.path] });
    // CA-04 (D149): the server's version keeps the name of a note never synced here.
    expect(backing.files.get(item.path)).toEqual(item.bytes);
    expect(current.files[item.fid]?.rev).toBe(item.doc._rev);
    const copy = [...backing.files.keys()].find(path => path.startsWith('notes/new (conflict, device slat, ') && path.endsWith('.md'))!;
    expect(backing.files.get(copy)).toEqual(local);

    const same = fakeIO({ [item.path]: item.bytes });
    const adopted = setup({ docs: [item.doc], io: same.io,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await adopted.engine.pull()).toMatchObject({ status: 'ok', written: 0, conflicts: [] });
    expect(same.writes).toEqual([]);
  });

  it('holds a remote-winning new-file conflict if the source changes during the copy write', async () => {
    const item = await remote(127, 'notes/new-race.md', 'remote note');
    const original = new TextEncoder().encode('local note');
    const changed = new TextEncoder().encode('changed during copy');
    const backing = fakeIO({ [item.path]: original });
    let copied = false;
    const io: VaultIO & { mtime: () => Promise<number> } = { ...backing.io, mtime: async () => 0, async write(path, bytes, mtime) {
      await backing.io.write(path, bytes, mtime);
      if (!copied) { copied = true; backing.files.set(item.path, changed.slice()); }
    } };
    const f = setup({ docs: [item.doc], io, clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'retry', retry: [item.fid], localChanged: [item.path] });
    expect(backing.files.get(item.path)).toEqual(changed);
  });

  it('truncates long conflict names and keeps the extension', async () => {
    const path = `notes/${'n'.repeat(230)}.md`;
    const item = await remote(128, path, 'remote note');
    const local = new TextEncoder().encode('local note');
    const backing = fakeIO({ [path]: local });
    const f = setup({ docs: [item.doc], io: backing.io, clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', conflicts: [path] });
    const copy = [...backing.files.keys()].find(candidate => candidate.startsWith('notes/') && candidate.endsWith('.md') && candidate !== path)!;
    expect(new TextEncoder().encode(copy).length).toBeLessThanOrEqual(1024);
    expect(new TextEncoder().encode(copy.slice(copy.lastIndexOf('/') + 1)).length).toBeLessThanOrEqual(255);
    expect(backing.files.get(copy)).toEqual(local);
  });

  it('conflicts when the base is missing, merges JSON keys, and copies binary records', async () => {
    const missing = await remote(93, 'notes/missing.md', 'remote\n', 2);
    const missingLocal = fakeIO({ [missing.path]: new TextEncoder().encode('local\n') });
    const missingPull = setup({ docs: [missing.doc], io: missingLocal.io,
      state: { seq: 0, files: { [missing.fid]: { path: missing.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode('base\n')) } } },
      clientDocs: ids => ids.map(id => id === missing.chunk?._id ? missing.chunk! : null) });
    expect(await missingPull.engine.pull()).toMatchObject({ status: 'ok', conflicts: [missing.path] });
    expect([...missingLocal.files.keys()].some(path => path.startsWith('notes/missing (conflict, device slat, ') && path.endsWith('.md'))).toBe(true);

    const previousJson = await remote(94, 'notes/data.json', '{"a":1,"b":1}\n');
    const updatedJson = await remote(94, previousJson.path, '{"a":1,"b":2}\n', 2);
    const jsonIO = fakeIO({ [previousJson.path]: new TextEncoder().encode('{"a":2,"b":1}\n') });
    const jsonPull = setup({ docs: [updatedJson.doc], io: jsonIO.io,
      state: { seq: 0, files: { [previousJson.fid]: { path: previousJson.path, rev: previousJson.doc._rev, g: 1, kid: 'v1', syncedHash: previousJson.hash } } },
      baseTexts: { [previousJson.fid]: '{"a":1,"b":1}\n' }, clientDocs: ids => ids.map(id => id === updatedJson.chunk?._id ? updatedJson.chunk! : null) });
    expect(await jsonPull.engine.pull()).toMatchObject({ status: 'ok', merged: [previousJson.path] });
    expect(JSON.parse(new TextDecoder().decode(jsonIO.files.get(previousJson.path))!)).toEqual({ a: 2, b: 2 });

    const binary = await remote(95, 'notes/picture.md', 'remote bytes', 2, false, 'v1', 'binary');
    const binaryIO = fakeIO({ [binary.path]: new TextEncoder().encode('local bytes') });
    const binaryPull = setup({ docs: [binary.doc], io: binaryIO.io,
      state: { seq: 0, files: { [binary.fid]: { path: binary.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode('base bytes')) } } },
      baseTexts: { [binary.fid]: 'base bytes' }, clientDocs: ids => ids.map(id => id === binary.chunk?._id ? binary.chunk! : null) });
    expect(await binaryPull.engine.pull()).toMatchObject({ status: 'ok', conflicts: [binary.path] });
    expect([...binaryIO.files.keys()].some(path => path.startsWith('notes/picture (conflict, device slat, ') && path.endsWith('.md'))).toBe(true);

    const invalidUtf8 = await remote(98, 'notes/utf8.md', '', 2, false, 'v1', 'text', Uint8Array.of(0xff, 0xfe));
    const utf8IO = fakeIO({ [invalidUtf8.path]: new TextEncoder().encode('local words') });
    const utf8Pull = setup({ docs: [invalidUtf8.doc], io: utf8IO.io,
      state: { seq: 0, files: { [invalidUtf8.fid]: { path: invalidUtf8.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode('base')) } } },
      baseTexts: { [invalidUtf8.fid]: 'base' }, clientDocs: ids => ids.map(id => id === invalidUtf8.chunk?._id ? invalidUtf8.chunk! : null) });
    expect(await utf8Pull.engine.pull()).toMatchObject({ status: 'ok', conflicts: [invalidUtf8.path] });
    expect(utf8IO.files.get(invalidUtf8.path)).toEqual(new TextEncoder().encode('local words'));
  });

  it('merges a remote revert and conflicts on a stale stored merge base', async () => {
    const previous = await remote(125, 'notes/revert.md', 'base text');
    const reverted = await remote(125, previous.path, 'base text', 2);
    const local = new TextEncoder().encode('local edit');
    const backing = fakeIO({ [previous.path]: local });
    const f = setup({ docs: [reverted.doc], io: backing.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'base text' }, clientDocs: ids => ids.map(id => id === reverted.chunk?._id ? reverted.chunk! : null) });
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', conflicts: [], merged: [previous.path] });
    expect(backing.files.get(previous.path)).toEqual(new TextEncoder().encode('local edit'));
    expect([...backing.files.keys()].some(path => path.includes('(conflict, '))).toBe(false);

    const staleBase = 'one\ntwo\nthree\n';
    const stalePrev = await remote(126, 'notes/stale-base.md', staleBase);
    const staleRemote = await remote(126, stalePrev.path, 'one\ntwo\nthree remote\n', 2);
    const staleIO = fakeIO({ [stalePrev.path]: new TextEncoder().encode('one local\ntwo\nthree\n') });
    const stale = setup({ docs: [staleRemote.doc], io: staleIO.io,
      state: { seq: 0, files: { [stalePrev.fid]: { path: stalePrev.path, rev: stalePrev.doc._rev, g: 1, kid: 'v1', syncedHash: stalePrev.hash } } },
      baseTexts: { [stalePrev.fid]: 'one\nstale\nthree\n' }, clientDocs: ids => ids.map(id => id === staleRemote.chunk?._id ? staleRemote.chunk! : null) });
    expect(await stale.engine.pull()).toMatchObject({ status: 'ok', conflicts: [stalePrev.path], merged: [] });
    expect([...staleIO.files.keys()].some(path => path.startsWith('notes/stale-base (conflict, device slat, ') && path.endsWith('.md'))).toBe(true);
  });

  it('adds a suffix to an occupied conflict copy and retries a failed merge write without changing local bytes', async () => {
    const previous = await remote(96, 'notes/retry.md', 'base\n');
    const updated = await remote(96, previous.path, 'remote\n', 2);
    const copyName = `notes/retry (conflict, device slat, ${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')} ${String(new Date().getHours()).padStart(2, '0')}.${String(new Date().getMinutes()).padStart(2, '0')}).md`;
    const ioConflict = fakeIO({ [previous.path]: new TextEncoder().encode('local\n'), [copyName]: new TextEncoder().encode('existing') });
    const conflictPull = setup({ docs: [updated.doc], io: ioConflict.io,
      state: { seq: 0, files: { [previous.fid]: { path: previous.path, rev: previous.doc._rev, g: 1, kid: 'v1', syncedHash: previous.hash } } },
      baseTexts: { [previous.fid]: 'base\n' }, clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    await conflictPull.engine.pull();
    expect([...ioConflict.files.keys()].some(path => path.startsWith(copyName.slice(0, -3) + ' 2.md'))).toBe(true);

    const mergePrevious = await remote(97, 'notes/retry-merge.md', 'a\nb\nc\nd\ne\n');
    const mergeUpdated = await remote(97, mergePrevious.path, 'a\nb\nc\nd\ne remote\n', 2);
    const data = new TextEncoder().encode('a local\nb\nc\nd\ne\n');
    const backing = fakeIO({ [mergePrevious.path]: data });
    const failing: VaultIO = { ...backing.io, async write() { throw new Error('write failed'); } };
    const failed = setup({ docs: [mergeUpdated.doc], io: failing,
      state: { seq: 0, files: { [mergePrevious.fid]: { path: mergePrevious.path, rev: mergePrevious.doc._rev, g: 1, kid: 'v1', syncedHash: mergePrevious.hash } } },
      baseTexts: { [mergePrevious.fid]: 'a\nb\nc\nd\ne\n' }, clientDocs: ids => ids.map(id => id === mergeUpdated.chunk?._id ? mergeUpdated.chunk! : null) });
    expect(await failed.engine.pull()).toMatchObject({ status: 'retry', retry: [mergePrevious.fid] });
    expect(backing.files.get(mergePrevious.path)).toEqual(data);
  });

  it('pulls a first sync through signed header, checkpoint parts, three records and chunks, then does nothing on an empty poll', async () => {
    const files = await Promise.all([1, 2, 3].map(i => remote(i, `notes/${i}.md`, `file ${i}`)));
    const roots = await signedRoots(files);
    const recordStore = new RecordStore();
    const io = fakeIO();
    const state: SyncState = { seq: 0, files: {} };
    const saved: SyncState[] = [];
    const docs = new Map<string, Doc & { _id: string }>([
      ...files.map(f => [f.doc._id, f.doc] as const),
      ...files.filter(f => f.chunk).map(f => [f.chunk!._id, f.chunk!] as const),
      [roots.partDoc._id as string, roots.partDoc as Doc & { _id: string }],
    ]);
    let first = true;
    const client = {
      async changes({ since }: { since: string | number }) { if (first && since === 0) { first = false; return { results: files.map(f => ({ id: f.doc._id, doc: f.doc })), last_seq: '3-abc' }; } return { results: [], last_seq: since }; },
      async docsByIds(ids: string[]) { return ids.map(id => docs.get(id) ?? null); },
      async getDoc(id: string) { return id === 'vault:header' ? roots.headerDoc : id === 'vault:checkpoint' ? roots.checkpointDoc : null; },
    } as Pick<CouchClient, 'changes' | 'docsByIds' | 'missingIds' | 'getDoc'>;
    const trust = new TrustChecker({ client, vid, authorityPublic: authority.publicKey, keysFor, store: { async load() { return {}; }, async save() {} }, localRecords: () => Promise.resolve(recordStore.localRecords()) });
    const stateStore: SyncStateStore = { async load() { return state; }, async save(s) { saved.push(structuredClone(s)); Object.assign(state, s); } };
    const engine = new PullEngine({ maxFileBytes: 200 * 1024 * 1024, client, trust, recordStore, stateStore, io: io.io, keysFor });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 3, trashed: 0 });
    expect([...io.files.keys()].sort()).toEqual(['notes/1.md', 'notes/2.md', 'notes/3.md']);
    expect(state.seq).toBe('3-abc');
    expect(Object.keys(state.files)).toHaveLength(3);
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0, trashed: 0 });
    expect(saved).toHaveLength(2);
  });

  it('overwrites an unchanged synced file and trashes a tombstone', async () => {
    const old = await remote(1, 'notes/a.md', 'old');
    const updated = await remote(1, 'notes/a.md', 'new', 2);
    const deleted = await remote(2, 'notes/b.md', 'gone', 1, true);
    const io = fakeIO({ [old.path]: old.bytes, [deleted.path]: new TextEncoder().encode('gone') });
    const state: SyncState = { seq: '1', files: {
      [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash },
      [deleted.fid]: { path: deleted.path, rev: deleted.doc._rev, g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode('gone')) },
    } };
    const { engine, saved, baseStore } = setup({ docs: [updated.doc, deleted.doc], io: io.io, state,
      baseTexts: { [deleted.fid]: 'gone' },
      clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'ok', written: 1, trashed: 1 });
    expect(io.files.get(old.path)).toEqual(updated.bytes);
    expect(io.files.has(deleted.path)).toBe(false);
    expect(await baseStore.get(deleted.fid)).toBeNull();
    expect(saved.at(-1)?.seq).toBe('1-abc');
  });

  it('moves an unchanged file to its renamed path and trashes the old path', async () => {
    const old = await remote(1, 'notes/old.md', 'same');
    const renamed = await remote(1, 'notes/new.md', 'same', 2);
    const io = fakeIO({ [old.path]: old.bytes });
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine, current } = setup({ docs: [renamed.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, trashed: 1 });
    expect(io.files.has(old.path)).toBe(false);
    expect(io.files.get(renamed.path)).toEqual(renamed.bytes);
    expect(current.files[old.fid]).toMatchObject({ path: renamed.path, rev: renamed.doc._rev, g: 2, kid: 'v1', syncedHash: renamed.hash });
  });

  it('does not write a renamed path when trust latches between awaits', async () => {
    const old = await remote(1, 'notes/old-latched.md', 'base');
    const renamed = await remote(1, 'notes/new-latched.md', 'remote', 2);
    const backing = fakeIO({ [old.path]: old.bytes });
    let latched = false;
    const io: VaultIO = { ...backing.io, async read(path) {
      const bytes = await backing.io.read(path);
      if (path === old.path) latched = true;
      return bytes;
    } };
    const trust = {
      get alarmed() { return false; },
      reportAlarm() {},
      assertMayChange() { if (latched) throw new Error('latched'); },
      async run() { return { status: 'ok', header, checkpoint: {} as never, verified: { legacy: true as const } }; },
    } as unknown as TrustChecker;
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine } = setup({ docs: [renamed.doc], io, state, trust,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(backing.writes).toEqual([]);
    expect(backing.files.has(renamed.path)).toBe(false);
  });

  it('keeps both versions of a different local file at a new remote path and adopts identical bytes', async () => {
    const item = await remote(1, 'notes/a.md', 'remote bytes');
    const different = fakeIO({ [item.path]: new TextEncoder().encode('local bytes') });
    const held = setup({ docs: [item.doc], io: different.io,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await held.engine.pull()).toMatchObject({ status: 'ok', conflicts: [item.path] });
    expect(held.current.seq).toBe('1-abc');
    expect(different.files.get(item.path)).toEqual(item.bytes);
    expect([...different.files.values()]).toContainEqual(new TextEncoder().encode('local bytes'));

    const same = fakeIO({ [item.path]: item.bytes });
    const adopted = setup({ docs: [item.doc], io: same.io,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await adopted.engine.pull()).toMatchObject({ status: 'ok', written: 0, retry: [] });
    expect(adopted.current.files[item.fid]?.path).toBe(item.path);
    expect(same.writes).toEqual([]);
  });

  it('writes two tracked files whose remote paths swap', async () => {
    const first = await remote(1, 'notes/a.md', 'first');
    const second = await remote(2, 'notes/b.md', 'second');
    const movedFirst = await remote(1, second.path, 'first', 2);
    const movedSecond = await remote(2, first.path, 'second', 2);
    const io = fakeIO({ [first.path]: first.bytes, [second.path]: second.bytes });
    const state: SyncState = { seq: 0, files: {
      [first.fid]: { path: first.path, rev: first.doc._rev, g: 1, kid: 'v1', syncedHash: first.hash },
      [second.fid]: { path: second.path, rev: second.doc._rev, g: 1, kid: 'v1', syncedHash: second.hash },
    } };
    const { engine } = setup({ docs: [movedFirst.doc, movedSecond.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === movedFirst.chunk?._id ? movedFirst.chunk! : id === movedSecond.chunk?._id ? movedSecond.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 2, retry: [], collisions: [] });
    expect(io.files.get(first.path)).toEqual(movedSecond.bytes);
    expect(io.files.get(second.path)).toEqual(movedFirst.bytes);
  });

  it('renames case-only paths through VaultIO without trashing the source', async () => {
    const old = await remote(1, 'notes/A.md', 'same');
    const renamed = await remote(1, 'notes/a.md', 'same', 2);
    const files = new Map([[old.path.toLowerCase(), { path: old.path, bytes: old.bytes.slice() }]]);
    const trashes: string[] = [];
    const io: VaultIO = {
      fileCount: async () => files.size,
      exists: async path => files.has(path.toLowerCase()),
      read: async path => files.get(path.toLowerCase())!.bytes.slice(),
      write: async (path, bytes) => { files.set(path.toLowerCase(), { path, bytes: bytes.slice() }); },
      rename: async (_from, to) => { const file = files.get(_from.toLowerCase())!; files.set(to.toLowerCase(), { ...file, path: to }); },
      trash: async path => { trashes.push(path); files.delete(path.toLowerCase()); },
      trashLocal: async path => { throw new Error(`unused ${path}`); },
    };
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine } = setup({ docs: [renamed.doc], io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', retry: [], collisions: [] });
    expect([...files.values()].map(file => file.path)).toEqual([renamed.path]);
    expect(trashes).toEqual([]);
  });

  it('resolves the base key once so a later lookup cannot alarm the vault', async () => {
    const old = await remote(1, 'notes/a.md', 'old');
    const updated = await remote(1, 'notes/a.md', 'new', 2);
    let calls = 0;
    const guardedKeysFor = (kid: string) => { if (++calls > 1) throw new Error('late key lookup'); return keysFor(kid); };
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const io = fakeIO({ [old.path]: old.bytes });
    const { trust, alarms } = fakeTrust();
    const { engine } = setup({ docs: [updated.doc], io: io.io, state, trust: trust as unknown as TrustChecker, keysFor: guardedKeysFor,
      clientDocs: ids => ids.map(id => id === updated.chunk?._id ? updated.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [old.fid] });
    expect(calls).toBe(2);
    expect(alarms).toEqual([]);
  });

  it('trashes the tracked old path for a tombstone whose record path was renamed', async () => {
    const old = await remote(1, 'notes/a.md', 'old');
    const deleted = await remote(1, 'notes/b.md', '', 2, true);
    const io = fakeIO({ [old.path]: old.bytes });
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine, current } = setup({ docs: [deleted.doc], io: io.io, state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', trashed: 1 });
    expect(io.trashes).toEqual([old.path]);
    expect(current.files[old.fid]).toBeUndefined();
  });

  it('keeps a rename source edited during the new-path write', async () => {
    const old = await remote(1, 'notes/old.md', 'base');
    const renamed = await remote(1, 'notes/new.md', 'remote', 2);
    const local = new TextEncoder().encode('edit during write');
    const backing = fakeIO({ [old.path]: old.bytes });
    const io: VaultIO = { ...backing.io, async write(path, bytes, mtime) {
      await backing.io.write(path, bytes, mtime);
      backing.files.set(old.path, local.slice());
    } };
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine } = setup({ docs: [renamed.doc], io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 1, localChanged: [old.path] });
    expect(backing.trashes).toEqual([]);
    expect(backing.files.get(old.path)).toEqual(local);
  });

  it('records the new path when trashing a rename source fails once', async () => {
    const old = await remote(1, 'notes/old.md', 'same');
    const renamed = await remote(1, 'notes/new.md', 'same', 2);
    const backing = fakeIO({ [old.path]: old.bytes });
    let fail = true;
    const io: VaultIO = { ...backing.io, async trash(path) {
      if (fail) { fail = false; throw new Error('trash failed'); }
      await backing.io.trash(path);
    } };
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine, current } = setup({ docs: [renamed.doc], io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 1, retry: [old.fid], heldReasons: { [old.fid]: 'rename-orphan' }, localChanged: [old.path] });
    expect(current.files[old.fid]?.path).toBe(renamed.path);
    expect(current.files[old.fid]?.orphan).toBe(old.path);
    expect(await engine.pull()).toMatchObject({ status: 'ok', trashed: 1, retry: [] });
    expect(backing.trashes).toEqual([old.path]);
    expect(current.files[old.fid]?.orphan).toBeUndefined();
  });

  // call 1: typing is found by the compare; call 2: typed after the compare, found right before the trash.
  it.each(['rename', 'delete', 'orphan'].flatMap(site => [[site, 1], [site, 2]] as const))('keeps a file whose editor holds unsaved text (%s, save %i)', async (site, call) => {
    const old = await remote(1, 'notes/old.md', 'synced');
    const next = site === 'delete' ? await remote(1, old.path, '', 2, true) : await remote(1, 'notes/new.md', 'synced', 2);
    const io = fakeIO(site === 'orphan' ? { [old.path]: old.bytes, 'notes/new.md': old.bytes } : { [old.path]: old.bytes });
    let saves = 0;
    (io.io as VaultIO).saveViews = async path => { if (path === old.path && ++saves === call) io.files.set(path, new TextEncoder().encode('typed')); };
    const entry = site === 'orphan' ? { path: 'notes/new.md', rev: '2-new', g: 2, kid: 'v1', syncedHash: old.hash, orphan: old.path } : { path: old.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: old.hash };
    const { engine } = setup({ docs: site === 'orphan' ? [] : [next.doc], io: io.io, state: { seq: 0, files: { [old.fid]: entry } },
      clientDocs: ids => ids.map(id => id === next.chunk?._id ? next.chunk! : null) });
    const result = await engine.pull();
    expect(io.trashes).toEqual([]);
    expect(new TextDecoder().decode(io.files.get(old.path))).toBe('typed');
    if (site === 'orphan') expect(result.localChanged).toEqual([old.path]);
    else expect(result.heldReasons).toEqual({ [old.fid]: `${site}-source-edited` });
  });

  it('preserves and reports a changed rename orphan', async () => {
    const old = await remote(1, 'notes/old.md', 'same');
    const io = fakeIO({ [old.path]: new TextEncoder().encode('changed') });
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: 'notes/new.md', rev: '2-new', g: 2, kid: 'v1', syncedHash: old.hash, orphan: old.path } } };
    const { engine, current } = setup({ io: io.io, state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', localChanged: [old.path], retry: [] });
    expect(io.trashes).toEqual([]);
    expect(io.files.get(old.path)).toEqual(new TextEncoder().encode('changed'));
    expect(current.files[old.fid]?.orphan).toBeUndefined();
  });

  it('clears a missing rename orphan', async () => {
    const old = await remote(1, 'notes/old.md', 'same');
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: 'notes/new.md', rev: '2-new', g: 2, kid: 'v1', syncedHash: old.hash, orphan: old.path } } };
    const { engine, current } = setup({ state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', localChanged: [], retry: [] });
    expect(current.files[old.fid]?.orphan).toBeUndefined();
  });

  it('holds a tombstone whose source changes during another record fetch', async () => {
    const changed = await remote(1, 'notes/changed.md', 'remote', 2);
    const old = await remote(2, 'notes/old.md', 'old');
    const deleted = await remote(2, 'notes/new.md', '', 2, true);
    const base = new TextEncoder().encode('base');
    const localEdit = new TextEncoder().encode('edited during fetch');
    const io = fakeIO({ [changed.path]: base, [old.path]: old.bytes });
    const state: SyncState = { seq: 0, files: {
      [changed.fid]: { path: changed.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, base) },
      [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash },
    } };
    const { engine } = setup({ docs: [changed.doc, deleted.doc], io: io.io, state, clientDocs: ids => {
      io.files.set(old.path, localEdit.slice());
      return ids.map(id => id === changed.chunk?._id ? changed.chunk! : null);
    } });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [old.fid], localChanged: [old.path] });
    expect(io.trashes).toEqual([]);
    expect(io.files.get(old.path)).toEqual(localEdit);
  });

  it('retries when a target appears between the precheck and applyRecord', async () => {
    const old = await remote(1, 'notes/old.md', 'base');
    const renamed = await remote(1, 'notes/new.md', 'remote', 2);
    const backing = fakeIO({ [old.path]: old.bytes });
    let targetChecks = 0;
    const io: VaultIO = { ...backing.io, async exists(path) {
      // Checks: the apply precheck, then applyRecord's own (the plan no longer checks the target, audit F-02).
      if (path === renamed.path && ++targetChecks >= 2) return true;
      return backing.io.exists(path);
    }, async read(path) {
      if (path === renamed.path) return new TextEncoder().encode('local creation');
      return backing.io.read(path);
    } };
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine, saved } = setup({ docs: [renamed.doc], io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [old.fid], localChanged: [renamed.path] });
    expect(backing.writes).toEqual([]);
    expect(saved.at(-1)?.files[old.fid]?.path).toBe(old.path);
  });

  it('applies content changes together with a rename', async () => {
    const old = await remote(1, 'notes/old.md', 'old content');
    const renamed = await remote(1, 'notes/new.md', 'new content', 2);
    const io = fakeIO({ [old.path]: old.bytes });
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine } = setup({ docs: [renamed.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, trashed: 1 });
    expect(io.files.has(old.path)).toBe(false);
    expect(io.files.get(renamed.path)).toEqual(renamed.bytes);
  });

  const movedSetup = async (localText: string, remoteText: string) => {
    const old = await remote(1, 'notes/old.md', 'one\ntwo\nthree\nfour\nfive\n');
    const renamed = await remote(1, 'notes/new.md', remoteText, 2);
    const io = fakeIO({ [old.path]: new TextEncoder().encode(localText) });
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const made = setup({ docs: [renamed.doc], io: io.io, state, baseTexts: { [old.fid]: 'one\ntwo\nthree\nfour\nfive\n' },
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    const textAt = (path: string) => new TextDecoder().decode(io.files.get(path));
    return { old, renamed, files: io.files, textAt, ...made };
  };

  it('moves a locally edited file to its remote new name and merges there', async () => {
    const f = await movedSetup('one local\ntwo\nthree\nfour\nfive\n', 'one\ntwo\nthree\nfour\nfive remote\n');
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', retry: [], merged: [f.renamed.path], localChanged: [] });
    expect(f.textAt(f.renamed.path)).toBe('one local\ntwo\nthree\nfour\nfive remote\n');
    expect(f.files.has(f.old.path)).toBe(false);
    expect(f.current.files[f.old.fid]).toMatchObject({ path: f.renamed.path, g: 2, syncedHash: f.renamed.hash });
  });

  it('keeps both sides when a moved file conflicts: remote at the new name, local in its conflict copy', async () => {
    const f = await movedSetup('mine\n', 'theirs\n');
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', retry: [], conflicts: [f.renamed.path] });
    expect(f.textAt(f.renamed.path)).toBe('theirs\n');
    const copy = [...f.files.keys()].find(path => path.startsWith('notes/new (conflict, '))!;
    expect(f.textAt(copy)).toBe('mine\n');
    expect(f.files.has(f.old.path)).toBe(false);
  });

  it('saves open editors of the old name before a move-merge reads it and before it trashes it', async () => {
    const f = await movedSetup('one saved\ntwo\nthree\nfour\nfive\n', 'one\ntwo\nthree\nfour\nfive remote\n');
    // What an open editor holds: typed before the pull, then typed again once the new name is written.
    let typed: string | undefined = 'one typed\ntwo\nthree\nfour\nfive\n';
    (f.io as VaultIO).saveViews = async path => { if (path === f.old.path && typed !== undefined) { f.files.set(path, new TextEncoder().encode(typed)); typed = undefined; } };
    const write = f.io.write;
    f.io.write = async (path, bytes, mtime) => { await write(path, bytes, mtime); if (path === f.renamed.path) typed = 'one typed more\ntwo\nthree\nfour\nfive\n'; };
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', merged: [f.renamed.path] });
    expect(f.textAt(f.renamed.path)).toBe('one typed\ntwo\nthree\nfour\nfive remote\n');
    expect(f.textAt(f.old.path)).toBe('one typed more\ntwo\nthree\nfour\nfive\n');
  });

  it('never reads a move-merge cut short before the target write as a local delete', async () => {
    let crash = true;
    const f = await movedSetup('mine\n', 'one\ntwo\nthree\nfour\nfive\n');
    let atCrash: SyncState | undefined;
    const write = f.io.write;
    f.io.write = async (path, bytes, mtime) => { if (crash && path === f.renamed.path) { atCrash = structuredClone(f.current); throw new Error('crash'); } await write(path, bytes, mtime); };
    await f.engine.pull();
    expect(atCrash!.files[f.old.fid]).toMatchObject({ path: f.renamed.path, g: 1, syncedHash: '' });
    // The restart: the state on disk is the one saved before the write, the new name is missing, the old name holds the edit.
    crash = false;
    const renamed = f.renamed;
    const next = setup({ docs: [renamed.doc], io: f.io, state: atCrash!, clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await next.engine.pull()).toMatchObject({ status: 'ok', restored: [renamed.path], pendingDeletes: [] });
    expect(f.textAt(renamed.path)).toBe('one\ntwo\nthree\nfour\nfive\n');
    expect(f.textAt(f.old.path)).toBe('mine\n');
  });

  it('holds a newer remote generation when its renamed path collides with a tracked file', async () => {
    const old = await remote(2, 'notes/old.md', 'two');
    const occupant = await remote(1, 'notes/occupied.md', 'one');
    const renamed = await remote(2, occupant.path, 'two', 2);
    const io = fakeIO({ [old.path]: old.bytes, [occupant.path]: occupant.bytes });
    const state: SyncState = { seq: 0, files: {
      [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash },
      [occupant.fid]: { path: occupant.path, rev: occupant.doc._rev, g: 1, kid: 'v1', syncedHash: occupant.hash },
    } };
    const { engine, current } = setup({ docs: [renamed.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [old.fid] });
    expect(io.files.get(old.path)).toEqual(old.bytes);
    expect(io.files.get(occupant.path)).toEqual(occupant.bytes);
    expect(current.files[old.fid]).toMatchObject({ path: old.path, g: 1, syncedHash: old.hash });
    expect(io.trashes).toEqual([]);
  });

  it('restores a remotely renamed note when its local path was deleted', async () => {
    const old = await remote(1, 'notes/old.md', 'base');
    const renamed = await remote(1, 'notes/new.md', 'remote', 2);
    const io = fakeIO();
    const state: SyncState = { seq: 0, files: { [old.fid]: { path: old.path, rev: old.doc._rev, g: 1, kid: 'v1', syncedHash: old.hash } } };
    const { engine } = setup({ docs: [renamed.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === renamed.chunk?._id ? renamed.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, restored: [renamed.path] });
    expect(io.files.get(renamed.path)).toEqual(renamed.bytes);
  });

  it('rewrites an unchanged file after key rotation using its previous key for comparison', async () => {
    const oldBytes = new TextEncoder().encode('old content');
    const incoming = await remote(1, 'notes/a.md', 'new content', 2, false, 'v2');
    const rotatingHeader: HeaderBody = { ...header, keys: [{ kid: 'v1', state: 'retiring' }, { kid: 'v2', state: 'active' }] };
    const io = fakeIO({ [incoming.path]: oldBytes });
    const state: SyncState = { seq: 0, files: { [incoming.fid]: { path: incoming.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, oldBytes) } } };
    const { engine, current } = setup({ docs: [incoming.doc], io: io.io, state, header: rotatingHeader,
      clientDocs: ids => ids.map(id => id === incoming.chunk?._id ? incoming.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1 });
    expect(io.files.get(incoming.path)).toEqual(incoming.bytes);
    expect(current.files[incoming.fid]).toMatchObject({ kid: 'v2', syncedHash: incoming.hash });
  });

  it('holds a key-rotation rewrite when the local file changed', async () => {
    const oldBytes = new TextEncoder().encode('old content');
    const local = new TextEncoder().encode('local edit');
    const incoming = await remote(1, 'notes/a.md', 'new content', 2, false, 'v2');
    const rotatingHeader: HeaderBody = { ...header, keys: [{ kid: 'v1', state: 'retiring' }, { kid: 'v2', state: 'active' }] };
    const io = fakeIO({ [incoming.path]: local });
    const state: SyncState = { seq: 0, files: { [incoming.fid]: { path: incoming.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, oldBytes) } } };
    const { engine } = setup({ docs: [incoming.doc], io: io.io, state, header: rotatingHeader,
      clientDocs: ids => ids.map(id => id === incoming.chunk?._id ? incoming.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0, conflicts: [incoming.path], localChanged: [] });
    expect(io.files.get(incoming.path)).toEqual(local);
    expect(io.writes).toHaveLength(1);
  });

  it('holds an unknown base key for one file without alarming or blocking others', async () => {
    const blocked = await remote(1, 'notes/blocked.md', 'remote', 2);
    const good = await remote(2, 'notes/good.md', 'good');
    const base = new TextEncoder().encode('old');
    const io = fakeIO({ 'notes/blocked.md': base });
    const state: SyncState = { seq: 0, files: { [blocked.fid]: {
      path: 'notes/blocked.md', rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, base),
    } } };
    const { trust, alarms } = fakeTrust();
    const { engine } = setup({ docs: [blocked.doc, good.doc], state, io: io.io, trust,
      keysFor: (() => { let calls = 0; return kid => {
        if (kid === 'v1' && calls++ === 2) throw new Error('retired key');
        return keysFor(kid);
      }; })(),
      clientDocs: ids => ids.map(id => id === blocked.chunk?._id ? blocked.chunk! : id === good.chunk?._id ? good.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', localChanged: ['notes/blocked.md'], written: 1 });
    expect(io.files.get(good.path)).toEqual(good.bytes);
    expect(alarms).toEqual([]);
  });

  it('does not overwrite a file that appears between preflight and apply', async () => {
    const item = await remote(1, 'notes/a.md', 'remote');
    const backing = fakeIO();
    let existsCalls = 0;
    const occupant = new TextEncoder().encode('local file');
    const io: VaultIO = { ...backing.io,
      async exists() { return ++existsCalls > 1; },
      async read() { return occupant.slice(); },
    };
    const { engine } = setup({ docs: [item.doc], io,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', localChanged: [item.path], written: 0 });
    expect(backing.writes).toEqual([]);
  });

  it('keeps local words in a conflict copy when the merge base is missing', async () => {
    const item = await remote(1, 'notes/a.md', 'remote', 2);
    const base = new TextEncoder().encode('base');
    const local = new TextEncoder().encode('local edit');
    const io = fakeIO({ [item.path]: local });
    const state: SyncState = { seq: 'old-seq', files: { [item.fid]: {
      path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, base),
    } } };
    const { engine, current, saved } = setup({ docs: [item.doc], state, io: io.io,
      changes: async ({ since }) => ({ results: since === 'old-seq' ? [{ id: item.doc._id, doc: item.doc }] : [], last_seq: 'new-seq' }),
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', conflicts: [item.path], localChanged: [] });
    expect(current.seq).toBe('new-seq');
    expect(saved.at(-1)?.seq).toBe('new-seq');
    expect(io.files.get(item.path)).toEqual(local);
    expect([...io.files.keys()].some(path => path.startsWith('notes/a (conflict, device slat, '))).toBe(true);
  });

  it('skips cfg records and never trashes their synced path', async () => {
    const path = 'notes/kept.md';
    const fid = b32(Uint8Array.from([3, 1, ...Array(14).fill(0)]));
    const io = fakeIO({ [path]: new TextEncoder().encode('kept') });
    const state = { seq: 2, files: { [fid]: { path, rev: '1-old', g: 1, kid: 'v1', syncedHash: 'hash' } } };
    const { engine, recordStore, saved } = setup({ docs: [{ _id: 'cfg:unknown', t: 'future', v: 1 }], state, io: io.io });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0, trashed: 0 });
    expect(recordStore.all()).toEqual([]);
    expect(io.trashes).toEqual([]);
    expect(io.files.has(path)).toBe(true);
    expect(saved.at(-1)?.files).toEqual(state.files);
  });

  it('damages an unsafe tombstone path without trashing or aborting the pull', async () => {
    const unsafe = await remote(1, '.obsidian/app.json', 'config', 1, true);
    const other = await remote(2, 'notes/ok.md', 'ok');
    const io = fakeIO({ '.obsidian/app.json': new TextEncoder().encode('keep') });
    const { engine } = setup({ docs: [unsafe.doc, other.doc], io: io.io,
      clientDocs: ids => ids.map(id => id === other.chunk?._id ? other.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, damaged: [unsafe.fid] });
    expect(io.trashes).toEqual([]);
    expect(io.files.get('.obsidian/app.json')).toEqual(new TextEncoder().encode('keep'));
    expect(io.files.get(other.path)).toEqual(other.bytes);
  });

  it('marks a malformed chunk as damaged and writes other records in the batch', async () => {
    const bad = await remote(1, 'notes/bad.md', 'broken');
    const good = await remote(2, 'notes/good.md', 'good');
    const damagedChunk = { ...bad.chunk!, ct: damageCiphertext(String(bad.chunk!.ct)) };
    const io = fakeIO();
    const { trust, alarms } = fakeTrust();
    const { engine } = setup({ docs: [bad.doc, good.doc], io: io.io, trust,
      clientDocs: ids => ids.map(id => id === bad.chunk?._id ? damagedChunk : id === good.chunk?._id ? good.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, damaged: [bad.fid] });
    expect(io.files.get(good.path)).toEqual(good.bytes);
    expect(alarms).toEqual([]);
  });

  it('changes and deletes nothing for an implausible delete record, without retry or alarm', async () => {
    const item = await remote(97, 'notes/keep.md', '', 9007199254740991, true);
    const recordStore = new RecordStore();
    recordStore.set({ fid: item.fid, record: { g: 1, p: item.path, d: false }, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    const io = fakeIO({ [item.path]: new TextEncoder().encode('mine\n') });
    const { trust, alarms } = fakeTrust();
    const { engine, current } = setup({ docs: [item.doc], io: io.io, recordStore, trust,
      state: { seq: 0, files: { [item.fid]: { path: item.path, rev: '1-x', g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode('mine\n')) } } } });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0, trashed: 0, damaged: [item.fid], retry: [] });
    expect(io.writes).toEqual([]);
    expect(io.trashes).toEqual([]);
    expect(new TextDecoder().decode(io.files.get(item.path))).toBe('mine\n');
    expect(current.seq).toBe('1-abc');
    expect(current.files[item.fid]?.g).toBe(1);
    expect(alarms).toEqual([]);
  });

  it('raises the repair floor from a later checkpoint listing, so a device behind it cannot repair over the record', async () => {
    const { fid } = await remote(98, 'notes/a.md', 'mine');
    const recordStore = new RecordStore();
    recordStore.set({ fid, record: { g: 5, p: 'notes/a.md', d: false }, ctDigest: 'c', digest: 'd' });
    recordStore.markImplausible(fid, 5);
    const state: SyncState = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev-old', g: 5, kid: 'v1', syncedHash: 'stale' } } };
    const verified = { legacy: false, checkpoint: {}, listed: new Map([[fid, { fid, g: 7, digest: 'x' }]]), buckets: new Map() } as unknown as VerifiedParts;
    const io = fakeIO({ 'notes/a.md': new TextEncoder().encode('mine\n') });
    const { trust } = fakeTrust('ok', verified);
    const { engine } = setup({ docs: [], io: io.io, recordStore, trust, state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0 });
    expect(recordStore.implausibleListedG(fid)).toBe(7);

    const hostile = { ...await sealFileRecord(keys, fid, { g: 9007199254740991, p: 'notes/a.md', k: 'text', s: 0, mt: 1, ctm: 1, h: 'A'.repeat(43), ch: [], d: false, dv: b32(Uint8Array.from([9, ...Array(15).fill(0)])), at: 1 }), _rev: '9-hostile' } as Doc;
    const attempts: Doc[] = [];
    const pusher = new PushEngine({
      client: {
        async getDoc(id: string) { return id === `f:${fid}` ? hostile : null; },
        async putDoc(doc: Doc) {
          if (doc.t !== 'f') return { rev: '1-chunk' };
          attempts.push(doc);
          throw new CouchError('conflict', 409);
        },
      } as unknown as CouchClient,
      trust: { assertMayChange() {} },
      header: () => header,
      keysFor: () => keys,
      stateStore: { async load() { return state; }, async save() {} },
      recordStore,
      io: io.io,
      maxFileBytes: 200 * 1024 * 1024,
      now: () => 1,
      deviceId: b32(Uint8Array.from([9, ...Array(15).fill(0)])),
      deviceName: () => 'Desk',
      newFid: () => fid,
    });
    expect(await pusher.push({ kind: 'upsert', path: 'notes/a.md' })).toEqual({ status: 'conflict', reason: 'record-409' });
    expect(attempts).toHaveLength(1);
  });

  it('reports a damaged accept-stage record and continues processing other records', async () => {
    const bad = await remote(1, 'notes/bad.md', 'broken');
    const good = await remote(2, 'notes/good.md', 'good');
    const damagedRecord = { ...bad.doc, ct: damageCiphertext(String(bad.doc.ct)) } as Doc & { _id: string };
    const io = fakeIO();
    const { engine } = setup({ docs: [damagedRecord, good.doc], io: io.io,
      clientDocs: ids => ids.map(id => id === good.chunk?._id ? good.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, damaged: [bad.fid] });
    expect(io.files.get(good.path)).toEqual(good.bytes);
  });

  it('drops a missing tracked tombstone before writing a new file at its path', async () => {
    const deleted = await remote(1, 'notes/shared.md', 'old', 2, true);
    const replacement = await remote(2, deleted.path, 'new');
    const old = new TextEncoder().encode('old');
    const state: SyncState = { seq: 0, files: { [deleted.fid]: { path: deleted.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, old) } } };
    const io = fakeIO();
    const { engine, current } = setup({ docs: [deleted.doc, replacement.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === replacement.chunk?._id ? replacement.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, trashed: 0, localChanged: [], collisions: [] });
    expect(io.files.get(replacement.path)).toEqual(replacement.bytes);
    expect(current.files[deleted.fid]).toBeUndefined();
    expect(current.files[replacement.fid]?.path).toBe(replacement.path);
  });

  it('keeps bytes changed during chunk fetch and reports the path as localChanged', async () => {
    const item = await remote(1, 'notes/a.md', 'remote');
    const original = new TextEncoder().encode('base');
    const local = new TextEncoder().encode('changed during fetch');
    const io = fakeIO({ [item.path]: original });
    const state: SyncState = { seq: 0, files: { [item.fid]: { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, original) } } };
    const { engine } = setup({ docs: [item.doc], io: io.io, state, clientDocs: ids => {
      io.files.set(item.path, local.slice());
      return ids.map(id => id === item.chunk?._id ? item.chunk! : null);
    } });
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 0, localChanged: [item.path] });
    expect(io.files.get(item.path)).toEqual(local);
    expect(io.writes).toEqual([]);
  });

  it('detects a same-path edit on the apply read and does not write it', async () => {
    const item = await remote(1, 'notes/a.md', 'remote');
    const baseBytes = new TextEncoder().encode('base');
    const localEdit = new TextEncoder().encode('user edit');
    const backing = fakeIO({ [item.path]: baseBytes });
    let reads = 0;
    // The first read is the hash check before the download (P3).
    const io: VaultIO = { ...backing.io, async read() { reads++; return reads <= 2 ? baseBytes.slice() : localEdit.slice(); } };
    const state: SyncState = { seq: 0, files: { [item.fid]: { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, baseBytes) } } };
    const { engine } = setup({ docs: [item.doc], io, state,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 0, localChanged: [item.path] });
    expect(backing.writes).toEqual([]);
    expect(backing.trashes).toEqual([]);
    expect(reads).toBe(3);
  });

  // Audit F-04: a read error on one tracked file holds that record; it is not an integrity alarm.
  it('holds the record by id when a vault read throws', async () => {
    const item = await remote(1, 'notes/a.md', 'remote');
    const baseBytes = new TextEncoder().encode('base');
    const backing = fakeIO({ [item.path]: baseBytes });
    const io: VaultIO = { ...backing.io, async read() { throw new Error('read failed'); } };
    const state: SyncState = { seq: 'old-seq', files: { [item.fid]: { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, baseBytes) } } };
    const { trust, alarms } = fakeTrust();
    const { engine, saved, current } = setup({ docs: [item.doc], io, state, trust });
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 0, heldReasons: { [item.fid]: 'local-io-failed' } });
    expect(alarms).toEqual([]);
    expect(current).toMatchObject({ seq: '1-abc', held: [item.fid] });
    expect(saved.at(-1)?.files[item.fid]?.rev).toBe('1-old');
  });

  it('does not write another candidate after an alarm is latched mid-pass', async () => {
    const first = await remote(1, 'notes/1.md', 'one');
    const second = await remote(2, 'notes/2.md', 'two');
    const { trust, alarms } = fakeTrust();
    const io = fakeIO();
    let writes = 0;
    const guardedIO: VaultIO = { ...io.io, async write(path, bytes, mtime) {
      await io.io.write(path, bytes, mtime);
      writes++;
      if (writes === 1) trust.reportAlarm('coverage');
    } };
    const { engine } = setup({ docs: [first.doc, second.doc], io: guardedIO, trust,
      clientDocs: ids => ids.map(id => id === first.chunk?._id ? first.chunk! : id === second.chunk?._id ? second.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 1 });
    expect(alarms).toContain('coverage');
    expect(io.writes).toHaveLength(1);
  });

  it('restores a missing known-base file from a remote update', async () => {
    const item = await remote(1, 'notes/a.md', 'remote', 2, false);
    const old = new TextEncoder().encode('old');
    const state: SyncState = { seq: 0, files: { [item.fid]: { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, old) } } };
    const io = fakeIO();
    const { engine, saved } = setup({ docs: [item.doc], io: io.io, state,
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, trashed: 0, restored: [item.path] });
    expect(io.files.get(item.path)).toEqual(item.bytes);
    expect(io.trashes).toEqual([]);
    expect(saved.at(-1)?.files[item.fid]).toMatchObject({ rev: item.doc._rev, g: 2, syncedHash: item.hash });
  });

  it('lists the vault once per pull and keeps the listing current for the files it writes', async () => {
    const items = await Promise.all([1, 2, 3].map(i => remote(i, `notes/${i}.md`, `remote ${i}`)));
    const local = (text: string) => new TextEncoder().encode(text);
    const io = fakeIO(Object.fromEntries(items.map(item => [item.path, local('mine')])));
    let listings = 0;
    io.io.listFiles = async () => { listings++; return [...io.files.keys()]; };
    const { engine } = setup({ docs: items.flatMap(item => [item.doc, item.chunk!]), io: io.io });
    expect((await engine.pull()).conflicts).toHaveLength(3);
    expect(listings).toBe(1);
  });

  it('resolves case-only collisions using fid order', async () => {
    const first = await remote(1, 'Notes/a.md', 'first');
    const second = await remote(2, 'notes/A.md', 'second');
    const io = fakeIO();
    const { engine } = setup({ docs: [first.doc, second.doc], io: io.io,
      clientDocs: ids => ids.map(id => id === first.chunk?._id ? first.chunk! : id === second.chunk?._id ? second.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 1, retry: [] });
    expect(io.files.get(first.path)).toEqual(first.bytes);
    expect(io.files.get('notes/A (conflict, device slat, 1970-01-01 01.00).md')).toEqual(second.bytes);
  });

  it('resolves three same-path records in fid order with deterministic suffixes and is idempotent', async () => {
    const files = await Promise.all([1, 2, 3].map(i => remote(i, 'notes/shared.md', `file ${i}`)));
    const io = fakeIO();
    const { engine } = setup({ docs: files.map(file => file.doc), io: io.io,
      clientDocs: ids => ids.map(id => files.find(file => file.chunk?._id === id)?.chunk ?? null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 2, retry: [] });
    expect(io.files.get('notes/shared.md')).toEqual(files[0]!.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toEqual(files[1]!.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00) 2.md')).toEqual(files[2]!.bytes);
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 0, retry: [] });
  });

  it('renames an in-sync tracked collision loser', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: 'old-rev', g: 1, kid: 'v1', syncedHash: loser.hash } } };
    const io = fakeIO({ [loser.path]: loser.bytes });
    const { engine } = setup({ docs: [winner.doc, loser.doc], state, io: io.io,
      clientDocs: ids => ids.map(id => id === winner.chunk?._id ? winner.chunk! : id === loser.chunk?._id ? loser.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 1, retry: [], moved: ['notes/shared (conflict, device slat, 1970-01-01 01.00).md'] });
    expect(io.files.get('notes/shared.md')).toEqual(winner.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toEqual(loser.bytes);
  });

  it.each(['tombstone', 'live'] as const)('ignores tombstones when forming collision groups with only the %s record based', async baseFid => {
    const path = 'notes/shared.md';
    const priorTombstonedFile = await remote(1, path, 'old tombstoned file');
    const deleted = await remote(1, path, '', 2, true);
    const live = await remote(2, path, 'live file');
    const based = baseFid === 'tombstone' ? priorTombstonedFile : live;
    const state: SyncState = { seq: 0, files: { [based.fid]: { path, rev: 'old-rev', g: based.record.g, kid: 'v1', syncedHash: based.hash } } };
    const io = fakeIO({ [path]: based.bytes });
    const { engine } = setup({ docs: [deleted.doc, live.doc], state, io: io.io,
      clientDocs: ids => ids.map(id => id === live.chunk?._id ? live.chunk! : null) });
    const result = await engine.pull();
    expect(result.collisionsResolved).toBe(0);
    expect(result.collisions).toEqual([]);
    expect([...io.files.keys()].some(candidate => candidate.includes('(conflict,'))).toBe(false);
  });

  it('converges after a collision rename verification read mismatch', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const collisionPath = 'notes/shared (conflict, device slat, 1970-01-01 01.00).md';
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: 'old-rev', g: 1, kid: 'v1', syncedHash: loser.hash } } };
    const backing = fakeIO({ [loser.path]: loser.bytes });
    let mismatch = true;
    const io: VaultIO = { ...backing.io, async read(path) {
      if (path === collisionPath && mismatch) { mismatch = false; return new Uint8Array([0]); }
      return backing.io.read(path);
    } };
    const { engine, current } = setup({ docs: [winner.doc, loser.doc], state, io,
      clientDocs: ids => ids.map(id => id === winner.chunk?._id ? winner.chunk! : id === loser.chunk?._id ? loser.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [loser.fid] });
    expect(current.files[loser.fid]?.path).toBe(collisionPath);
    expect(await engine.pull()).toMatchObject({ status: 'ok', retry: [] });
    expect(current.files[loser.fid]?.path).toBe(collisionPath);
    expect(backing.files.get(collisionPath)).toEqual(loser.bytes);
  });

  it('orders fixed fid values by code unit', () => {
    const fids = ['z'.repeat(26), '7'.repeat(26), 'a'.repeat(26), '2'.repeat(26)];
    expect([...fids].sort(compareFids)).toEqual([
      '2'.repeat(26), '7'.repeat(26), 'a'.repeat(26), 'z'.repeat(26),
    ]);
  });

  it('reconciles a locally edited collision loser before renaming it', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const updatedLoser = await remote(2, 'notes/shared.md', 'loser remote update', 2);
    const edited = new TextEncoder().encode('loser local edit');
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: 'old-rev', g: 1, kid: 'v1', syncedHash: await contentHash(keys, loser.bytes) } } };
    const io = fakeIO({ [loser.path]: edited });
    const { engine, current } = setup({ docs: [winner.doc, updatedLoser.doc], state, io: io.io,
      clientDocs: ids => ids.map(id => id === `f:${loser.fid}` ? updatedLoser.doc : id === winner.chunk?._id ? winner.chunk! : id === updatedLoser.chunk?._id ? updatedLoser.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'retry', retry: [winner.fid], conflicts: ['notes/shared.md'] });
    expect(io.files.get('notes/shared.md')).toEqual(edited);
    expect([...io.files.values()]).toContainEqual(updatedLoser.bytes);
    expect(current.files[loser.fid]).toMatchObject({ g: 2, rev: updatedLoser.doc._rev, syncedHash: updatedLoser.hash });

    const pushedLoser = await remote(2, loser.path, 'loser local edit', 3);
    current.files[loser.fid] = { path: loser.path, rev: pushedLoser.doc._rev, g: 3, kid: 'v1', syncedHash: pushedLoser.hash };
    const afterPush = setup({ docs: [winner.doc, pushedLoser.doc], state: current, io: io.io,
      clientDocs: ids => ids.map(id => id === winner.chunk?._id ? winner.chunk! : id === pushedLoser.chunk?._id ? pushedLoser.chunk! : null) });
    expect(await afterPush.engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 1, retry: [] });
    expect(io.files.get('notes/shared.md')).toEqual(winner.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toEqual(edited);
    expect(current.files[loser.fid]).toMatchObject({ path: 'notes/shared (conflict, device slat, 1970-01-01 01.00).md', g: 3, syncedHash: pushedLoser.hash });
    expect(await afterPush.engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 0, retry: [] });
  });

  it('fast-forwards an unchanged advanced collision loser and renames it on the next pull', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const updatedLoser = await remote(2, 'notes/shared.md', 'loser remote update', 2);
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: loser.doc._rev, g: 1, kid: 'v1', syncedHash: loser.hash } } };
    const io = fakeIO({ [loser.path]: loser.bytes });
    const docs = [winner.doc, updatedLoser.doc];
    const f = setup({ docs, state, io: io.io,
      changes: async ({ since }) => ({ results: docs.map(doc => ({ id: doc._id, doc })), last_seq: since }),
      clientDocs: ids => ids.map(id => id === `f:${loser.fid}` ? updatedLoser.doc : id === winner.chunk?._id ? winner.chunk! : id === updatedLoser.chunk?._id ? updatedLoser.chunk! : null) });

    expect(await f.engine.pull()).toMatchObject({ status: 'retry', retry: [winner.fid], heldReasons: { [winner.fid]: 'collision-merge-deferred' } });
    expect(io.files.get(loser.path)).toEqual(updatedLoser.bytes);
    expect(f.current.files[loser.fid]).toMatchObject({ path: loser.path, rev: updatedLoser.doc._rev, g: 2, kid: 'v1', syncedHash: updatedLoser.hash });
    expect(f.current.files[loser.fid]?.rev).not.toBe(loser.doc._rev);

    const secondPull = await f.engine.pull();
    expect(secondPull).toMatchObject({ status: 'ok', collisionsResolved: 1, retry: [] });
    expect(io.files.get(loser.path)).toEqual(winner.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toEqual(updatedLoser.bytes);
    expect(await f.engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 0, retry: [] });
  });

  it('fast-forwards an advanced collision loser at its tracked conflict-copy path', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const updatedLoser = await remote(2, 'notes/shared.md', 'loser remote update', 2);
    const copyPath = 'notes/shared (conflict, device slat, 1970-01-01 01.00).md';
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: copyPath, rev: loser.doc._rev, g: 1, kid: 'v1', syncedHash: loser.hash } } };
    const io = fakeIO({ [copyPath]: loser.bytes });
    const docs = [winner.doc, updatedLoser.doc];
    const f = setup({ docs, state, io: io.io,
      changes: async ({ since }) => ({ results: docs.map(doc => ({ id: doc._id, doc })), last_seq: since }),
      clientDocs: ids => ids.map(id => id === `f:${loser.fid}` ? updatedLoser.doc : id === winner.chunk?._id ? winner.chunk! : id === updatedLoser.chunk?._id ? updatedLoser.chunk! : null) });

    expect(await f.engine.pull()).toMatchObject({ status: 'retry', retry: [winner.fid], heldReasons: { [winner.fid]: 'collision-merge-deferred' } });
    expect(io.files.get(copyPath)).toEqual(updatedLoser.bytes);
    expect(io.files.has('notes/shared.md')).toBe(false);
    expect(f.current.files[loser.fid]).toMatchObject({ path: copyPath, g: 2, syncedHash: updatedLoser.hash });
  });

  it('renames an advanced collision loser on the next pull after its local bytes match the synced revision', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const updatedLoser = await remote(2, 'notes/shared.md', 'loser local edit', 2);
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: updatedLoser.doc._rev, g: 2, kid: 'v1', syncedHash: updatedLoser.hash } } };
    const io = fakeIO({ [loser.path]: updatedLoser.bytes });
    const { engine, current } = setup({ docs: [winner.doc, updatedLoser.doc], state, io: io.io,
      clientDocs: ids => ids.map(id => id === winner.chunk?._id ? winner.chunk! : id === updatedLoser.chunk?._id ? updatedLoser.chunk! : null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 1, retry: [] });
    expect(io.files.get('notes/shared.md')).toEqual(winner.bytes);
    expect(io.files.get('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toEqual(updatedLoser.bytes);
    expect(current.files[loser.fid]).toMatchObject({ path: 'notes/shared (conflict, device slat, 1970-01-01 01.00).md', rev: updatedLoser.doc._rev, g: 2, syncedHash: updatedLoser.hash });
    expect(await engine.pull()).toMatchObject({ status: 'ok', collisionsResolved: 0, retry: [] });
  });

  describe('a tracked collision loser renamed remotely while its old name is claimed by another file', () => {
    async function scene(local: (loser: Awaited<ReturnType<typeof remote>>, winner: Awaited<ReturnType<typeof remote>>) => Uint8Array, winnerTracked: boolean) {
      const winner = await remote(1, 'notes/d.md', 'winner');
      const loser = await remote(2, 'notes/d.md', 'loser base');
      const renamed = await remote(2, 'notes/b.md', 'loser renamed', 2);
      const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: loser.doc._rev, g: 1, kid: 'v1', syncedHash: loser.hash } } };
      if (winnerTracked) state.files[winner.fid] = { path: winner.path, rev: winner.doc._rev, g: 1, kid: 'v1', syncedHash: winner.hash };
      const io = fakeIO({ 'notes/d.md': local(loser, winner) });
      const docs = winnerTracked ? [] : [winner.doc];
      const f = setup({ docs, state, io: io.io,
        changes: async ({ since }) => ({ results: docs.map(doc => ({ id: doc._id, doc })), last_seq: since }),
        clientDocs: ids => ids.map(id => id === `f:${loser.fid}` ? renamed.doc : id === winner.chunk?._id ? winner.chunk! : id === renamed.chunk?._id ? renamed.chunk! : null) });
      return { winner, loser, renamed, io, f };
    }

    it('releases a loser whose local bytes are its own synced content, and renames it', async () => {
      const { winner, loser, renamed, io, f } = await scene(l => l.bytes, false);
      await f.engine.pull();
      expect(io.files.get('notes/b.md')).toEqual(renamed.bytes);
      expect(f.current.files[loser.fid]).toMatchObject({ path: 'notes/b.md', g: 2, syncedHash: renamed.hash });
      expect(await f.engine.pull()).toMatchObject({ status: 'ok', retry: [] });
      expect(io.files.get('notes/d.md')).toEqual(winner.bytes);
      expect([...io.files.keys()].sort()).toEqual(['notes/b.md', 'notes/d.md']);
    });

    it('releases a loser whose old name holds another file, and leaves that file alone', async () => {
      const { loser, renamed, io, f } = await scene((_l, w) => w.bytes, true);
      const winnerBytes = io.files.get('notes/d.md')!.slice();
      expect(await f.engine.pull()).toMatchObject({ status: 'ok', retry: [] });
      expect(io.files.get('notes/d.md')).toEqual(winnerBytes);
      expect(io.files.get('notes/b.md')).toEqual(renamed.bytes);
      expect(f.current.files[loser.fid]).toMatchObject({ path: 'notes/b.md', g: 2, syncedHash: renamed.hash });
    });

    it('keeps an untracked local file at the new name when releasing a loser', async () => {
      const untracked = new TextEncoder().encode('untracked local b');
      const { loser, renamed, io, f } = await scene(l => l.bytes, false);
      io.files.set('notes/b.md', untracked);
      await f.engine.pull();
      await f.engine.pull();
      expect([...io.files.values()]).toContainEqual(untracked);
      expect([...io.files.values()]).toContainEqual(renamed.bytes);
      expect(f.current.files[loser.fid]?.g).toBe(2);
    });

    it('keeps holding when the local bytes are neither', async () => {
      const edited = new TextEncoder().encode('unsynced local edit');
      const { loser, io, f } = await scene(() => edited, false);
      expect(await f.engine.pull()).toMatchObject({ retry: expect.arrayContaining([loser.fid]), heldReasons: { [loser.fid]: 'collision-merge-deferred' } });
      expect(io.files.get('notes/d.md')).toEqual(edited);
      expect(io.files.has('notes/b.md')).toBe(false);
    });
  });

  it('keeps an edited loser untouched when a colliding record arrives without advancing its revision', async () => {
    const winner = await remote(1, 'notes/shared.md', 'winner');
    const loser = await remote(2, 'notes/shared.md', 'loser base');
    const edited = new TextEncoder().encode('C edited after B base');
    const state: SyncState = { seq: 0, files: { [loser.fid]: { path: loser.path, rev: 'old-rev', g: 1, kid: 'v1', syncedHash: loser.hash } } };
    const io = fakeIO({ [loser.path]: edited });
    const { engine, current } = setup({ docs: [winner.doc, loser.doc], state, io: io.io,
      clientDocs: ids => ids.map(id => id === winner.chunk?._id ? winner.chunk! : id === loser.chunk?._id ? loser.chunk! : null) });
    const result = await engine.pull();
    expect(result.status).toBe('retry');
    expect(result.retry).toContain(loser.fid);
    expect(result.retry).toContain(winner.fid);
    expect(io.files.get(loser.path)).toEqual(edited);
    expect(io.files.has('notes/shared (conflict, device slat, 1970-01-01 01.00).md')).toBe(false);
    expect(current.files[loser.fid]).toMatchObject({ g: 1, rev: 'old-rev', syncedHash: loser.hash });
  });

  it.each([
    ['record rollback', 2, 1, 'record-rollback'],
    ['record fork', 1, 1, 'record-fork'],
  ] as const)('%s alarms before writing', async (_label, priorGen, remoteGen, reason) => {
    const prior = await remote(1, 'notes/a.md', 'prior', priorGen);
    const incoming = await remote(1, 'notes/a.md', remoteGen === priorGen ? 'other' : 'older', remoteGen);
    const recordStore = new RecordStore();
    await acceptRecord(prior.doc, { header, keysFor, store: recordStore });
    const io = fakeIO();
    const { trust } = fakeTrust();
    const setupResult = setup({ docs: [incoming.doc], recordStore, io: io.io, trust });
    expect(await setupResult.engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(io.writes).toEqual([]);
    expect(setupResult.saved).toEqual([]);
  });

  it('holds a record with a missing chunk by id while writing other files', async () => {
    const files = await Promise.all([1, 2].map(i => remote(i, `notes/${i}.md`, `file ${i}`)));
    const store = new RecordStore();
    const io = fakeIO();
    let missing = true;
    const { engine, saved } = setup({ docs: files.map(f => f.doc), io: io.io, recordStore: store,
      changes: async ({ since }) => ({ results: files.map(f => ({ id: f.doc._id, doc: f.doc })), last_seq: since === 0 ? '1-abc' : '1-abc' }),
      clientDocs: ids => ids.map(id => id === files[0]!.chunk!._id && missing ? null : files.find(f => f.chunk?._id === id)?.chunk ?? null) });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'retry', written: 1, retry: [files[0]!.fid] });
    expect(saved.at(-1)).toMatchObject({ seq: '1-abc', held: [files[0]!.fid] });
    expect(saved.at(-1)?.files[files[1]!.fid]?.path).toBe(files[1]!.path);
    missing = false;
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, retry: [] });
    expect(saved.at(-1)?.seq).toBe('1-abc');
    expect(saved.at(-1)?.held).toBeUndefined();
  });

  it('holds an uncovered retiring record by id, then applies it when a checkpoint lists it', async () => {
    const item = await remote(1, 'notes/a.md', 'data');
    const retiringHeader = { ...header, keys: [{ kid: 'v1', state: 'retiring' as const }, { kid: 'v2', state: 'active' as const }] };
    let covered = false;
    const store = new RecordStore();
    const io = fakeIO();
    const { engine, current, saved } = setup({ docs: [item.doc], recordStore: store, io: io.io,
      header: retiringHeader,
      trust: ({ reportAlarm: () => {}, assertMayChange: () => {}, async run(hooks?: { onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void> }) {
        const proof = covered ? { legacy: false, listed: new Map([[item.fid, { fid: item.fid, g: item.record.g, digest: await entryDigest(item.doc) }]]) } as unknown as VerifiedParts : { legacy: true } as unknown as VerifiedParts;
        if (proof.legacy === false) await hooks?.onVerified?.(proof, retiringHeader);
        return { status: 'ok', header: retiringHeader, checkpoint: {} as never, verified: proof };
      } } as unknown as TrustChecker),
      changes: async () => ({ results: [{ id: item.doc._id, doc: item.doc }], last_seq: '2-abc' }),
      clientDocs: ids => ids.map(id => id === item.chunk?._id ? item.chunk! : null),
    });
    const first = await engine.pull();
    expect(first).toMatchObject({ status: 'retry', written: 0, retry: [item.fid] });
    expect(current).toMatchObject({ seq: '2-abc', held: [item.fid] });
    covered = true;
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1 });
    expect(io.files.get(item.path)).toEqual(item.bytes);
    expect(saved.at(-1)?.seq).toBe('2-abc');
  });

  it('saves completed files and holds a later candidate that hits a transient error', async () => {
    const first = await remote(1, 'notes/1.md', 'first');
    const second = await remote(2, 'notes/2.md', 'second');
    const updated = await remote(1, 'notes/1.md', 'updated', 2);
    const io = fakeIO();
    let phase = 0;
    const { engine, current, saved } = setup({ docs: [first.doc, second.doc], io: io.io,
      clientDocs: ids => ids.map(id => {
        const f = [first, second, updated].find(item => item.chunk?._id === id);
        if (phase === 0 && id === second.chunk?._id) throw new CouchError('network');
        return f?.chunk ?? null;
      }) });
    // Audit F-07: one transient fetch holds that file; the pass completes as retry.
    expect(await engine.pull()).toMatchObject({ status: 'retry', written: 1, heldReasons: { [second.fid]: 'fetch-transient' } });
    expect(current).toMatchObject({ seq: '1-abc', held: [second.fid] });
    expect(saved.at(-1)?.files[first.fid]?.path).toBe(first.path);
    phase = 1;
    const { engine: later } = setup({ docs: [updated.doc], io: io.io, state: current,
      clientDocs: ids => ids.map(id => updated.chunk?._id === id ? updated.chunk! : null) });
    expect(await later.pull()).toMatchObject({ status: 'ok', written: 1 });
    expect(io.files.get(first.path)).toEqual(updated.bytes);
  });

  it('does not write when checkpoint trust alarms', async () => {
    const file = await remote(1, 'notes/a.md', 'data');
    const io = fakeIO();
    const { trust } = fakeTrust('alarm');
    const { engine, saved } = setup({ docs: [file.doc], io: io.io, trust });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(io.writes).toEqual([]);
    expect(saved).toEqual([]);
  });

  // runtime passes no sleep, so the real re-read delay runs.
  it('does not write when the signed checkpoint is tampered with', async () => {
    const file = await remote(1, 'notes/a.md', 'data');
    const roots = await signedRoots([file]);
    const checkpoint = { ...roots.checkpointDoc, gen: 2 };
    const recordStore = new RecordStore();
    const io = fakeIO();
    const saved: SyncState[] = [];
    const state: SyncState = { seq: 0, files: {} };
    const client = {
      async changes() { return { results: [{ id: file.doc._id, doc: file.doc }], last_seq: '1-abc' }; },
      async docsByIds(ids: string[]) { return ids.map(id => id === `cpp:${String(roots.partDoc._id).slice(4)}` ? roots.partDoc : null); },
      async missingIds() { return new Set<string>(); },
      async getDoc(id: string) { return id === 'vault:header' ? roots.headerDoc : id === 'vault:checkpoint' ? checkpoint : null; },
    } as Pick<CouchClient, 'changes' | 'docsByIds' | 'missingIds' | 'getDoc'>;
    const trust = new TrustChecker({ client, vid, authorityPublic: authority.publicKey, keysFor, store: { async load() { return {}; }, async save() {} }, localRecords: () => Promise.resolve(recordStore.localRecords()) });
    const stateStore: SyncStateStore = { async load() { return state; }, async save(s) { saved.push(s); } };
    const engine = new PullEngine({ maxFileBytes: 200 * 1024 * 1024, client, trust, recordStore, stateStore, io: io.io, keysFor });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(io.writes).toEqual([]);
    expect(saved).toEqual([]);
    expect(trust.alarmReason).toBe('checkpoint-signature');
  }, 15000);

  it('reads changes after the checkpoint and accepts its newly visible listed record before coverage', async () => {
    const file = await remote(210, 'notes/race.md', 'arrived after checkpoint read');
    const roots = await signedRoots([file]);
    const calls: string[] = [];
    const f = setupWithRealTrust({
      docs: [file.doc], roots, header, calls,
      clientDocs: ids => ids.map(id => id === file.chunk?._id ? file.chunk! : id === roots.partDoc._id ? roots.partDoc : null),
      changes: async since => {
        const checkpointIndex = calls.indexOf('GET vault:checkpoint');
        expect(checkpointIndex).toBeGreaterThanOrEqual(0);
        calls.push('changes');
        return { results: [{ id: file.doc._id, doc: file.doc }], last_seq: '2-after-checkpoint' };
      },
    });
    const result = await f.engine.pull();
    expect(result).toMatchObject({ status: 'ok', written: 1 });
    expect(f.io.files.get(file.path)).toEqual(file.bytes);
    expect(f.trust.alarmReason).toBeNull();
    expect(calls.indexOf('GET vault:checkpoint')).toBeLessThan(calls.indexOf('changes'));
    expect(f.current.seq).toBe('2-after-checkpoint');
  });

  it('alarms on a checkpoint-listed record withheld from changes without writing', async () => {
    const file = await remote(211, 'notes/withheld.md', 'withheld');
    const roots = await signedRoots([file]);
    const f = setupWithRealTrust({
      docs: [], roots, header,
      changes: async since => ({ results: [], last_seq: since }),
    });
    expect(await f.engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(f.io.writes).toEqual([]);
    expect(f.current.seq).toBe(0);
    expect(f.trust.alarmReason).toBe('coverage');
  });

  it('returns transient without writing or advancing seq when trust is transient', async () => {
    const file = await remote(1, 'notes/a.md', 'data');
    const io = fakeIO();
    const { trust } = fakeTrust('transient');
    const { engine, current, saved } = setup({ docs: [file.doc], io: io.io, trust });
    expect(await engine.pull()).toMatchObject({ status: 'transient', written: 0 });
    expect(current.seq).toBe(0);
    expect(io.writes).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('brakes before 21 overwrites when they exceed a quarter of the vault', async () => {
    const items = await Promise.all(Array.from({ length: 21 }, (_, i) => remote(i + 1, `notes/${i}.md`, `new ${i}`)));
    const existing = Object.fromEntries(await Promise.all(items.map(async item => [item.path, new TextEncoder().encode(`old ${item.path}`)] as const)));
    const state: SyncState = { seq: 8, files: Object.fromEntries(await Promise.all(items.map(async item => [item.fid, { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, existing[item.path]!) }] as const))) };
    const io = fakeIO(existing, 50);
    const { trust } = fakeTrust();
    const { engine, saved } = setup({ docs: items.map(item => item.doc), state, io: io.io, trust });
    expect(await engine.pull()).toMatchObject({ status: 'brake', written: 0 });
    expect(io.writes).toEqual([]);
    expect(saved).toEqual([]);
    expect(state.seq).toBe(8);
  });

  it('does not brake for 21 remote renames of locally edited files', async () => {
    const old = await Promise.all(Array.from({ length: 21 }, (_, i) => remote(i + 1, `notes/old-${i}.md`, `base ${i}`)));
    const renamed = await Promise.all(old.map((item, i) => remote(i + 1, `notes/new-${i}.md`, `remote ${i}`, 2)));
    const local = Object.fromEntries(old.map((item, i) => [item.path, new TextEncoder().encode(`edited ${i}`)]));
    const state: SyncState = { seq: 8, files: Object.fromEntries(await Promise.all(old.map(async item => [item.fid, {
      path: item.path, rev: item.doc._rev, g: 1, kid: 'v1', syncedHash: item.hash,
    }] as const))) };
    const io = fakeIO(local, 50);
    const { engine } = setup({ docs: renamed.map(item => item.doc), io: io.io, state,
      clientDocs: ids => ids.map(id => renamed.find(item => item.chunk?._id === id)?.chunk ?? null) });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'ok', retry: [] });
    expect(result.conflicts).toHaveLength(21);
  });

  it.each([[21, 100], [10, 20]] as const)('does not brake when only one threshold is exceeded (%i overwrites in %i files)', async (total, count) => {
    const items = await Promise.all(Array.from({ length: total }, (_, i) => remote(i + 1, `notes/${i}.md`, `new ${i}`)));
    const existing = Object.fromEntries(await Promise.all(items.map(async item => [item.path, new TextEncoder().encode(`old ${item.path}`)] as const)));
    const state: SyncState = { seq: 8, files: Object.fromEntries(await Promise.all(items.map(async item => [item.fid, { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, existing[item.path]!) }] as const))) };
    const io = fakeIO(existing, count);
    const { engine } = setup({ docs: items.map(item => item.doc), state, io: io.io,
      clientDocs: ids => ids.map(id => items.find(item => item.chunk?._id === id)?.chunk ?? null) });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: total });
    expect(io.writes).toHaveLength(total);
  });

  it('leaves locally changed content untouched', async () => {
    const remoteFile = await remote(1, 'notes/a.md', 'remote');
    const local = new TextEncoder().encode('local');
    const io = fakeIO({ [remoteFile.path]: local });
    const state: SyncState = { seq: 0, files: { [remoteFile.fid]: { path: remoteFile.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: 'different-base' } } };
    const { engine } = setup({ docs: [remoteFile.doc], io: io.io, state });
    expect(await engine.pull()).toMatchObject({ status: 'retry', localChanged: [remoteFile.path], written: 0 });
    expect(io.files.get(remoteFile.path)).toEqual(local);
    expect(io.writes).toEqual([]);
  });

  it('accepts a first-sync retiring-key record listed in the verified checkpoint before coverage', async () => {
    const item = await remote(1, 'notes/a.md', 'data');
    const retiringHeader = { ...header, keys: [{ kid: 'v1', state: 'retiring' as const }, { kid: 'v2', state: 'active' as const }] };
    const roots = await signedRoots([item], retiringHeader);
    const { engine, recordStore, io } = setupWithRealTrust({ docs: [item.doc, item.chunk!], roots, header: retiringHeader });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'ok', written: 1 });
    expect(recordStore.get(item.fid)?.record.g).toBe(1);
    expect(io.files.get(item.path)).toEqual(item.bytes);
  });

  it('validates content with the record key when a different key is active', async () => {
    const item = await remote(1, 'notes/retiring.md', 'retiring-key content');
    const retiringHeader = { ...header, keys: [{ kid: 'v1', state: 'retiring' as const }, { kid: 'v2', state: 'active' as const }] };
    const roots = await signedRoots([item], retiringHeader);
    const { engine, io } = setupWithRealTrust({ docs: [item.doc, item.chunk!], roots, header: retiringHeader });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, damaged: [] });
    expect(io.files.get(item.path)).toEqual(item.bytes);
  });

  it('alarms on coverage when a retiring-key record is not listed in the verified checkpoint', async () => {
    const item = await remote(1, 'notes/a.md', 'data');
    const other = await remote(2, 'notes/b.md', 'other');
    const retiringHeader = { ...header, keys: [{ kid: 'v1', state: 'retiring' as const }, { kid: 'v2', state: 'active' as const }] };
    const roots = await signedRoots([other], retiringHeader);
    const { engine, recordStore, io, trust } = setupWithRealTrust({ docs: [item.doc, item.chunk!], roots, header: retiringHeader });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(recordStore.get(item.fid)).toBeUndefined();
    expect(io.writes).toEqual([]);
    expect(trust.alarmReason).toBe('coverage');
  });

  it('preserves a record rollback alarm raised while accepting a verified retiring record', async () => {
    const prior = await remote(1, 'notes/a.md', 'prior', 2);
    const incoming = await remote(1, 'notes/a.md', 'older', 1);
    const retiringHeader = { ...header, keys: [{ kid: 'v1', state: 'retiring' as const }, { kid: 'v2', state: 'active' as const }] };
    const roots = await signedRoots([incoming], retiringHeader);
    const recordStore = new RecordStore();
    await acceptRecord(prior.doc, { header, keysFor, store: recordStore });
    const { engine, io, trust } = setupWithRealTrust({ docs: [incoming.doc, incoming.chunk!], roots, header: retiringHeader, recordStore });
    expect(await engine.pull()).toMatchObject({ status: 'alarm', written: 0 });
    expect(io.writes).toEqual([]);
    expect(trust.alarmReason).toBe('record-rollback');
  });

  it('does not advance seq after changes transport failure', async () => {
    const { engine, current } = setup({ state: { seq: 'old', files: {} }, changes: async () => { throw new CouchError('network'); } });
    expect(await engine.pull()).toMatchObject({ status: 'transient' });
    expect(current.seq).toBe('old');
  });

  it.each([['auth', 'revoked'], ['forbidden', 'access']] as const)('maps a legacy-path %s refusal to %s', async (kind, reason) => {
    const { trust, alarms } = fakeTrust();
    const { engine } = setup({ trust, changes: async () => { throw new CouchError(kind); } });
    expect(await engine.pull()).toMatchObject({ status: 'alarm' });
    expect(alarms).toEqual([reason]);
  });

  // A trust check that runs onVerified twice, as the recheck and the transient retry do.
  function twiceTrust(between: () => void = () => {}) {
    const verified: VerifiedParts = { legacy: false, checkpoint: {} as never, listed: new Map(), buckets: new Map() };
    const rerunSafe: Array<boolean | undefined> = [];
    const trust = {
      alarmed: false,
      reportAlarm: () => {},
      assertMayChange: () => {},
      async run(hooks: { onVerified: (verified: VerifiedParts, header: HeaderBody) => Promise<void>; rerunSafe?: boolean }) {
        rerunSafe.push(hooks.rerunSafe);
        await hooks.onVerified(verified, header);
        between();
        await hooks.onVerified(verified, header);
        return { status: 'ok' as const, header, checkpoint: {} as never, verified };
      },
    };
    return { trust: trust as unknown as TrustChecker, rerunSafe };
  }

  it('keeps one result per record when onVerified runs twice', async () => {
    const a = await remote(1, 'notes/a.md', 'a');
    const b = await remote(2, 'notes/b.md', 'b');
    const broken = await remote(3, 'notes/c.md', 'c');
    const damaged = { ...broken.doc, ct: damageCiphertext(broken.doc.ct as string) };
    const feed = [a.doc, b.doc, damaged];
    const { trust, rerunSafe } = twiceTrust();
    const { engine } = setup({
      trust, docs: [a.doc, a.chunk!, b.doc, b.chunk!],
      changes: async () => ({ results: feed.map(doc => ({ id: doc._id, doc })), last_seq: '1-abc' }),
    });
    const result = await engine.pull();
    expect(rerunSafe).toEqual([true]);
    expect(result).toMatchObject({ status: 'ok', written: 2, changes: 3, damaged: [broken.fid], retry: [], conflicts: [] });
  });

  it('applies what the second onVerified run read', async () => {
    const first = await remote(1, 'notes/a.md', 'first', 1);
    const second = await remote(1, 'notes/a.md', 'second', 2);
    let doc = first.doc;
    const { trust } = twiceTrust(() => { doc = second.doc; });
    const io = fakeIO();
    const { engine, current } = setup({
      trust, io: io.io, clientDocs: ids => ids.map(id => [first.chunk!, second.chunk!].find(chunk => chunk._id === id) ?? null),
      changes: async () => ({ results: [{ id: doc._id, doc }], last_seq: '1-abc' }),
    });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1, conflicts: [] });
    expect(new TextDecoder().decode(io.files.get('notes/a.md'))).toBe('second');
    expect(current.files[second.fid]?.rev).toBe('2-remote');
  });

  it('reads again instead of alarming when the first coverage check fails', async () => {
    const item = await remote(1, 'notes/a.md', 'data');
    const roots = await signedRoots([item]);
    const events: string[] = [];
    const log = { warn: (ev: string) => { events.push(ev); }, span: () => ({ end: () => {}, fail: () => {} }) } as unknown as Logger;
    let reads = 0;
    const { engine, io, trust } = setupWithRealTrust({
      docs: [item.doc, item.chunk!], roots, header, log,
      changes: async () => ({ results: reads++ === 0 ? [] : [{ id: item.doc._id, doc: item.doc }], last_seq: '1-abc' }),
    });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1 });
    expect(trust.alarmed).toBe(false);
    expect(events).toEqual(['trust.recheck']);
    expect(io.writes).toEqual(['notes/a.md']);
  });

  it.each([
    ['a merge', 'one local\ntwo\nthree\n', 'toctou'],
    ['a plain update', 'one\ntwo\nthree\n', 'local-changed-during-apply'],
  ])('holds %s when the file changes as it is written', async (_name, local, reason) => {
    const base = 'one\ntwo\nthree\n';
    const item = await remote(1, 'notes/a.md', 'one\ntwo\nthree remote\n', 2);
    const io = fakeIO({ 'notes/a.md': new TextEncoder().encode(local) });
    io.io.replace = async () => false;
    const state: SyncState = { seq: 0, files: { [item.fid]: { path: 'notes/a.md', rev: '1-old', g: 1, kid: 'v1', syncedHash: await contentHash(keys, new TextEncoder().encode(base)) } } };
    const { engine } = setup({ docs: [item.doc, item.chunk!], io: io.io, state, baseTexts: { [item.fid]: base } });
    const result = await engine.pull();
    expect(result).toMatchObject({ status: 'retry', heldReasons: { [item.fid]: reason }, merged: [] });
    expect(new TextDecoder().decode(io.files.get('notes/a.md'))).toBe(local);
    expect(io.writes).toEqual([]);
  });

  it('does not brake when a re-read of lost records changes no file', async () => {
    const items = await Promise.all(Array.from({ length: 25 }, (_, i) => remote(i + 1, `notes/${i}.md`, `text ${i}`)));
    const io = fakeIO(Object.fromEntries(items.map(item => [item.path, item.bytes])));
    const state: SyncState = { seq: 0, files: Object.fromEntries(items.map(item => [item.fid, { path: item.path, rev: '1-remote', g: 1, kid: 'v1', syncedHash: item.hash }])) };
    const { engine } = setup({ docs: items.flatMap(item => [item.doc, item.chunk!]), io: io.io, state });
    expect(await engine.pull()).toMatchObject({ status: 'ok', written: 0 });
    expect(io.writes).toEqual([]);
  });

  describe('a write cut short by a crash', () => {
    const old = 'one\ntwo\nthree\nfour\nfive\nsix\n';
    const next = old.replace('two', 'two remote');
    // The write stopped after "three": the lost tail looks like a local delete, which would merge cleanly.
    const torn = next.slice(0, next.indexOf('four'));
    const hashOf = (text: string) => contentHash(keys, new TextEncoder().encode(text));
    const crashed = async () => {
      const item = await remote(1, 'notes/a.md', next, 2);
      const state: SyncState = { seq: 0, files: { [item.fid]: { path: 'notes/a.md', rev: '1-old', g: 1, kid: 'v1', syncedHash: await hashOf(old), applying: item.hash } } };
      return { item, state, io: fakeIO({ 'notes/a.md': new TextEncoder().encode(torn) }) };
    };

    it('keeps both versions instead of merging the torn file', async () => {
      const { item, state, io } = await crashed();
      (io.io as VaultIO & { mtime(path: string): Promise<number> }).mtime = async () => Number.MAX_SAFE_INTEGER;
      const { engine, current } = setup({ docs: [item.doc, item.chunk!], io: io.io, state, baseTexts: { [item.fid]: old } });
      const result = await engine.pull();
      expect(result).toMatchObject({ status: 'ok', conflicts: ['notes/a.md'], merged: [] });
      // The torn file's mtime is the newer one; the full remote text still takes the note's name.
      expect(new TextDecoder().decode(io.files.get('notes/a.md'))).toBe(next);
      const texts = [...io.files.values()].map(bytes => new TextDecoder().decode(bytes));
      expect(texts.sort()).toEqual([next, torn].sort());
      expect(current.files[item.fid]!.applying).toBeUndefined();
    });

    it('keeps the marker while the file cannot be resolved', async () => {
      const { item, state, io } = await crashed();
      const { engine, current } = setup({ docs: [item.doc], io: io.io, state, baseTexts: { [item.fid]: old } });
      expect(await engine.pull()).toMatchObject({ status: 'retry', heldReasons: { [item.fid]: 'missing-chunk' } });
      expect(current.files[item.fid]!.applying).toBeDefined();
    });

    it('saves the marker before it writes, and drops it afterwards', async () => {
      const item = await remote(1, 'notes/a.md', next, 2);
      const io = fakeIO({ 'notes/a.md': new TextEncoder().encode(old) });
      const state: SyncState = { seq: 0, files: { [item.fid]: { path: 'notes/a.md', rev: '1-old', g: 1, kid: 'v1', syncedHash: await hashOf(old) } } };
      const { engine, current, saved } = setup({ docs: [item.doc, item.chunk!], io: io.io, state });
      expect(await engine.pull()).toMatchObject({ status: 'ok', written: 1 });
      expect(saved[0]!.files[item.fid]!.applying).toBe(item.hash);
      expect(current.files[item.fid]!.applying).toBeUndefined();
    });
  });

  describe('local hash check before download (P3)', () => {
    const chunkFetches = (fetched: string[][]) => fetched.flat().filter(id => id.startsWith('c:'));
    const run = async (local: Uint8Array | undefined, trackedBase = false) => {
      const item = await remote(120, 'notes/p3.md', 'remote text\n', 2);
      const io = fakeIO(local ? { [item.path]: local } : {});
      const fetched: string[][] = [];
      const docs = new Map([[item.doc._id, item.doc], [item.chunk!._id, item.chunk!]]);
      const state: SyncState = { seq: 0, files: trackedBase ? { [item.fid]: { path: item.path, rev: '1-old', g: 1, kid: 'v1', syncedHash: 'old' } } : {} };
      const f = setup({ docs: [item.doc, item.chunk!], io: io.io, state, clientDocs: ids => { fetched.push(ids); return ids.map(id => docs.get(id) ?? null); } });
      const result = await f.engine.pull();
      return { item, io, fetched, result, current: f.current };
    };

    it('does not download a body when the local file already has the record hash', async () => {
      const { item, io, fetched, result, current } = await run(new TextEncoder().encode('remote text\n'));
      expect(result).toMatchObject({ status: 'ok', retry: [], conflicts: [] });
      expect(chunkFetches(fetched)).toEqual([]);
      expect(io.writes).toEqual([]);
      expect(current.files[item.fid]).toMatchObject({ path: item.path, syncedHash: item.hash, g: 2 });
    });

    it('downloads the body when the local file hash differs', async () => {
      const { item, io, fetched, result } = await run(new TextEncoder().encode('different local\n'));
      expect(result).toMatchObject({ status: 'ok', retry: [], conflicts: [item.path] });
      expect(chunkFetches(fetched)).toEqual([`c:${item.record.ch[0]}`]);
      expect([...io.files.values()].some(bytes => bytes.length === item.bytes.length && bytes.every((v, i) => v === item.bytes[i]))).toBe(true);
    });

    it('downloads the body when the local file is missing', async () => {
      const { item, io, fetched, result } = await run(undefined);
      expect(result).toMatchObject({ status: 'ok', written: 1, retry: [] });
      expect(chunkFetches(fetched)).toEqual([`c:${item.record.ch[0]}`]);
      expect(io.files.get(item.path)).toEqual(item.bytes);
    });

    it('does not download a renamed file whose old path already has the record hash', async () => {
      const prior = await remote(121, 'notes/old.md', 'same text\n');
      const moved = await remote(121, 'notes/new.md', 'same text\n', 2);
      const io = fakeIO({ [prior.path]: prior.bytes });
      const fetched: string[][] = [];
      const state: SyncState = { seq: 0, files: { [prior.fid]: { path: prior.path, rev: prior.doc._rev, g: 1, kid: 'v1', syncedHash: prior.hash } } };
      const f = setup({ docs: [moved.doc, moved.chunk!], io: io.io, state, clientDocs: ids => { fetched.push(ids); return ids.map(() => null); } });
      expect(await f.engine.pull()).toMatchObject({ status: 'ok', retry: [] });
      expect(chunkFetches(fetched)).toEqual([]);
      expect(io.files.get(moved.path)).toEqual(moved.bytes);
      expect(io.files.has(prior.path)).toBe(false);
    });
  });
});
