// Checks vectors/v1.1.json (docs/FORMAT.md sections 4.5, 4.6, 8.1, 12): the format 1.1 checkpoint parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { b32, b64u, fromB32, fromB64u, jcs, sha256, utf8 } from '../src/encoding.js';
import { type Doc } from '../src/envelope.js';
import { FormatError } from '../src/errors.js';
import { deriveKeySet, deriveSubkeyBytes, importAuthorityPrivate, importAuthorityPublic, generateAuthorityKey, type KeySet } from '../src/keys.js';
import { type CheckpointBody, signCheckpoint, verifyCheckpoint } from '../src/signed.js';
import {
  type LocalRecord,
  type VerifiedParts,
  verifyParts,
  type PartEntry,
  sortEntries,
  buildCheckpointParts,
  checkCoverage,
  encodePartPlaintext,
  listedInCheckpoint,
  openPart,
  sealPart,
} from '../src/checkpoint.js';
import { queueRandom, resetRandom, xorshiftBytes } from './fixtures.js';

const V1 = JSON.parse(readFileSync(new URL('../../vectors/v1.json', import.meta.url), 'utf8'));
const V = JSON.parse(readFileSync(new URL('../../vectors/v1.1.json', import.meta.url), 'utf8'));
const VID = fromB32(V1.inputs.vid);
const VK = { v1: fromB64u(V1.inputs.vaultKeys.v1), v2: fromB64u(V1.inputs.vaultKeys.v2) };
const ks1 = await deriveKeySet(VK.v1, VID, 'v1');
const ks2 = await deriveKeySet(VK.v2, VID, 'v2');
const keysFor = (kid: string): KeySet => {
  if (kid === 'v1') return ks1;
  if (kid === 'v2') return ks2;
  throw new FormatError('unknown-key', kid);
};
const authPub = await importAuthorityPublic(fromB64u(V1.inputs.authority.publicRaw));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

async function rejects(p: Promise<unknown>, code: string, reason?: string) {
  await assert.rejects(p, (e: unknown) => e instanceof FormatError && e.code === code && (reason === undefined || e.message.includes(reason)), `expected ${code} ${reason ?? ''}`);
}
type Keys = { kid: string; state: 'active' | 'retiring' | 'retired' }[];
const hdr = (keys: Keys = [{ kid: 'v1', state: 'active' }, { kid: 'v2', state: 'retiring' }]) => ({ keys });
/** Steps 3 to 6 in one call. */
async function cover(cp: CheckpointBody, docs: readonly Doc[], local: ReadonlyMap<string, LocalRecord | null>, keys?: Keys): Promise<VerifiedParts> {
  const v = await verifyParts(cp, docs, keysFor, hdr(keys));
  checkCoverage(v.listed, local);
  return v;
}
const asBody = (doc: Doc): CheckpointBody => {
  const { _id, sig, t, v, ...b } = doc;
  void _id; void sig; void t; void v;
  return b as unknown as CheckpointBody;
};
const localMap = (l: { fid: string; g: number; digest: string }[]) =>
  new Map<string, LocalRecord | null>(l.map((e) => [e.fid, { g: e.g, digest: e.digest }]));

/** Random entries: fid is 16 random bytes, deterministic from the seed. */
async function randomEntries(n: number, seed: number): Promise<PartEntry[]> {
  const raw = xorshiftBytes(n * 16, seed);
  const out: PartEntry[] = [];
  for (let i = 0; i < n; i++) {
    const fid = b32(raw.subarray(i * 16, i * 16 + 16));
    out.push({ fid, g: 1 + (i % 5), digest: hex((await sha256(utf8(fid))).subarray(0, 16)) });
  }
  return out;
}
const asLocal = (es: PartEntry[]) => localMap(es);
/** Verified previous data, as a writer gets it from verifyParts. */
async function prevOf(b: { parts: string[]; newParts: Doc[]; count: number }, entries: PartEntry[], kid = 'v1') {
  const v = await verifyParts(cpFor(b.parts, b.count), b.newParts, keysFor, hdr());
  return { parts: v.checkpoint.parts, buckets: v.buckets, kid };
}
const docsOf = (b: { newParts: Doc[] }) => b.newParts;
const cpFor = (parts: string[], count: number, gen = 1): CheckpointBody => ({ vid: V1.inputs.vid, gen, headerGen: 7, at: 1763600010000, count, parts });

// ---- Vector ----

test('cpKey subkeys match the vector', async () => {
  for (const s of V.checkpointSubkeys) {
    const kid = s.kid as 'v1' | 'v2';
    assert.equal(b64u(await deriveSubkeyBytes(VK[kid], VID, kid, 'checkpoint')), s.key);
  }
});

test('vector: parts reproduce byte for byte and open', async () => {
  const entries: PartEntry[] = V.entries.map((e: PartEntry) => ({ fid: e.fid, g: e.g, digest: e.digest }));
  for (const p of V.parts) {
    const es = sortEntries(entries.filter((e) => fromB32(e.fid)[0] === p.bucket));
    queueRandom(fromB64u(p.nonce));
    const sealed = await sealPart(ks1, p.bucket, es).finally(resetRandom);
    assert.equal(sealed.id, p.id);
    assert.deepEqual(sealed.doc, p.doc);
    assert.equal(hex(encodePartPlaintext(p.bucket, es)), p.plaintext);
    assert.deepEqual(await openPart(clone(p.doc), p.bucket, keysFor, hdr()), es);
  }
});

test('vector: signed checkpoint verifies, digest and JCS match', async () => {
  const r = await verifyCheckpoint(clone(V.checkpoint.doc), V1.inputs.vid, authPub);
  assert.equal(r.legacy, false);
  assert.equal(r.seen.digest, V.checkpoint.digest);
  const { _id, sig, ...signed } = V.checkpoint.doc;
  void _id; void sig;
  assert.equal(jcs(signed), V.checkpoint.signedBody);
  const v = await cover(r.checkpoint as CheckpointBody, V.parts.map((p: { doc: Doc }) => p.doc), asLocal(V.entries));
  assert.equal(v.listed.size, 5);
});

test('vector: re-signing the same body gives a verifying checkpoint with the same digest', async () => {
  const priv = await importAuthorityPrivate(fromB64u(V1.inputs.authority.pkcs8));
  const doc = await signCheckpoint(priv, asBody(V.checkpoint.doc));
  assert.equal((await verifyCheckpoint(doc, V1.inputs.vid, authPub)).seen.digest, V.checkpoint.digest);
});

// ---- Negatives from the vector file ----

for (const n of V.negatives) {
  test(`negative: ${n.name}`, async () => {
    if (n.via === 'coverage') {
      const parts = Array<string>(256).fill('');
      for (const [i, id] of Object.entries(n.parts)) parts[Number(i)] = id as string;
      await rejects(cover(cpFor(parts, n.count), clone(n.partDocs), asLocal(n.local), n.keys), n.expect, n.reason);
    } else if (n.via === 'openPart') {
      const doc = { ...clone(n.doc), ct: n.ctFill.repeat(n.ctLength) };
      await rejects(openPart(doc, n.bucket, keysFor, hdr()), n.expect, n.reason);
      doc.ct = n.ctFill.repeat(n.ctLength - 1);
      await rejects(openPart(doc, n.bucket, keysFor, hdr()), 'integrity', 'part id does not match');
    } else {
      const doc = { ...clone(n.legacy ? V.legacyCheckpoint.doc : V.checkpoint.doc), ...(n.patch ?? {}) };
      await rejects(verifyCheckpoint(doc, V1.inputs.vid, authPub, n.seen, { requireV2: n.requireV2 }), n.expect, n.reason);
    }
  });
}

test('negative: openPart rejects wrong bucket in AAD and a wrong kid', async () => {
  const p = V.parts[0];
  await rejects(openPart(clone(p.doc), 4, keysFor, hdr()), 'auth-failed');
  await rejects(openPart({ ...clone(p.doc), kid: 'v2' }, 3, keysFor, hdr()), 'auth-failed');
  await rejects(openPart(clone(p.doc), 3, keysFor, hdr([{ kid: 'v1', state: 'retired' }, { kid: 'v2', state: 'active' }])), 'retired-key');
});

test('legacy v1 checkpoint is accepted as legacy and is never proof', async () => {
  const r = await verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub);
  assert.equal(r.legacy, true);
  const e = V.entries[0] as PartEntry;
  assert.equal(listedInCheckpoint(r as { legacy: true }, e.fid, e.g, e.digest), false);
  // the gen sequence is shared: a v1 checkpoint below the accepted gen is a rollback
  await rejects(verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub, { gen: 5000, digest: 'x' }), 'rollback');
  const bad = clone(V.legacyCheckpoint.doc);
  bad.count = 9;
  await rejects(verifyCheckpoint(bad, V1.inputs.vid, authPub), 'bad-signature');
});

test('v2 checkpoint shape: 255 parts, bad id and extra field are rejected', async () => {
  const priv = await importAuthorityPrivate(fromB64u(V1.inputs.authority.pkcs8));
  const body = asBody(V.checkpoint.doc);
  await rejects(signCheckpoint(priv, { ...body, parts: body.parts.slice(1) }), 'bad-document');
  await rejects(signCheckpoint(priv, { ...body, parts: body.parts.map((p, i) => (i === 0 ? 'BAD' : p)) }), 'bad-document');
  await rejects(verifyCheckpoint({ ...clone(V.checkpoint.doc), extra: 1 }, V1.inputs.vid, authPub), 'bad-document');
  await rejects(verifyCheckpoint(clone(V.checkpoint.doc), 'aaaaaaaaaaaaaaaaaaaaaaaaaa', authPub), 'bad-document');
  const other = await generateAuthorityKey();
  await rejects(verifyCheckpoint(clone(V.checkpoint.doc), V1.inputs.vid, other.publicKey), 'bad-signature');
});

// ---- Round trips ----

async function roundTrip(entries: PartEntry[]) {
  const built = await buildCheckpointParts(ks1, entries);
  assert.equal(built.parts.length, 256);
  assert.equal(built.count, entries.length);
  const { listed } = await cover(cpFor(built.parts, built.count), docsOf(built), asLocal(entries));
  assert.equal(listed.size, entries.length);
  for (const e of entries) assert.deepEqual(listed.get(e.fid), e);
  return built;
}

test('round trip: 5 entries', async () => {
  const b = await roundTrip(await randomEntries(5, 41));
  assert.ok(b.newParts.length >= 1 && b.newParts.length <= 5);
});

test('round trip: 2,000 random entries over all buckets', async () => {
  const b = await roundTrip(await randomEntries(2000, 42));
  assert.equal(b.parts.filter((p) => p !== '').length, b.newParts.length);
  assert.ok(b.newParts.length > 250, 'almost every bucket is used');
});

test('rebuild only changed buckets', async () => {
  const entries = await randomEntries(300, 43);
  const first = await buildCheckpointParts(ks1, entries);
  const prev = await prevOf(first, entries);
  const same = await buildCheckpointParts(ks1, entries, prev);
  assert.equal(same.newParts.length, 0);
  assert.deepEqual(same.parts, first.parts);
  const changed = entries.map((e, i) => (i === 0 ? { ...e, g: e.g + 1 } : e));
  const next = await buildCheckpointParts(ks1, changed, prev);
  assert.equal(next.newParts.length, 1);
  const diff = next.parts.map((p, i) => (p !== first.parts[i] ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(diff, [fromB32(entries[0]!.fid)[0]]);
  // a new active key id rewrites every non-empty bucket
  const rekey = await buildCheckpointParts(ks2, entries, prev);
  assert.equal(rekey.newParts.length, first.parts.filter((p) => p !== '').length);
  assert.ok(rekey.newParts.every((d) => d.kid === 'v2'));
  await cover(cpFor(rekey.parts, rekey.count), docsOf(rekey), asLocal(entries));
});

test('writer never drops an entry or lowers g; allowDrop lets tombstone GC drop', async () => {
  const entries = await randomEntries(50, 44);
  const first = await buildCheckpointParts(ks1, entries);
  const prev = await prevOf(first, entries);
  await rejects(buildCheckpointParts(ks1, entries.slice(1), prev), 'integrity');
  await rejects(buildCheckpointParts(ks1, entries.map((e, i) => (i === 3 ? { ...e, g: e.g - 1 } : e)), prev), 'integrity');
  await rejects(buildCheckpointParts(ks1, [...entries, entries[0]!], prev), 'integrity', 'duplicate fid');
  const dropped = await buildCheckpointParts(ks1, entries.slice(1), prev, new Set([entries[0]!.fid]));
  assert.equal(dropped.count, 49);
  // allowDrop never excuses a lower g
  await rejects(buildCheckpointParts(ks1, entries.map((e, i) => (i === 3 ? { ...e, g: e.g - 1 } : e)), prev, new Set([entries[0]!.fid])), 'integrity');
});

test('empty bucket is "" and a part never has count 0', async () => {
  assert.throws(() => encodePartPlaintext(3, []), FormatError);
  const b = await buildCheckpointParts(ks1, [(await randomEntries(1, 45))[0]!]);
  assert.equal(b.parts.filter((p) => p === '').length, 255);
});

// ---- Retiring-key proof ----

test('retiring-key proof: listedInCheckpoint', async () => {
  const entries = await randomEntries(20, 46);
  const b = await buildCheckpointParts(ks1, entries);
  const v = await cover(cpFor(b.parts, b.count), docsOf(b), asLocal(entries));
  const e = entries[0]!;
  assert.equal(listedInCheckpoint(v, e.fid, e.g, e.digest), true);
  assert.equal(listedInCheckpoint(v, e.fid, e.g + 1, e.digest), false, 'g higher than listed');
  assert.equal(listedInCheckpoint(v, e.fid, e.g, '00'.repeat(16)), false, 'other digest');
  assert.equal(listedInCheckpoint(v, 'a'.repeat(26), e.g, e.digest), false, 'unlisted fid');
  assert.equal(listedInCheckpoint({ legacy: true }, e.fid, e.g, e.digest), false, 'legacy is never proof');
});

test('retiring-key flow across an epoch change: proof from verifyParts, then step 6 passes', async () => {
  const entries = await randomEntries(30, 48);
  const b = await buildCheckpointParts(ks1, entries); // parts under v1
  const oldKeys: Keys = [{ kid: 'v2', state: 'active' }, { kid: 'v1', state: 'retiring' }];
  // The device has not accepted record 0 yet (it sits under the retiring kid): it is not in localRecords.
  const local = asLocal(entries.slice(1));
  const v = await verifyParts(cpFor(b.parts, b.count), docsOf(b), keysFor, hdr(oldKeys)); // retiring kid is accepted
  const e = entries[0]!;
  assert.equal(listedInCheckpoint(v, e.fid, e.g, e.digest), true);
  local.set(e.fid, { g: e.g, digest: e.digest }); // accepted because listed
  checkCoverage(v.listed, local);
  // without acceptance step 6 fails
  await rejects(Promise.resolve().then(() => checkCoverage(v.listed, asLocal(entries.slice(1)))), 'integrity', 'missing or not accepted');
  // the next checkpoint (epoch rebuilt under v2) carries the record forward
  const next = await buildCheckpointParts(ks2, entries, await prevOf(b, entries));
  assert.ok(next.newParts.every((d) => d.kid === 'v2'));
  await cover(cpFor(next.parts, next.count, 2), docsOf(next), asLocal(entries), oldKeys);
  await rejects(cover(cpFor(b.parts, b.count), docsOf(b), asLocal(entries), [{ kid: 'v2', state: 'active' }, { kid: 'v1', state: 'retired' }]), 'integrity', 'retired');
});

test('verifyParts: every failure is integrity, with a plain-text reason', async () => {
  const entries = await randomEntries(5, 49);
  const b = await buildCheckpointParts(ks1, entries);
  const cp = cpFor(b.parts, b.count);
  const plainThrow = (): KeySet => { throw new Error('/secret/path content'); };
  await assert.rejects(verifyParts(cp, docsOf(b), plainThrow, hdr()), (e: unknown) => e instanceof FormatError && e.code === 'integrity' && !e.message.includes('secret'));
  await assert.rejects(verifyParts(cp, docsOf(b), () => undefined as unknown as KeySet, hdr()), (e: unknown) => e instanceof FormatError && e.code === 'integrity');
  await rejects(verifyParts(cp, [null as unknown as Doc, ...docsOf(b)], keysFor, hdr()), 'integrity');
  await rejects(verifyParts(cp, ['x' as unknown as Doc], keysFor, hdr()), 'integrity');
});

test('writer: previous data must match its ids (M3), kid required (L3), fork refused (L4)', async () => {
  const entries = await randomEntries(40, 50);
  const first = await buildCheckpointParts(ks1, entries);
  const prev = await prevOf(first, entries);
  const k = [...prev.buckets.keys()][0]!;
  const wrongId = new Map(prev.buckets);
  wrongId.set(k, { ...wrongId.get(k)!, id: 'a'.repeat(26) });
  await rejects(buildCheckpointParts(ks1, entries, { ...prev, buckets: wrongId }), 'integrity', 'does not match its id');
  const missing = new Map(prev.buckets);
  missing.delete(k);
  await rejects(buildCheckpointParts(ks1, entries, { ...prev, buckets: missing }), 'integrity', 'does not match its id');
  await rejects(buildCheckpointParts(ks1, entries, { ...prev, kid: undefined as unknown as string }), 'integrity', 'kid is required');
  await rejects(buildCheckpointParts(ks1, entries.map((e, i) => (i === 2 ? { ...e, digest: '11'.repeat(16) } : e)), prev), 'integrity', 'fork');
});

test('checkpoint v 3 is unsupported, not skipped (docKind routes it to verifyCheckpoint)', async () => {
  const { docKind } = await import('../src/documents.js');
  const doc = { ...clone(V.checkpoint.doc), v: 3 };
  assert.equal(docKind(doc), 'checkpoint');
  await rejects(verifyCheckpoint(doc, V1.inputs.vid, authPub), 'unsupported');
});

test('seen.v: once v 2 was seen, v 1 is a rollback; seen carries v', async () => {
  const r2 = await verifyCheckpoint(clone(V.checkpoint.doc), V1.inputs.vid, authPub);
  assert.equal(r2.seen.v, 2);
  const r1 = await verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub);
  assert.equal(r1.seen.v, 1);
  await rejects(verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub, { gen: 1, digest: 'x', v: 2 }), 'rollback');
  await verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub, { gen: 1, digest: 'x', v: 1 });
  await rejects(verifyCheckpoint(clone(V.legacyCheckpoint.doc), V1.inputs.vid, authPub, undefined, { requireV2: true }), 'unsupported');
});

// ---- Size (compute only) ----

test('size: 50,000 entries over 256 parts', async () => {
  // Evenly filled buckets (195 or 196 entries each). With truly random fids the fullest bucket of a
  // 50,000-file vault is about 240 entries (about 13,000 characters), so 12,000 is an average-case bound.
  const entries = (await randomEntries(50_000, 47)).map((e, i) => {
    const raw = fromB32(e.fid);
    raw[0] = i % 256;
    return { ...e, fid: b32(raw) };
  });
  const b = await buildCheckpointParts(ks1, entries);
  assert.equal(b.parts.filter((p) => p !== '').length, 256);
  const max = Math.max(...b.newParts.map((d) => (d.ct as string).length));
  assert.ok(max < 12_000, `largest part ct is ${max} characters`);
  const doc = await signCheckpoint(await importAuthorityPrivate(fromB64u(V1.inputs.authority.pkcs8)), cpFor(b.parts, b.count, 9));
  assert.ok(JSON.stringify(doc).length < 10_000, `checkpoint JSON is ${JSON.stringify(doc).length} characters`);
});
