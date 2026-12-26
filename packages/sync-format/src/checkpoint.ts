// Checkpoint parts and the coverage check (docs/FORMAT.md sections 4.5, 4.6, 7 and 8.1).
import { b32, fromB32, fromB64u, isId16, sha256 } from './encoding.js';
import { type Doc, aad, checkEncrypted, open, seal } from './envelope.js';
import { FormatError, fail } from './errors.js';
import { type KeySet } from './keys.js';
import { type CheckpointBody, type HeaderBody, keyStateFor } from './signed.js';

export const BUCKETS = 256;
export const MAX_PART_ENTRIES = 65_536;
const ENTRY_BYTES = 40;
const HEADER_BYTES = 6;
const PAD = 256;
const MAX_G = Number.MAX_SAFE_INTEGER;

/** One file in a part: fid (b32), generation, digest (hex of the first 16 bytes of SHA-256 over the record `ct`). */
export interface PartEntry {
  fid: string;
  g: number;
  digest: string;
}

const integrity = (reason: string): never => fail('integrity', reason);

export function bucketOf(fid: string): number {
  if (!isId16(fid)) return fail('bad-document', 'fid must be 16 bytes in base32');
  return fromB32(fid)[0]!;
}

function toHex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function fromHex(s: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(s)) return fail('bad-document', 'digest must be lower-case hex');
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
}

/** Entry digest of a record or part document: first 16 bytes of SHA-256 over its decoded `ct`, as hex. */
export async function entryDigest(doc: Doc): Promise<string> {
  return toHex((await sha256(fromB64u(doc.ct as string))).subarray(0, 16));
}

/** The part id of a `ct` (section 4.6). */
export async function partIdOf(ct: string): Promise<string> {
  return b32((await sha256(fromB64u(ct))).subarray(0, 16));
}

// ---- Part plaintext ----

function checkEntryShape(e: PartEntry): Uint8Array {
  if (!isId16(e.fid)) return fail('bad-document', 'fid must be 16 bytes in base32');
  if (!Number.isSafeInteger(e.g) || e.g < 1 || e.g > MAX_G) return fail('bad-document', 'g must be a safe integer of at least 1');
  const digest = fromHex(e.digest);
  if (digest.length !== 16) return fail('bad-document', 'digest must be 16 bytes');
  return digest;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** Sorts by raw fid bytes (section 4.6), which differs from the order of the b32 text. */
export function sortEntries(entries: readonly PartEntry[]): PartEntry[] {
  return [...entries].sort((x, y) => compareBytes(fromB32(x.fid), fromB32(y.fid)));
}

/** 0x01 || bucket || count (u32) || entries || zero padding to a multiple of 256. Entries must already be sorted. */
export function encodePartPlaintext(bucket: number, entries: readonly PartEntry[]): Uint8Array {
  if (!Number.isInteger(bucket) || bucket < 0 || bucket >= BUCKETS) return fail('bad-document', 'bucket out of range');
  if (entries.length < 1 || entries.length > MAX_PART_ENTRIES) return fail('integrity', 'a part needs 1 to 65,536 entries');
  const out = new Uint8Array(Math.ceil((HEADER_BYTES + ENTRY_BYTES * entries.length) / PAD) * PAD);
  const dv = new DataView(out.buffer);
  out[0] = 1;
  out[1] = bucket;
  dv.setUint32(2, entries.length);
  let prev: Uint8Array | undefined;
  entries.forEach((e, i) => {
    const digest = checkEntryShape(e);
    const fid = fromB32(e.fid);
    if (fid[0] !== bucket) integrity('entry in the wrong bucket');
    if (prev && compareBytes(prev, fid) >= 0) integrity('entries not strictly ascending');
    prev = fid;
    const o = HEADER_BYTES + i * ENTRY_BYTES;
    out.set(fid, o);
    dv.setBigUint64(o + 16, BigInt(e.g));
    out.set(digest, o + 24);
  });
  return out;
}

/** Strict decode (section 4.6). Throws `bad-record` or `integrity` on any deviation. */
export function decodePartPlaintext(pt: Uint8Array, bucket: number): PartEntry[] {
  if (pt.length < HEADER_BYTES) return fail('bad-record', 'part too short');
  const dv = new DataView(pt.buffer, pt.byteOffset, pt.byteLength);
  if (pt[0] !== 1) fail('bad-record', 'part list version');
  if (pt[1] !== bucket) fail('bad-record', 'part bucket differs from its position');
  const count = dv.getUint32(2);
  if (count < 1 || count > MAX_PART_ENTRIES) fail('bad-record', 'part count out of range');
  const used = HEADER_BYTES + ENTRY_BYTES * count;
  if (pt.length !== Math.ceil(used / PAD) * PAD) fail('bad-record', 'part length');
  if (pt.subarray(used).some((x) => x !== 0)) fail('bad-record', 'part padding is not zero');
  const out: PartEntry[] = [];
  let prev: Uint8Array | undefined;
  for (let i = 0; i < count; i++) {
    const o = HEADER_BYTES + i * ENTRY_BYTES;
    const fid = pt.slice(o, o + 16);
    if (fid[0] !== bucket) fail('bad-record', 'entry in the wrong bucket');
    if (prev && compareBytes(prev, fid) >= 0) fail('bad-record', 'entries not strictly ascending');
    prev = fid;
    const g = dv.getBigUint64(o + 16);
    if (g > BigInt(MAX_G)) fail('bad-record', 'g too large');
    if (g < 1n) fail('bad-record', 'g must be at least 1');
    out.push({ fid: b32(fid), g: Number(g), digest: toHex(pt.subarray(o + 24, o + 40)) });
  }
  return out;
}

// ---- Part documents ----

const partAad = (kid: string, bucket: number) => aad('cpp:', 'cpp', 1, kid, [String(bucket)]);

/** Seals one non-empty bucket. The id is the hash of the ciphertext. */
export async function sealPart(keys: KeySet, bucket: number, entries: readonly PartEntry[]): Promise<{ id: string; doc: Doc }> {
  const { n, ct } = await seal(keys.cpKey, encodePartPlaintext(bucket, entries), partAad(keys.kid, bucket));
  const id = await partIdOf(ct);
  return { id, doc: { _id: `cpp:${id}`, t: 'cpp', v: 1, kid: keys.kid, n, ct } };
}

/**
 * Opens a part: size limit, key state (section 8: `retired` and unknown key ids are rejected, `retiring`
 * is accepted because the signed checkpoint binds the id), id against `ct`, tag and AAD with `bucket`,
 * then the plaintext rules.
 */
export async function openPart(doc: Doc, bucket: number, keysFor: (kid: string) => KeySet, header: Pick<HeaderBody, 'keys'>): Promise<PartEntry[]> {
  const kid = checkEncrypted(doc, 'cpp');
  const id = await partIdOf(doc.ct as string);
  if (doc._id !== `cpp:${id}`) integrity('part id does not match its ciphertext');
  keyStateFor(header as HeaderBody, kid);
  const keys = keysFor(kid);
  if (!keys) integrity('no keys for the key id');
  const pt = await open(keys.cpKey, doc.n as string, doc.ct as string, partAad(kid, bucket));
  return decodePartPlaintext(pt, bucket);
}

// ---- Building (writer, section 7 rules 9 to 12) ----

/** Verified data only: take it from `verifyParts` (`parts` = its checkpoint's `parts`, `buckets` = its output). */
export interface PreviousCheckpoint {
  parts: readonly string[]; // the 256 ids of the last signed checkpoint
  buckets: ReadonlyMap<number, { id: string; entries: readonly PartEntry[] }>;
  kid: string; // key id of those parts; a different active kid rebuilds every non-empty bucket
}

export interface BuiltParts {
  parts: string[]; // the 256-element `parts` array to sign
  newParts: Doc[]; // documents to PUT (create-only) before the checkpoint
  count: number;
}

function groupByBucket(entries: readonly PartEntry[]): PartEntry[][] {
  const buckets: PartEntry[][] = Array.from({ length: BUCKETS }, () => []);
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.fid)) integrity('duplicate fid');
    seen.add(e.fid);
    buckets[bucketOf(e.fid)]!.push(e);
  }
  return buckets.map(sortEntries);
}

/** Section 7 rule 11: no entry may vanish and no g may fall, except fids in `allowDrop` (tombstone GC). */
function assertNoLoss(prevEntries: readonly PartEntry[], next: readonly PartEntry[], allowDrop: ReadonlySet<string>): void {
  const now = new Map(next.map((e) => [e.fid, e]));
  for (const p of prevEntries) {
    const g = now.get(p.fid);
    if (g === undefined) {
      if (!allowDrop.has(p.fid)) integrity('an entry of the previous checkpoint is missing');
    } else if (g.g < p.g) integrity('a generation is lower than in the previous checkpoint');
    else if (g.g === p.g && g.digest !== p.digest) integrity('same generation with a different digest (fork)');
  }
}

const sameEntries = (a: readonly PartEntry[], b: readonly PartEntry[]) =>
  a.length === b.length && a.every((e, i) => e.fid === b[i]!.fid && e.g === b[i]!.g && e.digest === b[i]!.digest);

/** Rebuilds only buckets whose entries changed; unchanged buckets keep their previous id. */
export async function buildCheckpointParts(
  keys: KeySet,
  entries: readonly PartEntry[],
  previous?: PreviousCheckpoint,
  allowDrop: ReadonlySet<string> = new Set(),
): Promise<BuiltParts> {
  let prev: PartEntry[][] | undefined;
  if (previous) {
    if (previous.parts.length !== BUCKETS) integrity('previous checkpoint shape');
    if (typeof previous.kid !== 'string' || previous.kid === '') integrity('previous kid is required');
    prev = Array.from({ length: BUCKETS }, () => []);
    for (let i = 0; i < BUCKETS; i++) {
      const b = previous.buckets.get(i);
      if ((previous.parts[i] === '') !== (b === undefined) || (b && b.id !== previous.parts[i])) integrity('a previous part does not match its id');
    }
    for (const [i, b] of previous.buckets) {
      if (!Number.isInteger(i) || i < 0 || i >= BUCKETS) integrity('previous bucket out of range');
      prev[i] = sortEntries(b.entries);
    }
    assertNoLoss(prev.flat(), entries, allowDrop);
  }
  const next = groupByBucket(entries);
  const sameKid = !previous || previous.kid === keys.kid;
  const parts: string[] = [];
  const newParts: Doc[] = [];
  for (let i = 0; i < BUCKETS; i++) {
    const cur = next[i]!;
    const old = previous?.parts[i] ?? '';
    if (cur.length === 0) parts.push('');
    else if (old !== '' && sameKid && prev && sameEntries(cur, prev[i]!)) parts.push(old);
    else {
      const { id, doc } = await sealPart(keys, i, cur);
      parts.push(id);
      newParts.push(doc);
    }
  }
  return { parts, newParts, count: entries.length };
}

// ---- Part check (section 8.1 steps 3 to 5) and coverage (step 6) ----

/**
 * What a party knows about an accepted local record. `null` = the record is damaged or skipped (not accepted).
 * `{ newer: true }` = an authenticated record of a newer record version, skipped (FORMAT.md 8.1 step 6): its
 * generation cannot be read, so coverage accepts it without a `g` or digest comparison.
 * `{ implausible: true }` = an authenticated record whose g is implausibly high, not accepted; also exempt.
 */
export type LocalRecord = { g: number; digest: string } | { newer: true } | { implausible: true };

/** Output of `verifyParts`: the proof for section 8.2 and the verified data for `buildCheckpointParts`. */
export interface VerifiedParts {
  legacy: false;
  checkpoint: CheckpointBody;
  listed: ReadonlyMap<string, PartEntry>; // every listed entry by fid
  buckets: ReadonlyMap<number, { id: string; entries: PartEntry[] }>; // non-empty buckets
}

/** Short, content-free reason from any error: a FormatError message is library text, anything else is hidden. */
const reasonOf = (e: unknown): string =>
  e instanceof FormatError ? e.message.replace(/[^\x20-\x7e]/g, '?').slice(0, 120) : 'unexpected error';

/**
 * Section 8.1 steps 3 to 5: every part present, id equal to the hash of its `ct`, key state, tag, AAD
 * with the bucket, the plaintext rules, and the sum of the entry counts equal to `count`. Every failure,
 * including a plain Error from `keysFor`, is an `integrity` error whose reason holds no paths or content.
 */
export async function verifyParts(
  checkpoint: CheckpointBody,
  partDocs: readonly Doc[],
  keysFor: (kid: string) => KeySet,
  header: Pick<HeaderBody, 'keys'>,
): Promise<VerifiedParts> {
  try {
    const byId = new Map(partDocs.map((d) => [d._id, d]));
    const listed = new Map<string, PartEntry>();
    const buckets = new Map<number, { id: string; entries: PartEntry[] }>();
    let total = 0;
    for (let i = 0; i < BUCKETS; i++) {
      const id = checkpoint.parts[i]!;
      if (id === '') continue;
      const doc = byId.get(`cpp:${id}`);
      if (!doc) integrity(`part ${i} is missing`);
      let entries: PartEntry[];
      try {
        entries = await openPart(doc!, i, keysFor, header);
      } catch (e) {
        return integrity(`part ${i} is invalid: ${reasonOf(e)}`);
      }
      total += entries.length;
      buckets.set(i, { id, entries });
      for (const e of entries) listed.set(e.fid, e);
    }
    if (total !== checkpoint.count) integrity('entry count differs from the checkpoint count');
    return { legacy: false, checkpoint, listed, buckets };
  } catch (e) {
    if (e instanceof FormatError && e.code === 'integrity') throw e;
    return integrity(`part check failed: ${reasonOf(e)}`);
  }
}

/**
 * Section 8.1 step 6: every listed entry has an accepted local record with an equal or higher `g`,
 * and an equal digest when `g` is equal, or an authenticated newer record version (`{ newer: true }`)
 * or implausible record (`{ implausible: true }`).
 * Throws `integrity`.
 */
export function checkCoverage(listed: ReadonlyMap<string, PartEntry>, localRecords: ReadonlyMap<string, LocalRecord | null>): void {
  for (const e of listed.values()) {
    const local = localRecords.get(e.fid);
    if (!local) integrity('a listed record is missing or not accepted');
    else if ('newer' in local || 'implausible' in local) continue; // authenticated, but its g is unreadable or unusable
    else if (local.g < e.g) integrity('a listed record has a lower generation');
    else if (local.g === e.g && local.digest !== e.digest) integrity('a listed record has a different digest');
  }
}

/**
 * Section 8.2 proof: the record's fid, g (equal, not higher) and digest equal an entry of the latest
 * checkpoint whose parts passed `verifyParts`. A legacy checkpoint lists nothing and is never proof.
 */
export function listedInCheckpoint(verified: VerifiedParts | { legacy: true }, fid: string, g: number, digest: string): boolean {
  if (verified.legacy) return false;
  const e = verified.listed.get(fid);
  return e !== undefined && e.g === g && e.digest === digest;
}
