import { describe, expect, it } from 'vitest';
import { allFileRecords, queue, settle, world } from '../test-support/devices.js';

// Audit F-03: a remote rename that only changed letter case matched neither the move-merge nor the in-place merge,
// so a local edit was held as base-mismatch on every pull and its push got a 409 every time.
describe('a local edit and a remote case-only rename', () => {
  for (const caseInsensitive of [false, true]) {
    it(`respells the note and merges the edit (${caseInsensitive ? 'case-insensitive' : 'case-sensitive'} disk)`, async () => {
      const { slatio, a, b } = await world(`f3-${caseInsensitive}`, { instant: true });
      a.io.caseInsensitive = caseInsensitive;
      b.io.caseInsensitive = caseInsensitive;
      a.io.setText('note.md', 'one\ntwo\n'); queue(a, { kind: 'upsert', path: 'note.md' });
      await settle([a, b], slatio);
      await a.io.rename('note.md', 'Note.md');
      expect((await a.runtime.push({ kind: 'rename', from: 'note.md', to: 'Note.md' })).status).toBe('pushed');
      await slatio.checkpoint();
      b.io.setText('note.md', 'one\ntwo\nthree (offline edit on B)\n');
      const pulled = await b.runtime.pull();
      expect(pulled.status).toBe('ok');
      expect(pulled.merged).toEqual(['Note.md']);
      expect(b.io.list()).toEqual(['Note.md']);
      expect((await b.runtime.push({ kind: 'upsert', path: 'Note.md' })).status).toBe('pushed');
      await settle([a, b], slatio);
      expect((await allFileRecords(slatio.fake, slatio)).map(record => record.p)).toEqual(['Note.md']);
      for (const device of [a, b]) {
        expect(device.io.list()).toEqual(['Note.md']);
        expect(device.io.text('Note.md')).toBe('one\ntwo\nthree (offline edit on B)\n');
      }
    });
  }
});
