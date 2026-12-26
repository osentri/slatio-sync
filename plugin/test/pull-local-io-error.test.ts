import { describe, expect, it } from 'vitest';
import { queue, settle, world } from '../test-support/devices.js';

// Audit F-04: any file-system error in a pull became an 'unexpected' integrity alarm, so one name the disk refuses
// (EINVAL for '?' on Windows or Android) stopped every later record on every pull.
describe('a local file-system error during a pull', () => {
  it('holds only the record whose write fails and applies the rest, without an alarm', async () => {
    const { slatio, a, b } = await world('f4-write', { instant: true });
    for (const path of ['a1.md', 'bad?.md', 'z9.md']) {
      a.io.setText(path, `${path}\n`);
      expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    }
    await slatio.checkpoint();
    const write = b.io.write.bind(b.io);
    b.io.write = async (path: string, bytes: Uint8Array, mtimeMs: number) => {
      if (path.includes('?')) throw new Error("EINVAL: invalid argument, open 'bad?.md'");
      return write(path, bytes, mtimeMs);
    };
    for (let pass = 0; pass < 2; pass++) {
      const pulled = await b.runtime.pull();
      expect(pulled.status).toBe('retry');
      expect(Object.values(pulled.heldReasons ?? {})).toEqual(['local-io-failed']);
    }
    expect(b.io.list()).toEqual(['a1.md', 'z9.md']);
    expect(b.runtime.trustStatus().alarmed).toBe(false);
    // Once the disk accepts the name, the held record lands.
    b.io.write = write;
    expect((await b.runtime.pull()).status).toBe('ok');
    expect(b.io.list()).toEqual(['a1.md', 'bad?.md', 'z9.md']);
  });

  it('holds a record whose tracked file cannot be read while planning', async () => {
    const { slatio, a, b } = await world('f4-read', { instant: true });
    for (const path of ['locked.md', 'other.md']) { a.io.setText(path, 'one\n'); queue(a, { kind: 'upsert', path }); }
    await settle([a, b], slatio);
    for (const path of ['locked.md', 'other.md']) {
      a.io.setText(path, 'one\ntwo\n');
      expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    }
    await slatio.checkpoint();
    const read = b.io.read.bind(b.io);
    b.io.read = async (path: string) => {
      if (path === 'locked.md') throw new Error("EACCES: permission denied, open 'locked.md'");
      return read(path);
    };
    const pulled = await b.runtime.pull();
    expect(pulled.status).toBe('retry');
    expect(Object.values(pulled.heldReasons ?? {})).toEqual(['local-io-failed']);
    expect(b.io.text('other.md')).toBe('one\ntwo\n');
    expect(b.io.text('locked.md')).toBe('one\n');
    expect(b.runtime.trustStatus().alarmed).toBe(false);
  });
});
