import { describe, expect, it } from 'vitest';
import { type App, TextFileView, TFile } from 'obsidian';
import { obsidianVaultIO } from '../src/obsidian-io.js';
import { isReallyGone } from '../src/startup-scan.js';
import { PathError } from '../src/vault-io.js';
import { ObsidianAdapterFake } from '../test-support/obsidian-adapter.js';

function fakeApp() {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>();
  const calls: string[] = [];
  const fileManager = {
    async trashFile(file: { path: string }) {
      calls.push(`trash-by-setting:${file.path}`);
      files.delete(file.path);
    },
    async renameFile(file: { path: string }, to: string) {
      calls.push(`rename:${file.path}:${to}`);
      const bytes = files.get(file.path)!;
      files.delete(file.path);
      files.set(to, bytes);
    },
  };
  const adapter = {
    async trashLocal(path: string) { calls.push(`trash:${path}`); if (!files.delete(path)) throw new Error(`ENOENT: ${path}`); },
    async exists(path: string) { calls.push(`exists:${path}`); return files.has(path) || folders.has(path); },
    async readBinary(path: string) { calls.push(`read:${path}`); return files.get(path)!.slice().buffer; },
    async stat(path: string) { calls.push(`stat:${path}`); return files.has(path) ? { mtime: 4321, size: files.get(path)!.length } : null; },
    async mkdir(path: string) { calls.push(`mkdir:${path}`); folders.add(path); },
    async writeBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }) {
      calls.push(`write:${path}:${options?.mtime}`);
      files.set(path, new Uint8Array(data));
    },
  };
  const app = {
    vault: {
      adapter,
      getFiles: () => [...files.keys()].map(path => ({ path })),
      getAbstractFileByPath: (path: string) => files.has(path) ? { path } : null,
      delete: () => { calls.push('delete'); },
    },
    fileManager,
  };
  return { app: app as unknown as App, files, folders, calls };
}

describe('isReallyGone through obsidianVaultIO', () => {
  it('treats a top-level file as present while its iCloud placeholder exists', async () => {
    const { app, files } = fakeApp();
    expect(await isReallyGone(obsidianVaultIO(app), 'two.md')).toBe(true);
    files.set('.two.md.icloud', new Uint8Array());
    expect(await isReallyGone(obsidianVaultIO(app), 'two.md')).toBe(false);
  });
});

describe('obsidianVaultIO', () => {
  it.each(['../outside', '/absolute', '.obsidian/x', '.Obsidian/x'])('rejects %s before adapter access', async path => {
    const { app, calls } = fakeApp();
    const io = obsidianVaultIO(app);
    await expect(io.exists(path)).rejects.toBeInstanceOf(PathError);
    await expect(io.read(path)).rejects.toBeInstanceOf(PathError);
    await expect(io.write(path, new Uint8Array(), 1)).rejects.toBeInstanceOf(PathError);
    await expect(io.trash(path)).rejects.toBeInstanceOf(PathError);
    expect(calls).toEqual([]);
  });

  it('creates parent folders and writes an exact byte view with mtime', async () => {
    const { app, files, folders, calls } = fakeApp();
    const io = obsidianVaultIO(app);
    const backing = new Uint8Array([90, 1, 2, 3, 91]);
    await io.write('one/two/file.bin', backing.subarray(1, 4), 1234);
    expect([...folders]).toEqual(['one', 'one/two']);
    expect([...files.get('one/two/file.bin')!]).toEqual([1, 2, 3]);
    expect(calls).toContain('write:one/two/file.bin:1234');
  });

  it('renames a case conflict through vault.rename, so no link is rewritten and no prompt opens, and never onto a file', async () => {
    const { app, files, calls } = fakeApp();
    Object.assign((app as unknown as { vault: object }).vault, {
      async rename(file: { path: string }, to: string) { calls.push(`vault-rename:${file.path}:${to}`); files.set(to, files.get(file.path)!); files.delete(file.path); },
    });
    const io = obsidianVaultIO(app);
    files.set('Plan.md', new Uint8Array([1]));
    files.set('taken.md', new Uint8Array([2]));
    await expect(io.renameAside!('Plan.md', 'taken.md')).rejects.toThrow('target already exists');
    await io.renameAside!('Plan.md', 'Plan (case conflict d).md');
    expect(calls.filter(call => call.startsWith('vault-rename:') || call.startsWith('rename:'))).toEqual(['vault-rename:Plan.md:Plan (case conflict d).md']);
  });

  // CA-09 (D151): Obsidian's "Deleted files" setting can be "Permanently delete". CA-27: Obsidian may not have indexed the file yet.
  it('moves a synced delete to .trash whatever the setting, also when the file is not indexed', async () => {
    const { app, files, calls } = fakeApp();
    app.vault.getAbstractFileByPath = () => null;
    app.vault.getFiles = () => [];
    files.set('new.md', new Uint8Array([1]));
    await obsidianVaultIO(app).trash('new.md');
    expect(files.has('new.md')).toBe(false);
    expect(calls.filter(call => call.startsWith('trash'))).toEqual(['trash:new.md']);
  });

  it('trashes to .trash and ignores missing paths', async () => {
    const { app, files, calls } = fakeApp();
    const io = obsidianVaultIO(app);
    files.set('a.md', new Uint8Array([1]));
    await io.trash('a.md');
    await io.trash('missing.md');
    expect(calls.filter(call => call.startsWith('trash'))).toEqual(['trash:a.md']);
    expect(calls).not.toContain('delete');
    expect(calls.some(call => call.startsWith('remove:'))).toBe(false);
    expect(files.has('a.md')).toBe(false);
  });

  it('renames files, creates destination folders, and refuses existing targets', async () => {
    const { app, files, folders, calls } = fakeApp();
    const io = obsidianVaultIO(app);
    files.set('old.md', new Uint8Array([7]));
    await io.rename!('old.md', 'nested/new.md');
    expect([...folders]).toEqual(['nested']);
    expect([...files.get('nested/new.md')!]).toEqual([7]);
    files.set('taken.md', new Uint8Array());
    await expect(io.rename!('nested/new.md', 'taken.md')).rejects.toThrow(/target already exists/);
    expect(calls).toContain('rename:old.md:nested/new.md');
  });

  it('counts vault files', async () => {
    const { app, files } = fakeApp();
    files.set('a.md', new Uint8Array());
    files.set('b.md', new Uint8Array());
    expect(await obsidianVaultIO(app).fileCount()).toBe(2);
  });

  it('reads mtime from the adapter and returns null for a missing file', async () => {
    const { app, files, calls } = fakeApp();
    files.set('a.md', new Uint8Array());
    const io = obsidianVaultIO(app);
    expect(await io.mtime?.('a.md')).toBe(4321);
    expect(await io.mtime?.('missing.md')).toBeNull();
    expect(calls).toContain('stat:a.md');
  });
  it('allows a case-only rename on a case-insensitive vault and still refuses a different existing target', async () => {
    const adapter = new ObsidianAdapterFake({ caseInsensitive: true });
    adapter.files.set('Notes/Old.md', 'body');
    const app = {
      vault: { adapter, getFiles: () => [...adapter.files.keys()].map(path => ({ path })), getAbstractFileByPath: (path: string) => (adapter.files.has(path) ? { path } : null) },
      fileManager: { renameFile: (file: { path: string }, to: string) => adapter.rename(file.path, to) },
    } as unknown as App;
    const io = obsidianVaultIO(app);
    await io.rename!('Notes/Old.md', 'Notes/old.md');
    expect([...adapter.files.keys()]).toEqual(['Notes/old.md']);
    adapter.files.set('other.md', 'x');
    await expect(io.rename!('other.md', 'notes/OLD.md')).rejects.toThrow(/target already exists/);
  });
  it('refuses a case-only rename onto another file on a case-sensitive disk, indexed or not', async () => {
    const { app, files } = fakeApp();
    const io = obsidianVaultIO(app);
    files.set('plan.md', new Uint8Array([1]));
    files.set('Plan.md', new Uint8Array([2]));
    await expect(io.rename!('plan.md', 'Plan.md')).rejects.toThrow(/target already exists/);
    app.vault.getAbstractFileByPath = (path: string) => (path === 'plan.md' ? { path } as never : null);
    app.vault.getFiles = () => [];
    await expect(io.rename!('plan.md', 'Plan.md')).rejects.toThrow(/target already exists/);
    expect([...files.values()]).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
  });
});

describe('obsidianVaultIO with NFD file names', () => {
  const nfc = 'Notes/café.md';
  const nfd = 'Notes/café.md';

  it('lists an NFD file under its NFC name, once', async () => {
    const { app, files } = fakeApp();
    files.set(nfd, new Uint8Array([1]));
    expect(await obsidianVaultIO(app).listFiles!()).toEqual([nfc]);
  });

  it('lists one NFC name for two files that differ only in normalisation', async () => {
    const { app, files } = fakeApp();
    files.set(nfd, new Uint8Array([1]));
    files.set(nfc, new Uint8Array([2]));
    expect(await obsidianVaultIO(app).listFiles!()).toEqual([nfc]);
  });

  it('trashes an NFD-keyed file looked up by its NFC path', async () => {
    const { app, files, calls } = fakeApp();
    files.set(nfd, new Uint8Array([1]));
    await obsidianVaultIO(app).trash(nfc);
    expect(calls).toContain(`trash:${nfd}`);
    expect(files.has(nfd)).toBe(false);
  });

  it('renames an NFD-keyed file looked up by its NFC path', async () => {
    const { app, files, calls } = fakeApp();
    files.set(nfd, new Uint8Array([1]));
    await obsidianVaultIO(app).rename!(nfc, 'Notes/moved.md');
    expect(calls).toContain(`rename:${nfd}:Notes/moved.md`);
    expect(files.has('Notes/moved.md')).toBe(true);
  });
});

describe('obsidianVaultIO replace', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  function editorApp(stored: string, buffer?: string) {
    const store = { text: stored, writes: 0 };
    const file = Object.assign(new (TFile as unknown as new () => object)(), { path: 'a.md' });
    const view = Object.assign(new (TextFileView as unknown as new () => object)(), {
      file, save: async () => { store.text = buffer!; },
    });
    const app = {
      vault: {
        getAbstractFileByPath: () => file,
        process: async (_file: unknown, fn: (data: string) => string) => { const next = fn(store.text); store.text = next; store.writes++; return next; },
      },
      workspace: { iterateAllLeaves: (callback: (leaf: unknown) => void) => { if (buffer !== undefined) callback({ view }); } },
    };
    return { io: obsidianVaultIO(app as unknown as App), store };
  }

  it('saves an open editor first and keeps its unsaved text', async () => {
    const { io, store } = editorApp('old', 'old plus typing');
    expect(await io.replace!('a.md', encode('old'), encode('new'), 1)).toBe(false);
    expect(store.text).toBe('old plus typing');
  });

  it('replaces a file whose content is the expected one', async () => {
    const { io, store } = editorApp('old');
    expect(await io.replace!('a.md', encode('old'), encode('new'), 1)).toBe(true);
    expect(store.text).toBe('new');
  });

  it('writes nothing when the content changed', async () => {
    const { io, store } = editorApp('edited');
    expect(await io.replace!('a.md', encode('old'), encode('new'), 1)).toBe(false);
    expect(store).toEqual({ text: 'edited', writes: 0 });
  });

  it('compares bytes for content that is not UTF-8', async () => {
    const { app, files } = fakeApp();
    Object.assign(app, { workspace: { iterateAllLeaves: () => {} } });
    files.set('a.bin', new Uint8Array([0xff, 1]));
    const io = obsidianVaultIO(app);
    expect(await io.replace!('a.bin', new Uint8Array([0xff, 2]), new Uint8Array([3]), 1)).toBe(false);
    expect(await io.replace!('a.bin', new Uint8Array([0xff, 1]), new Uint8Array([3]), 1)).toBe(true);
    expect(files.get('a.bin')).toEqual(new Uint8Array([3]));
  });
});
