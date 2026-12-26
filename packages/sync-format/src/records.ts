// File records (docs/FORMAT.md section 4.2) and the generation rules for anti-rollback.
import { b64u, bytesEqual, fromB64u, fromUtf8, isId16, jcs, parseJson, sha256, utf8 } from './encoding.js';
import { type Doc, aad, checkEncrypted, open, seal } from './envelope.js';
import { fail } from './errors.js';
import { type KeySet, hmac } from './keys.js';

export const PAD_BLOCK = 256;
export const MAX_PATH_BYTES = 1024;
/** Largest step a record's g may take above what a client knows; a larger one would block the file for good. */
export const MAX_G_JUMP = 2 ** 24;
export const REPAIR_G_STEP = 4096;

export function plausibleG(knownG: number, g: number): boolean {
  return g <= knownG + MAX_G_JUMP;
}

export interface FileRecord {
  g: number; // generation: 1 on create, +1 on every write
  p: string; // path
  k: 'text' | 'binary';
  s: number; // size in bytes
  mt: number; // modified time, ms
  ctm: number; // created time, ms
  h: string; // b64u HMAC(hashKey, content)
  ch: string[]; // chunk ids in order
  d: boolean; // tombstone
  dv: string; // deviceId of the writer, or "slatio"
  at: number; // time of this write, ms
  x?: Record<string, unknown>; // extension fields, kept on rewrite
}

const RECORD_KEYS = new Set(['g', 'p', 'k', 's', 'mt', 'ctm', 'h', 'ch', 'd', 'dv', 'at', 'x']);

export function fileDocId(fid: string): string {
  if (!isId16(fid)) fail('bad-document', 'fid must be 16 bytes in base32');
  return `f:${fid}`;
}

/** Path rules (section 2): NFC, "/" separators, no leading or trailing "/", at most 1,024 bytes. */
export function checkPath(p: unknown): asserts p is string {
  if (typeof p !== 'string' || p.length === 0) fail('bad-record', 'path must be a non-empty string');
  if (p.normalize('NFC') !== p) fail('bad-record', 'path must be NFC');
  if (utf8(p).length > MAX_PATH_BYTES) fail('bad-record', 'path longer than 1024 bytes');
  if (p.includes('\\') || p.includes('\0')) fail('bad-record', 'path contains "\\" or NUL');
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') fail('bad-record', 'path has an empty, "." or ".." segment');
  }
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function checkRecord(r: unknown): asserts r is FileRecord {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) fail('bad-record', 'record must be an object');
  const o = r as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!RECORD_KEYS.has(k)) fail('bad-record', `unexpected key ${k}`);
  if (typeof o.g !== 'number' || !Number.isSafeInteger(o.g) || o.g < 1) fail('bad-record', 'g must be an integer >= 1');
  checkPath(o.p);
  if (o.k !== 'text' && o.k !== 'binary') fail('bad-record', 'k must be text or binary');
  if (!isTime(o.s)) fail('bad-record', 's must be an integer >= 0');
  if (!isTime(o.mt) || !isTime(o.ctm) || !isTime(o.at)) fail('bad-record', 'times must be integers >= 0');
  if (typeof o.h !== 'string' || fromB64u(o.h).length !== 32) fail('bad-record', 'h must be 32 bytes');
  if (!Array.isArray(o.ch) || !o.ch.every(isId16)) fail('bad-record', 'ch must be a list of chunk ids');
  if (typeof o.d !== 'boolean') fail('bad-record', 'd must be a boolean');
  if (o.dv !== 'slatio' && !isId16(o.dv)) fail('bad-record', 'dv must be a device id or "slatio"');
  if ('x' in o && (typeof o.x !== 'object' || o.x === null || Array.isArray(o.x))) fail('bad-record', 'x must be an object');
  if (o.d && (o.ch.length !== 0 || o.s !== 0)) fail('bad-record', 'a tombstone has no chunks and size 0');
  if (!o.d && o.s > 0 && o.ch.length === 0) fail('bad-record', 'a non-empty file needs chunks');
}

/** Canonical JSON, then spaces up to a multiple of 256 bytes. */
export function encodeRecordPlaintext(r: FileRecord): Uint8Array {
  checkRecord(r);
  const json = utf8(jcs(r));
  const padded = new Uint8Array(Math.ceil(json.length / PAD_BLOCK) * PAD_BLOCK).fill(0x20);
  padded.set(json);
  return padded;
}

export function decodeRecordPlaintext(b: Uint8Array): FileRecord {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0x20) end--;
  // Exactly the padding the writer adds: spaces up to the next multiple of 256, no more.
  if (end === 0 || b.length !== Math.ceil(end / PAD_BLOCK) * PAD_BLOCK) fail('bad-record', 'plaintext not padded to 256 bytes');
  const json = b.subarray(0, end);
  const r = parseJson(fromUtf8(json));
  checkRecord(r);
  // One record, one encoding: the JSON must be canonical (this also rejects duplicate keys).
  if (!bytesEqual(json, utf8(jcs(r)))) fail('bad-record', 'record JSON is not canonical');
  return r;
}

export async function contentHash(keys: KeySet, content: Uint8Array): Promise<string> {
  return b64u(await hmac(keys.hashKey, content));
}

export async function sealFileRecord(keys: KeySet, fid: string, r: FileRecord): Promise<Doc> {
  const id = fileDocId(fid);
  const { n, ct } = await seal(keys.recKey, encodeRecordPlaintext(r), aad(id, 'f', 1, keys.kid));
  return { _id: id, t: 'f', v: 1, kid: keys.kid, n, ct };
}

/** Opens a file document. `keysFor` returns the key set for the document's kid (or throws). */
export async function openFileRecord(doc: Doc, keysFor: (kid: string) => KeySet): Promise<{ fid: string; record: FileRecord }> {
  const kid = checkEncrypted(doc, 'f');
  const id = doc._id as string;
  if (!id.startsWith('f:') || !isId16(id.slice(2))) fail('bad-document', 'file record id must be f:<fid>');
  const keys = keysFor(kid);
  const pt = await open(keys.recKey, doc.n as string, doc.ct as string, aad(id, 'f', 1, kid));
  return { fid: id.slice(2), record: decodeRecordPlaintext(pt) };
}

/**
 * Authenticates a file record of a newer record version that this client skips (FORMAT.md section 5 and 8.1 step 6).
 * Only the AEAD tag is checked, under the vault key for its kid, with its own `v` in the AAD. The plaintext layout
 * is unknown to this client, so it is not read. Returns the fid; throws if the tag does not verify.
 */
export async function authenticateNewerFileRecord(doc: Doc, keysFor: (kid: string) => KeySet): Promise<string> {
  const id = doc._id;
  const v = doc.v;
  const kid = doc.kid;
  if (typeof id !== 'string' || !id.startsWith('f:') || !isId16(id.slice(2))) fail('bad-document', 'file record id must be f:<fid>');
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 2) fail('bad-document', 'not a newer record version');
  if (typeof kid !== 'string' || typeof doc.n !== 'string' || typeof doc.ct !== 'string') fail('bad-document', 'missing fields');
  await open(keysFor(kid).recKey, doc.n, doc.ct, aad(id, 'f', v, kid));
  return id.slice(2);
}

/** Digest of a document's ciphertext: b64u(SHA-256(ct bytes)). Used for fork detection and the checkpoint. */
export async function ctDigest(doc: Doc): Promise<string> {
  return b64u(await sha256(fromB64u(doc.ct as string)));
}

/** What a client remembers about a record it accepted. */
export interface SeenGeneration {
  g: number;
  digest: string;
}

/**
 * Section 4.2 anti-rollback. Returns "new" when the record moves forward, "same" for the exact
 * document already seen. Throws `rollback` for a lower g, `fork` for the same g with other content, and
 * `implausible` for a g too far above both the accepted one and `listedG` (the checkpoint's g, 0 if none).
 */
export function acceptGeneration(seen: SeenGeneration | undefined, next: SeenGeneration, listedG = 0): 'new' | 'same' {
  if (!plausibleG(Math.max(seen?.g ?? 0, listedG), next.g)) fail('implausible', `record generation ${next.g} is implausible`);
  if (!seen) return 'new';
  if (next.g < seen.g) fail('rollback', `record generation ${next.g} is lower than ${seen.g}`);
  if (next.g === seen.g) {
    if (next.digest !== seen.digest) fail('fork', `two different records with generation ${next.g}`);
    return 'same';
  }
  return 'new';
}
