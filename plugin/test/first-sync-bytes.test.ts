import { describe, expect, it } from 'vitest';
import { world } from '../test-support/devices.js';
import { seededBytes } from '../test-support/seeded.js';

describe('fresh first sync', () => {
  it('gives the second device the same paths and the same bytes', async () => {
    const { slatio, a, b } = await world('first-sync-bytes', { instant: true });
    const utf8 = (text: string) => new TextEncoder().encode(text);
    // Every byte value, long enough to be cut into several chunks.
    const binary = seededBytes(7, 5 * 1024 * 1024);
    for (let value = 0; value < 256; value++) binary[value] = value;
    const files: Array<[string, Uint8Array]> = [
      ['assets/blob.bin', binary],
      ['notes/crlf.md', utf8('one\r\ntwo\r\n')],
      ['notes/bom.md', utf8('﻿with a byte order mark\n')],
      ['notes/empty.md', new Uint8Array()],
      ['notes/Café.md', utf8('decomposed name\n')],
      ['Übung/日本/deep/\u{1F4DD} note.md', utf8('nested unicode\n')],
    ];
    for (const [path, bytes] of files) await a.io.write(path, bytes, 1_000);
    // Device A's disk holds an NFD name. As on APFS and in obsidianVaultIO, the NFC path the plugin uses reaches that file.
    const onDisk = (path: string) => a.io.list().find(name => name.normalize('NFC') === path) ?? path;
    const { read, stat, size, exists } = a.io;
    a.io.read = path => read.call(a.io, onDisk(path));
    a.io.stat = path => stat.call(a.io, onDisk(path));
    a.io.size = path => size.call(a.io, onDisk(path));
    a.io.exists = path => exists.call(a.io, onDisk(path));
    // Record paths are NFC (FORMAT section 2), so that is the name every other device gets.
    const expected = files.map(([path, bytes]) => [path.normalize('NFC'), bytes] as const);
    expect(expected.some(([path], index) => path !== files[index]![0])).toBe(true);

    for (const [path] of expected) {
      const result = await a.runtime.push({ kind: 'upsert', path });
      expect(result.status, `${path}: ${JSON.stringify(result)}`).toBe('pushed');
    }
    const chunkDocs = Object.keys(slatio.fake.snapshot()).filter(id => id.startsWith('c:'));
    expect(chunkDocs.length).toBeGreaterThan(files.length);
    await slatio.checkpoint();

    expect(b.io.list()).toEqual([]);
    expect(await b.runtime.pull()).toMatchObject({ status: 'ok', written: files.length, retry: [], conflicts: [] });
    expect(b.io.list()).toEqual(expected.map(([path]) => path).sort());
    for (const [path, bytes] of expected) {
      const got = await b.io.read(path);
      // Compared by index: a deep equal of megabytes is very slow.
      expect(got.length, path).toBe(bytes.length);
      expect(got.every((value, index) => value === bytes[index]), path).toBe(true);
    }
  });
});
