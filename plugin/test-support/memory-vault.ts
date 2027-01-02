import type { VaultIO } from '../src/vault-io.js';

type VaultFile = { bytes: Uint8Array; mtimeMs: number };

const LARGE_BYTES = 50 * 1024 * 1024;

/**
 * In-memory vault adapter for acceptance tests. Trashed files remain inspectable.
 * The listing can diverge from existence: a hiddenFromIndex path is absent from list() but exists() is true (index lag).
 */
export class MemoryVault implements VaultIO {
  private readonly files = new Map<string, VaultFile>();
  readonly trashList: Array<{ path: string; bytes: Uint8Array; mtimeMs: number }> = [];
  readonly hiddenFromIndex = new Set<string>();
  readonly unreadable = new Set<string>();
  /** Models APFS: any spelling of a name reaches the one file, which keeps its spelling. */
  caseInsensitive = false;
  private key(path: string): string {
    if (!this.caseInsensitive || this.files.has(path)) return path;
    const folded = path.normalize('NFC').toLowerCase();
    return [...this.files.keys()].find(other => other.normalize('NFC').toLowerCase() === folded) ?? path;
  }
  /** Most reads in flight at once, and the same for files over 50 MB. The test resets them. */
  maxReadsInFlight = 0;
  maxLargeReadsInFlight = 0;
  private readsInFlight = 0;
  private largeReadsInFlight = 0;

  list(): string[] { return [...this.files.keys()].filter(path => !this.hiddenFromIndex.has(path)).sort(); }
  async listFiles(): Promise<string[]> { return this.list(); }
  text(path: string): string | undefined {
    const file = this.files.get(path);
    return file ? new TextDecoder().decode(file.bytes) : undefined;
  }
  setText(path: string, text: string, mtimeMs = Date.now()): void {
    this.files.set(path, { bytes: new TextEncoder().encode(text), mtimeMs });
  }
  remove(path: string): void { this.files.delete(path); }

  async fileCount(): Promise<number> { return this.files.size; }
  async exists(path: string): Promise<boolean> { return this.files.has(this.key(path)); }
  async read(path: string): Promise<Uint8Array> {
    const file = this.files.get(this.key(path));
    if (!file) throw new Error(`missing vault file: ${path}`);
    if (this.unreadable.has(path)) throw new Error(`unreadable vault file: ${path}`);
    const large = file.bytes.length > LARGE_BYTES;
    this.readsInFlight++;
    if (large) this.largeReadsInFlight++;
    this.maxReadsInFlight = Math.max(this.maxReadsInFlight, this.readsInFlight);
    this.maxLargeReadsInFlight = Math.max(this.maxLargeReadsInFlight, this.largeReadsInFlight);
    try {
      await Promise.resolve();
      return file.bytes.slice();
    } finally {
      this.readsInFlight--;
      if (large) this.largeReadsInFlight--;
    }
  }
  async size(path: string): Promise<number | null> { return this.files.get(this.key(path))?.bytes.length ?? null; }
  async mtime(path: string): Promise<number | null> { return this.files.get(this.key(path))?.mtimeMs ?? null; }
  async stat(path: string): Promise<{ mtime: number; ctime: number; size: number } | null> {
    const file = this.files.get(this.key(path));
    return file ? { mtime: file.mtimeMs, ctime: file.mtimeMs, size: file.bytes.length } : null;
  }
  async write(path: string, bytes: Uint8Array, mtimeMs: number): Promise<void> {
    this.files.set(this.key(path), { bytes: bytes.slice(), mtimeMs });
  }
  async rename(from: string, to: string): Promise<void> {
    const source = this.key(from);
    const file = this.files.get(source);
    if (!file) throw new Error(`missing vault file: ${from}`);
    if (to !== source && this.files.has(to)) throw new Error(`target already exists: ${to}`);
    this.files.delete(source);
    this.files.set(to, file);
  }
  async trash(path: string): Promise<void> {
    path = this.key(path);
    const file = this.files.get(path);
    if (!file) return;
    this.trashList.push({ path, bytes: file.bytes.slice(), mtimeMs: file.mtimeMs });
    this.files.delete(path);
  }
  async trashLocal(path: string): Promise<void> {
    if (!this.files.has(this.key(path))) throw new Error(`missing vault file: ${path}`);
    await this.trash(path);
  }
}

export function memoryVault(): MemoryVault { return new MemoryVault(); }
