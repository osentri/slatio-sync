// Files on disk that Obsidian has not listed (copied in Finder, for example). Only lists and asks Obsidian: never reads, writes, moves or deletes.
import { guardPath } from './vault-io.js';

const MAX_LISTS = 8;
const MAX_NUDGES = 500;
const SETTLE_MS = 3_000;

export interface UnlistedDeps {
  /** Every folder Obsidian knows, root included. */
  folders(): string[];
  /** NFC paths of every file and folder Obsidian knows. Read fresh each call. */
  known(): Set<string>;
  adapter: {
    list(folder: string): Promise<{ files: string[]; folders: string[] }>;
    exists(path: string): Promise<boolean>;
    /** Obsidian's private "the system reported this path"; absent on some versions. */
    onFileChange?: unknown;
  };
  wait(ms: number): Promise<void>;
}

const skipped = (path: string): boolean => {
  if (path.split('/').some(segment => segment.startsWith('.'))) return true;
  try { guardPath(path); return false; } catch { return true; }
};

export async function findUnlisted(deps: UnlistedDeps): Promise<string[]> {
  const { adapter } = deps;
  const known = deps.known();
  const found: string[] = [];
  const queue = [...deps.folders()];
  // No recursion: a folder Obsidian does not know may be a symlink back into the vault.
  await Promise.all(Array.from({ length: MAX_LISTS }, async () => {
    for (let folder = queue.pop(); folder !== undefined; folder = queue.pop()) {
      try {
        const entries = await adapter.list(folder);
        for (const path of [...entries.files, ...entries.folders]) if (!known.has(path.normalize('NFC')) && !skipped(path)) found.push(path);
      } catch { /* a folder that cannot be listed is skipped */ }
    }
  }));
  if (found.length === 0) return [];
  if (typeof adapter.onFileChange === 'function') {
    for (const path of found.slice(0, MAX_NUDGES)) {
      // Not awaited: a hung private call must not hang the check.
      try { void Promise.resolve((adapter.onFileChange as (path: string) => unknown).call(adapter, path)).catch(() => undefined); }
      catch { /* the entry is reported below if it stays unlisted */ }
    }
  }
  await deps.wait(SETTLE_MS);
  const now = deps.known();
  const left: string[] = [];
  for (const path of found) {
    if (now.has(path.normalize('NFC'))) continue;
    if (await adapter.exists(path).catch(() => false)) left.push(path);
  }
  return left.sort();
}
