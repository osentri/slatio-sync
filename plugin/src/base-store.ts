import type { FileStore } from './file-store.js';

export interface BaseStore {
  get(fid: string): Promise<string | null>;
  set(fid: string, text: string): Promise<boolean>;
  remove(fid: string): Promise<void>;
}

const MAX_BASE_BYTES = 5 * 1024 * 1024;
const baseName = (fid: string) => {
  if (!/^[a-z2-7]{26}$/.test(fid)) throw new Error('invalid file id');
  return `bases/${fid}.txt`;
};

export function createBaseStore(files: FileStore): BaseStore {
  return {
    async get(fid) { return files.read(baseName(fid)); },
    async set(fid, text) {
      const name = baseName(fid);
      if (new TextEncoder().encode(text).length > MAX_BASE_BYTES) {
        await files.remove(name);
        return false;
      }
      await files.write(name, text);
      return true;
    },
    async remove(fid) { await files.remove(baseName(fid)); },
  };
}
