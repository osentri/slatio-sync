// Writes vectors/v1.json (docs/FORMAT.md section 12). Keys are generated once and stored in the file
// as inputs; nonces are fixed. Everything except ECDSA signatures is reproducible from the inputs,
// which test/vectors.test.ts checks. The 1.1 checkpoint vectors are in vectors/v1.1.json (scripts/gen-vectors-1-1.ts). Usage: npm run vectors
import { writeFileSync } from 'node:fs';
import { ab, b32, b64u, fromB64u, jcs, lp, utf8 } from '../src/encoding.js';
import { aad } from '../src/envelope.js';
import { gear, cutPoints, sealChunk } from '../src/chunks.js';
import {
  deriveKeySet,
  deriveSubkeyBytes,
  exportPublicRaw,
  generateAuthorityKey,
  generateDeviceKey,
  authorityFingerprint,
  formatRecoveryKey,
  type SubkeyPurpose,
} from '../src/keys.js';
import { type FileRecord, contentHash, encodeRecordPlaintext, sealFileRecord } from '../src/records.js';
import { wrapForDevice, wrapForRecovery } from '../src/keywrap.js';
import { signHeader } from '../src/signed.js';
import { type ByteSpec, bytesOf, exportPkcs8, queueRandom, resetRandom, xorshiftBytes } from '../test/fixtures.js';

const nonce = (i: number) => xorshiftBytes(12, 1000 + i);

async function main() {
  const vid = xorshiftBytes(16, 7);
  const vidS = b32(vid);
  const vaultKeys = { v1: xorshiftBytes(32, 11), v2: xorshiftBytes(32, 12) };
  const recoveryKey = xorshiftBytes(32, 13);
  const authority = await generateAuthorityKey();
  const authorityPkcs8 = await exportPkcs8(authority.privateKey);
  const authorityPublic = await exportPublicRaw(authority.publicKey);
  const device = await generateDeviceKey({ extractable: true });
  const ephemeral = await generateDeviceKey({ extractable: true });
  const deviceId = b32(xorshiftBytes(16, 21));
  const ks1 = await deriveKeySet(vaultKeys.v1, vid, 'v1');

  const subkeys = [];
  for (const kid of ['v1', 'v2'] as const) {
    for (const purpose of ['record', 'chunk', 'chunk-id', 'content-hash'] as SubkeyPurpose[]) {
      subkeys.push({ kid, purpose, key: b64u(await deriveSubkeyBytes(vaultKeys[kid], vid, kid, purpose)) });
    }
  }

  const g = await gear();
  const gearBytes = new Uint8Array(1024);
  g.forEach((v, i) => new DataView(gearBytes.buffer).setUint32(i * 4, v));
  const gearSha256 = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', ab(gearBytes))));

  const cdcInputs: { name: string; input: ByteSpec }[] = [
    { name: 'empty', input: { zero: 0 } },
    { name: 'one byte', input: { xorshift: 1, seed: 1 } },
    { name: 'min - 1', input: { xorshift: 16383, seed: 1 } },
    { name: 'min', input: { xorshift: 16384, seed: 1 } },
    { name: 'min + 1', input: { xorshift: 16385, seed: 1 } },
    { name: 'max', input: { xorshift: 262144, seed: 1 } },
    { name: 'max + 1', input: { xorshift: 262145, seed: 1 } },
    { name: '1 MiB zero', input: { zero: 1048576 } },
    { name: '3 MB pseudo-random', input: { xorshift: 3000000, seed: 1 } },
  ];
  const cdc = [];
  for (const c of cdcInputs) cdc.push({ ...c, lengths: await cutPoints(bytesOf(c.input)) });

  const chunkInputs: { name: string; input: ByteSpec; compress: boolean }[] = [
    { name: 'raw binary chunk', input: { xorshift: 1000, seed: 3 }, compress: false },
    { name: 'compressed text chunk', input: { text: '# Note\n\n' + 'Slatio Sync keeps notes in sync. '.repeat(40) }, compress: true },
  ];
  const chunks = [];
  for (const [i, c] of chunkInputs.entries()) {
    const n = nonce(i);
    queueRandom(n);
    const { cid, doc } = await sealChunk(ks1, bytesOf(c.input), { compress: c.compress });
    resetRandom();
    chunks.push({ ...c, kid: 'v1', nonce: b64u(n), cid, aad: b64u(aad(doc._id as string, 'c', 1, 'v1')), doc });
  }

  // The text record's content is exactly the text chunk, so s and h are checkable from the vectors.
  const text = bytesOf(chunkInputs[1]!.input);
  const fidText = b32(xorshiftBytes(16, 31));
  const fidBin = b32(xorshiftBytes(16, 32));
  const fidDel = b32(xorshiftBytes(16, 33));
  const recordInputs: { name: string; fid: string; record: FileRecord }[] = [
    {
      name: 'text record',
      fid: fidText,
      record: { g: 1, p: 'Notes/Hello.md', k: 'text', s: text.length, mt: 1763600000000, ctm: 1763600000000, h: await contentHash(ks1, text), ch: [chunks[1]!.cid], d: false, dv: deviceId, at: 1763600000001 },
    },
    {
      name: 'binary record with extension field',
      fid: fidBin,
      record: { g: 3, p: 'Attachments/Ä photo.png', k: 'binary', s: 1000, mt: 1763600001000, ctm: 1763600000500, h: await contentHash(ks1, bytesOf(chunkInputs[0]!.input)), ch: [chunks[0]!.cid], d: false, dv: 'slatio', at: 1763600002000, x: { future: { keep: true } } },
    },
    {
      name: 'tombstone',
      fid: fidDel,
      record: { g: 4, p: 'Old/Gone.md', k: 'text', s: 0, mt: 1763600003000, ctm: 1763600000000, h: await contentHash(ks1, new Uint8Array()), ch: [], d: true, dv: deviceId, at: 1763600003000 },
    },
  ];
  const records = [];
  for (const [i, r] of recordInputs.entries()) {
    const n = nonce(10 + i);
    queueRandom(n);
    const doc = await sealFileRecord(ks1, r.fid, r.record);
    resetRandom();
    records.push({ ...r, kid: 'v1', nonce: b64u(n), plaintext: b64u(encodeRecordPlaintext(r.record)), aad: b64u(aad(doc._id as string, 'f', 1, 'v1')), doc });
  }

  queueRandom(nonce(20));
  const deviceWrap = await wrapForDevice(vid, 'v1', vaultKeys.v1, deviceId, await exportPublicRaw(device.publicKey), ephemeral);
  queueRandom(nonce(21));
  const recoveryWrap = await wrapForRecovery(vid, 'v1', vaultKeys.v1, fromB64u(authorityPkcs8), recoveryKey);
  resetRandom();

  const header = await signHeader(authority.privateKey, {
    vid: vidS,
    gen: 7,
    at: 1763600000000,
    keys: [
      { kid: 'v1', state: 'retiring' },
      { kid: 'v2', state: 'active' },
    ],
    chunking: 'fastcdc-sls1',
    gc: { tombstonesBefore: 1755000000000 },
  });
  const vectors = {
    format: 'slatio-sync/v1',
    note: 'Generated by scripts/gen-vectors.ts. ECDSA signatures are random; verify them, do not compare them.',
    inputs: {
      vid: vidS,
      vaultKeys: { v1: b64u(vaultKeys.v1), v2: b64u(vaultKeys.v2) },
      recoveryKey: b64u(recoveryKey),
      recoveryKeyText: formatRecoveryKey(recoveryKey),
      authority: { pkcs8: authorityPkcs8, publicRaw: b64u(authorityPublic), fingerprint: await authorityFingerprint(authorityPublic) },
      device: { id: deviceId, pkcs8: await exportPkcs8(device.privateKey), publicRaw: b64u(await exportPublicRaw(device.publicKey)) },
      ephemeral: { pkcs8: await exportPkcs8(ephemeral.privateKey), publicRaw: b64u(await exportPublicRaw(ephemeral.publicKey)) },
    },
    subkeys,
    hkdfInfoExample: { kid: 'v1', purpose: 'record', info: b64u(lp('slatio-sync', '1', 'record', 'v1')) },
    gear: { sha256OfBigEndianTable: gearSha256, entries: { '0': g[0], '1': g[1], '2': g[2], '3': g[3], '255': g[255] } },
    cdc,
    chunks,
    records,
    keyWraps: { device: { nonce: b64u(nonce(20)), doc: deviceWrap }, recovery: { nonce: b64u(nonce(21)), doc: recoveryWrap } },
    signed: { header, headerSignedBody: jcs(Object.fromEntries(Object.entries(header).filter(([k]) => k !== '_id' && k !== 'sig'))) },
  };
  writeFileSync(new URL('../../vectors/v1.json', import.meta.url), JSON.stringify(vectors, null, 2) + '\n');
  console.log('wrote vectors/v1.json');
}

await main();
