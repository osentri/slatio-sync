// Checks vectors/v1.json: everything is recomputed from the inputs and must match byte for byte;
// signatures are verified. Then the negative cases from docs/FORMAT.md section 12.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ab, b64u, fromB32, fromB64u } from '../src/encoding.js';
import { aad, type Doc } from '../src/envelope.js';
import { FormatError } from '../src/errors.js';
import { chunkId, cutPoints, gear, openChunk, sealChunk } from '../src/chunks.js';
import {
  authorityFingerprint,
  deriveKeySet,
  deriveSubkeyBytes,
  formatRecoveryKey,
  importAuthorityPrivate,
  importAuthorityPublic,
  parseRecoveryKey,
  type KeySet,
  type SubkeyPurpose,
} from '../src/keys.js';
import { MAX_G_JUMP, REPAIR_G_STEP, plausibleG, acceptGeneration, contentHash, encodeRecordPlaintext, openFileRecord, sealFileRecord, type FileRecord } from '../src/records.js';
import { unwrapAsDevice, unwrapRecovery, wrapForDevice, wrapForRecovery } from '../src/keywrap.js';
import { keyStateFor, signHeader, verifyHeader } from '../src/signed.js';
import { docKind } from '../src/documents.js';
import { type ByteSpec, bytesOf, ecdhPair, importEcdhPrivate, queueRandom, resetRandom } from './fixtures.js';

const V = JSON.parse(readFileSync(new URL('../../vectors/v1.json', import.meta.url), 'utf8'));
const VID = fromB32(V.inputs.vid);
const VK = { v1: fromB64u(V.inputs.vaultKeys.v1), v2: fromB64u(V.inputs.vaultKeys.v2) };
const ks1 = await deriveKeySet(VK.v1, VID, 'v1');
const keysFor = (kid: string): KeySet => {
  if (kid !== 'v1') throw new FormatError('unknown-key', kid);
  return ks1;
};
const authPub = await importAuthorityPublic(fromB64u(V.inputs.authority.publicRaw));

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => e instanceof FormatError && e.code === code, `expected ${code}`);
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

test('subkeys', async () => {
  for (const s of V.subkeys) {
    const kid = s.kid as 'v1' | 'v2';
    assert.equal(b64u(await deriveSubkeyBytes(VK[kid], VID, kid, s.purpose as SubkeyPurpose)), s.key);
  }
});

test('gear table and cut points', async () => {
  const g = await gear();
  const bytes = new Uint8Array(1024);
  g.forEach((v, i) => new DataView(bytes.buffer).setUint32(i * 4, v));
  assert.equal(b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', ab(bytes)))), V.gear.sha256OfBigEndianTable);
  for (const c of V.cdc) {
    const input = bytesOf(c.input as ByteSpec);
    const lens = await cutPoints(input);
    assert.deepEqual(lens, c.lengths, c.name);
    assert.equal(lens.reduce((a, b) => a + b, 0), input.length);
    lens.slice(0, -1).forEach((l) => assert.ok(l >= 16384 && l <= 262144));
  }
});

test('chunks: reproduce, open, and check id', async () => {
  for (const c of V.chunks) {
    const raw = bytesOf(c.input as ByteSpec);
    queueRandom(fromB64u(c.nonce));
    const { cid, doc } = await sealChunk(ks1, raw, { compress: c.compress });
    resetRandom();
    assert.equal(cid, c.cid);
    // DEFLATE output differs between implementations, so a compressed ct is checked by opening it.
    if (!c.compress) assert.deepEqual(doc, c.doc, c.name);
    assert.equal(b64u(aad(doc._id as string, 'c', 1, 'v1')), c.aad);
    assert.deepEqual(await openChunk(clone(c.doc), keysFor), raw);
    assert.deepEqual(await openChunk(clone(doc), keysFor), raw);
  }
});

test('records: reproduce and open', async () => {
  for (const r of V.records) {
    assert.equal(b64u(encodeRecordPlaintext(r.record)), r.plaintext);
    queueRandom(fromB64u(r.nonce));
    const doc = await sealFileRecord(ks1, r.fid, r.record);
    resetRandom();
    assert.deepEqual(doc, r.doc, r.name);
    const opened = await openFileRecord(clone(r.doc), keysFor);
    assert.equal(opened.fid, r.fid);
    assert.deepEqual(opened.record, r.record);
  }
});

test('key wraps: reproduce and unwrap', async () => {
  const eph = await ecdhPair(V.inputs.ephemeral.pkcs8, V.inputs.ephemeral.publicRaw);
  queueRandom(fromB64u(V.keyWraps.device.nonce));
  const dw = await wrapForDevice(VID, 'v1', VK.v1, V.inputs.device.id, fromB64u(V.inputs.device.publicRaw), eph);
  queueRandom(fromB64u(V.keyWraps.recovery.nonce));
  const rw = await wrapForRecovery(VID, 'v1', VK.v1, fromB64u(V.inputs.authority.pkcs8), fromB64u(V.inputs.recoveryKey));
  resetRandom();
  assert.deepEqual(dw, V.keyWraps.device.doc);
  assert.deepEqual(rw, V.keyWraps.recovery.doc);

  const devPriv = await importEcdhPrivate(V.inputs.device.pkcs8);
  const u = await unwrapAsDevice(clone(dw), VID, V.inputs.device.id, devPriv);
  assert.deepEqual(u.vaultKey, VK.v1);
  const rk = parseRecoveryKey(V.inputs.recoveryKeyText);
  assert.equal(formatRecoveryKey(rk), V.inputs.recoveryKeyText);
  const rec = await unwrapRecovery(clone(rw), VID, rk);
  assert.deepEqual(rec.vaultKey, VK.v1);
  await importAuthorityPrivate(rec.authorityPkcs8);
  assert.equal(await authorityFingerprint(fromB64u(V.inputs.authority.publicRaw)), V.inputs.authority.fingerprint);
});

test('signed header', async () => {
  const { header, seen } = await verifyHeader(clone(V.signed.header), V.inputs.vid, authPub);
  assert.equal(seen.gen, 7);
  assert.equal(keyStateFor(header, 'v2'), 'active');
  assert.equal(keyStateFor(header, 'v1'), 'retiring');
});

// ---- Negative cases ----

test('negative: wrong AAD and swapped ciphertext', async () => {
  const [a, b] = V.records;
  const swapped = { ...clone(a.doc), n: b.doc.n, ct: b.doc.ct };
  await rejects(openFileRecord(swapped, keysFor), 'auth-failed');
  const renamed = { ...clone(a.doc), _id: b.doc._id };
  await rejects(openFileRecord(renamed, keysFor), 'auth-failed');
  const flipped = clone(a.doc);
  const ct = fromB64u(flipped.ct);
  ct[0] = ct[0]! ^ 1;
  flipped.ct = b64u(ct);
  await rejects(openFileRecord(flipped, keysFor), 'auth-failed');
});

test('negative: unknown field, wrong type, bad id', async () => {
  const d = clone(V.records[0].doc);
  await rejects(openFileRecord({ ...d, extra: 1 }, keysFor), 'bad-document');
  await rejects(openFileRecord({ ...d, t: 'c' }, keysFor), 'bad-document');
  await rejects(openFileRecord({ ...d, _id: 'f:notbase32!' }, keysFor), 'bad-document');
  assert.throws(() => docKind({ _id: d._id, t: 'c' }), FormatError);
  assert.equal(docKind({ ...d, v: 2 }), 'skip', 'newer record version is skipped, not deleted');
  assert.equal(docKind({ _id: 'cfg:x', t: 'cfg', v: 1 }), 'skip');
});

test('negative: key wrap recipient mismatch and invalid point', async () => {
  const dw = clone(V.keyWraps.device.doc) as Doc;
  const devPriv = await importEcdhPrivate(V.inputs.device.pkcs8);
  await rejects(unwrapAsDevice({ ...dw, r: 'd-aaaaaaaaaaaaaaaaaaaaaaaaaa' }, VID, V.inputs.device.id, devPriv), 'bad-document');
  const badPoint = fromB64u(dw.epk as string);
  badPoint[64] = badPoint[64]! ^ 1;
  await rejects(unwrapAsDevice({ ...dw, epk: b64u(badPoint) }, VID, V.inputs.device.id, devPriv), 'bad-document');
  await rejects(unwrapAsDevice({ ...dw, alg: 'x' }, VID, V.inputs.device.id, devPriv), 'unsupported');
  const rw = clone(V.keyWraps.recovery.doc);
  await rejects(unwrapRecovery(rw, VID, new Uint8Array(32)), 'auth-failed');
});

test('negative: generations and signatures', async () => {
  assert.equal(acceptGeneration(undefined, { g: 1, digest: 'a' }), 'new');
  assert.equal(acceptGeneration({ g: 2, digest: 'a' }, { g: 3, digest: 'b' }), 'new');
  assert.equal(acceptGeneration({ g: 2, digest: 'a' }, { g: 2, digest: 'a' }), 'same');
  assert.throws(() => acceptGeneration({ g: 3, digest: 'a' }, { g: 2, digest: 'b' }), (e: unknown) => (e as FormatError).code === 'rollback');
  assert.throws(() => acceptGeneration({ g: 3, digest: 'a' }, { g: 3, digest: 'b' }), (e: unknown) => (e as FormatError).code === 'fork');
  assert.equal(MAX_G_JUMP, 16777216);
  assert.equal(REPAIR_G_STEP, 4096);
  assert.equal(plausibleG(5, 16777221), true);
  assert.equal(plausibleG(5, 16777222), false);
  const implausible = (e: unknown) => (e as FormatError).code === 'implausible';
  assert.equal(acceptGeneration(undefined, { g: 16777216, digest: 'a' }), 'new');
  assert.throws(() => acceptGeneration(undefined, { g: 16777217, digest: 'a' }), implausible);
  assert.throws(() => acceptGeneration({ g: 2, digest: 'a' }, { g: 16777219, digest: 'b' }), implausible);
  assert.equal(acceptGeneration({ g: 2, digest: 'a' }, { g: 40000000, digest: 'b' }, 40000000), 'new');

  const h = clone(V.signed.header);
  const { seen } = await verifyHeader(h, V.inputs.vid, authPub);
  await rejects(verifyHeader({ ...clone(h), gen: 8 }, V.inputs.vid, authPub), 'bad-signature');
  await rejects(verifyHeader(clone(h), V.inputs.vid, authPub, { gen: 9, digest: seen.digest }), 'rollback');
  await rejects(verifyHeader(clone(h), V.inputs.vid, authPub, { gen: 7, digest: 'other' }), 'fork');
  await rejects(verifyHeader({ ...clone(h), v: 2 }, V.inputs.vid, authPub), 'unsupported');
  await rejects(verifyHeader(clone(h), 'aaaaaaaaaaaaaaaaaaaaaaaaaa', authPub), 'bad-document');

  const otherAuth = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const forged = await signHeader(otherAuth.privateKey, { vid: V.inputs.vid, gen: 8, at: 1, keys: [{ kid: 'v1', state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } });
  await rejects(verifyHeader(forged, V.inputs.vid, authPub), 'bad-signature');

  const { header } = await verifyHeader(clone(h), V.inputs.vid, authPub);
  assert.throws(() => keyStateFor({ ...header, keys: [{ kid: 'v1', state: 'retired' }, { kid: 'v2', state: 'active' }] }, 'v1'), (e: unknown) => (e as FormatError).code === 'retired-key');
  assert.throws(() => keyStateFor(header, 'v9'), (e: unknown) => (e as FormatError).code === 'unknown-key');
});

test('negative: chunk content swapped under another id', async () => {
  const [a, b] = V.chunks;
  // Re-seal b's content under a's id with a's key: the tag is valid, the HMAC check must fail.
  const raw = bytesOf(b.input as ByteSpec);
  const { seal } = await import('../src/envelope.js');
  const forged = { ...clone(a.doc), ...(await seal(ks1.chunkKey, new Uint8Array([0, ...raw]), aad(a.doc._id, 'c', 1, 'v1'))) };
  await rejects(openChunk(forged, keysFor), 'hmac-mismatch');
});

test('negative: compression bomb is refused', async () => {
  const big = new Uint8Array(300000); // more than the 256 KiB chunk limit once inflated
  const cs = new CompressionStream('deflate-raw');
  const z = new Uint8Array(await new Response(new Blob([big]).stream().pipeThrough(cs)).arrayBuffer());
  const { seal } = await import('../src/envelope.js');
  const id = 'c:aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const doc = { _id: id, t: 'c', v: 1, kid: 'v1', ...(await seal(ks1.chunkKey, new Uint8Array([1, ...z]), aad(id, 'c', 1, 'v1'))) };
  await rejects(openChunk(doc, keysFor), 'bad-document');
});

test('negative: record rules', async () => {
  const base = V.records[0].record as FileRecord;
  for (const bad of [
    { ...base, g: 0 },
    { ...base, p: '/lead.md' },
    { ...base, p: 'a//b.md' },
    { ...base, p: 'a/../b.md' },
    { ...base, p: 'Café.md' }, // not NFC
    { ...base, d: true }, // tombstone with chunks
    { ...base, extra: 1 } as unknown as FileRecord,
  ]) {
    assert.throws(() => encodeRecordPlaintext(bad), (e: unknown) => (e as FormatError).code === 'bad-record');
  }
});

// ---- Added after the code review ----

test('negative: encodings accept one spelling only', async () => {
  const { fromB32: d32 } = await import('../src/encoding.js');
  assert.throws(() => fromB64u('AB'), (e: unknown) => (e as FormatError).code === 'bad-encoding'); // "AB" has non-zero trailing bits
  assert.throws(() => fromB64u('A='), FormatError);
  assert.throws(() => fromB64u('A+'), FormatError);
  assert.throws(() => d32('ab'), FormatError); // non-zero trailing bits
  assert.throws(() => d32('AA'), FormatError); // upper case is not the canonical form
  assert.deepEqual(fromB64u('AA'), new Uint8Array([0]));
});

test('negative: nonce length, chunk flag, padding, canonical JSON', async () => {
  const d = clone(V.records[0].doc);
  await rejects(openFileRecord({ ...d, n: b64u(new Uint8Array(16)) }, keysFor), 'bad-document');
  const { seal } = await import('../src/envelope.js');
  const cid = V.chunks[0].cid;
  const id = `c:${cid}`;
  const badFlag = { _id: id, t: 'c', v: 1, kid: 'v1', ...(await seal(ks1.chunkKey, new Uint8Array([7, 1, 2, 3]), aad(id, 'c', 1, 'v1'))) };
  await rejects(openChunk(badFlag, keysFor), 'unsupported');

  const { decodeRecordPlaintext } = await import('../src/records.js');
  const good = fromB64u(V.records[0].plaintext);
  const extraBlock = new Uint8Array(good.length + 256).fill(0x20);
  extraBlock.set(good);
  assert.throws(() => decodeRecordPlaintext(extraBlock), (e: unknown) => (e as FormatError).code === 'bad-record');
  const json = new TextEncoder().encode(JSON.stringify(V.records[0].record, null, 1)); // valid JSON, not canonical
  const padded = new Uint8Array(Math.ceil(json.length / 256) * 256).fill(0x20);
  padded.set(json);
  assert.throws(() => decodeRecordPlaintext(padded), (e: unknown) => (e as FormatError).code === 'bad-record');
});

test('negative: known type under a foreign id', () => {
  assert.throws(() => docKind({ _id: 'x:1', t: 'f', v: 1 }), FormatError);
  assert.throws(() => docKind({ _id: 'cfg:1', t: 'kw', v: 1 }), FormatError);
});

test('retiring key gate', async () => {
  const { assertRecordKeyAcceptable } = await import('../src/signed.js');
  const { header } = await verifyHeader(clone(V.signed.header), V.inputs.vid, authPub);
  assertRecordKeyAcceptable(header, 'v2');
  assert.throws(() => assertRecordKeyAcceptable(header, 'v1'), (e: unknown) => (e as FormatError).code === 'retired-key');
  assertRecordKeyAcceptable(header, 'v1', { alreadyAccepted: true });
  assertRecordKeyAcceptable(header, 'v1', { listedInCheckpoint: true });
});

test('device private key is not extractable by default', async () => {
  const { generateDeviceKey } = await import('../src/keys.js');
  const k = await generateDeviceKey();
  assert.equal(k.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('pkcs8', k.privateKey));
});

test('negative: oversized ciphertext is refused before decoding', async () => {
  const big = 'A'.repeat(400000);
  await rejects(openChunk({ ...clone(V.chunks[0].doc), ct: big }, keysFor), 'bad-document');
  const devPriv = await importEcdhPrivate(V.inputs.device.pkcs8);
  await rejects(unwrapAsDevice({ ...clone(V.keyWraps.device.doc), ct: 'A'.repeat(5000) }, VID, V.inputs.device.id, devPriv), 'bad-document');
});

test('Node Buffer input (pooled or sliced) behaves like a plain Uint8Array copy', async () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xff);
  const small = Buffer.from(bytes.subarray(0, 40)); // small Buffers share Node's pool
  const sliced = Buffer.concat([Buffer.alloc(11, 0xee), Buffer.from(bytes), Buffer.alloc(5, 0xdd)]).subarray(11, 11 + bytes.length);
  for (const [buf, plain] of [[small, new Uint8Array(bytes.subarray(0, 40))], [sliced, new Uint8Array(bytes)]] as const) {
    assert.equal(await contentHash(ks1, buf), await contentHash(ks1, plain));
    assert.equal(await chunkId(ks1, buf), await chunkId(ks1, plain));
    const { cid, doc } = await sealChunk(ks1, buf);
    assert.equal(cid, await chunkId(ks1, plain));
    assert.deepEqual(await openChunk(doc, keysFor), plain);
  }
  const ksBuf = await deriveKeySet(Buffer.from(VK.v1), Buffer.from(VID), 'v1');
  assert.deepEqual(ksBuf.vid, VID);
  assert.equal(await chunkId(ksBuf, sliced), await chunkId(ks1, bytes));
});
