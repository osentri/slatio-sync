// Key-wrap records (docs/FORMAT.md section 4.4).
import { b64u, fromB64u, isId16, jcs, parseJson, utf8, fromUtf8 } from './encoding.js';
import { type Doc, aad, checkEncrypted, open, seal, str } from './envelope.js';
import { fail } from './errors.js';
import {
  ecdh,
  exportPublicRaw,
  generateDeviceKey,
  hkdf,
  importAesKey,
  importDevicePublic,
  isKid,
} from './keys.js';
import { lp } from './encoding.js';

export const ALG_DEVICE = 'ecdh-p256-hkdf-a256gcm';
export const ALG_RECOVERY = 'hkdf-a256gcm';
const KW_FIELDS = ['r', 'alg', 'epk'] as const;

export function deviceRecipient(deviceId: string): string {
  if (!isId16(deviceId)) fail('bad-document', 'deviceId must be 16 bytes in base32');
  return `d-${deviceId}`;
}

export function keyWrapId(kid: string, recipient: string): string {
  if (!isKid(kid)) fail('bad-document', 'invalid kid');
  return `kw:${kid}:${recipient}`;
}

function kwAad(id: string, kid: string, r: string, alg: string, epk: string): Uint8Array {
  return aad(id, 'kw', 1, kid, [r, alg, epk]);
}

/** Checks plain fields and the id grammar. Returns kid, recipient, alg, epk. */
function checkKeyWrap(doc: Doc): { kid: string; r: string; alg: string; epk: string } {
  const kid = checkEncrypted(doc, 'kw', KW_FIELDS);
  const r = str(doc, 'r');
  const alg = str(doc, 'alg');
  const epk = str(doc, 'epk');
  if (doc._id !== keyWrapId(kid, r)) fail('bad-document', 'key-wrap id must be kw:<kid>:<r>');
  if (r === 'recovery') {
    if (alg !== ALG_RECOVERY || epk !== '') fail('bad-document', 'recovery wrap needs alg hkdf-a256gcm and empty epk');
  } else if (r.startsWith('d-') && isId16(r.slice(2))) {
    if (alg !== ALG_DEVICE) fail('unsupported', `key-wrap alg ${alg}`);
  } else {
    fail('unsupported', `key-wrap recipient ${r}`);
  }
  return { kid, r, alg, epk };
}

export function keyWrapRecipient(doc: Doc): string {
  return checkKeyWrap(doc).r;
}

// ---- Device wraps ----

/**
 * Wraps a vault key to a device. `ephemeral` is for test vectors only; normal callers omit it and
 * a fresh key pair is generated for every wrap.
 */
export async function wrapForDevice(
  vid: Uint8Array,
  kid: string,
  vaultKey: Uint8Array,
  deviceId: string,
  devicePublicRaw: Uint8Array,
  ephemeral?: CryptoKeyPair,
): Promise<Doc> {
  if (vaultKey.length !== 32) fail('bad-document', 'vault key must be 32 bytes');
  const r = deviceRecipient(deviceId);
  const id = keyWrapId(kid, r);
  const devicePub = await importDevicePublic(devicePublicRaw);
  const eph = ephemeral ?? (await generateDeviceKey());
  const epk = b64u(await exportPublicRaw(eph.publicKey));
  const shared = await ecdh(eph.privateKey, devicePub);
  const wrapKey = await importAesKey(await hkdf(shared, vid, lp('slatio-sync', '1', 'kw', kid, r, epk)));
  const { n, ct } = await seal(wrapKey, vaultKey, kwAad(id, kid, r, ALG_DEVICE, epk));
  return { _id: id, t: 'kw', v: 1, kid, r, alg: ALG_DEVICE, epk, n, ct };
}

export async function unwrapAsDevice(doc: Doc, vid: Uint8Array, deviceId: string, devicePrivate: CryptoKey): Promise<{ kid: string; vaultKey: Uint8Array }> {
  const { kid, r, alg, epk } = checkKeyWrap(doc);
  if (r !== deviceRecipient(deviceId)) fail('bad-document', 'key wrap is for another device');
  const ephPub = await importDevicePublic(fromB64u(epk));
  const shared = await ecdh(devicePrivate, ephPub);
  const wrapKey = await importAesKey(await hkdf(shared, vid, lp('slatio-sync', '1', 'kw', kid, r, epk)));
  const vaultKey = await open(wrapKey, doc.n as string, doc.ct as string, kwAad(doc._id as string, kid, r, alg, epk));
  if (vaultKey.length !== 32) fail('bad-document', 'wrapped vault key must be 32 bytes');
  return { kid, vaultKey };
}

// ---- Recovery wrap ----

async function recoveryWrapKey(recoveryKey: Uint8Array, vid: Uint8Array, kid: string): Promise<CryptoKey> {
  if (recoveryKey.length !== 32) fail('bad-document', 'recovery key must be 32 bytes');
  return importAesKey(await hkdf(recoveryKey, vid, lp('slatio-sync', '1', 'kw', kid, 'recovery')));
}

export async function wrapForRecovery(
  vid: Uint8Array,
  kid: string,
  vaultKey: Uint8Array,
  authorityPkcs8: Uint8Array,
  recoveryKey: Uint8Array,
): Promise<Doc> {
  if (vaultKey.length !== 32) fail('bad-document', 'vault key must be 32 bytes');
  const id = keyWrapId(kid, 'recovery');
  const plaintext = utf8(jcs({ k: b64u(vaultKey), auth: b64u(authorityPkcs8) }));
  const { n, ct } = await seal(await recoveryWrapKey(recoveryKey, vid, kid), plaintext, kwAad(id, kid, 'recovery', ALG_RECOVERY, ''));
  return { _id: id, t: 'kw', v: 1, kid, r: 'recovery', alg: ALG_RECOVERY, epk: '', n, ct };
}

export async function unwrapRecovery(
  doc: Doc,
  vid: Uint8Array,
  recoveryKey: Uint8Array,
): Promise<{ kid: string; vaultKey: Uint8Array; authorityPkcs8: Uint8Array }> {
  const { kid, r, alg, epk } = checkKeyWrap(doc);
  if (r !== 'recovery') fail('bad-document', 'not a recovery wrap');
  const pt = await open(await recoveryWrapKey(recoveryKey, vid, kid), doc.n as string, doc.ct as string, kwAad(doc._id as string, kid, r, alg, epk));
  const o = parseJson(fromUtf8(pt));
  if (typeof o !== 'object' || o === null || jcs(o) !== fromUtf8(pt)) fail('bad-document', 'recovery payload must be canonical JSON');
  const { k, auth } = o as Record<string, unknown>;
  if (typeof k !== 'string' || typeof auth !== 'string' || Object.keys(o).length !== 2) fail('bad-document', 'recovery payload');
  const vaultKey = fromB64u(k);
  if (vaultKey.length !== 32) fail('bad-document', 'wrapped vault key must be 32 bytes');
  return { kid, vaultKey, authorityPkcs8: fromB64u(auth) };
}
