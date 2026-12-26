import { describe, expect, it } from 'vitest';
import { createBaseStore } from '../src/base-store.js';
import { memoryFileStore } from '../src/file-store.js';

const fid = 'a'.repeat(26);

describe('merge base store', () => {
  it('persists text bases through the restricted plugin file store', async () => {
    const files = memoryFileStore();
    const bases = createBaseStore(files);
    expect(await bases.set(fid, 'base text')).toBe(true);
    expect(files.files.get(`bases/${fid}.txt`)).toBe('base text');
    expect(await createBaseStore(files).get(fid)).toBe('base text');
    expect(await bases.remove(fid)).toBeUndefined();
    expect(await bases.get(fid)).toBeNull();
  });

  it('rejects unsafe and malformed plugin data names', async () => {
    const files = memoryFileStore();
    for (const name of ['../x', 'bases/../seen.json', 'bases/ABC.txt', `bases/${'a'.repeat(25)}.txt`, `bases/${'a'.repeat(27)}.txt`]) {
      await expect(files.read(name)).rejects.toThrow('invalid plugin data file');
      await expect(files.write(name, 'x')).rejects.toThrow('invalid plugin data file');
    }
  });

  it('does not store text larger than 5 MB', async () => {
    const files = memoryFileStore();
    const bases = createBaseStore(files);
    expect(await bases.set(fid, 'older base')).toBe(true);
    expect(await bases.set(fid, 'x'.repeat(5 * 1024 * 1024 + 1))).toBe(false);
    expect(files.files.has(`bases/${fid}.txt`)).toBe(false);
    expect(await bases.get(fid)).toBeNull();
  });
});
