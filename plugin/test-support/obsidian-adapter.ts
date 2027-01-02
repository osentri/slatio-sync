/**
 * Fake of Obsidian's DataAdapter for plugin-data tests. Mirrors the real rules:
 * rename refuses an existing destination, write needs its parent folder, and
 * a missing file is an ENOENT error.
 */
export class ObsidianAdapterFake {
  readonly files = new Map<string, string>();
  readonly folders = new Set<string>(['', 'plugins', 'plugins/slatio-sync']);
  /** Mirrors macOS and Windows default volumes: names differing only in case are the same file. */
  constructor(private readonly options: { caseInsensitive?: boolean } = {}) {}
  private key(path: string): string {
    if (!this.options.caseInsensitive) return path;
    const lower = path.toLowerCase();
    return [...this.files.keys()].find(known => known.toLowerCase() === lower) ?? path;
  }
  /** Next rename call throws this error once, then behaves normally. */
  renameFailure: Error | null = null;

  async exists(path: string, sensitive = false): Promise<boolean> { return this.files.has(sensitive ? path : this.key(path)) || this.folders.has(path); }
  async read(path: string): Promise<string> {
    const text = this.files.get(path);
    if (text === undefined) throw new Error(`ENOENT: no such file ${path}`);
    return text;
  }
  async write(path: string, text: string): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (!this.folders.has(parent)) throw new Error(`ENOENT: no such folder ${parent}`);
    this.files.set(path, text);
  }
  async mkdir(path: string): Promise<void> { this.folders.add(path); }
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const direct = (p: string) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/');
    return { files: [...this.files.keys()].filter(direct), folders: [...this.folders].filter(direct) };
  }
  async rmdir(path: string, recursive: boolean): Promise<void> {
    const inside = [...this.files.keys(), ...this.folders].some(p => p.startsWith(`${path}/`));
    if (inside && !recursive) throw new Error(`ENOTEMPTY: ${path}`);
    this.folders.delete(path);
  }
  async remove(path: string): Promise<void> {
    if (!this.files.delete(path)) throw new Error(`ENOENT: no such file ${path}`);
  }
  async rename(from: string, to: string): Promise<void> {
    if (this.renameFailure) {
      const error = this.renameFailure;
      this.renameFailure = null;
      throw error;
    }
    const source = this.key(from);
    const text = this.files.get(source);
    if (text === undefined) throw new Error(`ENOENT: no such file ${from}`);
    if (this.files.has(this.key(to)) && this.key(to) !== source) throw new Error('Destination file already exists!');
    this.files.delete(source);
    this.files.set(to, text);
  }
}

/** Minimal App shape for plugin-folder tests. */
export function fakeObsidianApp(adapter = new ObsidianAdapterFake()) {
  return { app: { vault: { adapter } } as never, adapter };
}

/** Fake of Obsidian's per-vault loadLocalStorage/saveLocalStorage (1.8.7+). Values round-trip as JSON, as in Obsidian. */
export class LocalStorageFake {
  readonly entries = new Map<string, string>();
  loadLocalStorage(key: string): unknown {
    const text = this.entries.get(key);
    return text === undefined ? null : JSON.parse(text);
  }
  saveLocalStorage(key: string, data: unknown): void {
    if (data === null) this.entries.delete(key);
    else this.entries.set(key, JSON.stringify(data));
  }
}
