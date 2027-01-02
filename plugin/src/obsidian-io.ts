import { type App, type TAbstractFile, TextFileView, TFile } from 'obsidian';
import { guardPath, type VaultIO } from './vault-io.js';

/** The Obsidian file for a record path (NFC). Files may be keyed in NFD, so fall back to the NFC-equal key. */
export function vaultFile(app: App, path: string): TAbstractFile | null {
  const exact = app.vault.getAbstractFileByPath(path);
  if (exact) return exact;
  const nfc = path.normalize('NFC');
  return app.vault.getFiles().find(file => file.path.normalize('NFC') === nfc) ?? null;
}

async function ensureParentFolders(app: App, path: string): Promise<void> {
  const segments = path.split('/');
  segments.pop();
  let parent = '';
  for (const segment of segments) {
    parent = parent ? `${parent}/${segment}` : segment;
    if (!await app.vault.adapter.exists(parent)) await app.vault.adapter.mkdir(parent);
  }
}

class ChangedError extends Error {}

/** Writes what open editors still hold in memory, so a following compare sees recent typing. */
async function saveOpenViews(app: App, path: string): Promise<void> {
  const nfc = path.normalize('NFC');
  const views: TextFileView[] = [];
  app.workspace.iterateAllLeaves(leaf => {
    if (leaf.view instanceof TextFileView && leaf.view.file?.path.normalize('NFC') === nfc) views.push(leaf.view);
  });
  for (const view of views) await view.save();
}

/** The text of UTF-8 content, or null when the bytes are not UTF-8 text. */
function utf8Text(bytes: Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return null; }
}

export function obsidianVaultIO(app: App): VaultIO & { mtime(path: string): Promise<number | null> } {
  return {
    async fileCount() {
      return app.vault.getFiles().length;
    },
    async listFiles() {
      // shortcut: adapter calls use the NFC path because APFS is normalisation-insensitive; a normalisation-sensitive file system needs a real-name map.
      return [...new Set(app.vault.getFiles().map(file => file.path.normalize('NFC')))];
    },
    async exists(path) {
      return app.vault.adapter.exists(guardPath(path));
    },
    async read(path) {
      return new Uint8Array(await app.vault.adapter.readBinary(guardPath(path)));
    },
    async size(path) {
      return (await app.vault.adapter.stat(guardPath(path)))?.size ?? null;
    },
    async stat(path) {
      const stat = await app.vault.adapter.stat(guardPath(path));
      return stat ? { mtime: stat.mtime, ctime: stat.ctime, size: stat.size } : null;
    },
    async mtime(path) {
      return (await app.vault.adapter.stat(guardPath(path)))?.mtime ?? null;
    },
    async write(path, bytes, mtimeMs) {
      path = guardPath(path);
      await ensureParentFolders(app, path);
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      await app.vault.adapter.writeBinary(path, data, { mtime: mtimeMs });
    },
    async replace(path, expected, bytes, mtimeMs) {
      path = guardPath(path);
      await saveOpenViews(app, path);
      const expectedText = utf8Text(expected);
      const nextText = utf8Text(bytes);
      const file = vaultFile(app, path);
      // A BOM may be stripped from the text process() passes in, which would never match: compare bytes instead.
      if (expectedText !== null && nextText !== null && !expectedText.startsWith('\uFEFF') && file instanceof TFile) {
        try {
          await app.vault.process(file, data => {
            // Throwing leaves the file and its mtime alone.
            if (data !== expectedText) throw new ChangedError();
            return nextText;
          }, { mtime: mtimeMs });
        } catch (error) {
          if (error instanceof ChangedError) return false;
          throw error;
        }
        return true;
      }
      // shortcut: no atomic compare-and-write for binary files; an edit between this read and the write is lost.
      const current = await this.read(path);
      if (current.length !== expected.length || current.some((byte, i) => byte !== expected[i])) return false;
      await this.write(path, bytes, mtimeMs);
      return true;
    },
    async saveViews(path) {
      await saveOpenViews(app, guardPath(path));
    },
    async trash(path) {
      path = guardPath(path);
      // Always the vault's .trash, never Obsidian's own setting, which can delete for good. By path: a file Obsidian has not indexed goes too.
      const name = vaultFile(app, path)?.path ?? path;
      if (await app.vault.adapter.exists(name)) await app.vault.adapter.trashLocal(name);
    },
    async trashLocal(path) {
      await app.vault.adapter.trashLocal(guardPath(path));
    },
    async rename(from, to) {
      from = guardPath(from);
      to = guardPath(to);
      // On a case-insensitive volume a case-only rename finds its own source at the target.
      const caseOnly = from !== to && from.normalize('NFC').toLowerCase() === to.normalize('NFC').toLowerCase();
      if (!caseOnly && await app.vault.adapter.exists(to)) throw new Error(`target already exists: ${to}`);
      const file = vaultFile(app, from);
      if (!file) throw new Error(`source does not exist: ${from}`);
      // On a case-sensitive disk the other spelling can be a second file, which the rename would overwrite.
      // The disk check is for a file not indexed yet; it compares the file name only, so a folder respelling skips it.
      const name = (path: string) => path.slice(path.lastIndexOf('/') + 1).normalize('NFC');
      if (caseOnly && ((vaultFile(app, to) ?? file).path !== file.path || (name(from) !== name(to) && await app.vault.adapter.exists(to, true)))) throw new Error(`target already exists: ${to}`);
      await ensureParentFolders(app, to);
      await app.fileManager.renameFile(file, to);
    },
    async renameAside(from, to) {
      from = guardPath(from);
      to = guardPath(to);
      if (await app.vault.adapter.exists(to)) throw new Error(`target already exists: ${to}`);
      const file = vaultFile(app, from);
      if (!file) throw new Error(`source does not exist: ${from}`);
      // Not fileManager.renameFile: it opens an "Update links?" prompt unless the user turned that on, and links by the
      // shared name must stay on the note that keeps it (Obsidian resolves links ignoring letter case).
      await app.vault.rename(file, to);
    },
  };
}
