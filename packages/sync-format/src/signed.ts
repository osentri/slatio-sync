// Signed documents: the vault header (docs/FORMAT.md section 4.1) and the checkpoint (section 4.5).
import { b64u, fromB64u, isId16, jcs, sha256, utf8 } from './encoding.js';
import { type Doc, checkFields, checkSigLength, int, str } from './envelope.js';
import { fail } from './errors.js';
import { CHUNKING_ID } from './chunks.js';
import { isKid, signP1363, verifyP1363 } from './keys.js';

export const HEADER_ID = 'vault:header';
export const CHECKPOINT_ID = 'vault:checkpoint';

export type KeyState = 'active' | 'retiring' | 'retired';

export interface HeaderBody {
  vid: string;
  gen: number;
  at: number;
  keys: { kid: string; state: KeyState }[];
  chunking: string;
  gc: { tombstonesBefore: number };
}

/** Checkpoint v2 (format 1.1): `parts[i]` is the part id of bucket i, or "". */
export interface CheckpointBody {
  vid: string;
  gen: number;
  headerGen: number;
  at: number;
  count: number;
  parts: string[];
}

/** Checkpoint v1 (format 1.0), read only for the upgrade. */
export interface LegacyCheckpointBody {
  vid: string;
  gen: number;
  headerGen: number;
  at: number;
  count: number;
  root: string;
}

/** What a client remembers about the last header or checkpoint it accepted. */
export interface SeenSigned {
  gen: number;
  digest?: string; // b64u SHA-256 of the canonical signed body; only a header may lack it (pairing floor)
  v?: number; // checkpoint only: the `v` of the last accepted checkpoint; once 2, a `v: 1` checkpoint is a rollback
}

function signedBody(doc: Doc): Record<string, unknown> {
  const { _id, _rev, sig, ...body } = doc;
  void _id;
  void _rev;
  void sig;
  return body;
}

async function sign(privateKey: CryptoKey, id: string, body: Record<string, unknown>): Promise<Doc> {
  const sig = await signP1363(privateKey, utf8(jcs(body)));
  return { _id: id, ...body, sig: b64u(sig) };
}

async function verify(doc: Doc, publicKey: CryptoKey, seen: SeenSigned | undefined): Promise<SeenSigned & { digest: string }> {
  const body = signedBody(doc);
  const canonical = utf8(jcs(body));
  checkSigLength(doc);
  const sig = fromB64u(str(doc, 'sig'));
  if (!(await verifyP1363(publicKey, sig, canonical))) fail('bad-signature', `${String(doc._id)} signature does not verify`);
  const now = { gen: doc.gen as number, digest: b64u(await sha256(canonical)) };
  if (seen) {
    if (now.gen < seen.gen) fail('rollback', `${String(doc._id)} gen ${now.gen} is lower than ${seen.gen}`);
    // A header floor from pairing has no digest yet: the first verified header fills it in. A checkpoint never gets that pass.
    if (now.gen === seen.gen && now.digest !== seen.digest && !(seen.digest === undefined && doc._id === HEADER_ID)) fail('fork',`two different ${String(doc._id)} documents with gen ${now.gen}`);
  }
  return now;
}

// ---- Header ----

function checkHeader(doc: Doc, vid: string): HeaderBody {
  checkFields(doc, ['t', 'v', 'vid', 'gen', 'at', 'keys', 'chunking', 'gc', 'sig']);
  if (doc._id !== HEADER_ID || doc.t !== 'h') fail('bad-document', 'not a vault header');
  if (doc.v !== 1) fail('unsupported', `vault format version ${String(doc.v)}`);
  if (doc.vid !== vid || !isId16(doc.vid)) fail('bad-document', 'header belongs to another vault');
  int(doc, 'gen', 1);
  int(doc, 'at');
  if (doc.chunking !== CHUNKING_ID) fail('unsupported', `chunking ${String(doc.chunking)}`);
  const gc = doc.gc as Record<string, unknown>;
  if (typeof gc !== 'object' || gc === null || Object.keys(gc).join() !== 'tombstonesBefore') fail('bad-document', 'gc');
  int(gc, 'tombstonesBefore');
  const keys = doc.keys;
  if (!Array.isArray(keys) || keys.length === 0) fail('bad-document', 'keys must be a non-empty list');
  const kids = new Set<string>();
  let active = 0;
  for (const k of keys as unknown[]) {
    const e = k as Record<string, unknown>;
    if (typeof e !== 'object' || e === null || Object.keys(e).sort().join() !== 'kid,state') fail('bad-document', 'key entry');
    if (!isKid(e.kid) || kids.has(e.kid)) fail('bad-document', 'key ids must be valid and unique');
    kids.add(e.kid);
    if (e.state === 'active') active++;
    else if (e.state !== 'retiring' && e.state !== 'retired') fail('bad-document', 'key state');
  }
  if (active !== 1) fail('bad-document', 'exactly one key must be active');
  return signedBody(doc) as unknown as HeaderBody;
}

export function signHeader(authorityPrivate: CryptoKey, body: HeaderBody): Promise<Doc> {
  return sign(authorityPrivate, HEADER_ID, { t: 'h', v: 1, ...body });
}

/** Verifies structure, signature and gen rules. Returns the header and the state to remember. */
export async function verifyHeader(
  doc: Doc,
  vid: string,
  authorityPublic: CryptoKey,
  seen?: SeenSigned,
): Promise<{ header: HeaderBody; seen: SeenSigned & { digest: string } }> {
  const header = checkHeader(doc, vid);
  return { header, seen: await verify(doc, authorityPublic, seen) };
}

export function activeKid(h: HeaderBody): string {
  return h.keys.find((k) => k.state === 'active')!.kid;
}

/** The state of a key id in the header. Throws for unknown and retired key ids. */
export function keyStateFor(h: HeaderBody, kid: string): 'active' | 'retiring' {
  const k = h.keys.find((e) => e.kid === kid);
  if (!k) return fail('unknown-key', `key id ${kid} is not in the header`);
  if (k.state === 'retired') return fail('retired-key', `key id ${kid} is retired`);
  return k.state;
}

/**
 * Section 8.2: may a client accept a file record under this key id? Active: yes. Retiring: only for
 * the exact document the client already accepted, or when the latest checkpoint that passed the check
 * lists it (use `listedInCheckpoint`, which is false for a legacy checkpoint). Otherwise throws
 * `retired-key`, and the client waits for the next checkpoint check.
 */
export function assertRecordKeyAcceptable(
  h: HeaderBody,
  kid: string,
  proof: { alreadyAccepted?: boolean; listedInCheckpoint?: boolean } = {},
): void {
  if (keyStateFor(h, kid) === 'active') return;
  if (proof.alreadyAccepted || proof.listedInCheckpoint) return;
  fail('retired-key', `record under retiring key id ${kid} is not covered by a checkpoint`);
}

// ---- Checkpoint ----

const PART_ID_RE = /^[a-z2-7]{26}$/;

function checkParts(parts: unknown): void {
  if (!Array.isArray(parts) || parts.length !== 256) fail('bad-document', 'parts must have exactly 256 elements');
  for (const p of parts) if (p !== '' && !(typeof p === 'string' && PART_ID_RE.test(p) && isId16(p))) fail('bad-document', 'part id');
}

function checkCheckpoint(doc: Doc, vid: string): { legacy: boolean } {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) fail('bad-document', 'document must be an object');
  if (doc._id !== CHECKPOINT_ID || doc.t !== 'cp') fail('bad-document', 'not a checkpoint');
  // Before the field check, so an unknown version is `unsupported` (an alarm), not a shape error.
  if (doc.v !== 1 && doc.v !== 2) fail('unsupported', `checkpoint version ${String(doc.v)}`);
  const legacy = doc.v === 1;
  checkFields(doc, ['t', 'v', 'vid', 'gen', 'headerGen', 'at', 'count', legacy ? 'root' : 'parts', 'sig']);
  if (doc.vid !== vid) fail('bad-document', 'checkpoint belongs to another vault');
  int(doc, 'gen', 1);
  int(doc, 'headerGen', 1);
  int(doc, 'at');
  int(doc, 'count');
  if (legacy) {
    if (fromB64u(str(doc, 'root')).length !== 32) fail('bad-document', 'root must be 32 bytes');
  } else checkParts(doc.parts);
  return { legacy };
}

export async function signCheckpoint(authorityPrivate: CryptoKey, body: CheckpointBody): Promise<Doc> {
  const doc = { _id: CHECKPOINT_ID, t: 'cp', v: 2, ...body, sig: '' };
  checkCheckpoint(doc, body.vid); // never sign a document this library would reject
  return sign(authorityPrivate, CHECKPOINT_ID, { t: 'cp', v: 2, ...body });
}

export type VerifiedCheckpoint =
  | { legacy: false; checkpoint: CheckpointBody; seen: SeenSigned }
  | { legacy: true; checkpoint: LegacyCheckpointBody; seen: SeenSigned };

/**
 * Shape, signature, rollback and fork (sections 4.5 and 8.1 steps 1 and 2). A `v: 1` checkpoint is
 * accepted as legacy: no coverage check applies and it is never proof for a retiring key id.
 * Once `seen.v` is 2, a `v: 1` checkpoint is a `rollback`; `requireV2` refuses legacy outright
 * (`unsupported`). A client with no `seen` trusts the first checkpoint it reads (section 4.5).
 * The returned `seen` (with `v`) must be stored by the caller only after the whole check of section
 * 8.1 passed (step 2), not when this function returns.
 */
export async function verifyCheckpoint(
  doc: Doc,
  vid: string,
  authorityPublic: CryptoKey,
  seen?: SeenSigned,
  options: { requireV2?: boolean } = {},
): Promise<VerifiedCheckpoint> {
  const { legacy } = checkCheckpoint(doc, vid);
  const next = await verify(doc, authorityPublic, seen);
  if (legacy && options.requireV2) fail('unsupported', 'legacy v 1 checkpoint refused');
  if (legacy && seen?.v === 2) fail('rollback', 'a v 1 checkpoint after a v 2 checkpoint');
  const checkpoint = signedBody(doc);
  const stored = { ...next, v: doc.v as number };
  return legacy
    ? { legacy, checkpoint: checkpoint as unknown as LegacyCheckpointBody, seen: stored }
    : { legacy, checkpoint: checkpoint as unknown as CheckpointBody, seen: stored };
}
