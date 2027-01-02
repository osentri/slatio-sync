import { describe, expect, it, vi } from 'vitest';
import { findUnlisted, type UnlistedDeps } from '../src/unlisted.js';

type Listing = Record<string, { files: string[]; folders: string[] }>;
function world(listing: Listing, known: string[], onFileChange?: (path: string) => void, disk?: Set<string>) {
  const index = new Set(known);
  const listed: string[] = [];
  const onDisk = disk ?? new Set(Object.values(listing).flatMap(l => [...l.files, ...l.folders]));
  const adapter = {
    list: async (folder: string) => { listed.push(folder); const l = listing[folder]; if (!l) throw new Error('EACCES'); return l; },
    exists: async (path: string) => onDisk.has(path),
    ...(onFileChange ? { onFileChange } : {}),
  };
  const waits: number[] = [];
  const deps: UnlistedDeps = { folders: () => ['/', ...known.filter(path => listing[path])], known: () => index, adapter, wait: async ms => { waits.push(ms); } };
  return { deps, index, listed, waits, onDisk };
}

describe('findUnlisted', () => {
  it('reports a file Obsidian does not list and waits 3 s first; an NFD disk name of a known file is not reported', async () => {
    const w = world({ '/': { files: ['a.md', 'new.md', 'Caf\u0065\u0301.md'], folders: [] } }, ['a.md', 'Caf\u00e9.md']);
    expect(await findUnlisted(w.deps)).toEqual(['new.md']);
    expect(w.waits).toEqual([3000]);
  });

  it('lists only folders Obsidian knows: a symlinked folder it does not know is not recursed into', async () => {
    const w = world({ '/': { files: [], folders: ['sub', 'loop'] }, sub: { files: [], folders: [] }, loop: { files: ['loop/x.md'], folders: ['loop/loop'] } }, ['sub']);
    w.deps.folders = () => ['/', 'sub'];
    expect(await findUnlisted(w.deps)).toEqual(['loop']);
    expect(w.listed.sort()).toEqual(['/', 'sub']);
  });

  it('skips dot paths and paths guardPath refuses, and a folder whose list fails', async () => {
    const w = world({ '/': { files: ['.DS_Store', 'C:x.md', 'ok.md'], folders: ['.obsidian'] }, sub: { files: ['sub/.hidden'], folders: [] } }, ['sub', 'gone']);
    w.deps.folders = () => ['/', 'sub', 'gone'];
    expect(await findUnlisted(w.deps)).toEqual(['ok.md']);
  });

  it('nudges Obsidian and does not report a file that then appears', async () => {
    let index!: Set<string>;
    const nudge = vi.fn((path: string) => { if (path === 'a.md') index.add(path); });
    const w = world({ '/': { files: ['a.md', 'b.md'], folders: [] } }, [], nudge);
    index = w.index;
    expect(await findUnlisted(w.deps)).toEqual(['b.md']);
    expect(nudge.mock.calls).toEqual([['a.md'], ['b.md']]);
  });

  it('survives a throwing or rejecting onFileChange, caps nudges at 500 and drops files that are gone', async () => {
    const files = Array.from({ length: 502 }, (_, i) => `f${String(i).padStart(3, '0')}.md`);
    let calls = 0;
    const w = world({ '/': { files, folders: [] } }, [], () => { calls++; if (calls === 1) throw new Error('boom'); return Promise.reject(new Error('later')) as never; });
    w.onDisk.delete('f000.md');
    expect((await findUnlisted(w.deps)).length).toBe(501);
    expect(calls).toBe(500);
  });

  it('works when onFileChange is missing and does not wait when nothing is unlisted', async () => {
    const w = world({ '/': { files: ['a.md'], folders: [] } }, []);
    expect(await findUnlisted(w.deps)).toEqual(['a.md']);
    const clean = world({ '/': { files: ['a.md'], folders: [] } }, ['a.md']);
    expect(await findUnlisted(clean.deps)).toEqual([]);
    expect(clean.waits).toEqual([]);
  });

  it('runs at most 8 list calls at a time', async () => {
    let active = 0, most = 0;
    const deps: UnlistedDeps = {
      folders: () => Array.from({ length: 30 }, (_, i) => `d${i}`), known: () => new Set(), wait: async () => {},
      adapter: { list: async () => { most = Math.max(most, ++active); await Promise.resolve(); await Promise.resolve(); active--; return { files: [], folders: [] }; }, exists: async () => true },
    };
    await findUnlisted(deps);
    expect(most).toBe(8);
  });
});
