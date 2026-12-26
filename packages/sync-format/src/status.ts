// Device status channel (docs/STATUS-CHANNEL.md): marker sm:slatio, device status st:<deviceId>,
// notices sn:<deviceId> and sn:all. Byte layouts are in STATUS-CHANNEL.md section 3.
import { b64u, bytesEqual, fromB64u, fromUtf8, isId16, jcs, lp, parseJson, utf8 } from './encoding.js';
import { type Doc, aad, checkEncrypted, checkFields, checkSigLength, open, seal, str } from './envelope.js';
import { fail } from './errors.js';
import { hkdf, importAesKey, isKid, signP1363, verifyP1363 } from './keys.js';

export const STATUS_LABEL = 'slatio status v1';
export const MARKER_ID = 'sm:slatio';
export const MAX_PLAINTEXT = 3 * 1024;
export const MAX_DOC = 4 * 1024;
export const MAX_LOG = 20;
export const MAX_SEQ = 2147483647; // the largest status seq Slatio accepts
export const MAX_ACK = 30; // shortcut: the largest ack that fits the 3 KB plaintext with MAX_LOG full entries (test: largest valid status); the plugin sends the newest 30
export const MAX_NOTICES = 10;

export const STATUS_STATES = ['ok', 'work', 'wait', 'attn', 'stop'] as const;
export const STATUS_REASONS = ['brake', 'conflicts', 'offline', 'integrity', 'storage', 'copied_vault', 'needs_repair'] as const;
export const NOTICE_TYPES = ['update_available', 'maintenance', 'action_needed', 'security'] as const;
// Approved codes (STATUS-CHANNEL.md section 7). The plugin owns the wording; any other code is ignored.
export const ACTION_NEEDED_CODES: readonly string[] = ['plugin_too_old', 'notes_held_back'];
export const SECURITY_CODES: readonly string[] = ['device_paired', 'server_data_check_failed'];

export type StatusState = (typeof STATUS_STATES)[number];
export type StatusReason = (typeof STATUS_REASONS)[number];
export type NoticeType = (typeof NOTICE_TYPES)[number];

export interface DeviceStatus {
  v: 1;
  dev: string;
  client: string;
  seq: number;
  plugin: string;
  platform: string;
  at: string;
  state: StatusState;
  reason: StatusReason | null;
  lastPullAt: string | null;
  lastPushAt: string | null;
  checkpointGen: number;
  pending: number;
  conflicts: number;
  brakeFiles: number;
  skippedLarge: number;
  ack: string[];
  log: { at: string; state: StatusState; reason: StatusReason | null }[];
}

export interface MarkerBody {
  managed: true;
  minWriteSeconds: number;
  latestPlugin: string;
  minPlugin: string;
  issuedAt: string;
}

export interface Notice {
  id: string;
  type: NoticeType;
  params: Record<string, string>;
  createdAt: string;
  expiresAt: string;
}

type Obj = Record<string, unknown>;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isIso = (x: unknown): x is string => typeof x === 'string' && ISO.test(x) && !Number.isNaN(Date.parse(x));
const isSemver = (x: unknown): x is string => typeof x === 'string' && SEMVER.test(x);
const oneOf = <T extends string>(list: readonly T[], x: unknown): x is T => typeof x === 'string' && (list as readonly string[]).includes(x);

function exactKeys(o: Obj, keys: readonly string[]): void {
  if (Object.keys(o).sort().join() !== [...keys].sort().join()) fail('bad-document', 'unexpected or missing field');
}

function checkDocId(id: string, t: 'st' | 'sn'): void {
  const rest = id.slice(3);
  if (!id.startsWith(`${t}:`) || !(isId16(rest) || (t === 'sn' && rest === 'all'))) fail('bad-document', `${t} id ${id}`);
}

// ---- Plaintext validators (STATUS-CHANNEL.md sections 5 and 7) ----

const STATUS_KEYS = ['v', 'dev', 'client', 'seq', 'plugin', 'platform', 'at', 'state', 'reason', 'lastPullAt', 'lastPushAt', 'checkpointGen', 'pending', 'conflicts', 'brakeFiles', 'skippedLarge', 'ack', 'log'];
const LOG_KEYS = ['at', 'state', 'reason'];

/** Strict status plaintext for the document `id` (st:<deviceId>). Any other field is refused. */
export function checkStatus(x: unknown, id: string): asserts x is DeviceStatus {
  if (!isObj(x)) fail('bad-document', 'status must be an object');
  exactKeys(x, STATUS_KEYS);
  if (x.v !== 1) fail('unsupported', `status version ${String(x.v)}`);
  if (x.dev !== id.slice(3) || !isId16(x.dev)) fail('bad-document', 'dev must equal the id in _id');
  if (typeof x.client !== 'string' || !/^[a-z-]{1,32}$/.test(x.client)) fail('bad-document', 'client');
  if (typeof x.platform !== 'string' || !/^[a-z]{1,16}$/.test(x.platform)) fail('bad-document', 'platform');
  if (!isSemver(x.plugin)) fail('bad-document', 'plugin version');
  if (!isIso(x.at)) fail('bad-document', 'at');
  if (!oneOf(STATUS_STATES, x.state)) fail('bad-document', 'state');
  if (x.reason !== null && !oneOf(STATUS_REASONS, x.reason)) fail('bad-document', 'reason');
  for (const k of ['lastPullAt', 'lastPushAt'] as const) if (x[k] !== null && !isIso(x[k])) fail('bad-document', k);
  if (!isCount(x.seq) || x.seq > MAX_SEQ) fail('bad-document', `seq must be an integer from 0 to ${MAX_SEQ}`);
  for (const k of ['checkpointGen', 'pending', 'conflicts', 'brakeFiles', 'skippedLarge'] as const) {
    if (!isCount(x[k])) fail('bad-document', `${k} must be an integer >= 0`);
  }
  if (!Array.isArray(x.ack) || x.ack.length > MAX_ACK || !x.ack.every(isId16)) fail('bad-document', 'ack');
  if (!Array.isArray(x.log) || x.log.length > MAX_LOG) fail('bad-document', 'log');
  for (const e of x.log as unknown[]) {
    if (!isObj(e)) fail('bad-document', 'log entry');
    exactKeys(e, LOG_KEYS);
    if (!isIso(e.at) || !oneOf(STATUS_STATES, e.state) || (e.reason !== null && !oneOf(STATUS_REASONS, e.reason))) fail('bad-document', 'log entry');
  }
}

/** Params of one known notice type; null for an unknown code (ignored, not an error). */
function noticeParams(type: NoticeType, p: Obj): Record<string, string> | null {
  if (type === 'update_available') {
    exactKeys(p, ['version']);
    if (!isSemver(p.version)) fail('bad-document', 'version');
    return { version: p.version };
  }
  if (type === 'maintenance') {
    exactKeys(p, ['from', 'until']);
    if (!isIso(p.from) || !isIso(p.until)) fail('bad-document', 'maintenance window');
    return { from: p.from, until: p.until };
  }
  exactKeys(p, ['code']);
  if (typeof p.code !== 'string') fail('bad-document', 'code');
  const codes = type === 'security' ? SECURITY_CODES : ACTION_NEEDED_CODES;
  return codes.includes(p.code) ? { code: p.code } : null;
}

/**
 * Strict notices plaintext. Unknown types and unknown codes are dropped, never an error. With `now`,
 * expired notices are dropped too. Returns the notices a device may show.
 */
export function parseNotices(x: unknown, now?: number): Notice[] {
  if (!isObj(x)) fail('bad-document', 'notices must be an object');
  exactKeys(x, ['v', 'messages']);
  if (x.v !== 1) fail('unsupported', `notices version ${String(x.v)}`);
  if (!Array.isArray(x.messages) || x.messages.length > MAX_NOTICES) fail('bad-document', 'messages');
  const shown: Notice[] = [];
  for (const m of x.messages as unknown[]) {
    if (!isObj(m)) fail('bad-document', 'message must be an object');
    if (!oneOf(NOTICE_TYPES, m.type)) continue;
    exactKeys(m, ['id', 'type', 'params', 'createdAt', 'expiresAt']);
    if (!isId16(m.id) || !isIso(m.createdAt) || !isIso(m.expiresAt) || !isObj(m.params)) fail('bad-document', 'message fields');
    const params = noticeParams(m.type, m.params);
    if (params === null) continue;
    if (now !== undefined && Date.parse(m.expiresAt) <= now) continue;
    shown.push({ id: m.id, type: m.type, params, createdAt: m.createdAt, expiresAt: m.expiresAt });
  }
  return shown;
}

function checkMarker(body: unknown): asserts body is MarkerBody {
  if (!isObj(body)) fail('bad-document', 'marker body must be an object');
  exactKeys(body, ['managed', 'minWriteSeconds', 'latestPlugin', 'minPlugin', 'issuedAt']);
  if (body.managed !== true || !isCount(body.minWriteSeconds) || !isSemver(body.latestPlugin) || !isSemver(body.minPlugin) || !isIso(body.issuedAt)) {
    fail('bad-document', 'marker body');
  }
}

// ---- Keys, sealing and signatures ----

/** HKDF(vault key, salt = vid, info = LP("slatio status v1", _id)): a different key per document. */
async function docKey(vaultKey: Uint8Array, vid: Uint8Array, id: string): Promise<CryptoKey> {
  if (vaultKey.length !== 32 || vid.length !== 16) fail('bad-document', 'vault key must be 32 bytes and vault id 16');
  return importAesKey(await hkdf(vaultKey, vid, lp(STATUS_LABEL, id)));
}

/** The signed input of sm: and sn: (section 3): LP("slatio status v1", _id, v, data). */
const signedInput = (id: string, data: string): Uint8Array => lp(STATUS_LABEL, id, 1, data);

async function checkSig(authorityPublic: CryptoKey, doc: Doc, data: string): Promise<void> {
  checkSigLength(doc);
  if (!(await verifyP1363(authorityPublic, fromB64u(str(doc, 'sig')), signedInput(String(doc._id), data)))) {
    fail('bad-signature', `${String(doc._id)} signature does not verify`);
  }
}

/** Canonical JSON plaintext, at most 3 KB; the reader insists on the same bytes. */
function plainBytes(value: unknown): Uint8Array {
  const pt = utf8(jcs(value));
  if (pt.length > MAX_PLAINTEXT) fail('bad-document', 'plaintext over 3 KB');
  return pt;
}

function parsePlain(pt: Uint8Array): unknown {
  if (pt.length > MAX_PLAINTEXT) fail('bad-document', 'plaintext over 3 KB');
  const value = parseJson(fromUtf8(pt));
  if (!bytesEqual(pt, utf8(jcs(value)))) fail('bad-document', 'plaintext is not canonical JSON');
  return value;
}

/** Whole document, without CouchDB's `_rev`, at most 4 KB. */
function docBytes(doc: Doc): number {
  return utf8(JSON.stringify({ ...doc, _rev: undefined })).length;
}

/** Encrypts; the caller adds any signature and checks the 4 KB whole-document limit. */
async function sealDoc(vaultKey: Uint8Array, vid: Uint8Array, kid: string, t: 'st' | 'sn', id: string, pt: Uint8Array): Promise<Doc> {
  if (!isKid(kid)) fail('bad-document', 'invalid key id');
  const { n, ct } = await seal(await docKey(vaultKey, vid, id), pt, aad(id, t, 1, kid));
  return { _id: id, t, v: 1, kid, n, ct };
}

async function openDoc(doc: Doc, vid: Uint8Array, vaultKeyFor: (kid: string) => Uint8Array, t: 'st' | 'sn', kid: string): Promise<unknown> {
  const id = String(doc._id);
  if (docBytes(doc) > MAX_DOC) fail('bad-document', 'document over 4 KB');
  const pt = await open(await docKey(vaultKeyFor(kid), vid, id), str(doc, 'n'), str(doc, 'ct'), aad(id, t, 1, kid));
  return parsePlain(pt);
}

/** st: document from the device status. The id is st:<dev>, and the device's own key id. */
export async function sealStatus(vaultKey: Uint8Array, vid: Uint8Array, kid: string, status: DeviceStatus): Promise<Doc> {
  const id = `st:${status.dev}`;
  checkStatus(status, id);
  const doc = await sealDoc(vaultKey, vid, kid, 'st', id, plainBytes(status));
  if (docBytes(doc) > MAX_DOC) fail('bad-document', 'status document over 4 KB');
  return doc;
}

export async function openStatus(doc: Doc, vid: Uint8Array, vaultKeyFor: (kid: string) => Uint8Array): Promise<DeviceStatus> {
  const kid = checkEncrypted(doc, 'st');
  checkDocId(String(doc._id), 'st');
  const value = await openDoc(doc, vid, vaultKeyFor, 'st', kid);
  checkStatus(value, String(doc._id));
  return value;
}

/** sn: document. `plaintext` is {v: 1, messages}; the signature covers the ciphertext. */
export async function sealNotices(
  authorityPrivate: CryptoKey,
  vaultKey: Uint8Array,
  vid: Uint8Array,
  kid: string,
  id: string,
  plaintext: unknown,
): Promise<Doc> {
  checkDocId(id, 'sn');
  parseNotices(plaintext);
  const doc = await sealDoc(vaultKey, vid, kid, 'sn', id, plainBytes(plaintext));
  const sig = await signP1363(authorityPrivate, signedInput(id, String(doc.ct)));
  const signed = { ...doc, sig: b64u(sig) };
  if (docBytes(signed) > MAX_DOC) fail('bad-document', 'notices document over 4 KB');
  return signed;
}

export async function openNotices(
  doc: Doc,
  vid: Uint8Array,
  vaultKeyFor: (kid: string) => Uint8Array,
  authorityPublic: CryptoKey,
  now?: number,
): Promise<Notice[]> {
  const kid = checkEncrypted(doc, 'sn', ['sig']);
  checkDocId(String(doc._id), 'sn');
  await checkSig(authorityPublic, doc, str(doc, 'ct'));
  return parseNotices(await openDoc(doc, vid, vaultKeyFor, 'sn', kid), now);
}

/** sm:slatio marker. Signed, not encrypted; the signature covers the canonical body. */
export async function signMarker(authorityPrivate: CryptoKey, body: MarkerBody): Promise<Doc> {
  checkMarker(body);
  const sig = await signP1363(authorityPrivate, signedInput(MARKER_ID, jcs(body)));
  return { _id: MARKER_ID, t: 'sm', v: 1, body, sig: b64u(sig) };
}

export async function verifyMarker(doc: Doc, authorityPublic: CryptoKey): Promise<MarkerBody> {
  checkFields(doc, ['t', 'v', 'body', 'sig']);
  if (doc._id !== MARKER_ID || doc.t !== 'sm') fail('bad-document', 'not the status marker');
  if (doc.v !== 1) fail('unsupported', `marker version ${String(doc.v)}`);
  checkMarker(doc.body);
  await checkSig(authorityPublic, doc, jcs(doc.body));
  return doc.body;
}
