import { MAX_PATH_BYTES } from '../../packages/sync-format/src/records.js';

export interface VaultIO {
  fileCount(): Promise<number>;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  size?(path: string): Promise<number | null>;
  /** Times and size as the file system reports them (ms since epoch); null when the file is missing. */
  stat?(path: string): Promise<{ mtime: number; ctime: number; size: number } | null>;
  write(path: string, bytes: Uint8Array, mtimeMs: number): Promise<void>;
  /** Overwrite path with bytes only if its current content equals expected. False when it changed; nothing is written then. */
  replace?(path: string, expected: Uint8Array, bytes: Uint8Array, mtimeMs: number): Promise<boolean>;
  /** Writes what open editors still hold for path, so a following read sees recent typing. */
  saveViews?(path: string): Promise<void>;
  rename?(from: string, to: string): Promise<void>;
  /** Renames without rewriting links to the file; throws when the target exists. */
  renameAside?(from: string, to: string): Promise<void>;
  /** A delete or rename that came from sync: moves the file to the vault's .trash folder; a missing file is ignored. */
  trash(path: string): Promise<void>;
  /** Moves the file to the vault's own .trash folder, whatever Obsidian's deletion setting says. Throws when the file is missing. */
  trashLocal(path: string): Promise<void>;
  /** Every file in the vault, recursively; the startup scan needs it. */
  listFiles?(): Promise<string[]>;
}

export class PathError extends Error {
  constructor(public readonly reason: string) {
    super(`unsafe vault path: ${reason}`);
    this.name = 'PathError';
  }
}

/** Validate a vault-relative path without changing its spelling. */
export function guardPath(p: string): string {
  if (!p) throw new PathError('empty');
  if (p.startsWith('/')) throw new PathError('absolute');
  if (p.includes('\\')) throw new PathError('backslash');
  if (/[\p{Cc}]/u.test(p)) throw new PathError('control-character');
  if (p.endsWith('/')) throw new PathError('trailing-separator');
  if (/^[A-Za-z]:/.test(p)) throw new PathError('drive-prefix');
  if (new TextEncoder().encode(p).length > MAX_PATH_BYTES) throw new PathError('too-long');
  const segments = p.split('/');
  if (segments.some(segment => segment === '')) throw new PathError('empty-segment');
  if (segments.some(segment => segment === '.' || segment === '..')) throw new PathError('dot-segment');
  const firstSegment = segments[0]!.normalize('NFC').toLowerCase();
  if (firstSegment === '.trash') throw new PathError('trash-folder');
  // The config folder name is configurable but always starts with a dot, and Obsidian never lists dot folders.
  // Only a top-level iCloud placeholder (`.note.md.icloud`) may pass, so isReallyGone can check it.
  const icloudPlaceholder = segments.length === 1 && /^\..+\.icloud$/.test(firstSegment);
  if (firstSegment.startsWith('.') && !icloudPlaceholder) throw new PathError('config-folder');
  return p;
}

export function caseKey(p: string): string {
  return p.normalize('NFC').toLowerCase();
}

export function findCaseCollisions(paths: string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const path of paths) groups.set(caseKey(path), [...(groups.get(caseKey(path)) ?? []), path]);
  return [...groups.values()].filter(group => group.length > 1);
}
