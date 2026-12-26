// Chunking (docs/FORMAT.md section 6) and chunk documents (section 4.3).
import { ab, b32, bytesEqual, concat, isId16, utf8 } from './encoding.js';
import { type Doc, aad, checkEncrypted, open, seal } from './envelope.js';
import { fail } from './errors.js';
import { type KeySet, hmac } from './keys.js';

export const CHUNKING_ID = 'fastcdc-sls1';
export const CDC_MIN = 16384;
export const CDC_AVG = 65536;
export const CDC_MAX = 262144;
const MASK_S = 0xffffc000; // used before position CDC_AVG
const MASK_L = 0xfffc0000; // used from CDC_AVG on

const FLAG_RAW = 0x00;
const FLAG_DEFLATE = 0x01;

let gearTable: Uint32Array | undefined;

/** gear[i] = first 4 bytes, big-endian, of SHA-256("slatio-sync/fastcdc/gear/" + i). */
export async function gear(): Promise<Uint32Array> {
  if (gearTable) return gearTable;
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', ab(utf8(`slatio-sync/fastcdc/gear/${i}`))));
    t[i] = ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) >>> 0;
  }
  gearTable = t;
  return t;
}

function cutLength(b: Uint8Array, start: number, g: Uint32Array): number {
  const n = b.length - start;
  if (n <= CDC_MIN) return n;
  const end = Math.min(n, CDC_MAX);
  const normal = Math.min(CDC_AVG, end);
  let h = 0; // the hash starts at 0 for every chunk
  for (let i = CDC_MIN; i < normal; i++) {
    h = ((h << 1) + g[b[start + i]!]!) >>> 0;
    if ((h & MASK_S) === 0) return i + 1;
  }
  for (let i = normal; i < end; i++) {
    h = ((h << 1) + g[b[start + i]!]!) >>> 0;
    if ((h & MASK_L) === 0) return i + 1;
  }
  return end;
}

/** Chunk lengths in order; they sum to bytes.length. An empty input has no chunks. */
export async function cutPoints(bytes: Uint8Array): Promise<number[]> {
  const g = await gear();
  const out: number[] = [];
  for (let pos = 0; pos < bytes.length; ) {
    const n = cutLength(bytes, pos, g);
    out.push(n);
    pos += n;
  }
  return out;
}

export async function chunkId(keys: KeySet, raw: Uint8Array): Promise<string> {
  return b32((await hmac(keys.idKey, raw)).subarray(0, 16));
}

// ---- DEFLATE with a hard output limit, so a hostile chunk cannot exhaust memory ----

async function pipe(data: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>, limit: number): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writing = writer.write(data).then(() => writer.close()).catch(() => undefined);
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        fail('bad-document', 'decompressed chunk larger than the chunk limit');
      }
      parts.push(value);
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'FormatError') throw e;
    fail('bad-document', 'invalid DEFLATE data');
  }
  await writing;
  return concat(...parts);
}

function deflate(raw: Uint8Array): Promise<Uint8Array> {
  return pipe(raw, new CompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>, Number.MAX_SAFE_INTEGER);
}

function inflate(payload: Uint8Array): Promise<Uint8Array> {
  return pipe(payload, new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>, CDC_MAX);
}

// ---- Chunk documents ----

export interface SealedChunk {
  cid: string;
  doc: Doc;
}

/**
 * Seals one chunk. With `compress`, the payload is DEFLATE-compressed when that is smaller
 * (writers pass compress only for text files, section 4.3).
 */
export async function sealChunk(keys: KeySet, raw: Uint8Array, opts: { compress?: boolean } = {}): Promise<SealedChunk> {
  if (raw.length === 0 || raw.length > CDC_MAX) fail('bad-document', 'chunk size out of range');
  const cid = await chunkId(keys, raw);
  let plaintext = concat(new Uint8Array([FLAG_RAW]), raw);
  if (opts.compress) {
    const z = await deflate(raw);
    if (z.length < raw.length) plaintext = concat(new Uint8Array([FLAG_DEFLATE]), z);
  }
  const id = `c:${cid}`;
  const { n, ct } = await seal(keys.chunkKey, plaintext, aad(id, 'c', 1, keys.kid));
  return { cid, doc: { _id: id, t: 'c', v: 1, kid: keys.kid, n, ct } };
}

/** Opens a chunk document and checks that its content matches its id. Returns the raw chunk bytes. */
export async function openChunk(doc: Doc, keysFor: (kid: string) => KeySet): Promise<Uint8Array> {
  const kid = checkEncrypted(doc, 'c');
  const id = doc._id as string;
  if (!id.startsWith('c:') || !isId16(id.slice(2))) fail('bad-document', 'chunk id must be c:<cid>');
  const keys = keysFor(kid);
  const pt = await open(keys.chunkKey, doc.n as string, doc.ct as string, aad(id, 'c', 1, kid));
  if (pt.length < 2) fail('bad-document', 'empty chunk');
  const flag = pt[0];
  let raw: Uint8Array;
  if (flag === FLAG_RAW) raw = pt.subarray(1);
  else if (flag === FLAG_DEFLATE) raw = await inflate(pt.subarray(1));
  else return fail('unsupported', `chunk flag ${String(flag)}`);
  if (raw.length === 0 || raw.length > CDC_MAX) fail('bad-document', 'chunk size out of range');
  const expected = await chunkId(keys, raw);
  if (!bytesEqual(utf8(expected), utf8(id.slice(2)))) fail('hmac-mismatch', 'chunk content does not match its id');
  return raw;
}

/**
 * Splits a file and seals each distinct chunk once. `ch` keeps the order, with repeats.
 * With `onChunk`, each sealed chunk goes to it at once and is not kept, so `chunks` stays empty; `false` stops the walk.
 */
export async function sealFileChunks(
  keys: KeySet,
  content: Uint8Array,
  opts: { compress?: boolean; onChunk?: (chunk: SealedChunk) => Promise<boolean | void> } = {},
): Promise<{ ch: string[]; chunks: SealedChunk[] }> {
  const ch: string[] = [];
  const chunks: SealedChunk[] = [];
  const seen = new Set<string>();
  let pos = 0;
  for (const len of await cutPoints(content)) {
    const raw = content.subarray(pos, pos + len);
    pos += len;
    const cid = await chunkId(keys, raw);
    ch.push(cid);
    if (seen.has(cid)) continue;
    seen.add(cid);
    const sealed = await sealChunk(keys, raw, opts);
    if (!opts.onChunk) chunks.push(sealed);
    else if (await opts.onChunk(sealed) === false) break;
  }
  return { ch, chunks };
}
