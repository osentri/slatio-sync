import { describe, expect, it } from 'vitest';
import { conflictCopyFor } from '../src/pull-collisions.js';

// A re-run after a partial pass must reuse the copy it already wrote, not add a second one.
function memoryIo(files: Map<string, Uint8Array>) {
  return {
    exists: async (path: string) => files.has(path),
    read: async (path: string) => files.get(path)!,
  };
}

describe('conflict copy reuse on a re-run', () => {
  const when = new Date(2026, 11, 2, 9, 30);
  const bytes = new TextEncoder().encode('remote text\n');

  it('takes the first free name when no copy exists', async () => {
    const copy = await conflictCopyFor(memoryIo(new Map()), 'notes/a.md', { dv: 'cegkxxm2qt4ithtjgq2ygcshfm', x: { dn: 'Desk' } }, when, bytes);
    expect(copy).toEqual({ path: 'notes/a (conflict, Desk cegk, 2026-12-02 09.30).md', reuse: false });
  });

  it('reuses an existing copy with identical bytes instead of writing a second one', async () => {
    const first = 'notes/a (conflict, Desk cegk, 2026-12-02 09.30).md';
    const copy = await conflictCopyFor(memoryIo(new Map([[first, bytes.slice()]])), 'notes/a.md', { dv: 'cegkxxm2qt4ithtjgq2ygcshfm', x: { dn: 'Desk' } }, when, bytes);
    expect(copy).toEqual({ path: first, reuse: true });
  });

  it('takes the next number when the existing copy has different bytes', async () => {
    const first = 'notes/a (conflict, Desk cegk, 2026-12-02 09.30).md';
    const other = new TextEncoder().encode('other text\n');
    const copy = await conflictCopyFor(memoryIo(new Map([[first, other]])), 'notes/a.md', { dv: 'cegkxxm2qt4ithtjgq2ygcshfm', x: { dn: 'Desk' } }, when, bytes);
    expect(copy).toEqual({ path: 'notes/a (conflict, Desk cegk, 2026-12-02 09.30) 2.md', reuse: false });
  });
});

describe('conflict copy reuse across minutes', () => {
  const writer = { dv: 'cegkxxm2qt4ithtjgq2ygcshfm', x: { dn: 'Desk' } };
  const later = new Date(2026, 11, 2, 9, 31);
  const bytes = new TextEncoder().encode('remote text\n');

  it.each([
    'notes/a (conflict, Desk cegk, 2026-12-02 09.30).md',
    'notes/a (conflict, Desk cegk, 2026-12-01 23.59) 2.md',
  ])('reuses %s when a re-run happens later', async (first) => {
    const copy = await conflictCopyFor(memoryIo(new Map([[first, bytes.slice()]])), 'notes/a.md', writer, later, bytes, [first]);
    expect(copy).toEqual({ path: first, reuse: true });
  });

  it.each([
    ['other bytes', 'notes/a (conflict, Desk cegk, 2026-12-02 09.30).md', 'other\n'],
    ['another note', 'notes/b (conflict, Desk cegk, 2026-12-02 09.30).md', 'remote text\n'],
    ['another folder', 'a (conflict, Desk cegk, 2026-12-02 09.30).md', 'remote text\n'],
    ['another writer', 'notes/a (conflict, Phone abcd, 2026-12-02 09.30).md', 'remote text\n'],
  ])('writes a new copy for %s', async (_label, other, text) => {
    const copy = await conflictCopyFor(memoryIo(new Map([[other, new TextEncoder().encode(text)]])), 'notes/a.md', writer, later, bytes, [other]);
    expect(copy).toEqual({ path: 'notes/a (conflict, Desk cegk, 2026-12-02 09.31).md', reuse: false });
  });
});
