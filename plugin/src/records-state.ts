import { type LocalRecord, type VerifiedParts, entryDigest, listedInCheckpoint } from '../../packages/sync-format/src/checkpoint.js';
import { type Doc } from '../../packages/sync-format/src/envelope.js';
import { FormatError } from '../../packages/sync-format/src/errors.js';
import { type FileRecord, acceptGeneration, authenticateNewerFileRecord, checkPath, ctDigest, openFileRecord, plausibleG } from '../../packages/sync-format/src/records.js';
import { type HeaderBody, assertRecordKeyAcceptable, docKind } from '../../packages/sync-format/src/index.js';
import { type KeySet } from '../../packages/sync-format/src/keys.js';
import { fromB64u, isId16 } from '../../packages/sync-format/src/encoding.js';

export interface AcceptedRecord {
  fid: string;
  /** Accepted metadata. Record ciphertext is never kept here. x is kept in plaintext in records.json, like paths. No local size cap: a file record's ct is already bounded by the format (FORMAT.md section 4: readers reject a file record ct over 16,777,216 characters), so x is too. */
  record: Pick<FileRecord, 'g' | 'p' | 'd' | 'x'>;
  ctDigest: string;
  digest: string;
}

interface PersistedRecord {
  fid: string;
  g: number;
  ctDigest: string;
  digest: string;
  path: string;
  d?: boolean;
  /** Extension fields of the accepted record, kept so the next device write carries them (FORMAT.md 4.2). */
  x?: Record<string, unknown>;
}

/** Holds accepted file records and the high-water metadata needed for trust checks. */
export class RecordStore {
  private readonly records = new Map<string, AcceptedRecord>();
  private readonly newer = new Set<string>();
  private readonly implausible = new Map<string, number>(); // fid -> listed g when it was seen

  get(fid: string): AcceptedRecord | undefined { return this.records.get(fid); }

  set(value: AcceptedRecord): void { this.newer.delete(value.fid); this.implausible.delete(value.fid); this.records.set(value.fid, value); }

  /** Forgets a record the server has purged (FORMAT.md section 10). */
  delete(fid: string): void { this.newer.delete(fid); this.implausible.delete(fid); this.records.delete(fid); }

  all(): AcceptedRecord[] { return [...this.records.values()]; }

  /** Marks a fid whose current record is an authenticated newer record version this client skips. */
  markNewer(fid: string): void { this.newer.add(fid); }

  /** Clears the marker: the current copy of a fid is re-judged on every read of its document. */
  unmarkNewer(fid: string): void { this.newer.delete(fid); }

  /** Marks a fid whose current record has an implausible g; the earlier accepted record is kept. */
  markImplausible(fid: string, listedG: number): void { this.implausible.set(fid, listedG); }

  unmarkImplausible(fid: string): void { this.implausible.delete(fid); }

  /** Raises each marked fid's repair floor to the g a verified checkpoint lists for it, so a later listing cannot be repaired over from behind. */
  raiseImplausibleFloors(listed: ReadonlyMap<string, { g: number }>): void {
    for (const [fid, listedG] of this.implausible) this.implausible.set(fid, Math.max(listedG, listed.get(fid)?.g ?? 0));
  }

  /** The listed g held by the implausible marker, if the fid has one. */
  implausibleListedG(fid: string): number | undefined { return this.implausible.get(fid); }

  localRecords(): Map<string, LocalRecord | null> {
    const out = new Map<string, LocalRecord | null>(this.all().map(({ fid, record, ctDigest: _, digest }) => [
      fid,
      record ? { g: record.g, digest } : null,
    ]));
    for (const fid of this.newer) out.set(fid, { newer: true });
    for (const fid of this.implausible.keys()) out.set(fid, { implausible: true });
    return out;
  }

  toJSON(): Array<PersistedRecord | { fid: string; newer: true } | { fid: string; implausible: true; listedG: number }> {
    return [
      ...this.all().map(({ fid, record, ctDigest, digest }) => ({
        fid,
        g: record.g,
        ctDigest,
        digest,
        path: record.p,
        d: record.d,
        ...(record.x ? { x: record.x } : {}),
      })),
      ...[...this.newer].map((fid) => ({ fid, newer: true as const })),
      ...[...this.implausible].map(([fid, listedG]) => ({ fid, implausible: true as const, listedG })),
    ];
  }

  static fromJSON(value: unknown): RecordStore {
    if (!Array.isArray(value)) throw new TypeError('record store must be an array');
    const store = new RecordStore();
    const items: unknown[] = value;
    for (const item of items) {
      if (!item || typeof item !== 'object') throw new TypeError('invalid stored record');
      const row = item as Partial<PersistedRecord>;
      if ('newer' in item) {
        const marker = item as { fid?: unknown; newer?: unknown };
        if (Object.keys(item).length !== 2 || marker.newer !== true || typeof marker.fid !== 'string' || !isId16(marker.fid)) throw new TypeError('invalid stored record');
        store.newer.add(marker.fid);
        continue;
      }
      if ('implausible' in item) {
        const marker = item as { fid?: unknown; implausible?: unknown; listedG?: unknown };
        if (Object.keys(item).length !== 3 || marker.implausible !== true || typeof marker.fid !== 'string' || !isId16(marker.fid) ||
            typeof marker.listedG !== 'number' || !Number.isSafeInteger(marker.listedG) || marker.listedG < 0) throw new TypeError('invalid stored record');
        store.implausible.set(marker.fid, marker.listedG);
        continue;
      }
      const keys = Object.keys(item);
      if (!keys.every(key => ['ctDigest', 'd', 'digest', 'fid', 'g', 'path', 'x'].includes(key)) || !['ctDigest', 'digest', 'fid', 'g', 'path'].every(key => keys.includes(key))) throw new TypeError('invalid stored record');
      if (typeof row.fid !== 'string' || !isId16(row.fid) || store.records.has(row.fid) ||
          typeof row.g !== 'number' || !Number.isSafeInteger(row.g) || row.g < 1 ||
          typeof row.ctDigest !== 'string' || fromB64u(row.ctDigest).length !== 32 ||
          typeof row.digest !== 'string' || !/^[0-9a-f]{32}$/.test(row.digest) ||
          typeof row.path !== 'string' || (row.d !== undefined && typeof row.d !== 'boolean') ||
          (row.x !== undefined && (typeof row.x !== 'object' || row.x === null || Array.isArray(row.x)))) throw new TypeError('invalid stored record');
      checkPath(row.path);
      store.records.set(row.fid, {
        fid: row.fid,
        record: { g: row.g, p: row.path, d: row.d ?? false, ...(row.x ? { x: row.x } : {}) },
        ctDigest: row.ctDigest,
        digest: row.digest,
      });
    }
    return store;
  }
}

export type AcceptResult =
  | { status: 'accepted'; fid: string; record: FileRecord; isNew: boolean }
  | { status: 'skipped'; reason: 'unknown-type' | 'higher-version' | 'retiring-uncovered' | 'damaged' | 'implausible' }
  | { status: 'alarm'; reason: 'record-rollback' | 'record-fork' };

export async function acceptRecord(
  doc: Doc,
  ctx: { header: HeaderBody; keysFor: (kid: string) => KeySet; store: RecordStore; verified?: VerifiedParts | { legacy: true } },
): Promise<AcceptResult> {
  const id = doc._id;
  // A marker only survives while the current copy is an authentic newer version: every read re-judges it.
  if (typeof id === 'string' && id.startsWith('f:')) {
    ctx.store.unmarkNewer(id.slice(2));
    ctx.store.unmarkImplausible(id.slice(2));
  }
  if (typeof id === 'string' && /^(cfg:|mem:|yl:)/.test(id)) return { status: 'skipped', reason: 'unknown-type' };
  if (typeof doc.t === 'string' && !['h', 'cp', 'f', 'c', 'kw', 'cpp'].includes(doc.t)) {
    return { status: 'skipped', reason: 'unknown-type' };
  }

  let kind: ReturnType<typeof docKind>;
  try { kind = docKind(doc); }
  catch { return { status: 'skipped', reason: 'damaged' }; }
  if (kind === 'skip') {
    if (typeof doc.v === 'number' && doc.v > 1) {
      // Only an authenticated file record exempts its listing from coverage; anything else stays a plain skip.
      // Under a retiring or retired key the exemption is refused, as for any record (FORMAT.md 8.2).
      try {
        assertRecordKeyAcceptable(ctx.header, String(doc.kid), {});
        ctx.store.markNewer(await authenticateNewerFileRecord(doc, ctx.keysFor));
      } catch { /* not authentic or not under an active key: no marker */ }
      return { status: 'skipped', reason: 'higher-version' };
    }
    return { status: 'skipped', reason: 'unknown-type' };
  }
  if (kind !== 'file') return { status: 'skipped', reason: 'unknown-type' };

  try {
    const opened = await openFileRecord(doc, ctx.keysFor);
    const cipherDigest = await ctDigest(doc);
    const checkpointDigest = await entryDigest(doc);
    const existing = ctx.store.get(opened.fid);
    const listed = ctx.verified !== undefined && listedInCheckpoint(ctx.verified, opened.fid, opened.record.g, checkpointDigest);
    const key = ctx.header.keys.find(({ kid }) => kid === doc.kid);
    const listedG = ctx.verified && !ctx.verified.legacy ? ctx.verified.listed.get(opened.fid)?.g ?? 0 : 0;
    // Before the retiring-key check, so it never turns into retiring-uncovered.
    if (!plausibleG(Math.max(existing?.record.g ?? 0, listedG), opened.record.g)) {
      try {
        assertRecordKeyAcceptable(ctx.header, String(doc.kid), {});
        ctx.store.markImplausible(opened.fid, listedG);
      } catch { /* not under an active key: no marker */ }
      return { status: 'skipped', reason: 'implausible' };
    }
    try {
      assertRecordKeyAcceptable(ctx.header, String(doc.kid), {
        alreadyAccepted: existing?.ctDigest === cipherDigest,
        listedInCheckpoint: listed,
      });
    } catch {
      return { status: 'skipped', reason: key?.state === 'retiring' ? 'retiring-uncovered' : 'damaged' };
    }

    try {
      const disposition = acceptGeneration(
        existing ? { g: existing.record.g, digest: existing.ctDigest } : undefined,
        { g: opened.record.g, digest: cipherDigest },
        listedG,
      );
      if (disposition === 'same') return { status: 'accepted', fid: opened.fid, record: opened.record, isNew: false };
      ctx.store.set({ fid: opened.fid, record: opened.record, ctDigest: cipherDigest, digest: checkpointDigest });
      return { status: 'accepted', fid: opened.fid, record: opened.record, isNew: true };
    } catch (error) {
      if (error instanceof FormatError && error.code === 'rollback') return { status: 'alarm', reason: 'record-rollback' };
      if (error instanceof FormatError && error.code === 'fork') return { status: 'alarm', reason: 'record-fork' };
      return { status: 'skipped', reason: 'damaged' };
    }
  } catch {
    return { status: 'skipped', reason: 'damaged' };
  }
}
