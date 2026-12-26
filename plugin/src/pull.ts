import type { VerifiedParts } from '../../packages/sync-format/src/checkpoint.js';
import { type KeySet } from '../../packages/sync-format/src/keys.js';
import { contentHash, type FileRecord } from '../../packages/sync-format/src/records.js';
import { acceptRecord } from './records-state.js';
import { CouchError, isTransient } from './couch.js';
import type { BaseStore } from './base-store.js';
import type { SyncState, SyncStateStore } from './sync-state.js';
import { accessReason, describeFailure, unexpectedReason } from './trust.js';
import type { HeaderBody } from '../../packages/sync-format/src/signed.js';
import { caseKey, guardPath, PathError } from './vault-io.js';
import type { BrakeItem, PullCandidate, PullContext, PullResult, RemoteDoc } from './pull-context.js';
import { compareFids, conflictCopyPath, planCollisions } from './pull-collisions.js';
import { applyCandidates } from './pull-apply.js';
import { isReallyGone } from './startup-scan.js';
export { compareFids, conflictCopyPath } from './pull-collisions.js';
export type { PullResult } from './pull-context.js';

// Safety brake: more than BRAKE_MIN_FILES destructive changes and more than BRAKE_MAX_SHARE of the vault stops the pass. Shared with the startup scan.
export const BRAKE_MIN_FILES = 20;
export const BRAKE_MAX_SHARE = 0.25;
// An own write still missing from the signed checkpoint after this long is reported.
const UNLISTED_AFTER_MS = 15 * 60_000;

export class PullEngine {
  constructor(private readonly deps: PullContext['deps']) {}

  /** approved lets a braked pass through only when every destructive key it counts is in the set (the dialog's Apply changes). */
  async pull(options: { approved?: ReadonlySet<string> } = {}): Promise<PullResult> {
    const approved = options.approved;
    const empty = (): PullResult => ({ status: 'ok', written: 0, skippedLarge: 0, trashed: 0, pendingDeletes: [], localChanged: [], moved: [], merged: [], restored: [], conflicts: [], retry: [], heldReasons: {}, damaged: [], collisions: [], collisionsResolved: 0 });
    const result = empty();
    const baseStore = this.deps.baseStore ?? (this.deps.stateStore as SyncStateStore & { baseStore?: BaseStore }).baseStore;
    const storeBase = async (fid: string, text: string) => {
      try { if (!await baseStore?.set(fid, text)) await baseStore?.remove(fid); }
      catch { await baseStore?.remove(fid); }
    };
    const removeBase = async (fid: string) => { await baseStore?.remove(fid); };
    const hold = (fid: string, path: string, reason: string) => { result.localChanged.push(path); result.retry.push(fid); result.heldReasons![fid] = reason; };
    let state: SyncState;
    let seq: string | number;
    try {
      state = await this.deps.stateStore.load();
      seq = state.seq;
    } catch (error) {
      if (error instanceof CouchError && isTransient(error)) return { ...result, status: 'transient' };
      this.deps.trust.reportAlarm(error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden') ? accessReason(error) : unexpectedReason(error), describeFailure(error));
      return { ...result, status: 'alarm' };
    }

    const accepted = new Map<string, { doc: RemoteDoc; fid: string; record: FileRecord }>();
    const diag = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1';
    const trails = new Map<string, string[]>();
    const trail = (fid: string, step: string) => { if (diag) (trails.get(fid) ?? (trails.set(fid, []), trails.get(fid)!)).push(step); };
    const skippedLargeFids = new Set<string>();
    const collectAndAccept = async (verified: VerifiedParts | { legacy: true }, trustedHeader: HeaderBody) => {
      // May run twice for one check (recheck, transient retry): each run replaces what the last one collected.
      accepted.clear(); trails.clear();
      result.changes = 0; result.damaged = []; result.retry = []; result.heldReasons = {};
      const collected: RemoteDoc[] = [];
      let feedSeq = state.seq;
      for (;;) {
        const page = await this.deps.client.changes({ since: feedSeq, timeoutMs: 0, limit: 500 });
        result.changes = (result.changes ?? 0) + page.results.length;
        for (const row of page.results) {
          if (row && typeof row === 'object' && 'doc' in row) {
            const doc = (row as { doc?: unknown }).doc;
            if (doc && typeof doc === 'object' && typeof (doc as { _id?: unknown })._id === 'string' && (doc as { _id: string })._id.startsWith('f:')) {
              collected.push(doc as RemoteDoc);
            }
          }
        }
        feedSeq = page.last_seq;
        if (page.results.length < 500) break;
      }
      for (const doc of collected) {
        const decision = await acceptRecord(doc, {
          header: trustedHeader,
          keysFor: this.deps.keysFor,
          store: this.deps.recordStore,
          verified,
        });
        if (decision.status === 'alarm') {
          this.deps.trust.reportAlarm(decision.reason);
          return;
        }
        if (decision.status === 'skipped' && (decision.reason === 'damaged' || decision.reason === 'implausible')) result.damaged.push(String(doc._id).slice(2));
        if (decision.status === 'accepted' && (decision.isNew || state.files[decision.fid]?.g !== decision.record.g || state.files[decision.fid]?.rev !== doc._rev)) {
          // Keep the verified hash and sealing kid available in memory for push's
          // rename-pending check. RecordStore persistence intentionally remains metadata-only.
          this.deps.recordStore.set({ ...this.deps.recordStore.get(decision.fid)!,
            record: { ...decision.record }, kid: String(doc.kid) } as Parameters<typeof this.deps.recordStore.set>[0]);
          trail(decision.fid, `accepted g=${decision.record.g} rev=${doc._rev ?? ''}`);
          accepted.set(decision.fid, { doc, fid: decision.fid, record: decision.record });
        } else if (decision.status === 'skipped' && decision.reason === 'retiring-uncovered') { const fid = String(doc._id).slice(2); result.retry.push(fid); result.heldReasons![fid] = 'retiring-uncovered'; }
      }
      seq = feedSeq;
    };
    const trust = await this.deps.trust.run({ onVerified: collectAndAccept, rerunSafe: true });
    if (trust.status !== 'ok') return { ...result, status: trust.status };
    if (trust.verified.legacy) {
      try { await collectAndAccept(trust.verified, trust.header); }
      catch (error) {
        if (error instanceof CouchError && isTransient(error)) return { ...result, status: 'transient' };
        this.deps.trust.reportAlarm(error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden') ? accessReason(error) : unexpectedReason(error), describeFailure(error));
        return { ...result, status: 'alarm' };
      }
    }
    if (this.deps.trust.alarmed) return { ...result, status: 'alarm' };
    if (!trust.verified.legacy) this.deps.recordStore.raiseImplausibleFloors(trust.verified.listed);

    const { ownWrites, now } = this.deps;
    if (ownWrites && now && !trust.verified.legacy) {
      for (const [fid, write] of ownWrites) {
        if ((trust.verified.listed.get(fid)?.g ?? 0) >= write.g) ownWrites.delete(fid);
        else if (now() - write.at > UNLISTED_AFTER_MS) (result.unlistedOwnWrites ??= []).push(fid);
      }
    }

    // Whether the file still holds the synced bytes. Open editors are saved first, so typing still in memory counts as an edit.
    // Undefined when it cannot be told (unreadable, missing or retired key): that never authorizes a delete.
    const compare = async (path: string, entry: SyncState['files'][string]): Promise<boolean | undefined> => {
      try {
        await this.deps.io.saveViews?.(path);
        return await contentHash(this.deps.keysFor(entry.kid), await this.deps.io.read(path)) === entry.syncedHash;
      } catch { return undefined; }
    };

    // Retry trashing old rename paths only while they still match the synced bytes.
    for (const [fid, entry] of Object.entries(state.files)) {
      if (!entry.orphan) continue;
      const path = guardPath(entry.orphan);
      if (!await this.deps.io.exists(path)) {
        const { orphan: _orphan, ...rest } = entry;
        state.files[fid] = rest;
        continue;
      }
      const unchanged = async () => await compare(path, entry) === true;
      const keep = () => {
        const { orphan: _orphan, ...rest } = entry;
        state.files[fid] = rest;
        result.localChanged.push(path);
      };
      if (!await unchanged()) { keep(); continue; }
      try {
        this.deps.trust.assertMayChange();
        // Again right before the trash: typing may have arrived during the compare.
        if (!await unchanged()) { keep(); continue; }
        await this.deps.io.trash(path);
        result.trashed++;
        const { orphan: _orphan, ...rest } = entry;
        state.files[fid] = rest;
      } catch {
        if (!result.retry.includes(fid)) result.retry.push(fid);
        result.heldReasons![fid] = 'rename-orphan';
      }
    }

    // Purge guard (FORMAT.md section 10): a purged delete record sends no change, so every note the signed
    // checkpoint does not list is asked for by id. Only not_found counts. Nothing changes before the brake.
    const forget = new Set<string>(); // purged: drop the sync entry, if any, and the record
    const purgeTrash = new Map<string, SyncState['files'][string]>(); // purged and unchanged here: trash the file too
    const restoredPurged: string[] = [];
    if (!trust.verified.legacy && trust.header.gc.tombstonesBefore > 0) {
      const listed = trust.verified.listed;
      const suspects = [...new Set([...Object.keys(state.files), ...this.deps.recordStore.all().filter(({ record }) => !record.d).map(({ fid }) => fid)])].filter(fid => !listed.has(fid));
      let purged: string[] = [];
      try { if (suspects.length) purged = [...await this.deps.client.missingIds(suspects.map(fid => `f:${fid}`))].map(id => id.slice(2)); }
      catch { /* Without a sure answer nothing is purged; the next pull asks again. */ }
      const gone = new Set(purged);
      const heldNames = new Set(Object.entries(state.files).filter(([fid]) => !gone.has(fid)).map(([, file]) => caseKey(file.path)));
      for (const fid of purged) {
        accepted.delete(fid);
        const entry = state.files[fid];
        if (!entry) { forget.add(fid); continue; }
        // A file another live note is tracked at belongs to that note.
        if (heldNames.has(caseKey(entry.path))) { forget.add(fid); continue; }
        try {
          if (await this.deps.io.exists(entry.path)) {
            const same = await compare(entry.path, entry);
            if (same === true) purgeTrash.set(fid, entry);
            else if (same === false) { forget.add(fid); restoredPurged.push(entry.path); }
          } else if (await isReallyGone(this.deps.io, entry.path)) forget.add(fid);
        } catch { /* Unsure: the entry and record stay. */ }
      }
    }
    // The pull is planned without the purged entries. The alarm saves below put them back: nothing was dropped yet.
    const dropped: SyncState['files'] = {};
    for (const fid of [...forget, ...purgeTrash.keys()]) if (state.files[fid]) dropped[fid] = state.files[fid]!;
    state = { ...state, files: Object.fromEntries(Object.entries(state.files).filter(([fid]) => !dropped[fid])) };

    // Deliberate skips do not enter state; this record is reconsidered only after it changes.
    const sizeAllowed = (record: FileRecord, fid: string) => { if (!record.d && record.s > this.deps.maxFileBytes) { result.skippedLarge++; skippedLargeFids.add(fid); trail(fid, 'skipped-large'); return false; } return true; };
    const candidates: PullCandidate[] = [];
    const nextFiles = { ...state.files };
    try { for (const item of accepted.values()) {
      const { record, fid } = item;
      // One file the device cannot read holds that record only; the rest of the pull goes on.
      try {
        if (!sizeAllowed(record, fid)) continue;
        let path: string;
        try { path = guardPath(record.p); }
        catch (error) {
          if (error instanceof PathError) { result.damaged.push(fid); trail(fid, 'damaged-invalid-path'); continue; }
          throw error;
        }
        const base = state.files[fid];
        if (base) {
          let oldPath: string;
          try { oldPath = guardPath(base.path); }
          catch (error) {
            if (error instanceof PathError) { result.damaged.push(fid); trail(fid, 'damaged-invalid-base-path'); continue; }
            throw error;
          }
          if (!await this.deps.io.exists(oldPath)) {
            if (record.d) { delete nextFiles[fid]; await removeBase(fid); continue; }
            // The file moved here and is not tracked at its new name: a local rename not sent yet (the remote only edited the note),
            // or the remote record already names that path (this device's rename whose answer was lost, or the same rename made
            // remotely). The remote change merges there instead of restoring the old name, so one note keeps the merged text.
            // For a pending rename the entry keeps the old name until the rename is sent.
            const movedTo = !baseStore ? undefined : record.p === base.path ? this.deps.renamedTo?.(oldPath) : path;
            if (movedTo && caseKey(movedTo) !== caseKey(oldPath) && await this.deps.io.exists(movedTo) && !Object.values(state.files).some(file => caseKey(file.path) === caseKey(movedTo))) {
              let baseKeys: KeySet;
              try { baseKeys = this.deps.keysFor(base.kid); } catch { hold(fid, path, 'key-unavailable'); continue; }
              trail(fid, 'planned-merge-at-pending-rename');
              candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path: guardPath(movedTo), baseKeys, action: 'merge', destructive: true });
              continue;
            }
            trail(fid, 'planned-restore-missing-local-file');
            candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path, baseKeys: this.deps.keysFor(base.kid), action: 'restore', destructive: false });
            continue;
          }
          const oldBytes = await this.deps.io.read(oldPath);
          let baseHash: string;
          let baseKeys: KeySet;
          try { baseKeys = this.deps.keysFor(base.kid); baseHash = await contentHash(baseKeys, oldBytes); }
          catch { hold(fid, path, 'key-unavailable'); continue; }
          if (baseHash !== base.syncedHash) {
            // A write was in progress and the file holds neither side of it: it may be cut short, so a merge would drop lines.
            const torn = base.applying !== undefined && baseHash !== base.applying ? { noMerge: true } : {};
            // A remote rename of a file edited here: the file moves to the new name and merges there. Both sides are kept, so the brake does not count it.
            if (!record.d && record.g > base.g && baseStore && caseKey(oldPath) !== caseKey(path) && !await this.deps.io.exists(path)) {
              trail(fid, 'planned-move-merge'); candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path, renameFrom: oldPath, baseKeys, action: 'merge', destructive: false, ...torn });
              continue;
            }
            const collidesWithAccepted = this.deps.recordStore.all().some(other => other.fid !== fid && !forget.has(other.fid) && !purgeTrash.has(other.fid) && !other.record.d && caseKey(other.record.p) === caseKey(path));
          if (!record.d && collidesWithAccepted) {
              // Reconcile an advanced remote revision at the loser's current path before
              // considering a rename. The merged local result may still need pushing.
              trail(fid, 'planned-collision-merge-or-write'); candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path: oldPath, baseKeys,
                action: record.g > base.g && oldPath === path && baseStore ? 'merge' : 'write', destructive: true, ...torn });
              continue;
            }
            if (record.d) {
              nextFiles[fid] = { path: record.p, rev: item.doc._rev ?? '', g: record.g, kid: String(item.doc.kid), syncedHash: '' };
              result.restored!.push(oldPath);
              continue;
            }
            // A remote rename that only changes letter case merges too: the file is respelled first, then merged in place.
            if (!record.d && record.g > base.g && caseKey(oldPath) === caseKey(path) && baseStore) {
              candidates.push({ ...item, path, ...(oldPath !== path ? { renameFrom: oldPath } : {}), baseKeys, action: 'merge', destructive: true, ...torn });
            } else { trail(fid, 'held-base-mismatch'); hold(fid, oldPath, 'base-mismatch'); }
            continue;
          }
          // A rename onto a name an untracked local note holds: the apply moves that note to a conflict copy name first.
          trail(fid, 'planned-tracked-write'); candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path, ...(oldPath !== path ? { renameFrom: oldPath } : {}), baseKeys, // Same path and content (a re-read after lost records) changes nothing, so the brake does not count it.
            action: record.d ? 'trash' : 'write', destructive: record.d || oldPath !== path || record.h !== base.syncedHash });
        } else if (!record.d) {
          trail(fid, 'planned-new-write'); candidates.push({ ...item, ...(trails.has(fid) ? { trail: trails.get(fid)! } : {}), path, action: 'write', destructive: false });
        } else trail(fid, 'tombstone-without-base');
      } catch (error) {
        if (error instanceof CouchError || error instanceof PathError) throw error;
        trail(fid, 'held-local-io-failed'); hold(fid, record.p, 'local-io-failed');
      }
    } } catch (error) {
      this.deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error));
      try { await this.deps.stateStore.save({ ...state, files: { ...nextFiles, ...dropped } }); } catch { /* old sequence remains authoritative */ }
      return { ...result, status: 'alarm' };
    }

    const ctx: PullContext = {
      deps: this.deps, result, state, seq, candidates, acceptedLive: [...accepted.values()].filter(item => !item.record.d).map(item => ({ fid: item.fid, rev: item.doc._rev ?? '', ...(trails.has(item.fid) ? { trail: trails.get(item.fid)! } : {}) })), skippedLargeFids, preservedLocalDeletes: new Set(), nextFiles, hold, storeBase, removeBase, baseStore,
      occupied: new Set<string>(),
      helpers: { conflictCopyPath, compareFids, caseKey },
    };
    const { safeCandidates, resolvedLosers, deferredPaths } = await planCollisions(ctx);

    const destructiveItems = safeCandidates.filter(item => item.destructive && !result.retry.includes(item.fid) && !result.heldReasons?.[item.fid]);
    try {
      const destructive = destructiveItems.length + purgeTrash.size;
      if (destructive > BRAKE_MIN_FILES && destructive > BRAKE_MAX_SHARE * await this.deps.io.fileCount()) {
        const brakeItems: BrakeItem[] = [
          ...destructiveItems.map((item): BrakeItem => ({ key: `${item.fid}:${item.doc._rev ?? ''}`, path: item.path, action: item.action === 'trash' ? 'delete' : 'change' })),
          ...[...purgeTrash].map(([fid, entry]): BrakeItem => ({ key: `${fid}:${entry.rev}`, path: entry.path, action: 'delete' })),
        ];
        // Nothing is applied, not even unrelated new notes, unless every counted key was approved.
        if (!approved || brakeItems.some(item => !approved.has(item.key))) return { ...result, status: 'brake', brakeItems };
      }
    } catch (error) {
      this.deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error));
      try { await this.deps.stateStore.save({ ...state, files: { ...nextFiles, ...dropped } }); } catch { /* old sequence remains authoritative */ }
      return { ...result, status: 'alarm' };
    }

    if (forget.size || purgeTrash.size) {
      try {
        for (const [fid, entry] of purgeTrash) {
          this.deps.trust.assertMayChange();
          let failed = false;
          try {
            // Again right before the trash: typing may have arrived since the first compare.
            const same = await compare(entry.path, entry);
            if (same === true) { await this.deps.io.trash(entry.path); result.trashed++; }
            else if (same === false) restoredPurged.push(entry.path);
            else failed = true;
          } catch { failed = true; }
          if (!failed) { forget.add(fid); continue; }
          state.files[fid] = nextFiles[fid] = entry;
          result.retry.push(fid);
          result.heldReasons![fid] = 'purge-trash';
        }
        this.deps.trust.assertMayChange();
        // State before records: a record without an entry is cleared by the next pull.
        await this.deps.stateStore.save(state);
        result.restored!.push(...restoredPurged);
        for (const fid of forget) { this.deps.recordStore.delete(fid); await removeBase(fid); }
        await this.deps.saveRecords?.();
      } catch (error) {
        this.deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error));
        return { ...result, status: 'alarm' };
      }
    }

    return applyCandidates(ctx, safeCandidates, resolvedLosers, deferredPaths);
  }
}
