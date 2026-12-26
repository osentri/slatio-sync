// Keys from docs/FORMAT.md section 3: vault keys and their subkeys, the authority key,
// device keys and the recovery key.
import { ab, b32, fromB32, lp, sha256 } from './encoding.js';
import { fail } from './errors.js';
import { randomBytes } from './random.js';

export const KID_RE = /^v[1-9][0-9]{0,8}$/;

export function isKid(s: unknown): s is string {
  return typeof s === 'string' && KID_RE.test(s);
}

export type SubkeyPurpose = 'record' | 'chunk' | 'chunk-id' | 'content-hash' | 'checkpoint';

/** The five subkeys of one vault key (section 3.2), ready for WebCrypto. */
export interface KeySet {
  readonly kid: string;
  readonly vid: Uint8Array;
  readonly recKey: CryptoKey; // AES-GCM, file records
  readonly chunkKey: CryptoKey; // AES-GCM, chunks
  readonly idKey: CryptoKey; // HMAC-SHA-256, chunk ids
  readonly hashKey: CryptoKey; // HMAC-SHA-256, content hashes
  readonly cpKey: CryptoKey; // AES-GCM, checkpoint parts
}

export function newVaultKey(): Uint8Array {
  return randomBytes(32);
}

export function newVaultId(): Uint8Array {
  return randomBytes(16);
}

function checkVaultKey(vaultKey: Uint8Array, vid: Uint8Array, kid: string): void {
  if (vaultKey.length !== 32) fail('bad-document', 'vault key must be 32 bytes');
  if (vid.length !== 16) fail('bad-document', 'vault id must be 16 bytes');
  if (!isKid(kid)) fail('bad-document', 'invalid key id');
}

/** HKDF(ikm=K, salt=vid, info=LP("slatio-sync", "1", purpose, kid)), 32 bytes. */
export async function deriveSubkeyBytes(
  vaultKey: Uint8Array,
  vid: Uint8Array,
  kid: string,
  purpose: SubkeyPurpose,
): Promise<Uint8Array> {
  checkVaultKey(vaultKey, vid, kid);
  return hkdf(vaultKey, vid, lp('slatio-sync', '1', purpose, kid));
}

export async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', ab(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info: ab(info) },
    base,
    256,
  );
  return new Uint8Array(bits);
}

export function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ab(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function importHmacKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ab(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function deriveKeySet(vaultKey: Uint8Array, vid: Uint8Array, kid: string): Promise<KeySet> {
  const [rec, chunk, id, hash, cp] = await Promise.all(
    (['record', 'chunk', 'chunk-id', 'content-hash', 'checkpoint'] as const).map((p) => deriveSubkeyBytes(vaultKey, vid, kid, p)),
  );
  return {
    kid,
    vid: new Uint8Array(vid),
    recKey: await importAesKey(rec!),
    chunkKey: await importAesKey(chunk!),
    idKey: await importHmacKey(id!),
    hashKey: await importHmacKey(hash!),
    cpKey: await importAesKey(cp!),
  };
}

export async function hmac(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, ab(data)));
}

// ---- P-256 public keys: raw uncompressed points (65 bytes, 0x04 || X || Y) ----

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

async function importPoint(raw: Uint8Array, alg: typeof ECDSA | typeof ECDH, usages: KeyUsage[]): Promise<CryptoKey> {
  // WebCrypto rejects points that are not on the curve; we also insist on the uncompressed form.
  if (raw.length !== 65 || raw[0] !== 0x04) fail('bad-document', 'P-256 public key must be a 65-byte uncompressed point');
  try {
    return await crypto.subtle.importKey('raw', ab(raw), alg, true, usages);
  } catch {
    return fail('bad-document', 'invalid P-256 point');
  }
}

export async function exportPublicRaw(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('raw', key));
}

// ---- Authority key (section 3.3): ECDSA P-256, held by Slatio, public part pinned by devices ----

export async function generateAuthorityKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
}

export function importAuthorityPublic(raw: Uint8Array): Promise<CryptoKey> {
  return importPoint(raw, ECDSA, ['verify']);
}

export async function importAuthorityPrivate(pkcs8: Uint8Array): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey('pkcs8', ab(pkcs8), ECDSA, true, ['sign']);
  } catch {
    return fail('bad-document', 'invalid authority private key');
  }
}

export async function exportAuthorityPrivate(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('pkcs8', key));
}

/** Fingerprint for the Recovery Kit and UI: b32 of the first 16 bytes of SHA-256(raw public key). */
export async function authorityFingerprint(publicRaw: Uint8Array): Promise<string> {
  return b32((await sha256(publicRaw)).subarray(0, 16));
}

export async function signP1363(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  // WebCrypto ECDSA signatures are already IEEE P1363 (r || s, 64 bytes for P-256).
  return new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, ab(data)));
}

export async function verifyP1363(publicKey: CryptoKey, sig: Uint8Array, data: Uint8Array): Promise<boolean> {
  if (sig.length !== 64) return false;
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, ab(sig), ab(data));
}

// ---- Device keys (section 3.4): ECDH P-256 ----

/**
 * The private key is not extractable by default: it stays in the device's secret storage as a
 * CryptoKey. Only test fixtures pass `extractable: true`.
 */
export async function generateDeviceKey(opts: { extractable?: boolean } = {}): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH, opts.extractable ?? false, ['deriveBits']) as Promise<CryptoKeyPair>;
}

export function importDevicePublic(raw: Uint8Array): Promise<CryptoKey> {
  return importPoint(raw, ECDH, []);
}

export async function ecdh(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
}

// ---- Recovery key (section 3.4): 32 random bytes, shown as 52 base32 characters in groups of 4 ----

export function newRecoveryKey(): Uint8Array {
  return randomBytes(32);
}

export function formatRecoveryKey(key: Uint8Array): string {
  if (key.length !== 32) fail('bad-document', 'recovery key must be 32 bytes');
  return b32(key).toUpperCase().match(/.{1,4}/g)!.join('-');
}

export function parseRecoveryKey(text: string): Uint8Array {
  const compact = text.replace(/[\s-]/g, '').toLowerCase();
  const key = fromB32(compact);
  if (key.length !== 32) fail('bad-encoding', 'recovery key must be 32 bytes');
  return key;
}
