import { describe, expect, it, vi } from 'vitest';
import { b32, b64u, deriveKeySet, exportPublicRaw, generateAuthorityKey, newVaultId, newVaultKey, signCheckpoint, signHeader } from '../../packages/sync-format/src/index.js';
import { ctDigest, openFileRecord, sealFileRecord, type FileRecord } from '../../packages/sync-format/src/records.js';
import { bucketOf, entryDigest, sealPart, type PartEntry } from '../../packages/sync-format/src/checkpoint.js';
import { memoryFileStore } from '../src/file-store.js';
import { CouchClient } from '../src/couch.js';
import { createStatusChannel } from '../src/status-channel.js';
import { emptyStatus } from '../src/status.js';
import { signMarker } from '../../packages/sync-format/src/status.js';
import { createRuntime } from '../src/runtime.js';
import { PullEngine } from '../src/pull.js';
import type { SyncSettings } from '../src/settings.js';
import type { Transport } from '../src/transport.js';
import type { VaultIO } from '../src/vault-io.js';
import type { Logger } from '../src/log.js';
import { queue, settle, world } from '../test-support/devices.js';

type PullResult = Awaited<ReturnType<PullEngine['pull']>>;

const vidBytes = newVaultId();
const vid = b32(vidBytes);
const vaultKey = newVaultKey();
const nextVaultKey = newVaultKey();
const kid = 'v1';
const deviceId = b32(Uint8Array.from([4, ...Array(15).fill(0)]));
const settings: SyncSettings = { couchUrl: 'https://couch.test', dbName: 'vault', username: 'device', vaultId: vid, deviceName: 'test', deviceId: '', ovid: '' };

async function fixture() {
  const authority = await generateAuthorityKey();
  const header = { vid, gen: 1, at: 1, keys: [{ kid, state: 'active' as const }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } };
  const roots = new Map<string, unknown>([
    ['vault:header', await signHeader(authority.privateKey, header)],
    ['vault:checkpoint', await signCheckpoint(authority.privateKey, { vid, gen: 1, headerGen: 1, at: 1, count: 0, parts: Array(256).fill('') })],
  ]);
  const docs = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  const since: Array<string | number> = [];
  let active = 0;
  let maxActive = 0;
  let delayChanges = false;
  let writes = 0;
  let changeDocs: Record<string, unknown>[] = [];
  let failedHeaders = 0;
  const transport: Transport = {
    async request(req) {
      active++;
      maxActive = Math.max(maxActive, active);
      calls.push(`${req.method} ${req.url}`);
      try {
        if (delayChanges && req.url.includes('/_changes')) await new Promise(resolve => setTimeout(resolve, 20));
        const url = new URL(req.url);
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
        if (req.method === 'GET' && id === 'vault:header' && failedHeaders > 0) {
          failedHeaders--;
          return { status: 500, json: { error: 'server_error' }, text: '' };
        }
        if (req.method === 'GET' && id === '_changes') {
          const seq = url.searchParams.get('since') ?? '0';
          since.push(/^\d+$/.test(seq) ? Number(seq) : seq);
          return { status: 200, json: { results: changeDocs.map(doc => ({ doc })), last_seq: 7 }, text: '' };
        }
        if (req.method === 'GET') return { status: roots.has(id) ? 200 : 404, json: roots.get(id) ?? { error: 'not_found' }, text: '' };
        if (req.method === 'POST') {
          const body = JSON.parse(req.body ?? '{}') as { keys: string[] };
          return { status: 200, json: { rows: body.keys.map(key => docs.has(key) ? { id: key, doc: docs.get(key) } : { key, error: 'not_found' }) }, text: '' };
        }
        writes++;
        const doc = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        docs.set(String(doc._id), doc);
        return { status: 201, json: { ok: true, id: doc._id, rev: `rev-${writes}` }, text: '' };
      } finally { active--; }
    },
  };
  const vaultFiles = new Map<string, Uint8Array>([['notes/a.md', new TextEncoder().encode('before')]]);
  const io: VaultIO = {
    async fileCount() { return vaultFiles.size; },
    async exists(path) { return vaultFiles.has(path); },
    async read(path) { const value = vaultFiles.get(path); if (!value) throw new Error('missing'); return value.slice(); },
    async write(path, bytes) { vaultFiles.set(path, bytes.slice()); },
    async trash(path) { vaultFiles.delete(path); },
    async trashLocal(path) { throw new Error(`unused ${path}`); },
  };
  const secrets = {
    get(name: string) {
      if (name === 'password') return 'secret-pass';
      if (name === 'vaultKeys') return JSON.stringify({ [kid]: b64u(vaultKey), v2: b64u(nextVaultKey) });
      if (name === 'authorityPublic') return b64u(awaitPublic);
      return null;
    },
  };
  const awaitPublic = new Uint8Array(await exportPublicRaw(authority.publicKey));
  const files = memoryFileStore();
  const makeRuntime = (onChanged?: (paths: string[]) => void, onPulled?: (result: PullResult) => void, extra: Partial<Parameters<typeof createRuntime>[0]> = {}) => createRuntime({ settings, secrets, files, io, transport, now: () => 100, deviceId, maxFileBytes: 200 * 1024 * 1024, ...(onChanged ? { onChanged } : {}), ...(onPulled ? { onPulled } : {}), ...extra });
  return { authority, transport, roots, docs, calls, since, io, vaultFiles, files, makeRuntime, set changeDocs(value: Record<string, unknown>[]) { changeDocs = value; }, set delay(value: boolean) { delayChanges = value; }, set failHeaders(value: number) { failedHeaders = value; }, get writes() { return writes; }, get maxActive() { return maxActive; } };
}

describe('runtime', () => {
  it('forwards merged paths to onChanged after a pull', async () => {
    const f = await fixture();
    const changed = vi.fn();
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockResolvedValue({
      status: 'ok', written: 2, skippedLarge: 0, trashed: 0, pendingDeletes: [], localChanged: [], merged: ['one.md', 'two.md'],
      restored: [], conflicts: ['three.md'], moved: ['copy.md'], retry: [], damaged: [], collisions: [],
    });
    try {
      const runtime = f.makeRuntime(changed);
      await runtime.pull();
      expect(changed).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledWith(['one.md', 'two.md', 'three.md', 'copy.md']);
    } finally {
      pull.mockRestore();
    }
  });
  it('forwards preserved local deletes separately to onChanged', async () => {
    const f = await fixture();
    const changed = vi.fn();
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockResolvedValue({
      status: 'ok', written: 0, skippedLarge: 0, trashed: 0, pendingDeletes: ['gone.md'], localChanged: [],
      retry: [], damaged: [], collisions: [],
    });
    try {
      await f.makeRuntime(changed).pull();
      expect(changed).toHaveBeenCalledWith([], ['gone.md']);
    } finally { pull.mockRestore(); }
  });
  it('drain resolves only when the pull in flight is done', async () => {
    const f = await fixture();
    let finish!: () => void;
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ status: 'ok', written: 0, skippedLarge: 0, trashed: 0, pendingDeletes: [], localChanged: [], retry: [], damaged: [], collisions: [] });
    }));
    try {
      const runtime = f.makeRuntime();
      const order: string[] = [];
      const pulled = runtime.pull().then(() => { order.push('pull'); });
      await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
      runtime.stop();
      const drained = runtime.drain().then(() => { order.push('drain'); });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(order).toEqual([]);
      finish();
      await Promise.all([pulled, drained]);
      expect(order).toEqual(['pull', 'drain']);
    } finally { pull.mockRestore(); }
  });
  it('reports missing setting and secret names only', () => {
    const files = memoryFileStore();
    const runtime = createRuntime({
      settings: { ...settings, couchUrl: '', username: '' },
      secrets: { get: name => name === 'password' ? null : 'present-secret' },
      files, io: {} as VaultIO, transport: {} as Transport, now: () => 0, deviceId, maxFileBytes: 200 * 1024 * 1024,
    });
    expect(runtime.ready()).toEqual({ ok: false, missing: ['couchUrl', 'username', 'password'] });
  });

  it('requires HTTPS except for local CouchDB hosts', () => {
    const make = (couchUrl: string) => createRuntime({ settings: { ...settings, couchUrl }, secrets: { get: () => 'present' }, files: memoryFileStore(), io: {} as VaultIO, transport: {} as Transport, now: () => 0, deviceId, maxFileBytes: 200 * 1024 * 1024 });
    expect(make('http://couch.test').ready()).toEqual({ ok: false, missing: ['couchUrl (https required)'] });
    for (const url of ['http://localhost:5984', 'http://127.0.0.1:5984', 'http://[::1]:5984']) expect(make(url).ready()).toEqual({ ok: true });
  });

  it('pulls, pushes changed content, and persists its three stores', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect(runtime.ready()).toEqual({ ok: true });
    expect((await runtime.pull()).status).toBe('ok');
    await (f.io as VaultIO).write('notes/a.md', new TextEncoder().encode('after'), 101);
    const pushed = await runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(pushed).toMatchObject({ status: 'pushed' });
    expect([...f.files.files.keys()].sort()).toEqual([`bases/${pushed.fid}.txt`, 'records.json', 'seen.json', 'sync-state.json'].sort());
    expect(f.docs.has(`f:${b32(new Uint8Array(16))}`)).toBe(false);
    expect([...f.docs.values()].some(doc => doc.t === 'f')).toBe(true);
  });

  it('pushes without coverage checking records another device wrote after the last pull', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect((await runtime.pull()).status).toBe('ok');
    const keys = await deriveKeySet(vaultKey, vidBytes, kid);
    // The listed entry names a record the server really holds (checkpoint.ts checkCoverage), so the checkpoint is valid.
    await f.io.write('notes/other.md', new TextEncoder().encode('other'), 100);
    expect((await runtime.push({ kind: 'upsert', path: 'notes/other.md' })).status).toBe('pushed');
    const otherDoc = [...f.docs.values()].find(doc => doc.t === 'f') as Parameters<typeof entryDigest>[0];
    const listed: PartEntry = { fid: String(otherDoc._id).slice(2), g: 1, digest: await entryDigest(otherDoc) };
    const bucket = bucketOf(listed.fid);
    const part = await sealPart(keys, bucket, [listed]);
    f.docs.set(String(part.doc._id), part.doc as Record<string, unknown>);
    f.roots.set('vault:checkpoint', await signCheckpoint(f.authority.privateKey, {
      vid, gen: 2, headerGen: 1, at: 2, count: 1,
      parts: Array.from({ length: 256 }, (_, index) => index === bucket ? part.id : ''),
    }));
    f.calls.length = 0;
    await f.io.write('notes/a.md', new TextEncoder().encode('local unrelated edit'), 101);
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect(runtime.trustStatus()).toMatchObject({ alarmed: false, reason: null });
    expect(f.calls.some(call => call.includes(encodeURIComponent('vault:checkpoint')))).toBe(false);
    expect(f.calls.filter(call => call.includes(encodeURIComponent('vault:header')))).toHaveLength(2); // before the push, and after its record write
  });

  it('reports an own write that stays out of the signed checkpoint for 15 minutes', async () => {
    const f = await fixture();
    let clock = 0;
    const warns: unknown[] = [];
    const log = {
      log() {}, debug() {}, info() {}, error() {}, async flush() {},
      warn: (ev: string, fields: unknown) => { if (ev === 'checkpoint.own-write-unlisted') warns.push(fields); },
      child: (): Logger => log, span: () => ({ end() {}, fail() {} }),
    } as unknown as Logger;
    const runtime = f.makeRuntime(undefined, undefined, { now: () => clock, log });
    const pushed = await runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    clock = 15 * 60_000;
    expect((await runtime.pull()).unlistedOwnWrites).toBeUndefined();
    clock = 16 * 60_000;
    expect((await runtime.pull()).unlistedOwnWrites).toEqual([pushed.fid]);
    expect((await runtime.pull()).unlistedOwnWrites).toEqual([pushed.fid]);
    expect(warns).toEqual([{ fids: [pushed.fid], count: 1 }]);
    const doc = f.docs.get(`f:${pushed.fid}`) as Parameters<typeof entryDigest>[0];
    const listed: PartEntry = { fid: pushed.fid!, g: 1, digest: await entryDigest(doc) };
    const bucket = bucketOf(listed.fid);
    const part = await sealPart(await deriveKeySet(vaultKey, vidBytes, kid), bucket, [listed]);
    f.docs.set(String(part.doc._id), part.doc as Record<string, unknown>);
    f.roots.set('vault:checkpoint', await signCheckpoint(f.authority.privateKey, {
      vid, gen: 2, headerGen: 1, at: 2, count: 1,
      parts: Array.from({ length: 256 }, (_, index) => index === bucket ? part.id : ''),
    }));
    const after = await runtime.pull();
    expect(after).toMatchObject({ status: 'ok' });
    expect(after.unlistedOwnWrites).toBeUndefined();
  });

  it('refreshes the header before push and seals with its newer active key', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect((await runtime.pull()).status).toBe('ok');
    f.roots.set('vault:header', await signHeader(f.authority.privateKey, {
      vid, gen: 2, at: 2,
      keys: [{ kid, state: 'retired' }, { kid: 'v2', state: 'active' }],
      chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 },
    }));
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    const pushedRecord = [...f.docs.values()].filter(doc => doc.t === 'f').at(-1)!;
    expect(pushedRecord.kid).toBe('v2');
  });

  it('re-sends a record under the new key when the vault key rotates during the push', async () => {
    const f = await fixture();
    const request = f.transport.request.bind(f.transport);
    let rotated = false;
    f.transport.request = async req => {
      if (!rotated && req.method === 'PUT' && req.url.includes(encodeURIComponent('f:'))) {
        rotated = true;
        f.roots.set('vault:header', await signHeader(f.authority.privateKey, {
          vid, gen: 2, at: 2, keys: [{ kid, state: 'retiring' }, { kid: 'v2', state: 'active' }],
          chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 },
        }));
      }
      return request(req);
    };
    const pushed = await f.makeRuntime().push({ kind: 'upsert', path: 'notes/a.md' });
    expect(pushed).toMatchObject({ status: 'pushed' });
    const doc = f.docs.get(`f:${pushed.fid}`)!;
    expect(doc.kid).toBe('v2');
    const keys = await deriveKeySet(nextVaultKey, vidBytes, 'v2');
    expect((await openFileRecord(doc as Parameters<typeof openFileRecord>[0], () => keys)).record.g).toBe(2);
  });

  it('re-sends a rename under the new key on retry when the check after the push fails', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    const pushed = await runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    f.vaultFiles.set('notes/b.md', f.vaultFiles.get('notes/a.md')!);
    f.vaultFiles.delete('notes/a.md');
    const request = f.transport.request.bind(f.transport);
    let rotated = false;
    let offline = false;
    f.transport.request = async req => {
      if (!rotated && req.method === 'PUT' && req.url.includes(encodeURIComponent('f:'))) {
        rotated = true;
        offline = true;
        f.roots.set('vault:header', await signHeader(f.authority.privateKey, {
          vid, gen: 2, at: 2, keys: [{ kid, state: 'retiring' }, { kid: 'v2', state: 'active' }],
          chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 },
        }));
        return request(req);
      }
      if (offline) throw new Error('network down');
      return request(req);
    };
    const rename = { kind: 'rename', from: 'notes/a.md', to: 'notes/b.md' } as const;
    expect(await runtime.push(rename)).toMatchObject({ status: 'transient', reason: 'header-transient' });
    offline = false;
    expect(await runtime.push(rename)).toMatchObject({ status: 'pushed', fid: pushed.fid });
    expect(f.docs.get(`f:${pushed.fid}`)!.kid).toBe('v2');
  }, 30_000);

  it('reports a conflict copy made by a mint pull through onPulled', async () => {
    const f = await fixture();
    const originalPull = PullEngine.prototype.pull;
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockImplementation(async function (this: PullEngine) {
      return { ...(await originalPull.call(this)), conflicts: ['notes/new (conflict, test).md'] };
    });
    const onPulled = vi.fn();
    try {
      const runtime = f.makeRuntime(undefined, onPulled);
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
      expect(onPulled).toHaveBeenCalledTimes(1);
      expect(onPulled).toHaveBeenCalledWith(expect.objectContaining({ conflicts: ['notes/new (conflict, test).md'] }));
    } finally { pull.mockRestore(); }
  });

  it('reports a braked mint pull as brake through onPulled, and still pushes', async () => {
    const f = await fixture();
    const originalPull = PullEngine.prototype.pull;
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockImplementation(async function (this: PullEngine) {
      return { ...(await originalPull.call(this)), status: 'brake' as const, brakeItems: [] };
    });
    const onPulled = vi.fn();
    try {
      const runtime = f.makeRuntime(undefined, onPulled);
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
      expect(onPulled).toHaveBeenCalledWith(expect.objectContaining({ status: 'brake' }));
    } finally { pull.mockRestore(); }
  });

  it('a throwing onPulled does not fail the push', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime(undefined, () => { throw new Error('boom'); });
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
  });

  it('pulls once before the first push to establish an accepted baseline', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
    expect(f.calls.filter(call => call.includes('/_changes'))).toHaveLength(1);
    const headerRead = f.calls.findIndex(call => call.includes(encodeURIComponent('vault:header')));
    const changesRead = f.calls.findIndex(call => call.includes('/_changes'));
    expect(headerRead).toBeGreaterThanOrEqual(0);
    expect(changesRead).toBeGreaterThan(headerRead);
  });

  it.each(['retry', 'brake'] as const)('allows an unrelated push after a pull returns %s', async status => {
    const f = await fixture();
    const originalPull = PullEngine.prototype.pull;
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockImplementation(async function (this: PullEngine) {
      const result = await originalPull.call(this);
      return { ...result, status, localChanged: ['notes/held.md'], retry: ['held-fid'] };
    });
    try {
      const runtime = f.makeRuntime();
      expect((await runtime.pull()).status).toBe(status);
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'pushed' });
      // The push is a new name, so it pulls first: the earlier pull and this one are both expected.
      expect(pull).toHaveBeenCalledTimes(2);
    } finally { pull.mockRestore(); }
  });

  it('does not push after an alarm pull', async () => {
    const f = await fixture();
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockResolvedValue({
      status: 'alarm', written: 0, skippedLarge: 0, trashed: 0, pendingDeletes: [], localChanged: [],
      retry: [], damaged: [], collisions: [],
    });
    try {
      const runtime = f.makeRuntime();
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'alarm', reason: expect.any(String), detail: expect.any(String) });
      expect(f.writes).toBe(0);
    } finally { pull.mockRestore(); }
  });

  it('returns transient for a transient header refresh without latching trust', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect((await runtime.pull()).status).toBe('ok');
    f.failHeaders = 3;
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'transient', reason: expect.any(String), detail: expect.any(String) });
    expect(runtime.trustStatus()).toMatchObject({ alarmed: false, reason: null });
  });

  it('updates the persisted merge base after push and removes it for oversized text', async () => {
    const f = await fixture();
    const runtime = f.makeRuntime();
    expect((await runtime.pull()).status).toBe('ok');
    await f.io.write('notes/a.md', new TextEncoder().encode('pushed content'), 101);
    const pushed = await runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(pushed).toMatchObject({ status: 'pushed' });
    expect(f.files.files.get(`bases/${pushed.fid}.txt`)).toBe('pushed content');

    await f.io.write('notes/a.md', new Uint8Array(5 * 1024 * 1024 + 1).fill(97), 102);
    const oversized = await runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    expect(oversized).toMatchObject({ status: 'pushed' });
    expect(f.files.files.has(`bases/${oversized.fid}.txt`)).toBe(false);
  });

  it('serializes a pull and push started together', async () => {
    const f = await fixture();
    f.delay = true;
    const runtime = f.makeRuntime();
    const results = await Promise.all([runtime.pull(), runtime.push({ kind: 'upsert', path: 'notes/a.md' })]);
    expect(results.map(result => result.status)).toEqual(['ok', 'pushed']);
    expect(f.maxActive).toBe(1);
    const changes = f.calls.filter(call => call.includes('/_changes'));
    // The push is a new name and pulls first, so the pull and the push's pull are both expected.
    expect(changes).toHaveLength(2);
  });

  // runtime passes no sleep, so the real re-read delay runs.
  it('does not write remotely when trust alarms', async () => {
    const f = await fixture();
    const checkpoint = f.roots.get('vault:checkpoint') as Record<string, unknown>;
    f.roots.set('vault:checkpoint', { ...checkpoint, sig: 'AA' });
    const runtime = f.makeRuntime();
    expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' })).toMatchObject({ status: 'alarm', reason: expect.any(String), detail: expect.any(String) });
    expect(f.writes).toBe(0);
    expect(runtime.trustStatus()).toMatchObject({ alarmed: true, reason: 'checkpoint-signature' });
  }, 15000);

  it('keeps the sequence and record generation across runtimes', async () => {
    const f = await fixture();
    const first = f.makeRuntime();
    await first.pull();
    await first.push({ kind: 'upsert', path: 'notes/a.md' });
    const second = f.makeRuntime();
    expect((await second.pull()).status).toBe('ok');
    expect(f.since.at(-1)).toBe(7);
    await (f.io as VaultIO).write('notes/a.md', new TextEncoder().encode('next'), 101);
    await second.push({ kind: 'upsert', path: 'notes/a.md' });
    const record = [...f.docs.values()].filter(doc => doc.t === 'f').at(-1)!;
    const keys = await deriveKeySet(vaultKey, vidBytes, kid);
    expect((await openFileRecord(record as never, () => keys)).record.g).toBe(2);
  });

  it('keeps a record-fork alarm latched until a successful pull', async () => {
    const f = await fixture();
    const keys = await deriveKeySet(vaultKey, vidBytes, kid);
    const record: FileRecord = { g: 1, p: 'notes/a.md', k: 'text', s: 0, mt: 1, ctm: 1, h: 'A'.repeat(43), ch: [], d: false, dv: deviceId, at: 1 };
    const sealed = await sealFileRecord(keys, b32(Uint8Array.from([3, ...Array(15).fill(0)])), record);
    const cipher = await ctDigest(sealed);
    const sealedId = String(sealed._id);
    f.files.files.set('records.json', JSON.stringify([{ fid: sealedId.slice(2), g: 1, ctDigest: cipher, digest: await entryDigest(sealed), path: 'notes/a.md', d: false }]));
    const forkRecord = await sealFileRecord(keys, sealedId.slice(2), { ...record, mt: 2 });
    f.changeDocs = [forkRecord];
    const runtime = f.makeRuntime();
    expect((await runtime.pull()).status).toBe('alarm');
    expect(runtime.trustStatus()).toMatchObject({ alarmed: true, reason: 'record-fork' });
    expect(await runtime.push({ kind: 'upsert', path: 'notes/other.md' })).toMatchObject({ status: 'alarm', reason: expect.any(String), detail: expect.any(String) });
    expect(f.writes).toBe(0);
  });

  it('alarms on corrupt persisted stores without writing', async () => {
    // Only the trust floor fails closed; records.json and sync-state.json are rebuilt (below).
    for (const [name, invalid] of [['seen.json', '{"header":{"gen":0}}']] as const) {
      const f = await fixture();
      f.files.files.set(name, invalid);
      const runtime = f.makeRuntime();
      expect((await runtime.pull()).status, name).toBe('alarm');
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' }), name).toMatchObject({ status: 'alarm', reason: name });
      expect(f.writes, name).toBe(0);
      expect(f.files.files.get(name), name).toBe(invalid);
      expect([...f.files.files.keys()]).toEqual([name]);
    }
  });

  it('does not reset malformed JSON to empty stores', async () => {
    for (const name of ['seen.json']) {
      const f = await fixture();
      f.files.files.set(name, '{ definitely corrupt');
      const runtime = f.makeRuntime();
      expect((await runtime.pull()).status, name).toBe('alarm');
      expect(await runtime.push({ kind: 'upsert', path: 'notes/a.md' }), name).toMatchObject({ status: 'alarm', reason: name });
      expect(f.writes, name).toBe(0);
      expect([...f.files.files.keys()]).toEqual([name]);
    }
  });

  it('names a corrupt store in the alarm and retries initialization after repair', async () => {
    const f = await fixture();
    f.files.files.set('seen.json', '{ definitely corrupt');
    const runtime = f.makeRuntime();
    expect(await runtime.pull()).toMatchObject({ status: 'alarm', reason: 'seen.json' });
    f.files.files.set('seen.json', '{}');
    expect((await runtime.pull()).status).toBe('ok');
  });
});

describe('changes queued at quit', () => {
  it('the startup scan finds a merge result whose queued push was lost', async () => {
    const { slatio, a, b } = await world('quit-queue');
    a.io.setText('notes/a.md', 'one\ntwo\nthree\nfour\nfive\n');
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    b.io.setText('notes/a.md', 'one\ntwo\nthree\nfour\nfive remote\n');
    expect((await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).toBe('pushed');
    a.io.setText('notes/a.md', 'one local\ntwo\nthree\nfour\nfive\n');
    const merged = 'one local\ntwo\nthree\nfour\nfive remote\n';
    expect(await a.runtime.pull()).toMatchObject({ status: 'ok', merged: ['notes/a.md'] });
    // Nothing is queued: only the scan can find the merge result.
    const scan = await a.runtime.scanLocal();
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/a.md' }]);
    expect((await a.runtime.push(scan.changes[0]!)).status).toBe('pushed');
    expect((await b.runtime.pull()).status).toBe('ok');
    expect(b.io.text('notes/a.md')).toBe(merged);
  });
});

describe('damaged or lost local stores', () => {
  // One note pushed and served back by the feed, as after a full sync.
  async function synced() {
    const f = await fixture();
    const pushed = await f.makeRuntime().push({ kind: 'upsert', path: 'notes/a.md' });
    const rev = (JSON.parse(f.files.files.get('sync-state.json')!) as { files: Record<string, { rev: string }> }).files[pushed.fid!]!.rev;
    f.changeDocs = [...f.docs.values()].filter(doc => doc.t === 'f').map(doc => ({ ...doc, _rev: rev }));
    (f.io as VaultIO).listFiles = async () => [...f.vaultFiles.keys()];
    const resets: unknown[] = [];
    const log: Logger = {
      log() {}, debug() {}, info() {}, error() {}, async flush() {},
      warn: (ev: string, fields: unknown) => { if (ev === 'store.reset') resets.push(fields); },
      child: (): Logger => log, span: () => ({ end() {}, fail() {} }),
    } as unknown as Logger;
    return { f, fid: pushed.fid!, resets, runtime: f.makeRuntime(undefined, undefined, { log, scanSleep: async () => {} }) };
  }

  it('keeps the feed position when records.json holds only newer-version markers', async () => {
    const f = await fixture();
    f.files.files.set('records.json', JSON.stringify([{ fid: b32(Uint8Array.from([4, ...Array(15).fill(0)])), newer: true }]));
    f.files.files.set('sync-state.json', JSON.stringify({ seq: 7, files: {} }));
    await f.makeRuntime().scanLocal();
    expect(JSON.parse(f.files.files.get('sync-state.json')!)).toMatchObject({ seq: 7 });
  });

  it('rebuilds a lost records.json and still sends an offline edit', async () => {
    const { f, fid, runtime } = await synced();
    f.files.files.delete('records.json');
    f.vaultFiles.set('notes/a.md', new TextEncoder().encode('edited offline'));
    expect(await runtime.scanLocal()).toMatchObject({ status: 'ok', changes: [{ kind: 'upsert', path: 'notes/a.md' }] });
    expect((JSON.parse(f.files.files.get('records.json')!) as Array<{ fid: string }>).map(row => row.fid)).toEqual([fid]);
  });

  it.each([
    ['records.json', '{broken'], ['records.json', '{}'], ['records.json', '{"files":[]}'],
    ['sync-state.json', '{broken'], ['sync-state.json', '{}'], ['sync-state.json', '{"seq":0,"files":[]}'],
  ])('resets a damaged %s (%s) and syncs on', async (name, damaged) => {
    const { f, fid, resets, runtime } = await synced();
    f.files.files.set(name, damaged);
    const before = [...f.vaultFiles];
    const result = await runtime.pull();
    expect(result).toMatchObject({ status: 'ok' });
    expect(result.conflicts).toEqual([]);
    expect(resets).toEqual([{ file: name }]);
    expect([...f.vaultFiles]).toEqual(before);
    expect(JSON.parse(f.files.files.get('records.json')!)).toHaveLength(1);
    expect(Object.keys((JSON.parse(f.files.files.get('sync-state.json')!) as { files: object }).files)).toEqual([fid]);
  });
});

describe('device status channel and sync', () => {
  const statusId = `st:${deviceId}`;
  const marker = (authority: CryptoKeyPair) => signMarker(authority.privateKey, { managed: true, minWriteSeconds: 300, latestPlugin: '0.5.0', minPlugin: '0.4.0', issuedAt: '2026-11-26T00:00:00.000Z' });

  it('pull ignores sm:, st: and sn: documents', async () => {
    const f = await fixture();
    const plain = await fixture();
    const expected = await plain.makeRuntime().pull();

    f.roots.set('sm:slatio', await marker(f.authority));
    f.changeDocs = [
      await marker(f.authority) as unknown as Record<string, unknown>,
      { _id: statusId, t: 'st', v: 1, kid, n: 'AAAA', ct: 'AAAA' },
      { _id: `sn:${deviceId}`, t: 'sn', v: 1, kid, n: 'AAAA', ct: 'AAAA', sig: 'AAAA' },
    ];
    const result = await f.makeRuntime().pull();
    // `changes` is the raw feed count (logging only); every sync outcome must match.
    expect({ ...result, changes: 0 }).toEqual({ ...expected, changes: 0 });
    expect(result.status).toBe('ok');
    expect(f.files.files.get('records.json')).toBe(plain.files.files.get('records.json'));
  });

  it('status channel failures leave the pull result identical', async () => {
    const plain = await fixture();
    const expected = await plain.makeRuntime().pull();

    const f = await fixture();
    f.roots.set('sm:slatio', await marker(f.authority));
    // Every status write fails; the channel's own client is the only one that sends it.
    let statusAttempts = 0;
    const failingStatusWrites: Transport = {
      request: req => {
        if (req.method === 'PUT' && req.url.includes('/st%3A')) { statusAttempts++; return Promise.resolve({ status: 500, json: { error: 'server_error' }, text: '' }); }
        return f.transport.request(req);
      },
    };
    const result = await f.makeRuntime().pull();
    const channel = createStatusChannel({
      couch: new CouchClient({ transport: failingStatusWrites, baseUrl: settings.couchUrl, db: settings.dbName, username: settings.username, password: 'secret-pass' }),
      deviceId, vid: vidBytes, authorityPublic: new Uint8Array(await exportPublicRaw(f.authority.publicKey)), vaultKey: () => vaultKey, activeKid: () => kid,
      plugin: '0.5.0', platform: 'desktop', read: () => ({ ...emptyStatus(), state: 'synced', paired: true, ready: true, skippedLarge: 0 }),
      files: f.files, onMessages: () => undefined, now: () => 100_000,
    });
    channel.observe();
    await channel.cycle();
    expect(statusAttempts).toBeGreaterThan(0);
    expect(result).toEqual(expected);
  });
});
