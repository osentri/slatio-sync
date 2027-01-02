import { bytesEqual } from '../../packages/sync-format/src/encoding.js';
import { contentHash } from '../../packages/sync-format/src/records.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import type { PushChange } from './push.js';
import { BRAKE_MAX_SHARE, BRAKE_MIN_FILES } from './pull.js';
import type { SyncState } from './sync-state.js';
import { caseKey, guardPath, PathError, type VaultIO } from './vault-io.js';

/** More missing tracked files than this queues no deletes and no renames in one scan. */
export const SCAN_DELETE_CAP = 10;
/** A tracked file counts as missing only when two listings this far apart both lack it. */
export const LISTING_GAP_MS = 1500;
const HASH_BATCH = 4;
const LARGE_HASH_BYTES = 50 * 1024 * 1024;
const yieldToLoop = () => new Promise<void>(resolve => window.setTimeout(resolve, 0));
const defaultSleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

export interface ScanCounts {
  local: number; tracked: number; untracked: number; modified: number; missing: number; renamed: number;
  deletesQueued: number; skippedLarge: number; skippedRefused: number; heldPresent: number; heldRenameCandidates: number; caseOnly: number; fastPath: number;
  skippedTombstoned: number; unreadable: number; unstable: boolean; ms: number;
}
/** Held paths the user approved in the brake dialog: exactly the lists the dialog drew, each edited or added path with the content hash shown. */
export interface ScanApproval { deleted: ReadonlySet<string>; edited: ReadonlyMap<string, string>; added: ReadonlyMap<string, string> }
export interface ScanOutcome {
  status: 'ok' | 'skipped';
  reason?: string;
  changes: PushChange[];
  brake: boolean;
  /** False when the vault lists no files or the listing is unstable: the dialog then offers no Send button. */
  canSend: boolean;
  /** Counts-only sentences for the user; they never name a file. */
  notices: string[];
  counts: ScanCounts;
  /** Paths the brake held, for the panel only; empty when no brake applies. hashes: content hash of each held edited and added path. */
  held: { deleted: string[]; added: string[]; edited: string[]; moved: string[]; hashes: Map<string, string> };
  /** The key id the scan hashed with; a Restore from Slatio records it. */
  kid?: string;
  /** Stamps (mtime and size) of unchanged tracked files that were hashed; the runtime saves them for the next start. */
  stamps: Map<string, { mtime: number; size: number }>;
}

export function emptyScanCounts(): ScanCounts {
  return { local: 0, tracked: 0, untracked: 0, modified: 0, missing: 0, renamed: 0, deletesQueued: 0, skippedLarge: 0, skippedRefused: 0, heldPresent: 0, heldRenameCandidates: 0, caseOnly: 0, fastPath: 0, skippedTombstoned: 0, unreadable: 0, unstable: false, ms: 0 };
}

/** The iCloud placeholder that stands in for an evicted file: `notes/a.md` -> `notes/.a.md.icloud`. */
function icloudPlaceholder(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.icloud`;
}

/** Shared by the scan and the push-time delete guard: true only when neither the file nor its iCloud placeholder exists. */
export async function isReallyGone(io: Pick<VaultIO, 'exists'>, path: string): Promise<boolean> {
  return !await io.exists(path) && !await io.exists(icloudPlaceholder(path));
}

/**
 * Whether the file now listed as `variant` is the note tracked as `tracked`, spelled differently, and not a second note
 * beside it. On a case-insensitive disk both names reach one file, so the bytes are equal. Call only when `tracked` is not listed.
 */
export async function isRespelled(io: Pick<VaultIO, 'exists' | 'read'>, tracked: string, variant: string): Promise<boolean> {
  if (await io.exists(icloudPlaceholder(tracked))) return false;
  if (!await io.exists(tracked)) return true;
  return bytesEqual(await io.read(tracked), await io.read(variant));
}

/**
 * Compares the local vault with the sync state and returns the push changes it implies.
 * A tracked file is queued for delete only when two listings lack it, it is not on disk, it has no iCloud placeholder,
 * and the scan stays under SCAN_DELETE_CAP and the brake. Full hashing of tracked files costs O(vault size) per start.
 */
export async function scanLocalVault(input: {
  io: Pick<VaultIO, 'read' | 'size' | 'exists' | 'stat'>;
  list: () => Promise<string[]>;
  state: SyncState; keys: KeySet; kid: string; maxFileBytes: number;
  /** Lets a file synced under an older key count as unchanged when its bytes still match. */
  keysFor?: (kid: string) => KeySet;
  /** Lifts a brake only when every held path is in its matching set; never with an empty or unstable listing. */
  approved?: ScanApproval;
  /** caseKeys of paths whose latest record is a tombstone and that have no live record. */
  tombstoned?: ReadonlySet<string>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ changes: PushChange[]; brake: boolean; canSend: boolean; notices: string[]; counts: ScanCounts; stamps: Map<string, { mtime: number; size: number }>; held: ScanOutcome['held'] }> {
  const started = Date.now();
  const { io, keys, kid } = input;
  const counts = emptyScanCounts();
  const notices: string[] = [];
  const tracked = Object.entries(input.state.files);
  counts.tracked = tracked.length;

  const firstListing = await input.list();
  const firstKeys = new Set(firstListing.map(caseKey));
  // Tracked entries absent from the first listing: a move or a delete is among them even when the listing is unstable.
  const absent = tracked.filter(([, entry]) => !firstKeys.has(caseKey(entry.path)));
  let listing = firstListing;
  let stable = true;
  if (absent.length > 0) {
    await (input.sleep ?? defaultSleep)(LISTING_GAP_MS);
    listing = await input.list();
    // A listing whose size changed between the two reads is not trusted: no deletes and no renames this pass.
    stable = listing.length === firstListing.length;
  }
  counts.unstable = !stable;
  counts.local = listing.length;

  const considered: string[] = [];
  for (const path of listing) {
    try { considered.push(guardPath(path)); }
    catch (error) { if (!(error instanceof PathError)) throw error; counts.skippedRefused++; }
  }
  const localByKey = new Map(considered.map(path => [caseKey(path), path] as const));
  // An orphan is the old path of a rename whose trash failed: still on disk and still tracked, so it is never a new note.
  const trackedKeys = new Set(tracked.flatMap(([, entry]) => entry.orphan ? [caseKey(entry.path), caseKey(entry.orphan)] : [caseKey(entry.path)]));
  const trackedPaths = new Set(tracked.flatMap(([, entry]) => entry.orphan ? [entry.path, entry.orphan] : [entry.path]));

  // Absent from the listing is not enough: the file may be on disk but not indexed yet, or evicted to iCloud.
  const missing: Array<{ fid: string; entry: SyncState['files'][string] }> = [];
  if (stable) {
    for (const [fid, entry] of tracked) {
      if (localByKey.has(caseKey(entry.path)) || firstKeys.has(caseKey(entry.path))) continue;
      if (!await isReallyGone(io, entry.path)) { counts.heldPresent++; continue; }
      missing.push({ fid, entry });
    }
  }
  counts.missing = missing.length;

  // Empty local list with tracked files means an unmounted or empty folder, so it counts as a brake.
  const emptyLocal = considered.length === 0 && tracked.length > 0;
  const capped = missing.length > SCAN_DELETE_CAP;
  const canSend = !emptyLocal && stable;
  let brake = emptyLocal || capped || (missing.length > BRAKE_MIN_FILES && missing.length > BRAKE_MAX_SHARE * tracked.length);

  const large = new Set<string>();
  const sizes = new Map<string, number>();
  for (const path of considered) {
    const size = await io.size?.(path).catch(() => null);
    if (typeof size !== 'number') continue;
    sizes.set(path, size);
    if (size > input.maxFileBytes) large.add(path);
  }
  const hashes = new Map<string, string>();
  const lengths = new Map<string, number>();
  const unreadable = new Set<string>();
  const hashAll = async (paths: string[]) => {
    const hashOne = async (path: string) => {
      try {
        const bytes = await io.read(path);
        if (bytes.length > input.maxFileBytes) large.add(path);
        else { lengths.set(path, bytes.length); hashes.set(path, await contentHash(keys, bytes)); }
      } catch { unreadable.add(path); }
    };
    // Files over 50 MB are read one at a time so two large reads never overlap.
    const small = paths.filter(path => (sizes.get(path) ?? 0) <= LARGE_HASH_BYTES);
    for (let i = 0; i < small.length; i += HASH_BATCH) {
      await Promise.all(small.slice(i, i + HASH_BATCH).map(hashOne));
      await yieldToLoop();
    }
    for (const path of paths.filter(path => (sizes.get(path) ?? 0) > LARGE_HASH_BYTES)) await hashOne(path);
  };

  // The exact spelling wins: with two spellings on disk, the other one is a second note.
  const listed = new Map(considered.map(path => [path.normalize('NFC'), path] as const));
  const localOf = (path: string) => listed.get(path.normalize('NFC')) ?? localByKey.get(caseKey(path));
  // A note renamed only in letter case while the plugin was off. A folder that differs in case is not a rename:
  // sending one would flip the folder name back and forth between devices.
  const respelled = new Map<string, string>();
  const name = (path: string) => path.slice(path.lastIndexOf('/') + 1).normalize('NFC');
  const folder = (path: string) => path.slice(0, path.lastIndexOf('/') + 1).normalize('NFC');
  for (const [fid, entry] of tracked) {
    const local = localByKey.get(caseKey(entry.path));
    if (entry.orphan || local === undefined || listed.has(entry.path.normalize('NFC')) || large.has(local)) continue;
    // An unreadable file is left to the hashing below, which counts it; it must not fail the whole scan.
    if (folder(local) === folder(entry.path) && name(local) !== name(entry.path) && await isRespelled(io, entry.path, local).catch(() => false)) respelled.set(fid, local);
  }
  const presentItems = tracked.flatMap(([fid, entry]) => {
    const local = respelled.has(fid) ? undefined : localOf(entry.path);
    return local === undefined ? [] : [{ fid, entry, local }];
  });
  // Fast path: a tracked file whose mtime and size equal the values recorded at its last sync or scan is not read.
  // shortcut: a same-size edit that keeps the mtime is missed; upgrade to a content check only if that shows up.
  const stats = new Map<string, { mtime: number; size: number }>();
  const fastPath = new Set<string>();
  for (const { entry, local } of presentItems) {
    const stat = await io.stat?.(local).catch(() => null) ?? null;
    if (stat) stats.set(local, stat);
    // Guards before the fast path: a stamped file with no stat or with an iCloud placeholder is unreadable, never skipped silently.
    if (entry.mtime !== undefined && entry.size !== undefined && (!stat || await io.exists(icloudPlaceholder(local)))) { unreadable.add(local); continue; }
    if (stat && entry.kid === kid && entry.mtime === stat.mtime && entry.size === stat.size) fastPath.add(local);
  }
  counts.fastPath = fastPath.size;
  await hashAll(presentItems.map(item => item.local).filter(local => !large.has(local) && !fastPath.has(local) && !unreadable.has(local)));
  const modified: PushChange[] = [];
  // Content hash of each held path, so an approval only lifts the exact content the dialog showed.
  const heldHash = new Map<string, string>();
  const stamps = new Map<string, { mtime: number; size: number }>();
  for (const { fid, entry, local } of presentItems) {
    if (large.has(local) || unreadable.has(local) || fastPath.has(local)) continue;
    const hash = hashes.get(local);
    if (hash === undefined) continue;
    // After a key change the pull brings the rewritten record; an untouched file is not a change.
    if (entry.kid !== kid && input.keysFor) {
      try { if (await contentHash(input.keysFor(entry.kid), await io.read(local)) === entry.syncedHash) continue; }
      catch { /* unreadable or unkeyed: treated as changed */ }
    }
    if (entry.kid !== kid || hash !== entry.syncedHash) { modified.push({ kind: 'upsert', path: entry.path }); heldHash.set(entry.path, hash); continue; }
    const stat = stats.get(local);
    // Stamp only when the stat matches the bytes that were hashed; a file edited in between is stamped on its next sync.
    if (stat && stat.size === lengths.get(local)) stamps.set(fid, { mtime: stat.mtime, size: stat.size });
  }
  counts.modified = modified.length;
  let modifiedBrake = modified.length > BRAKE_MIN_FILES && modified.length > BRAKE_MAX_SHARE * tracked.length;

  const untracked: string[] = [];
  const respelledTargets = new Set(respelled.values());
  for (const path of considered) {
    if (large.has(path) || respelledTargets.has(path)) continue;
    // Beside a listed tracked spelling it is a second note: it is queued and the push renames it. Alone (a folder that
    // differs in case) it is that tracked note and is only counted.
    if (trackedKeys.has(caseKey(path))) {
      if (trackedPaths.has(path) || trackedPaths.has(path.normalize('NFC'))) continue;
      const beside = [...trackedPaths].some(other => caseKey(other) === caseKey(path) && listed.has(other.normalize('NFC')));
      if (!beside) { counts.caseOnly++; continue; }
    }
    if (input.tombstoned?.has(caseKey(path))) { counts.skippedTombstoned++; continue; }
    untracked.push(path);
  }
  counts.untracked = untracked.length;
  // Untracked files are hashed whenever a tracked entry is absent, so a moved note can be recognised even when no rename is queued.
  // A mass edit holds the untracked files too, so their hashes are needed for the approval.
  if ((absent.length > 0 || modifiedBrake) && untracked.length > 0) await hashAll(untracked);
  for (const path of untracked) { const hash = hashes.get(path); if (hash !== undefined) heldHash.set(path, hash); }
  // Untracked copies whose content matches an absent record: moves, held unless the delete brake lifts.
  const absentHashes = new Set(absent.map(([, entry]) => entry.syncedHash));
  const moveCandidates = untracked.filter(path => { const hash = hashes.get(path); return hash !== undefined && absentHashes.has(hash); });
  const missingPaths = missing.map(({ entry }) => entry.path);
  const editedPaths = modified.flatMap(change => change.kind === 'rename' ? [] : [change.path]);
  // A brake lifts only when every path it holds is in the matching approved set; the caller decides what to approve.
  // A held path with no hash, or with a hash other than the approved one, is never approved.
  const sameHash = (approved: ReadonlyMap<string, string>, path: string) => heldHash.get(path) !== undefined && approved.get(path) === heldHash.get(path);
  const approvedFor = (held: { deleted: string[]; edited: string[]; added: string[] }) => input.approved !== undefined && canSend
    && held.deleted.every(path => input.approved!.deleted.has(path))
    && held.edited.every(path => sameHash(input.approved!.edited, path))
    && held.added.every(path => sameHash(input.approved!.added, path));
  const lifted = modifiedBrake
    ? approvedFor({ deleted: missingPaths, edited: editedPaths, added: untracked })
    : brake && approvedFor({ deleted: missingPaths, edited: [], added: moveCandidates });
  if (lifted) { brake = false; modifiedBrake = false; }
  const mayRemove = stable && !brake;
  if (modifiedBrake) notices.push(`${modified.length} notes differ from the last sync. Nothing was uploaded. Review it in the Slatio panel.`);

  if (counts.caseOnly > 0) notices.push(`${counts.caseOnly} files differ only in letter case from a synced file and were not uploaded.`);
  if (counts.skippedTombstoned > 0) notices.push(`${counts.skippedTombstoned} local files match notes deleted on another device. They were not uploaded.`);

  const renames: PushChange[] = [...respelled].map(([fid, to]) => ({ kind: 'rename', from: input.state.files[fid]!.path, to }));
  const paired = new Set<string>();
  const renamedFids = new Set<string>();
  if (mayRemove && missing.length > 0 && untracked.length > 0) {
    // A rename needs exactly one missing record and exactly one untracked file with the same content hash.
    const sourcesByHash = new Map<string, number>();
    for (const { entry } of missing) sourcesByHash.set(entry.syncedHash, (sourcesByHash.get(entry.syncedHash) ?? 0) + 1);
    const targetsByHash = new Map<string, string[]>();
    for (const path of untracked) {
      const hash = hashes.get(path);
      if (hash !== undefined) targetsByHash.set(hash, [...(targetsByHash.get(hash) ?? []), path]);
    }
    for (const { fid, entry } of missing) {
      const targets = targetsByHash.get(entry.syncedHash);
      // A rename keeps the old record's key. After a key rotation, keep delete + create so the new record is written under the active key.
      if (entry.kid !== kid || entry.syncedHash === '' || sourcesByHash.get(entry.syncedHash) !== 1 || targets?.length !== 1) continue;
      renames.push({ kind: 'rename', from: entry.path, to: targets[0]! });
      paired.add(targets[0]!);
      renamedFids.add(fid);
    }
  }
  counts.renamed = renamedFids.size;

  const deletes: PushChange[] = [];
  if (mayRemove) {
    for (const { fid, entry } of missing) {
      if (!renamedFids.has(fid)) deletes.push({ kind: 'delete', path: entry.path });
    }
  }
  counts.deletesQueued = deletes.length;

  // With deletes and renames suppressed, an untracked copy of an absent note is probably a move: hold it instead of uploading a duplicate.
  const heldRename = new Set(mayRemove ? [] : moveCandidates);
  counts.heldRenameCandidates = heldRename.size;
  if ((brake && missing.length > 0) || heldRename.size > 0) {
    const gone = stable ? missing.length : absent.length;
    notices.push(`${gone} synced ${gone === 1 ? 'file is' : 'files are'} missing from this vault. Nothing was deleted and ${heldRename.size} moved ${heldRename.size === 1 ? 'file was' : 'files were'} held. Check the vault folder, then review it in the Slatio panel.`);
  }

  const changes: PushChange[] = [];
  // A mass modification queues nothing at all; only a manual rescan (confirm) gets past it.
  if (!modifiedBrake) {
    changes.push(...renames, ...deletes, ...modified);
    for (const path of untracked) if (!paired.has(path) && !heldRename.has(path)) changes.push({ kind: 'upsert', path });
  }
  // What the brake kept back, for the panel. Nothing here changes what is queued.
  // A moved copy is an untracked file whose hash matches exactly one untracked file: two copies of one hash are not a move.
  const moved = moveCandidates.filter(path => moveCandidates.filter(other => hashes.get(other) === hashes.get(path)).length === 1);
  const held: ScanOutcome['held'] = modifiedBrake
    ? { deleted: missingPaths, added: untracked, edited: editedPaths, moved, hashes: heldHash }
    : brake ? { deleted: missingPaths, added: [...heldRename], edited: [], moved, hashes: heldHash } : { deleted: [], added: [], edited: [], moved: [], hashes: new Map() };
  counts.skippedLarge = large.size;
  counts.unreadable = unreadable.size;
  counts.ms = Date.now() - started;
  return { changes, brake: brake || modifiedBrake, canSend, notices, counts, stamps, held };
}
