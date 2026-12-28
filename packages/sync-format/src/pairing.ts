import { ab, b32, b64u, concat, fromB64u, fromUtf8, sha256, utf8, jcs, parseJson, isId16 } from './encoding.js';
import { fail } from './errors.js';
import { ecdh, hmac, importAesKey, importDevicePublic, importAuthorityPublic, isKid } from './keys.js';
import { open, seal } from './envelope.js';
import { randomBytes } from './random.js';

const TOKEN_BYTES = 32;

export interface PairLink { v: 1; u: string; t: string }

/** Slatio's base address: origin and path, no trailing slash. Requests append `/sync/...` to it. */
function baseAddress(server: URL): string { return server.origin + server.pathname.replace(/\/+$/, ''); }

export function parsePairLink(text: string): PairLink {
  try {
    const url = new URL(text);
    if (text.trim() !== text || /[\r\n\t ]/.test(text) || /[&#]$/.test(text) || /#(?:$|&)/.test(text)) throw new Error('invalid');
    if (url.protocol !== 'obsidian:' || url.hostname !== 'slatio-sync' || url.pathname !== '' || text.includes('#') || url.username || url.password) throw new Error('invalid');
    const params = [...url.searchParams.entries()];
    if (params.length !== 3 || new Set(params.map(([k]) => k)).size !== 3 || params.some(([k]) => !['v','u','t'].includes(k))) throw new Error('invalid');
    const v = url.searchParams.get('v')!, u = url.searchParams.get('u')!, t = url.searchParams.get('t')!;
    if (v !== '1' || !/^[A-Za-z0-9_-]{43}$/.test(t) || fromB64u(t).length !== TOKEN_BYTES || b64u(fromB64u(t)) !== t) throw new Error('invalid');
    if (!u || /[@?#\\\r\n\t ]/.test(u)) throw new Error('invalid');
    const server = new URL(u);
    if (server.username || server.password || server.search || server.hash) throw new Error('invalid');
    const rawAuthority = u.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/)?.[1];
    if (!rawAuthority || rawAuthority.toLowerCase() !== server.host.toLowerCase()) throw new Error('invalid');
    if (!(server.protocol === 'https:' || (server.protocol === 'http:' && ['localhost','127.0.0.1'].includes(server.hostname)))) throw new Error('invalid');
    if (!server.hostname) throw new Error('invalid');
    return { v: 1, u: baseAddress(server), t };
  } catch { return fail('bad-document', 'invalid pairing link'); }
}

export function buildPairLink(u: string, tokenBytes: Uint8Array): string {
  if (tokenBytes.length !== TOKEN_BYTES) fail('bad-document', 'pair token must be 32 bytes');
  // Validate the server URL using the same policy as the parser.
  const server = new URL(u);
  // Checked on the raw text too: `new URL` drops an empty query, fragment or credentials.
  if (/[@?#\\\r\n\t ]/.test(u) || server.username || server.password || server.search || server.hash || !(server.protocol === 'https:' || (server.protocol === 'http:' && ['localhost','127.0.0.1'].includes(server.hostname)))) fail('bad-document', 'invalid pairing server URL');
  // Normalised first (default port, international host name): the parser accepts only the normal form.
  const link = `obsidian://slatio-sync?v=1&u=${encodeURIComponent(baseAddress(server))}&t=${b64u(tokenBytes)}`;
  parsePairLink(link);
  return link;
}

function lp32(...parts: Uint8Array[]): Uint8Array {
  return concat(...parts.flatMap((p) => { const n = p.length; return [new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]), p]; }));
}

/** The claim metadata a commitment binds: each string exactly as it goes into the claim (`lpk` as its base64url text). */
export interface PairClaimInfo { name: string; platform: string; lpk?: string | undefined; ovid?: string | undefined; ovname?: string | undefined }

/** Pairing protocol 2: the commitment `c` a device sends in its claim, before it knows Slatio's key (docs/PAIRING.md 4.3). */
export async function pairCommit(args: { token: Uint8Array; dpk: Uint8Array; nd: Uint8Array } & PairClaimInfo): Promise<Uint8Array> {
  const { token, dpk, nd, name, platform, lpk = '', ovid = '', ovname = '' } = args;
  if (token.length !== TOKEN_BYTES) fail('bad-document', 'pair token must be 32 bytes');
  if (dpk.length !== 65) fail('bad-document', 'device public key must be 65 bytes');
  if (nd.length !== 32) fail('bad-document', 'pair nonce must be 32 bytes');
  return sha256(concat(utf8('slatio-sync pair v2 commit'), lp32(token, dpk, nd, ...[name, platform, lpk, ovid, ovname].map(utf8))));
}

/** The key-derivation context. `commit`: the 32-byte commitment (protocol 2), or an explicit null for protocol 1. */
export function pairContext(sid: Uint8Array, dpk: Uint8Array, spk: Uint8Array, commit: Uint8Array | null): Uint8Array {
  if (commit === null) return lp32(sid, dpk, spk);
  if (!(commit instanceof Uint8Array) || commit.length !== 32) fail('bad-document', 'pair commitment must be 32 bytes, or null for protocol 1');
  return lp32(sid, dpk, spk, commit);
}

export async function pairSecrets(args: { ownPrivate: CryptoKey; otherPublicRaw: Uint8Array; token: Uint8Array; sid: Uint8Array; dpk: Uint8Array; spk: Uint8Array; commit: Uint8Array | null }): Promise<{ kSeal: Uint8Array; kAuth: Uint8Array; kCode: Uint8Array; code: string }> {
  const { ownPrivate, otherPublicRaw, token, sid, dpk, spk, commit } = args;
  if (token.length !== 32) fail('bad-document', 'pair token must be 32 bytes');
  const ctx = pairContext(sid, dpk, spk, commit), version = commit === null ? 'v1' : 'v2';
  const z = await ecdh(ownPrivate, await importDevicePublic(otherPublicRaw));
  const salt = await sha256(token);
  const derive = (label: string, len: number) => crypto.subtle.importKey('raw', ab(z), 'HKDF', false, ['deriveBits']).then((k) => crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info: ab(concat(utf8(`slatio-sync pair ${version} ${label}`), ctx)) }, k, len * 8)).then((b) => new Uint8Array(b));
  const [kSeal, kAuth, kCode] = await Promise.all([derive('seal',32),derive('auth',32),derive('code',8)]);
  return { kSeal, kAuth, kCode, code: pairCode(kCode) };
}

export function pairCode(kCode: Uint8Array): string {
  let value = 0n; for (const b of kCode) value = (value << 8n) | BigInt(b);
  return (value % 1000000n).toString().padStart(6, '0');
}

export function formatCode(code: string): string {
  if (!/^\d{6}$/.test(code)) fail('bad-document', 'pair code must be six digits');
  return `${code.slice(0,3)} ${code.slice(3)}`;
}

export async function authProof(kAuth: Uint8Array | CryptoKey, label: 'result'|'ack', sid: Uint8Array): Promise<Uint8Array> {
  const key = kAuth instanceof Uint8Array ? await crypto.subtle.importKey('raw', ab(kAuth), {name:'HMAC', hash:'SHA-256'}, false, ['sign']) : kAuth;
  return hmac(key, concat(utf8(label), sid));
}

export function verifyProof(expected: Uint8Array, actual: Uint8Array): boolean {
  if (expected.length !== actual.length) return false;
  let diff = 0; for (let i=0;i<expected.length;i++) diff |= expected[i]! ^ actual[i]!;
  return diff === 0;
}

export type PairFloor = null | { headerGen: number; checkpointGen: number; checkpointDigest: string; checkpointV: 1|2 };
export type PairBundle = { v: 2; vid: string; ovid: string; vaultName: string; authorityPublic: string; keys: Record<string,string>; activeKid: string; couch: {url:string; db:string; user:string; password:string}; deviceId:string; floor: PairFloor };

// The vault binding id: 16 random bytes, the same b32 form as vid. Not secret.
export function newOvid(): string { return b32(randomBytes(16)); }
export function isOvid(s: unknown): s is string { return isId16(s); }

async function validateBundle(value: unknown): Promise<void> {
  const isRecord = (o: unknown): o is Record<string, unknown> => typeof o === 'object' && o !== null && !Array.isArray(o);
  const exact = (o: unknown, fields: string[]): o is Record<string, unknown> => {
    if (!isRecord(o)) return false;
    return Object.keys(o).length === fields.length && fields.every((k) => Object.hasOwn(o, k));
  };
  const text = (rec: Record<string, unknown>, k: string): string => {
    const v = rec[k];
    if (typeof v !== 'string') fail('bad-document', `${k} must be a string`);
    return v;
  };
  if (typeof value === 'object' && value !== null && 'v' in value && value.v !== 2) fail('bad-document', 'unsupported bundle version: update the plugin or the server');
  if (!exact(value, ['v','vid','ovid','vaultName','authorityPublic','keys','activeKid','couch','deviceId','floor']) || value.v !== 2) fail('bad-document','invalid pairing bundle fields or version');
  const obj = value;
  const vid = text(obj, 'vid'), ovid = text(obj, 'ovid'), vaultName = text(obj, 'vaultName'), authorityPublic = text(obj, 'authorityPublic'), activeKid = text(obj, 'activeKid'), deviceId = text(obj, 'deviceId');
  if (!isId16(vid)) fail('bad-document','invalid vid');
  if (!isOvid(ovid)) fail('bad-document','invalid ovid');
  if (!isId16(deviceId)) fail('bad-document','invalid deviceId');
  if (vaultName.length > 128 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(vaultName)) fail('bad-document','invalid vaultName');
  const couch = obj.couch;
  if (!exact(couch,['url','db','user','password']) || Object.values(couch).some((v) => typeof v !== 'string')) fail('bad-document','invalid couch fields');
  const couchUrlText = text(couch, 'url'), couchDb = text(couch, 'db'), couchUser = text(couch, 'user'), couchPassword = text(couch, 'password');
  if (!couchDb || !couchUser || !couchPassword) fail('bad-document','empty couch field');
  const couchUrl = new URL(couchUrlText);
  if (couchUrl.username || couchUrl.password || !(couchUrl.protocol === 'https:' || (couchUrl.protocol === 'http:' && ['localhost','127.0.0.1'].includes(couchUrl.hostname)))) fail('bad-document','invalid couch URL');
  const keys = obj.keys;
  if (!isRecord(keys) || !Object.keys(keys).length) fail('bad-document','keys must be a non-empty object');
  for (const [kid,key] of Object.entries(keys)) if (!isKid(kid) || typeof key !== 'string' || fromB64u(key).length !== 32) fail('bad-document','invalid vault key');
  if (!Object.hasOwn(keys,activeKid)) fail('bad-document','activeKid is not in keys');
  const authority = fromB64u(authorityPublic);
  if (authority.length !== 65 || authority[0] !== 4) fail('bad-document','invalid authority public key');
  // Imported by both seal and open through shared validation.
  if (obj.floor !== null) {
    const f = obj.floor;
    if (!exact(f,['headerGen','checkpointGen','checkpointDigest','checkpointV'])) fail('bad-document','invalid floor');
    const { headerGen, checkpointGen, checkpointDigest, checkpointV } = f;
    if (typeof headerGen !== 'number' || !Number.isSafeInteger(headerGen) || headerGen<1 || typeof checkpointGen !== 'number' || !Number.isSafeInteger(checkpointGen) || checkpointGen<1 || typeof checkpointDigest!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(checkpointDigest) || fromB64u(checkpointDigest).length !== 32 || (checkpointV !== 1 && checkpointV !== 2)) fail('bad-document','invalid floor');
  }
  // Ensure the encoded authority key is a valid P-256 point for both callers.
  await importAuthorityPublic(authority);
}

// The label is the same in both pairing protocols: ctx and kSeal separate them.
function bundleAad(ctx: Uint8Array): Uint8Array { return concat(utf8('slatio-sync pair v1 bundle'), ctx); }
export async function sealBundlePlaintextWithNonce(kSeal: Uint8Array | CryptoKey, ctx: Uint8Array, plaintext: string, nonce: Uint8Array): Promise<{n:string;ct:string}> {
  const key = kSeal instanceof Uint8Array ? await importAesKey(kSeal) : kSeal;
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv:ab(nonce),additionalData:ab(bundleAad(ctx)),tagLength:128},key,ab(utf8(plaintext)));
  return {n:b64u(nonce),ct:b64u(new Uint8Array(ciphertext))};
}
export async function sealBundleWithNonce(kSeal: Uint8Array | CryptoKey, ctx: Uint8Array, bundleObj: PairBundle, nonce: Uint8Array): Promise<{n:string;ct:string}> {
  await validateBundle(bundleObj);
  return sealBundlePlaintextWithNonce(kSeal, ctx, jcs(bundleObj), nonce);
}
export async function sealBundle(kSeal: Uint8Array | CryptoKey, ctx: Uint8Array, bundleObj: PairBundle): Promise<{n:string;ct:string}> {
  await validateBundle(bundleObj);
  const key = kSeal instanceof Uint8Array ? await importAesKey(kSeal) : kSeal;
  return seal(key, utf8(jcs(bundleObj)), bundleAad(ctx));
}
export async function openBundle(kSeal: Uint8Array | CryptoKey, ctx: Uint8Array, n: string, ct: string): Promise<PairBundle> {
  const key = kSeal instanceof Uint8Array ? await importAesKey(kSeal) : kSeal;
  const parsed = parseJson(fromUtf8(await open(key,n,ct,bundleAad(ctx))));
  await validateBundle(parsed);
  await importAuthorityPublic(fromB64u((parsed as PairBundle).authorityPublic));
  return parsed as PairBundle;
}
