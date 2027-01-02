import { KID_RE } from '../../packages/sync-format/src/keys.js';
import { guardPath, PathError } from './vault-io.js';

export interface SyncState {
  seq: string | number;
  /** mtime and size of the file when its content was last synced or hashed by the scan; the startup scan skips hashing when both match. */
  files: Record<string, { path: string; rev: string; g: number; kid: string; syncedHash: string; orphan?: string; mtime?: number; size?: number; applying?: string }>;
  /** Records a pull could not apply yet. seq has moved past them, so each pull asks for them by id. */
  held?: string[];
  /** Records whose entry a Restore from Slatio dropped: synced before, so a local file still at the name competes by date. */
  restoring?: string[];
}

export const DEFAULT_SYNC_STATE: SyncState = { seq: 0, files: {} };

export function sanitizeSyncState(value: unknown): SyncState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { seq: 0, files: {} };
  const input = value as Record<string, unknown>;
  const seq = input.seq;
  if (typeof seq !== 'string' && !(typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)) return { seq: 0, files: {} };
  if (typeof seq === 'string' && seq.length === 0) return { seq: 0, files: {} };
  if (typeof input.files !== 'object' || input.files === null || Array.isArray(input.files)) return { seq, files: {} };
  const files: SyncState['files'] = {};
  let dropped = false;
  for (const [fid, entry] of Object.entries(input.files)) {
    if (!/^[a-z2-7]{26}$/.test(fid) || typeof entry !== 'object' || entry === null || Array.isArray(entry)) { dropped = true; continue; }
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.path !== 'string' || typeof candidate.rev !== 'string' || candidate.rev.length === 0 ||
        typeof candidate.g !== 'number' || !Number.isSafeInteger(candidate.g) || candidate.g < 0 ||
        typeof candidate.kid !== 'string' || !KID_RE.test(candidate.kid) ||
        typeof candidate.syncedHash !== 'string' || !(candidate.syncedHash === '' || /^[A-Za-z0-9_-]{43}$/.test(candidate.syncedHash))) { dropped = true; continue; }
    try {
      guardPath(candidate.path);
    } catch (error) {
      if (error instanceof PathError) { dropped = true; continue; }
      throw error;
    }
    const clean: SyncState['files'][string] = { path: candidate.path, rev: candidate.rev, g: candidate.g, kid: candidate.kid, syncedHash: candidate.syncedHash };
    if (Number.isFinite(candidate.mtime) && Number.isFinite(candidate.size) && (candidate.size as number) >= 0) {
      clean.mtime = candidate.mtime as number;
      clean.size = candidate.size as number;
    }
    if (typeof candidate.applying === 'string' && /^[A-Za-z0-9_-]{43}$/.test(candidate.applying)) clean.applying = candidate.applying;
    if (typeof candidate.orphan === 'string') {
      try { clean.orphan = guardPath(candidate.orphan); } catch (error) { if (!(error instanceof PathError)) throw error; }
    }
    files[fid] = clean;
  }
  if (dropped) return { seq: 0, files };
  const fids = (list: unknown) => Array.isArray(list) ? list.filter((fid): fid is string => typeof fid === 'string' && /^[a-z2-7]{26}$/.test(fid)) : [];
  const held = fids(input.held);
  const restoring = fids(input.restoring);
  return { seq, files, ...(held.length ? { held } : {}), ...(restoring.length ? { restoring } : {}) };
}

/** An entry without its mtime and size stamp (and without a write-in-progress marker): the next startup scan hashes the file instead of trusting the stamp. */
export function withoutStamp(entry: SyncState['files'][string]): SyncState['files'][string] {
  const { mtime: _mtime, size: _size, applying: _applying, ...rest } = entry;
  return rest;
}

export interface SyncStateStore {
  load(): Promise<SyncState>;
  save(s: SyncState): Promise<void>;
}

