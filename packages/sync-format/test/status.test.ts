// Checks the device status channel (docs/STATUS-CHANNEL.md) against vectors/status-v1.json and
// the strict rules of sections 3, 4, 5 and 7. Vectors are recomputed; signatures are verified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { b32, fromB32, fromB64u, lp } from '../src/encoding.js';
import { FormatError } from '../src/errors.js';
import { docKind } from '../src/documents.js';
import { hkdf, generateAuthorityKey, importAuthorityPublic, newVaultId, newVaultKey } from '../src/keys.js';
import {
  MAX_ACK,
  MAX_LOG,
  MAX_SEQ,
  checkStatus,
  openNotices,
  openStatus,
  parseNotices,
  sealNotices,
  sealStatus,
  signMarker,
  verifyMarker,
  type DeviceStatus,
} from '../src/status.js';
import type { Doc } from '../src/envelope.js';
import { queueRandom, resetRandom } from './fixtures.js';

const V = JSON.parse(readFileSync(new URL('../../vectors/status-v1.json', import.meta.url), 'utf8'));
const VID = fromB32(V.inputs.vid);
const VK = fromB64u(V.inputs.vaultKey);
const DEV1: string = V.inputs.devices.dev1;
const DEV2: string = V.inputs.devices.dev2;
const NOW: number = V.inputs.now;
const ID1 = `st:${DEV1}`;
const authPub = await importAuthorityPublic(fromB64u(V.inputs.authority.publicRaw));
const vaultKeyFor = () => VK;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const plain = (): DeviceStatus => JSON.parse(V.status.plaintextJcs);

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => e instanceof FormatError && e.code === code, `expected ${code}`);
}
function throwsCode(f: () => unknown, code: string) {
  assert.throws(f, (e: unknown) => e instanceof FormatError && e.code === code, `expected ${code}`);
}

// ---- Vectors ----

test('vector: the per-document key and the status document reproduce byte for byte', async () => {
  assert.equal(V.subkey.id, ID1);
  assert.equal(Buffer.from(await hkdf(VK, VID, lp('slatio status v1', ID1))).toString('base64url'), V.subkey.key);
  queueRandom(fromB64u(V.status.nonce));
  try {
    assert.deepEqual(await sealStatus(VK, VID, 'v1', plain()), V.status.doc);
  } finally {
    resetRandom();
  }
  assert.deepEqual(await openStatus(clone(V.status.doc), VID, vaultKeyFor), plain());
});

test('a status seq above MAX_SEQ is refused, the largest one is accepted', async () => {
  assert.doesNotThrow(() => checkStatus({ ...plain(), seq: MAX_SEQ }, ID1));
  assert.throws(() => checkStatus({ ...plain(), seq: MAX_SEQ + 1 }, ID1), FormatError);
  await assert.rejects(sealStatus(VK, VID, 'v1', { ...plain(), seq: MAX_SEQ + 1 }), FormatError);
});

test('vector: the marker verifies with the authority key, a changed body does not', async () => {
  assert.deepEqual(await verifyMarker(clone(V.marker.doc), authPub), JSON.parse(V.marker.bodyJcs));
  const changed = clone(V.marker.doc);
  changed.body.minWriteSeconds = 60;
  await rejects(verifyMarker(changed, authPub), 'bad-signature');
});

test('vector: notices open to the messages shown at the vector time', async () => {
  const shown = await openNotices(clone(V.notices.doc), VID, vaultKeyFor, authPub, NOW);
  assert.deepEqual(shown.map((m) => m.id), V.notices.shownIds);
  assert.deepEqual(shown.map((m) => m.id), ['zch6ghca5gaznm6v2ciutcbg5i', 'p6xofwiphbiyyapqurnh4auid4']);
});

test('vector negatives: a moved, tampered or badly signed document is refused', async () => {
  await rejects(openStatus(clone(V.negatives.tamperedStatus), VID, vaultKeyFor), 'auth-failed');
  await rejects(openStatus(clone(V.negatives.movedStatus), VID, vaultKeyFor), 'auth-failed');
  await rejects(openNotices(clone(V.negatives.noticeBadSig), VID, vaultKeyFor, authPub, NOW), 'bad-signature');
});

// ---- Routing: status ids are skipped, never deleted or counted ----

test('docKind skips sm:, st: and sn: documents', () => {
  assert.equal(docKind({ _id: 'sm:slatio', t: 'sm', v: 1 }), 'skip');
  assert.equal(docKind({ _id: ID1, t: 'st', v: 1 }), 'skip');
  assert.equal(docKind({ _id: 'sn:all', t: 'sn', v: 1 }), 'skip');
});

// ---- Status plaintext ----

test('status: a field outside the fixed list, a missing one, or a wrong value is refused', () => {
  const firstLog = { at: '2026-11-26T09:14:00Z', state: 'attn', reason: 'brake' };
  const cases: [(s: Record<string, unknown>) => void, string][] = [
    [(s) => (s.extra = 1), 'bad-document'],
    [(s) => delete s.seq, 'bad-document'],
    [(s) => (s.dev = DEV2), 'bad-document'],
    [(s) => (s.state = 'boom'), 'bad-document'],
    [(s) => (s.reason = 'oops'), 'bad-document'],
    [(s) => (s.log = [{ ...firstLog, reason: 'x' }]), 'bad-document'],
    [(s) => (s.log = Array(21).fill(firstLog)), 'bad-document'],
    [(s) => (s.ack = Array(51).fill(DEV1)), 'bad-document'],
    [(s) => (s.ack = ['nope']), 'bad-document'],
    [(s) => (s.seq = -1), 'bad-document'],
    [(s) => (s.lastPullAt = 'yesterday'), 'bad-document'],
    [(s) => (s.plugin = '0.5'), 'bad-document'],
    [(s) => (s.v = 2), 'unsupported'],
  ];
  for (const [mutate, code] of cases) {
    const s = plain() as unknown as Record<string, unknown>;
    mutate(s);
    throwsCode(() => checkStatus(s, ID1), code);
  }
  checkStatus(plain(), ID1);
  checkStatus({ ...plain(), reason: null, state: 'ok' }, ID1);
});

test('status: the largest valid status seals within 3 KB, with the longest values', async () => {
  const longAt = '2026-11-26T12:00:00.000Z';
  const ack = Array.from({ length: MAX_ACK }, (_, i) => b32(Uint8Array.from({ length: 16 }, (_, j) => i + j)));
  const big: DeviceStatus = {
    ...plain(), client: 'a-'.repeat(16), platform: 'abcdefghijklmnop', plugin: '999.999.999', at: longAt,
    state: 'attn', reason: 'needs_repair', lastPullAt: longAt, lastPushAt: longAt,
    seq: MAX_SEQ, checkpointGen: Number.MAX_SAFE_INTEGER, pending: Number.MAX_SAFE_INTEGER,
    conflicts: Number.MAX_SAFE_INTEGER, brakeFiles: Number.MAX_SAFE_INTEGER, skippedLarge: Number.MAX_SAFE_INTEGER,
    ack, log: Array(MAX_LOG).fill({ at: longAt, state: 'attn', reason: 'needs_repair' }),
  };
  assert.deepEqual(await openStatus(await sealStatus(VK, VID, 'v1', big), VID, () => VK), big);
});

// ---- Notices plaintext ----

test('notices: unknown type or code is ignored; a known type with bad params is an error', () => {
  const msg = (type: string, params: unknown, id = 'zch6ghca5gaznm6v2ciutcbg5i') => ({
    id, type, params, createdAt: '2026-11-26T08:00:00Z', expiresAt: '2026-12-26T08:00:00Z',
  });
  assert.deepEqual(parseNotices({ v: 1, messages: [msg('future', {})] }), []);
  assert.deepEqual(parseNotices({ v: 1, messages: [msg('security', { code: 'x' })] }), []);
  throwsCode(() => parseNotices({ v: 1, messages: [msg('update_available', { version: '1.0' })] }), 'bad-document');
  throwsCode(() => parseNotices({ v: 1, messages: [msg('maintenance', { from: 'soon', until: 'x' })] }), 'bad-document');
  throwsCode(() => parseNotices({ v: 1, messages: [msg('update_available', { version: '0.5.0' }, 'short')] }), 'bad-document');
  throwsCode(() => parseNotices({ v: 1, messages: [{ ...msg('update_available', { version: '0.5.0' }), extra: 1 }] }), 'bad-document');
  throwsCode(() => parseNotices({ v: 1, messages: Array(11).fill(msg('update_available', { version: '0.5.0' })) }), 'bad-document');
  throwsCode(() => parseNotices({ v: 2, messages: [] }), 'unsupported');
});

test('notices: expired messages are dropped when the time is given', () => {
  const m = { id: 'zch6ghca5gaznm6v2ciutcbg5i', type: 'update_available', params: { version: '0.5.0' }, createdAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z' };
  assert.equal(parseNotices({ v: 1, messages: [m] }).length, 1);
  assert.equal(parseNotices({ v: 1, messages: [m] }, NOW).length, 0);
});

// ---- Marker ----

test('marker: managed must be true and no field may be added', async () => {
  const body = JSON.parse(V.marker.bodyJcs);
  const authPriv = (await generateAuthorityKey()).privateKey;
  await rejects(signMarker(authPriv, { ...body, managed: false }), 'bad-document');
  await rejects(signMarker(authPriv, { ...body, extra: 1 }), 'bad-document');
  const doc: Doc = { ...clone(V.marker.doc), extra: 1 };
  await rejects(verifyMarker(doc, authPub), 'bad-document');
});

// ---- Fresh keys: round trip, wrong vault key, wrong document id ----

test('round trip with fresh keys; a wrong vault key or a bad id is refused', async () => {
  const vk = newVaultKey();
  const vid = newVaultId();
  const auth = await generateAuthorityKey();
  const notices = { v: 1, messages: [] };
  const doc = await sealNotices(auth.privateKey, vk, vid, 'v1', 'sn:all', notices);
  assert.deepEqual(await openNotices(doc, vid, () => vk, auth.publicKey), []);
  await rejects(openNotices(doc, vid, () => newVaultKey(), auth.publicKey), 'auth-failed');
  await rejects(sealNotices(auth.privateKey, vk, vid, 'v1', `sn:${DEV1}x`, notices), 'bad-document');

  const stDoc = await sealStatus(vk, vid, 'v1', plain());
  assert.deepEqual(await openStatus(stDoc, vid, () => vk), plain());
  await rejects(openStatus(stDoc, vid, () => newVaultKey()), 'auth-failed');
});
