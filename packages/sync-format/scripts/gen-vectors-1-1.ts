// Writes vectors/v1.1.json (docs/FORMAT.md section 12, format 1.1 checkpoint). Inputs (vault id, vault
// keys, authority key) come from vectors/v1.json. ECDSA signatures differ on every run, so run this
// once and commit the file; test/checkpoint.test.ts recomputes everything else from the inputs.
// Usage: npm run vectors-1-1
import { readFileSync, writeFileSync } from 'node:fs';
import { b32, b64u, fromB32, fromB64u, jcs, sha256, utf8 } from '../src/encoding.js';
import { aad, seal } from '../src/envelope.js';
import { deriveKeySet, deriveSubkeyBytes, importAuthorityPrivate, signP1363 } from '../src/keys.js';
import { CHECKPOINT_ID, signCheckpoint, type CheckpointBody } from '../src/signed.js';
import { type PartEntry, encodePartPlaintext, partIdOf, sealPart, sortEntries } from '../src/checkpoint.js';
import { queueRandom, resetRandom, xorshiftBytes } from '../test/fixtures.js';

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const V1 = JSON.parse(readFileSync(new URL('../../vectors/v1.json', import.meta.url), 'utf8'));
const vid = fromB32(V1.inputs.vid);
const vaultKeys = { v1: fromB64u(V1.inputs.vaultKeys.v1), v2: fromB64u(V1.inputs.vaultKeys.v2) };

async function makeEntry(bucket: number, seed: number, g: number): Promise<PartEntry> {
  const fid = b32(new Uint8Array([bucket, ...xorshiftBytes(15, seed)]));
  const digest = hex((await sha256(utf8('slatio-sync/test/digest/' + fid))).subarray(0, 16));
  return { fid, g, digest };
}

async function main() {
  const authorityPriv = await importAuthorityPrivate(fromB64u(V1.inputs.authority.pkcs8));
  const ks = await deriveKeySet(vaultKeys.v1, vid, 'v1');
  const entries = [
    await makeEntry(3, 101, 1),
    await makeEntry(3, 102, 3),
    await makeEntry(127, 103, 2),
    await makeEntry(127, 104, 4294967296),
    await makeEntry(200, 105, 7),
  ];
  const bucketOf = (e: PartEntry) => fromB32(e.fid)[0]!;
  const subkeys = [];
  for (const kid of ['v1', 'v2'] as const) subkeys.push({ kid, purpose: 'checkpoint', key: b64u(await deriveSubkeyBytes(vaultKeys[kid], vid, kid, 'checkpoint')) });

  const parts = [];
  const ids: string[] = Array(256).fill('');
  for (const bucket of [3, 127, 200]) {
    const es = sortEntries(entries.filter((e) => bucketOf(e) === bucket));
    const nonce = xorshiftBytes(12, 2000 + bucket);
    queueRandom(nonce);
    const { id, doc } = await sealPart(ks, bucket, es);
    resetRandom();
    ids[bucket] = id;
    parts.push({
      bucket,
      id,
      entries: es.map((e) => e.fid),
      nonce: b64u(nonce),
      plaintext: hex(encodePartPlaintext(bucket, es)),
      aad: hex(aad('cpp:', 'cpp', 1, 'v1', [String(bucket)])),
      doc,
    });
  }

  const body: CheckpointBody = { vid: V1.inputs.vid, gen: 1043, headerGen: 7, at: 1763600010000, count: 5, parts: ids };
  const checkpoint = await signCheckpoint(authorityPriv, body);
  const { _id, sig, ...signed } = checkpoint;
  void _id;
  void sig;
  const signedJcs = jcs(signed);
  const digest = b64u(await sha256(utf8(signedJcs)));

  // ---- Negative cases. Coverage cases: checkpoint `count` and `parts` (id by bucket), the part
  // documents, and the accepted local records. All other fields are those of the base vector. ----
  const local = entries.map((e) => ({ ...e }));
  const base = { count: 5, parts: { 3: ids[3]!, 127: ids[127]!, 200: ids[200]! } as Record<string, string>, partDocs: parts.map((p) => p.doc), local };
  let nonceSeed = 2100;
  const plain = (bucket: number, raw: PartEntry[], mod: { version?: number; bucketByte?: number; count?: number; extra?: number; lastByte?: number } = {}) => {
    // A hand-made plaintext that encodePartPlaintext would refuse to write.
    const out = new Uint8Array(Math.ceil((6 + 40 * raw.length) / 256) * 256 + (mod.extra ?? 0));
    const dv = new DataView(out.buffer);
    out[0] = mod.version ?? 1;
    out[1] = mod.bucketByte ?? bucket;
    dv.setUint32(2, mod.count ?? raw.length);
    raw.forEach((e, i) => {
      const o = 6 + i * 40;
      out.set(fromB32(e.fid), o);
      dv.setBigUint64(o + 16, BigInt(e.g));
      out.set(Uint8Array.from(e.digest.match(/../g)!, (h) => parseInt(h, 16)), o + 24);
    });
    if (mod.lastByte !== undefined) out[out.length - 1] = mod.lastByte;
    return out;
  };
  const sealRaw = async (bucket: number, pt: Uint8Array) => {
    const n = xorshiftBytes(12, nonceSeed++);
    queueRandom(n);
    const { n: nb, ct } = await seal(ks.cpKey, pt, aad('cpp:', 'cpp', 1, 'v1', [String(bucket)]));
    resetRandom();
    const id = await partIdOf(ct);
    return { id, doc: { _id: `cpp:${id}`, t: 'cpp', v: 1, kid: 'v1', n: nb, ct } };
  };
  const rawPart = (bucket: number, raw: PartEntry[], mod = {}) => sealRaw(bucket, plain(bucket, raw, mod));
  const [e3a, e3b, e127a] = entries as [PartEntry, PartEntry, PartEntry];
  const withPart = async (bucket: number, raw: PartEntry[], mod = {}) => {
    const p = await rawPart(bucket, raw, mod);
    return { ...base, count: 5, parts: { ...base.parts, [bucket]: p.id }, partDocs: [p.doc, ...base.partDocs.filter((d) => d._id !== `cpp:${base.parts[bucket]}`)] };
  };
  const flip = (ct: string) => ct.slice(0, 10) + (ct[10] === 'A' ? 'B' : 'A') + ct.slice(11);
  const [p3, p127] = parts;
  const legacyBody = { t: 'cp', v: 1, vid: V1.inputs.vid, gen: 1042, headerGen: 7, at: 1763600000000, count: 5, root: b64u(new Uint8Array(32)) };
  const legacyDigest = b64u(await sha256(utf8(jcs(legacyBody))));
  const negatives = [
    { name: 'missing entry', reason: 'missing or not accepted', mutation: 'the local records lack the first fid of bucket 3', via: 'coverage', expect: 'integrity', ...base, local: local.slice(1) },
    { name: 'lower g', reason: 'lower generation', mutation: 'the local record of the second fid of bucket 3 has g 2 (entry: 3)', via: 'coverage', expect: 'integrity', ...base, local: local.map((e, i) => (i === 1 ? { ...e, g: 2 } : e)) },
    { name: 'same g, different digest', reason: 'different digest', mutation: 'the local record of the first fid of bucket 3 has another digest, same g', via: 'coverage', expect: 'integrity', ...base, local: local.map((e, i) => (i === 0 ? { ...e, digest: '00'.repeat(16) } : e)) },
    { name: 'entry in the wrong bucket', reason: 'wrong bucket', mutation: 'the part of bucket 3 lists a fid of bucket 127, in ascending order', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e127a])) },
    { name: 'unsorted fids', reason: 'strictly ascending', mutation: 'the part of bucket 3 lists its two fids in descending order', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3b, e3a])) },
    { name: 'duplicate fid', reason: 'strictly ascending', mutation: 'the part of bucket 3 lists the first fid twice', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3a])) },
    { name: 'part ct tampered', reason: 'part id does not match', mutation: 'one character of the ct of the part of bucket 3 is changed, the id is kept', via: 'coverage', expect: 'integrity', ...base, partDocs: [{ ...p3!.doc, ct: flip(p3!.doc.ct as string) }, p127!.doc, parts[2]!.doc] },
    { name: 'parts swapped', reason: 'part id does not match', mutation: 'the ct of the parts of bucket 3 and 127 trade places, ids are kept', via: 'coverage', expect: 'integrity', ...base, partDocs: [{ ...p3!.doc, ct: p127!.doc.ct }, { ...p127!.doc, ct: p3!.doc.ct }, parts[2]!.doc] },
    { name: 'part missing', reason: 'is missing', mutation: 'the part document of bucket 200 is not delivered', via: 'coverage', expect: 'integrity', ...base, partDocs: [p3!.doc, p127!.doc] },
    { name: 'count differs from the sum of the parts', reason: 'count differs', mutation: 'count is 6; the parts list 5 entries', via: 'coverage', expect: 'integrity', ...base, count: 6 },
    { name: 'ct over the size limit', reason: 'ct too large', mutation: 'the ct of the part of bucket 3 is replaced by 3,495,617 characters "A"', via: 'openPart', expect: 'bad-document', bucket: 3, ctLength: 3495617, ctFill: 'A', doc: { ...p3!.doc, ct: '' } },
    { name: 'checkpoint gen rollback', reason: 'lower than', mutation: 'the client has accepted gen 1044', via: 'verifyCheckpoint', expect: 'rollback', seen: { gen: 1044, digest: digest } },
    { name: 'checkpoint fork', reason: 'two different', mutation: 'the client has accepted gen 1043 with another digest', via: 'verifyCheckpoint', expect: 'fork', seen: { gen: 1043, digest: 'other' } },
    { name: 'bad signature', reason: 'does not verify', mutation: 'count is changed to 6 after signing', via: 'verifyCheckpoint', expect: 'bad-signature', patch: { count: 6 } },
    { name: 'replayed part', reason: 'part id does not match', mutation: 'a valid part of bucket 3 with only the first fid, served under the signed id of the old part', via: 'coverage', expect: 'integrity', ...base, partDocs: [{ ...(await rawPart(3, [e3a])).doc, _id: `cpp:${ids[3]}` }, p127!.doc, parts[2]!.doc] },
    { name: 'plaintext wrong version byte', reason: 'part list version', mutation: 'the part of bucket 3 has version byte 2, sealed correctly', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { version: 2 })) },
    { name: 'plaintext bucket byte differs', reason: 'differs from its position', mutation: 'the plaintext of the part of bucket 3 says bucket 4; AAD has 3', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { bucketByte: 4 })) },
    { name: 'plaintext count 0', reason: 'count out of range', mutation: 'the count field is 0', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { count: 0 })) },
    { name: 'plaintext count 65537', reason: 'count out of range', mutation: 'the count field is 65,537', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { count: 65537 })) },
    { name: 'plaintext wrong length', reason: 'part length', mutation: 'the plaintext has 256 bytes more padding than it should', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { extra: 256 })) },
    { name: 'plaintext non-zero padding', reason: 'padding is not zero', mutation: 'the last padding byte is 1', via: 'coverage', expect: 'integrity', ...(await withPart(3, [e3a, e3b], { lastByte: 1 })) },
    { name: 'plaintext g above 2^53', reason: 'g too large', mutation: 'the first entry has g 2^53 (9007199254740992)', via: 'coverage', expect: 'integrity', ...(await withPart(3, [{ ...e3a, g: 2 ** 53 }, e3b])) },
    { name: 'plaintext g is 0', reason: 'g must be at least 1', mutation: 'the first entry has g 0', via: 'coverage', expect: 'integrity', ...(await withPart(3, [{ ...e3a, g: 0 }, e3b])) },
    { name: 'part under a retired key id', reason: 'retired', mutation: 'header: v1 retired, v2 active; the parts are under v1', via: 'coverage', expect: 'integrity', ...base, keys: [{ kid: 'v1', state: 'retired' }, { kid: 'v2', state: 'active' }] },
    { name: 'part under an unknown key id', reason: 'not in the header', mutation: 'header lists only v2; the parts are under v1', via: 'coverage', expect: 'integrity', ...base, keys: [{ kid: 'v2', state: 'active' }] },
    { name: 'part n over the limit', reason: 'n too long', mutation: 'the n of the part of bucket 3 has 17 characters', via: 'coverage', expect: 'integrity', ...base, partDocs: [{ ...p3!.doc, n: 'A'.repeat(17) }, p127!.doc, parts[2]!.doc] },
    { name: 'checkpoint version 3', reason: 'checkpoint version', mutation: 'v is 3 (the document type is never skipped: an alarm)', via: 'verifyCheckpoint', expect: 'unsupported', patch: { v: 3 } },
    { name: 'legacy checkpoint after v 2, equal gen', reason: 'after a v 2', mutation: 'the legacy checkpoint is read after a v 2 checkpoint of the same gen', via: 'verifyCheckpoint', expect: 'rollback', legacy: true, seen: { gen: 1042, digest: legacyDigest, v: 2 } },
    { name: 'legacy checkpoint after v 2, higher gen', reason: 'after a v 2', mutation: 'the client accepted a v 2 checkpoint of gen 1000', via: 'verifyCheckpoint', expect: 'rollback', legacy: true, seen: { gen: 1000, digest: 'x', v: 2 } },
    { name: 'legacy checkpoint with requireV2', reason: 'refused', mutation: 'option requireV2 is set', via: 'verifyCheckpoint', expect: 'unsupported', legacy: true, requireV2: true },
    { name: 'checkpoint sig over the limit', reason: 'sig too long', mutation: 'sig has 87 characters', via: 'verifyCheckpoint', expect: 'bad-document', patch: { sig: 'A'.repeat(87) } },
  ];

  const legacy = { _id: CHECKPOINT_ID, ...legacyBody, sig: b64u(await signP1363(authorityPriv, utf8(jcs(legacyBody)))) };

  const vectors = {
    format: 'slatio-sync/v1.1',
    note: 'Generated by scripts/gen-vectors-1-1.ts from the inputs of vectors/v1.json. ECDSA signatures are random; verify them, do not compare them.',
    checkpointSubkeys: subkeys,
    entries: entries.map((e) => ({ ...e, bucket: bucketOf(e), fidHex: hex(fromB32(e.fid)) })),
    parts,
    checkpoint: { doc: checkpoint, signedBody: signedJcs, digest },
    legacyCheckpoint: { note: 'v: 1, signed with the authority key; accepted as legacy only', digest: legacyDigest, doc: legacy },
    negatives,
  };
  writeFileSync(new URL('../../vectors/v1.1.json', import.meta.url), JSON.stringify(vectors, null, 2) + '\n');
  console.log('wrote vectors/v1.1.json');
}

await main();
