import { openChunk } from '../../packages/sync-format/src/chunks.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { type FileRecord, contentHash } from '../../packages/sync-format/src/records.js';
import type { CouchClient } from './couch.js';
import { guardPath, type VaultIO } from './vault-io.js';

export class MissingChunkError extends Error {
  constructor(public readonly cid: string) {
    super(`missing chunk ${cid}`);
    this.name = 'MissingChunkError';
  }
}

export class ContentMismatchError extends Error {
  constructor(public readonly reason: 'size' | 'hash') {
    super(`file content ${reason} mismatch`);
    this.name = 'ContentMismatchError';
  }
}

// About 1 MB per request at the average chunk size: within the 30 s transport timeout down to about 300 kbit/s.
const CHUNK_BATCH = 16;

export async function fetchContent(
  record: FileRecord,
  deps: { client: Pick<CouchClient, 'docsByIds'>; keysFor: (kid: string) => KeySet; kid: string },
): Promise<Uint8Array> {
  const docs = record.ch.length === 0 ? [] : await deps.client.docsByIds<Doc & { _id: string }>(record.ch.map(cid => `c:${cid}`), CHUNK_BATCH);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < record.ch.length; i++) {
    const doc = docs[i];
    if (!doc) throw new MissingChunkError(record.ch[i]!);
    chunks.push(await openChunk(doc, deps.keysFor));
  }
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (bytes.length !== record.s) throw new ContentMismatchError('size');
  if (await contentHash(deps.keysFor(deps.kid), bytes) !== record.h) throw new ContentMismatchError('hash');
  return bytes;
}

/** Overwrite an existing file only while it still holds expected. False when it changed. */
export async function replaceFile(io: VaultIO, path: string, expected: Uint8Array, bytes: Uint8Array, mtimeMs: number): Promise<boolean> {
  if (io.replace) return io.replace(path, expected, bytes, mtimeMs);
  const current = await io.read(path);
  if (current.length !== expected.length || current.some((byte, i) => byte !== expected[i])) return false;
  await io.write(path, bytes, mtimeMs);
  return true;
}

export async function applyRecord(
  io: VaultIO,
  record: FileRecord,
  bytes: Uint8Array,
  opts: { onWrite?: (path: string, hash: string) => void; expectedBase?: { path: string; keys: KeySet; hash: string } } = {},
): Promise<'written' | 'trashed' | 'unchanged' | 'localChanged'> {
  const path = guardPath(record.p);
  if (opts.expectedBase) {
    if (!await io.exists(opts.expectedBase.path)) return 'localChanged';
    if (await contentHash(opts.expectedBase.keys, await io.read(opts.expectedBase.path)) !== opts.expectedBase.hash) return 'localChanged';
  }
  if (record.d) {
    if (!await io.exists(path)) return 'unchanged';
    await io.trash(path);
    return 'trashed';
  }
  let current: Uint8Array | undefined;
  if (await io.exists(path)) {
    current = await io.read(path);
    if (current.length === bytes.length && current.every((byte, i) => byte === bytes[i])) return 'unchanged';
    if (!opts.expectedBase || opts.expectedBase.path !== path) return 'localChanged';
    if (await contentHash(opts.expectedBase.keys, current) !== opts.expectedBase.hash) return 'localChanged';
  }
  opts.onWrite?.(path, record.h);
  if (!current) await io.write(path, bytes, record.mt);
  else if (!await replaceFile(io, path, current, bytes, record.mt)) return 'localChanged';
  return 'written';
}
