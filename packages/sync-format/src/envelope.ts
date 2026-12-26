// AES-GCM envelope and plain-field rules from docs/FORMAT.md section 4.
import { ab, b64u, fromB64u, lp } from './encoding.js';
import { fail } from './errors.js';
import { isKid } from './keys.js';
import { randomBytes } from './random.js';

export const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** AAD = LP("slatio-sync/v1", _id, t, v, kid, extra...). */
export function aad(id: string, t: string, v: number, kid: string, extra: string[] = []): Uint8Array {
  return lp('slatio-sync/v1', id, t, v, kid, ...extra);
}

export async function seal(key: CryptoKey, plaintext: Uint8Array, aadBytes: Uint8Array): Promise<{ n: string; ct: string }> {
  const nonce = randomBytes(NONCE_BYTES);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(aadBytes), tagLength: 128 },
    key,
    ab(plaintext),
  );
  return { n: b64u(nonce), ct: b64u(new Uint8Array(ct)) };
}

export async function open(key: CryptoKey, n: string, ct: string, aadBytes: Uint8Array): Promise<Uint8Array> {
  const nonce = fromB64u(n);
  const ctBytes = fromB64u(ct);
  if (nonce.length !== NONCE_BYTES) fail('bad-document', 'nonce must be 12 bytes');
  if (ctBytes.length < TAG_BYTES) fail('bad-document', 'ciphertext shorter than the tag');
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(aadBytes), tagLength: 128 },
      key,
      ab(ctBytes),
    );
    return new Uint8Array(pt);
  } catch {
    return fail('auth-failed', 'AES-GCM authentication failed');
  }
}

// ---- Plain-field checks ----

export type Doc = Record<string, unknown>;

/** CouchDB may add `_rev`; nothing else outside the listed fields is allowed. */
export function checkFields(doc: Doc, fields: readonly string[]): void {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) fail('bad-document', 'document must be an object');
  const allowed = new Set([...fields, '_id', '_rev']);
  for (const k of Object.keys(doc)) {
    if (!allowed.has(k)) fail('bad-document', `unexpected field ${k}`);
  }
  for (const k of fields) {
    if (!(k in doc)) fail('bad-document', `missing field ${k}`);
  }
  if (typeof doc._id !== 'string') fail('bad-document', 'missing _id');
  if ('_rev' in doc && typeof doc._rev !== 'string') fail('bad-document', '_rev must be a string');
}

export function str(doc: Doc, k: string): string {
  const v = doc[k];
  if (typeof v !== 'string') fail('bad-document', `${k} must be a string`);
  return v;
}

export function int(doc: Doc, k: string, min = 0): number {
  const v = doc[k];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) fail('bad-document', `${k} must be an integer >= ${min}`);
  return v;
}

/**
 * Largest accepted `ct` string per type, checked before decoding so one oversized document cannot
 * exhaust a device's memory. Chunks: base64url of flag + 256 KiB + tag. Records: 16 MiB of text.
 */
const MAX_CT_CHARS: Record<string, number> = {
  c: Math.ceil(((1 + 262144 + TAG_BYTES) * 4) / 3),
  f: 16 * 1024 * 1024,
  kw: 4096,
  cpp: 3_495_616, // base64url of 2,621,712 bytes: 2,621,696 padded plaintext + tag (section 4.6)
  st: 4096, // whole status document at most 4 KB (STATUS-CHANNEL.md section 3)
  sn: 4096,
};

/** Nonce and signature text limits, checked before decoding (12 bytes and 64 bytes in b64u). */
export const MAX_N_CHARS = 16;
export const MAX_SIG_CHARS = 86;

/** Rejects a `sig` longer than MAX_SIG_CHARS. */
export function checkSigLength(doc: Doc): void {
  if (str(doc, 'sig').length > MAX_SIG_CHARS) fail('bad-document', 'sig too long');
}

/** Fields shared by every encrypted document: t, v, kid, n, ct. Returns kid. */
export function checkEncrypted(doc: Doc, t: string, extra: readonly string[] = []): string {
  checkFields(doc, ['t', 'v', 'kid', 'n', 'ct', ...extra]);
  if (doc.t !== t) fail('bad-document', `t must be ${t}`);
  if (doc.v !== 1) fail('unsupported', `${t} version ${String(doc.v)}`);
  const kid = str(doc, 'kid');
  if (!isKid(kid)) fail('bad-document', 'invalid kid');
  if (str(doc, 'n').length > MAX_N_CHARS) fail('bad-document', 'n too long');
  const ct = str(doc, 'ct');
  if (ct.length > (MAX_CT_CHARS[t] ?? 0)) fail('bad-document', `ct too large for type ${t}`);
  return kid;
}
