import { chunkId, cutPoints, openChunk, sealFileChunks } from '../../packages/sync-format/src/chunks.js';
import { bytesEqual, jcs, utf8 } from '../../packages/sync-format/src/encoding.js';
import { entryDigest } from '../../packages/sync-format/src/checkpoint.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { REPAIR_G_STEP, contentHash, ctDigest, openFileRecord, plausibleG, sealFileRecord, type FileRecord } from '../../packages/sync-format/src/records.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { activeKid, assertRecordKeyAcceptable, type HeaderBody } from '../../packages/sync-format/src/signed.js';
import { CouchError, isTransient, type CouchClient } from './couch.js';
import type { RecordStore } from './records-state.js';
import type { BaseStore } from './base-store.js';
import type { SyncState, SyncStateStore } from './sync-state.js';
import { caseKey, guardPath, PathError, type VaultIO } from './vault-io.js';
import { isRespelled, isReallyGone } from './startup-scan.js';
import { conflictCopyFor, renameCaseConflict } from './pull-collisions.js';
import { writerName } from './merge.js';
import { describeFailure } from './trust.js';

export type PushChange = { kind: 'upsert'; path: string } | { kind: 'rename'; from: string; to: string } | { kind: 'delete'; path: string };
// records/bytes are count fields for logging only: docs written on success, size of a skipped-large file.
export type PushResult = (
  | { status: 'conflict'; fid?: string; reason: 'record-409' | 'chunk-mismatch' | 'path-held' | 'rename-pending' }
  // refused, transient and alarm always say why (short code) and carry a sanitized detail for the log and Show last sync error.
  | { status: 'refused' | 'transient' | 'alarm'; fid?: string; reason: string; detail: string }
  // skipped is not an error: no tombstone, not stuck. still-exists: the file is on disk (or as an iCloud placeholder).
  // gone: an upsert found no file; nothing was sent, and the change queue decides what follows.
  | { status: 'skipped'; fid?: string; reason: 'still-exists' | 'gone' }
  // xDropped: an extra record field over X_WRITE_MAX_BYTES was left out of this write (logged by the runtime).
  | { status: 'pushed' | 'unchanged' | 'skipped-large'; fid?: string; reason?: string; xDropped?: true }
) & { records?: number; bytes?: number;
  /** The note differed from another only in letter case and was renamed before this send. */
  caseRenamed?: { from: string; to: string } };

/** Largest x this device writes. A larger x is refused and logged, never trimmed. */
const X_WRITE_MAX_BYTES = 1024 * 1024;

/** File time for a record (FORMAT isTime: integer >= 0, safe). The push time when the stat value is not finite. */
function fileTime(value: number | undefined, now: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 0), Number.MAX_SAFE_INTEGER) : now;
}

export class PushEngine {
  constructor(private readonly deps: {
    client: Pick<CouchClient, 'getDoc' | 'putDoc'> & Partial<Pick<CouchClient, 'existingIds'>>;
    trust: { assertMayChange(): void };
    header: () => HeaderBody;
    keysFor: (kid: string) => KeySet;
    stateStore: SyncStateStore;
    recordStore: RecordStore;
    baseStore?: BaseStore;
    io: VaultIO;
    maxFileBytes: number;
    now: () => number;
    deviceId: string;
    /** Read per write: a rename applies to the next content write. */
    deviceName: () => string;
    newFid: () => string;
  }) {}

  /** path differs only in letter case from the live record of holderFid: the same note respelled, or a second note. */
  private async pushCaseVariant(path: string, holderFid: string, state: SyncState): Promise<PushResult> {
    const listed = new Set((await this.deps.io.listFiles?.() ?? [path]).map(item => item.normalize('NFC')));
    // Not a file of its own under this name (it was renamed away, or another spelling is the file on disk): nothing to send.
    if (!listed.has(path.normalize('NFC'))) return { status: 'unchanged' };
    const tracked = state.files[holderFid]?.path;
    if (tracked !== undefined && caseKey(tracked) === caseKey(path) && !listed.has(tracked.normalize('NFC')) && await isRespelled(this.deps.io, tracked, path)) {
      // Only the folder differs in case: send the content under the tracked name, so devices do not flip the folder name.
      const name = (value: string) => value.slice(value.lastIndexOf('/') + 1).normalize('NFC');
      return this.push(name(tracked) === name(path) && await this.deps.io.exists(tracked)
        ? { kind: 'upsert', path: tracked }
        : { kind: 'rename', from: tracked, to: path });
    }
    const to = await renameCaseConflict(this.deps.io, path, this.deps.deviceId, this.deps.recordStore.all().filter(({ record }) => !record.d).map(({ record }) => record.p));
    return { ...await this.push({ kind: 'upsert', path: to }), caseRenamed: { from: path, to } };
  }

  /** Puts one chunk. A 409 is fine when the stored chunk is the same bytes. Returns a result only when the push must stop. */
  private async putChunk(doc: Doc): Promise<PushResult | undefined> {
    try { await this.deps.client.putDoc(doc as Doc & { _id: string }); }
    catch (error) {
      if (!(error instanceof CouchError && error.kind === 'conflict')) throw error;
      let existing: Doc | null;
      try { existing = await this.deps.client.getDoc(String(doc._id)); }
      catch (fetchError) {
        if (fetchError instanceof CouchError && isTransient(fetchError)) return { status: 'transient', reason: 'couch-transient', detail: describeFailure(fetchError) };
        throw fetchError;
      }
      if (!existing) return { status: 'conflict', reason: 'chunk-mismatch' };
      try {
        const existingKeys = this.deps.keysFor(String(existing.kid));
        if (existingKeys.kid !== existing.kid) return { status: 'conflict', reason: 'chunk-mismatch' };
        const raw = await openChunk(existing, this.deps.keysFor);
        const expectedRaw = await openChunk(doc, this.deps.keysFor);
        if (!bytesEqual(raw, expectedRaw) || await chunkId(existingKeys, raw) !== String(existing._id).slice(2)) return { status: 'conflict', reason: 'chunk-mismatch' };
      } catch (verifyError) {
        if (verifyError instanceof CouchError && isTransient(verifyError)) return { status: 'transient', reason: 'couch-transient', detail: describeFailure(verifyError) };
        return { status: 'conflict', reason: 'chunk-mismatch' };
      }
    }
    return undefined;
  }

  /**
   * Writes a record over its prior revision. FORMAT.md 4.2: a 409 caused by an implausible record is repaired,
   * once, by a device that is not behind the listed version; record.g then becomes the repair g.
   */
  private async putRecord(keys: KeySet, fid: string, record: FileRecord, prior: SyncState['files'][string] | undefined): Promise<{ sealed: Doc; rev: string }> {
    const put = async (rev: string | undefined) => {
      const sealed: Doc = await sealFileRecord(keys, fid, record);
      const doc: Doc = { ...sealed, ...(rev === undefined ? {} : { _rev: rev }) };
      return { sealed, rev: (await this.deps.client.putDoc(doc as Doc & { _id: string })).rev };
    };
    try { return await put(prior?.rev); }
    catch (error) {
      if (!(prior && error instanceof CouchError && error.kind === 'conflict')) throw error;
      const repair = await this.repairTarget(fid, prior.g);
      if (!repair) throw error;
      record.g = repair.g;
      return await put(repair.rev);
    }
  }

  /** The _rev and g to write over an implausible record, or undefined when it must stay a conflict. Nothing else is taken from it. */
  private async repairTarget(fid: string, priorG: number): Promise<{ rev: string; g: number } | undefined> {
    const listedG = this.deps.recordStore.implausibleListedG(fid);
    const storeG = this.deps.recordStore.get(fid)?.record.g ?? 0;
    // A device that has not applied every version it knows would overwrite newer content on the other devices.
    if (listedG === undefined || priorG < Math.max(listedG, storeG)) return undefined;
    try {
      const doc = await this.deps.client.getDoc(`f:${fid}`) as Doc | null;
      if (!doc || typeof doc._rev !== 'string') return undefined;
      assertRecordKeyAcceptable(this.deps.header(), String(doc.kid), {});
      const opened = await openFileRecord(doc, this.deps.keysFor);
      if (opened.fid !== fid || plausibleG(priorG, opened.record.g)) return undefined;
      return { rev: doc._rev, g: priorG + REPAIR_G_STEP };
    } catch { return undefined; }
  }

  /**
   * After a 409: the server holds a newer version that this device skips for its size, so it can never merge or send under this name.
   * The local edit moves to a conflict copy and is sent from there. Undefined when that is not the cause.
   */
  private async besideLarge(change: PushChange, path: string, fid: string, prior: SyncState['files'][string]): Promise<PushResult | undefined> {
    const doc = await this.deps.client.getDoc(`f:${fid}`) as Doc | null;
    if (!doc) return undefined;
    const { record } = await openFileRecord(doc, this.deps.keysFor);
    // Only the version the pull accepted: its checks are not repeated here.
    if (record.d || record.s <= this.deps.maxFileBytes || record.g <= prior.g || this.deps.recordStore.get(fid)?.record.g !== record.g) return undefined;
    const forget = async () => {
      const state = await this.deps.stateStore.load();
      const { [fid]: _entry, ...files } = state.files;
      await this.deps.stateStore.save({ ...state, files });
      await this.deps.baseStore?.remove(fid);
    };
    // The newer version stays on the server; a delete of the old one here is not sent.
    if (change.kind === 'delete') { await forget(); return { status: 'unchanged', fid }; }
    const bytes = await this.deps.io.read(path);
    if (await contentHash(this.deps.keysFor(prior.kid), bytes) === prior.syncedHash) return { status: 'unchanged', fid };
    const rename = this.deps.io.renameAside?.bind(this.deps.io) ?? this.deps.io.rename?.bind(this.deps.io);
    if (!rename) return undefined;
    const writer = { dv: this.deps.deviceId, x: { dn: writerName(this.deps.deviceName()) } };
    const copy = await conflictCopyFor(this.deps.io, path, writer, new Date(this.deps.now()), bytes);
    this.deps.trust.assertMayChange();
    if (copy.reuse) await this.deps.io.trash(path);
    else await rename(path, copy.path);
    await forget();
    return await this.push({ kind: 'upsert', path: copy.path });
  }

  async push(change: PushChange): Promise<PushResult> {
    let path: string;
    let priorFid: string | undefined;
    let prior: SyncState['files'][string] | undefined;
    try {
      if (change.kind === 'rename') {
        guardPath(change.from);
        guardPath(change.to);
        path = change.to;
      } else {
        guardPath(change.path);
        path = change.path;
      }
    } catch (error) {
      return { status: 'refused', reason: error instanceof PathError ? `path:${error.reason}` : 'error', detail: describeFailure(error) };
    }

    try { this.deps.trust.assertMayChange(); }
    catch (error) { return { status: 'alarm', reason: 'trust', detail: describeFailure(error) }; }

    try {
      // The file may have been deleted or renamed since the change was queued: a tombstone here would turn a rename into delete plus create.
      if (change.kind === 'upsert' && await isReallyGone(this.deps.io, change.path)) {
        // A name with no sync entry has nothing to delete.
        return Object.values((await this.deps.stateStore.load()).files).some(value => value.path === change.path) ? { status: 'skipped', reason: 'gone' } : { status: 'unchanged' };
      }
      const state = await this.deps.stateStore.load();
      let priorEntry = change.kind === 'rename'
        ? (change.to.includes(' (conflict, ')
          ? Object.entries(state.files).find(([, value]) => value.path === change.to)
            ?? Object.entries(state.files).find(([, value]) => value.path === change.from)
          : Object.entries(state.files).find(([, value]) => value.path === change.from)
            ?? Object.entries(state.files).find(([, value]) => value.path === change.to)
            // A case-only rename moves the note tracked under any spelling of the name.
            ?? (caseKey(change.from) === caseKey(change.to) ? Object.entries(state.files).find(([, value]) => caseKey(value.path) === caseKey(change.to)) : undefined))
        : Object.entries(state.files).find(([, value]) => value.path === path);
      // The old name still holds its tracked note, unchanged: a pull wrote that note there after this rename was queued.
      // Renaming its record would leave the file behind with no entry, so only the file at the new name is sent.
      if (change.kind === 'rename' && priorEntry?.[1].path === change.from && caseKey(change.from) !== caseKey(path) && await this.deps.io.exists(change.from)
          && await contentHash(this.deps.keysFor(priorEntry[1].kid), await this.deps.io.read(change.from)) === priorEntry[1].syncedHash) return await this.push({ kind: 'upsert', path });
      // Pull accepts a newer remote generation before applying it locally. If that
      // candidate is held (for example by an edited collision), sync-state can
      // still point at the old path/revision. Do not reuse that fid for a new file
      // now occupying the old path; it would repeatedly PUT with a stale _rev.
      const acceptedEntry = priorEntry ? this.deps.recordStore.get(priorEntry[0]) : undefined;
      if (change.kind === 'upsert' && !path.includes(' (conflict, ') && priorEntry && acceptedEntry &&
          acceptedEntry.record.g > priorEntry[1].g && caseKey(acceptedEntry.record.p) !== caseKey(path)) {
        const accepted = acceptedEntry as typeof acceptedEntry & { kid?: string; record: typeof acceptedEntry.record & { h?: string } };
        const acceptedKid = accepted.kid;
        const acceptedHash = accepted.record.h;
        if (!acceptedKid || !acceptedHash) return { status: 'conflict', fid: priorEntry[0], reason: 'rename-pending' };
        const localHash = await contentHash(this.deps.keysFor(acceptedKid), await this.deps.io.read(path));
        if (localHash === acceptedHash) return { status: 'conflict', fid: priorEntry[0], reason: 'rename-pending' };
        const acceptedPath = acceptedEntry.record.p;
        state.files[priorEntry[0]] = { ...priorEntry[1], path: acceptedPath };
        priorEntry = undefined;
      }
      // A rename already reflected here is done only if the bytes match: the queue folds a later edit into the rename.
      if (change.kind === 'rename' && priorEntry && (this.deps.recordStore.get(priorEntry[0])?.record.p === path
          || (caseKey(change.from) === caseKey(path) && priorEntry[1].path === path))) {
        const bytes = await this.deps.io.read(path);
        const hash = await contentHash(this.deps.keysFor(priorEntry[1].kid), bytes);
        if (hash === priorEntry[1].syncedHash && priorEntry[1].kid === activeKid(this.deps.header())) return { status: 'unchanged', fid: priorEntry[0] };
      }
      // A rename of an untracked note onto another spelling of a tracked name is sent by what is at the new name.
      if (change.kind === 'rename' && !priorEntry && Object.values(state.files).some(value => caseKey(value.path) === caseKey(path))) return await this.push({ kind: 'upsert', path });
      if (change.kind === 'delete' && !priorEntry) return { status: 'unchanged' };
      const heldBy = (change.kind === 'upsert' && !priorEntry) || change.kind === 'rename'
        ? this.deps.recordStore.all().filter(({ fid: acceptedFid, record }) =>
          !record.d && caseKey(record.p) === caseKey(path) && (change.kind !== 'rename' || acceptedFid !== priorEntry?.[0]))
        : [];
      if (heldBy.length && (change.kind === 'rename' || heldBy.some(({ record }) => record.p === path))) return { status: 'conflict', reason: 'path-held' };
      // An upsert whose holders differ only in letter case.
      if (heldBy.length) return await this.pushCaseVariant(path, heldBy[0]!.fid, state);
      if (change.kind === 'rename' && priorEntry && Object.entries(state.files).some(([otherFid, value]) => otherFid !== priorEntry[0] && caseKey(value.path) === caseKey(path))) return { status: 'conflict', reason: 'path-held' };
      const fid = priorEntry?.[0] ?? this.deps.newFid();
      prior = priorEntry?.[1];
      priorFid = priorEntry?.[0];
      const header = this.deps.header();
      const kid = activeKid(header);
      const keys = this.deps.keysFor(kid);
      if (keys.kid !== kid) return { status: 'refused', reason: 'key-mismatch', detail: 'key set does not match the header kid', ...(fid ? { fid } : {}) };
      const now = this.deps.now();
      // Extension fields of the accepted record ride along in every device write; the device never drops them.
      // Writer-side bound: a file record's ct is at most 16,777,216 characters (FORMAT.md section 4). An x over 1 MiB is
      // left out of this write, so the record fits; the write itself is never skipped because of x.
      const storedX = this.deps.recordStore.get(fid)?.record.x;
      const x = storedX && utf8(jcs(storedX)).length <= X_WRITE_MAX_BYTES ? storedX : undefined;
      const xDropped = storedX !== undefined && x === undefined ? true as const : undefined;
      // x.dn names this device as the latest writer; only a content write sets it, so a name change alone sends nothing.
      const named = { ...x, dn: writerName(this.deps.deviceName()) };
      if (change.kind === 'delete') {
        // Re-check on disk right before the tombstone: the file may have been recreated after the event was queued.
        if (!await isReallyGone(this.deps.io, path)) return { status: 'skipped', reason: 'still-exists', fid };
        const hash = await contentHash(keys, new Uint8Array());
        const record: FileRecord = {
          g: prior!.g + 1,
          p: path,
          k: /\.(md|txt|json|canvas|base)$/i.test(path) ? 'text' : 'binary',
          s: 0,
          mt: now,
          ctm: now,
          h: hash,
          ch: [],
          d: true,
          dv: this.deps.deviceId,
          at: now,
          ...(x ? { x } : {}),
        };
        const { sealed } = await this.putRecord(keys, fid, record, prior);
        const nextState = { ...state, files: { ...state.files } };
        delete nextState.files[fid];
        await this.deps.stateStore.save(nextState);
        this.deps.recordStore.set({ fid, record: { g: record.g, p: path, d: true, ...(x ? { x } : {}) }, ctDigest: await ctDigest(sealed), digest: await entryDigest(sealed) });
        try { await this.deps.baseStore?.remove(fid); } catch { /* The tombstone remains authoritative. */ }
        return { status: 'pushed', fid, ...(xDropped ? { xDropped } : {}) };
      }
      if (change.kind === 'upsert' || change.kind === 'rename') {
        const size = await this.deps.io.size?.(path).catch(() => null);
        if (typeof size === 'number' && size > this.deps.maxFileBytes) return { status: 'skipped-large', bytes: size, ...(fid ? { fid } : {}) };
      }
      // Taken before the read: a stamp that matches the bytes makes the next scan skip hashing this file.
      const stat = await this.deps.io.stat?.(path).catch(() => null) ?? null;
      const bytes = await this.deps.io.read(path);
      if (bytes.length > this.deps.maxFileBytes) return { status: 'skipped-large', bytes: bytes.length, ...(fid ? { fid } : {}) };
      const hash = await contentHash(keys, bytes);
      if (prior && prior.syncedHash === hash && prior.kid === kid && this.deps.recordStore.get(fid)?.record.p === path && change.kind === 'upsert') return { status: 'unchanged', fid };

      // Chunks the server already holds are not sent again (an edit changes one or two). Ids only: no chunk body comes back.
      const ids: string[] = [];
      let offset = 0;
      for (const length of await cutPoints(bytes)) { ids.push(`c:${await chunkId(keys, bytes.subarray(offset, offset + length))}`); offset += length; }
      const present = await this.deps.client.existingIds?.(ids) ?? new Set<string>();
      // Each chunk goes up as it is sealed, so only one sealed chunk is held at a time. The record is still written last.
      let uploaded = 0;
      let stopped: PushResult | undefined;
      const { ch } = await sealFileChunks(keys, bytes, { compress: false, onChunk: async chunk => {
        if (present.has(String(chunk.doc._id))) return true;
        stopped = await this.putChunk(chunk.doc);
        uploaded++;
        return !stopped;
      } });
      if (stopped) return stopped;
      const record: FileRecord = {
        g: prior ? prior.g + 1 : 1,
        p: path,
        k: /\.(md|txt|json|canvas|base)$/i.test(path) ? 'text' : 'binary',
        s: bytes.length,
        // File times, as the file system reports them; the push time only when the stat is unavailable.
        mt: fileTime(stat?.mtime, now),
        ctm: fileTime(stat?.ctime, now),
        h: hash,
        ch,
        d: false,
        dv: this.deps.deviceId,
        at: now,
        x: named,
      };
      // Overwrite protection also covers fids whose current copy is an exempt newer version: the _rev compare-and-set below refuses a stale write.
      const result = await this.putRecord(keys, fid, record, prior);
      const { sealed } = result;
      // The accepted record keeps x, so the next write from this device still carries it.
      const accepted = { fid, record: { g: record.g, p: path, d: false, x: named }, ctDigest: await ctDigest(sealed), digest: await entryDigest(sealed) };
      const nextState = { ...state, files: { ...state.files } };
      if (change.kind === 'rename' && prior) delete nextState.files[fid];
      nextState.files[fid] = { path, rev: result.rev, g: record.g, syncedHash: hash, kid, ...(stat && stat.size === bytes.length ? { mtime: stat.mtime, size: stat.size } : {}) };
      await this.deps.stateStore.save(nextState);
      this.deps.recordStore.set(accepted);
      if (this.deps.baseStore && record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(path)) {
        try {
          if (!await this.deps.baseStore.set(fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))) await this.deps.baseStore.remove(fid);
        } catch { try { await this.deps.baseStore.remove(fid); } catch { /* The sync state remains authoritative. */ } }
      }
      return { status: 'pushed', fid, records: uploaded + 1, ...(xDropped ? { xDropped } : {}) };
    } catch (error) {
      if (error instanceof CouchError) {
        if (error.kind === 'conflict') {
          const sent = prior && priorFid !== undefined ? await this.besideLarge(change, path, priorFid, prior).catch(() => undefined) : undefined;
          return sent ?? { status: 'conflict', reason: 'record-409' };
        }
        // Not an alarm: the server refuses writes under a key it is replacing. The change stays queued.
        if (error.kind === 'forbidden') return { status: 'transient', reason: 'write-forbidden', detail: describeFailure(error) };
        if (isTransient(error)) return { status: 'transient', reason: 'couch-transient', detail: describeFailure(error) };
      }
      return { status: 'refused', reason: 'error', detail: describeFailure(error) };
    }
  }
}
