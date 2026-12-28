import { describe, expect, it } from 'vitest';
import { sealChunk } from '../../packages/sync-format/src/chunks.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { deriveKeySet, newVaultId, newVaultKey } from '../../packages/sync-format/src/keys.js';
import { b64u, fromB64u } from '../../packages/sync-format/src/encoding.js';
import { contentHash, type FileRecord } from '../../packages/sync-format/src/records.js';
import { applyRecord, ContentMismatchError, fetchContent, MissingChunkError } from '../src/materialize.js';
import { caseKey, findCaseCollisions, guardPath, PathError, type VaultIO } from '../src/vault-io.js';

const damageCiphertext = (ct: string) => { const bytes = fromB64u(ct); bytes[Math.floor(bytes.length / 2)]! ^= 1; return b64u(bytes); };

const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v1');
const keysFor = (kid: string) => {
  if (kid !== keys.kid) throw new Error('unknown key');
  return keys;
};
const record = (overrides: Partial<FileRecord> = {}): FileRecord => ({
  g: 1, p: 'notes/a.md', k: 'binary', s: 0, mt: 42, ctm: 1,
  h: '', ch: [], d: false, dv: 'slatio', at: 1, ...overrides,
});
const clientWith = (fetch: (ids: string[]) => Array<Doc | null>) => ({
  docsByIds: async <T extends { _id: string } = { _id: string }>(ids: string[]) => fetch(ids) as Array<T | null>,
});

describe('guardPath', () => {
  it('rejects unsafe path forms', () => {
    for (const path of ['', '/rooted', 'a/../b', './a', 'a/./b', 'a\\b', 'a\0b', 'a\nb', 'a/', 'a//b', '.obsidian/config', '.trash/file', 'C:foo', 'C:/foo', 'x'.repeat(1025)]) {
      expect(() => guardPath(path), JSON.stringify(path)).toThrow(PathError);
    }
  });

  it('rejects reserved directories regardless of case and allows similar names', () => {
    for (const path of ['.obsidian/x', '.Obsidian/x', '.Obsidian/app.json', '.OBSIDIAN/x', '.TRASH/x', '.trash/x', '.my-config/app.json', '.hidden.md', '.obsidian', '.x.icloud/y']) {
      expect(() => guardPath(path)).toThrow(PathError);
    }
    expect(guardPath('.two.md.icloud')).toBe('.two.md.icloud');
    expect(guardPath('obsidian/x')).toBe('obsidian/x');
    expect(guardPath('notes/.obsidian-backup/x')).toBe('notes/.obsidian-backup/x');
  });

  it('accepts nested and Unicode names without changing their spelling', () => {
    expect(guardPath('notes/über café.md')).toBe('notes/über café.md');
    const decomposed = 'notes/cafe\u0301.md';
    expect(guardPath(decomposed)).toBe(decomposed);
    expect(caseKey(decomposed)).toBe('notes/café.md');
  });
});

describe('findCaseCollisions', () => {
  it('groups paths with the same normalized case key', () => {
    expect(findCaseCollisions(['Notes/a.md', 'notes/A.md', 'b.md'])).toEqual([['Notes/a.md', 'notes/A.md']]);
    expect(findCaseCollisions(['a.md', 'b.md'])).toEqual([]);
  });
});

describe('fetchContent', () => {
  it('fetches, opens, joins, and verifies multiple chunks', async () => {
    const a = new TextEncoder().encode('hello ');
    const b = new TextEncoder().encode('world');
    const sealedA = await sealChunk(keys, a);
    const sealedB = await sealChunk(keys, b);
    const docs = new Map([[`c:${sealedA.cid}`, sealedA.doc], [`c:${sealedB.cid}`, sealedB.doc]]);
    const calls: string[][] = [];
    const bytes = new TextEncoder().encode('hello world');
    const result = await fetchContent(record({ s: bytes.length, h: await contentHash(keys, bytes), ch: [sealedA.cid, sealedB.cid] }), {
      client: clientWith(ids => { calls.push(ids); return ids.map(id => docs.get(id) ?? null); }),
      keysFor, kid: keys.kid,
    });
    expect(result).toEqual(bytes);
    expect(calls).toEqual([[`c:${sealedA.cid}`, `c:${sealedB.cid}`]]);
  });

  it('reports a missing chunk for later retry', async () => {
    await expect(fetchContent(record({ ch: ['missing'] }), {
      client: clientWith(() => [null]), keysFor, kid: keys.kid,
    })).rejects.toBeInstanceOf(MissingChunkError);
  });

  it('rejects tampered ciphertext', async () => {
    const sealed = await sealChunk(keys, new TextEncoder().encode('chunk'));
    const damaged = { ...sealed.doc, ct: damageCiphertext(String(sealed.doc.ct)) } as unknown as Doc & { _id: string };
    await expect(fetchContent(record({ s: 5, h: await contentHash(keys, new TextEncoder().encode('chunk')), ch: [sealed.cid] }), {
      client: clientWith(() => [damaged]), keysFor, kid: keys.kid,
    })).rejects.toThrow();
  });

  it('rejects a wrong size and a wrong content hash', async () => {
    const sealed = await sealChunk(keys, new TextEncoder().encode('bytes'));
    const client = clientWith(() => [sealed.doc]);
    await expect(fetchContent(record({ s: 6, ch: [sealed.cid] }), { client, keysFor, kid: keys.kid }))
      .rejects.toMatchObject({ reason: 'size' });
    await expect(fetchContent(record({ s: 5, h: await contentHash(keys, new TextEncoder().encode('other')), ch: [sealed.cid] }), { client, keysFor, kid: keys.kid }))
      .rejects.toMatchObject({ reason: 'hash' });
  });

  it('verifies the hash for an empty file', async () => {
    const empty = new Uint8Array();
    expect(await fetchContent(record({ s: 0, h: await contentHash(keys, empty), ch: [] }), {
      client: clientWith(() => { throw new Error('must not fetch'); }), keysFor, kid: keys.kid,
    })).toEqual(empty);
    await expect(fetchContent(record({ s: 0, h: '', ch: [] }), {
      client: clientWith(() => []), keysFor, kid: keys.kid,
    })).rejects.toMatchObject({ reason: 'hash' });
  });
});

describe('applyRecord', () => {
  function fakeIO(initial?: Uint8Array) {
    let current = initial;
    const calls: string[] = [];
    const io: VaultIO = {
      fileCount: async () => Number(current !== undefined),
      exists: async path => { calls.push(`exists:${path}`); return current !== undefined; },
      read: async path => { calls.push(`read:${path}`); return current!.slice(); },
      write: async (path, bytes, mtimeMs) => { calls.push(`write:${path}:${mtimeMs}`); current = bytes.slice(); },
      trash: async path => { calls.push(`trash:${path}`); current = undefined; },
      trashLocal: async path => { throw new Error(`unused ${path}`); },
    };
    return { io, calls, get current() { return current; } };
  }

  it('writes new bytes and calls onWrite before the write', async () => {
    const fake = fakeIO();
    const order: string[] = [];
    const result = await applyRecord({
      ...fake.io,
      write: async (path, bytes, mtime) => { order.push('write'); await fake.io.write(path, bytes, mtime); },
    }, record({ h: 'hash', mt: 123 }), new Uint8Array([1, 2]), {
      onWrite: (path, hash) => { order.push(`onWrite:${path}:${hash}`); },
    });
    expect(result).toBe('written');
    expect(order).toEqual(['onWrite:notes/a.md:hash', 'write']);
    expect(fake.current).toEqual(new Uint8Array([1, 2]));
    expect(fake.calls).toContain('write:notes/a.md:123');
  });

  it('skips a write when existing bytes match', async () => {
    const bytes = new Uint8Array([1, 2]);
    const fake = fakeIO(bytes);
    expect(await applyRecord(fake.io, record(), bytes)).toBe('unchanged');
    expect(fake.calls).toEqual(['exists:notes/a.md', 'read:notes/a.md']);
  });

  it('writes over a matching expected base and holds a second-read edit', async () => {
    const base = new Uint8Array([1]);
    const remote = new Uint8Array([2]);
    const expectedBase = { path: 'notes/a.md', keys, hash: await contentHash(keys, base) };
    const matching = fakeIO(base);
    expect(await applyRecord(matching.io, record({ h: 'remote' }), remote, { expectedBase })).toBe('written');
    expect(matching.current).toEqual(remote);

    const edited = fakeIO(base);
    let reads = 0;
    const secondReadEdit: VaultIO = { ...edited.io, async read(path) {
      reads++;
      return reads === 1 ? base.slice() : new Uint8Array([3]);
    } };
    expect(await applyRecord(secondReadEdit, record({ h: 'remote' }), remote, { expectedBase })).toBe('localChanged');
    expect(edited.calls).not.toContain('write:notes/a.md:42');
  });

  it('does not clobber a path that appears without a matching base', async () => {
    const bytes = new Uint8Array([1]);
    const fake = fakeIO();
    const io: VaultIO = { ...fake.io, async exists() { return true; }, async read() { return new Uint8Array([0]); } };
    expect(await applyRecord(io, record({ h: 'remote' }), bytes)).toBe('localChanged');
    expect(fake.calls).not.toContain('write:notes/a.md:42');
  });

  it('trashes a tombstone and leaves an absent path unchanged', async () => {
    const fake = fakeIO(new Uint8Array([1]));
    expect(await applyRecord(fake.io, record({ d: true }), new Uint8Array())).toBe('trashed');
    expect(fake.calls).toEqual(['exists:notes/a.md', 'trash:notes/a.md']);
    expect(await applyRecord(fake.io, record({ d: true }), new Uint8Array())).toBe('unchanged');
    expect(fake.calls.at(-1)).toBe('exists:notes/a.md');
  });

  it('rejects traversal before calling the vault adapter', async () => {
    const fake = fakeIO();
    await expect(applyRecord(fake.io, record({ p: '../outside' }), new Uint8Array())).rejects.toThrow(PathError);
    expect(fake.calls).toEqual([]);
  });
});
