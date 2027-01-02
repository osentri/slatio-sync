import { describe, expect, it } from 'vitest';
import { memoryFileStore } from '../src/file-store.js';
import { STATE_WORDS, conflictCopiesOf, createStatusStore, deriveState, emptyStatus, isSyncingHere, statusLine, keptAfterPull, loadKept, saveKept, type KeptEntry, type StatusData } from '../src/status.js';

const NOW = 1_000_000;
const ready = (patch: Partial<StatusData> = {}) => ({ ...emptyStatus(), paired: true, ready: true, now: NOW, ...patch });
const brake = { source: 'scan' as const, deleted: 1, edited: 0, added: 0, paths: { deleted: ['a.md'], edited: [], added: [] } };
const kept: KeptEntry = { path: 'notes/a.md', copyPath: 'notes/a (conflict, Mac, 2026-11-20 10.00).md', at: NOW };

describe('deriveState', () => {
  it('is Off when not paired, when the device was removed, or when the folder was copied or needs pairing', () => {
    expect(deriveState(ready({ paired: false }))).toBe('off');
    expect(deriveState(ready({ trustReason: 'revoked' }))).toBe('off');
    expect(deriveState(ready({ copied: true }))).toBe('off');
  });

  it('is Stopped for other trust alarms, unavailable device storage and invalid settings', () => {
    expect(deriveState(ready({ trustReason: 'integrity' }))).toBe('stopped');
    expect(deriveState(ready({ storageOk: false }))).toBe('stopped');
    expect(deriveState(ready({ settingsValid: false }))).toBe('stopped');
  });

  it('is Needs you for a held brake or kept versions', () => {
    expect(deriveState(ready({ brake }))).toBe('attention');
    expect(deriveState(ready({ brake: { source: 'pull', paths: { deleted: [], edited: [], added: [] } } }))).toBe('attention');
    expect(deriveState(ready({ kept: [kept] }))).toBe('attention');
  });

  it('is Syncing while pushing or Sync now runs', () => {
    expect(deriveState(ready({ pushing: true }))).toBe('syncing');
    expect(deriveState(ready({ syncingNow: true }))).toBe('syncing');
  });

  it('is Waiting when the server is unreachable or changes are queued, and before the sync starts', () => {
    expect(deriveState(ready({ transient: true }))).toBe('waiting');
    expect(deriveState(ready({ pendingCount: 2 }))).toBe('waiting');
    expect(deriveState(ready({ ready: false }))).toBe('waiting');
  });

  it('is Synced otherwise', () => {
    expect(deriveState(ready())).toBe('synced');
  });

  it('ranks the rules top first', () => {
    const table: Array<[Partial<StatusData>, string]> = [
      [{ paired: false, trustReason: 'integrity', brake, pushing: true }, 'off'],
      [{ copied: true, brake }, 'off'],
      [{ trustReason: 'integrity', brake, pushing: true }, 'stopped'],
      [{ storageOk: false, kept: [kept] }, 'stopped'],
      [{ brake, pushing: true, transient: true }, 'attention'],
      [{ kept: [kept], syncingNow: true }, 'attention'],
      [{ pushing: true, transient: true }, 'syncing'],
      [{ transient: true, pendingCount: 3 }, 'waiting'],
    ];
    for (const [patch, state] of table) expect(deriveState(ready(patch)), JSON.stringify(patch)).toBe(state);
  });

  it('shows Syncing for a pull longer than 1000 ms, and never for a quick poll', () => {
    expect(deriveState(ready({ pullStartedAt: NOW - 1000 }))).toBe('synced');
    expect(deriveState(ready({ pullStartedAt: NOW - 1001 }))).toBe('syncing');
    expect(deriveState(ready({ pullStartedAt: NOW - 200 }))).toBe('synced');
  });

  it('gives each state its panel word', () => {
    expect(STATE_WORDS).toEqual({ synced: 'Synced', syncing: 'Syncing', waiting: 'Waiting', attention: 'Needs you', stopped: 'Stopped', off: 'Off' });
  });
});

describe('createStatusStore', () => {
  it('derives the state on each set and notifies subscribers until they unsubscribe', () => {
    let clock = NOW;
    const store = createStatusStore({ ...emptyStatus(), paired: true, ready: true }, () => clock);
    const seen: string[] = [];
    const unsubscribe = store.subscribe(snapshot => seen.push(snapshot.state));
    expect(store.get().state).toBe('synced');
    store.set({ pushing: true });
    expect(store.get().state).toBe('syncing');
    store.set({ pushing: false, pullStartedAt: clock });
    clock += 1001;
    store.set({});
    expect(store.get().state).toBe('syncing');
    unsubscribe();
    store.set({ pullStartedAt: null });
    expect(seen).toEqual(['syncing', 'synced', 'syncing']);
  });
});

describe('kept versions', () => {
  it('finds the conflict copies of a path in the same folder only', () => {
    const files = [
      'notes/Plan.md',
      'notes/Plan (conflict, Mac, 2026-11-20 10.00).md',
      'notes/Plan 2.md',
      'notes/sub/Plan (conflict, Mac, 2026-11-20 10.00).md',
      'other/Plan (conflict, Mac, 2026-11-20 10.00).md',
    ];
    expect(conflictCopiesOf('notes/Plan.md', files)).toEqual(['notes/Plan (conflict, Mac, 2026-11-20 10.00).md']);
    expect(conflictCopiesOf('Plan.md', files)).toEqual([]);
  });

  it('keeps entries whose copy exists, once per copy, and drops the rest', () => {
    const copy2 = 'notes/Plan (conflict, Mac, 2026-11-21 09.00).md';
    const existing: KeptEntry[] = [kept, { path: 'gone.md', copyPath: 'gone (conflict, a, b).md', at: 1 }];
    const found: KeptEntry[] = [{ path: 'notes/a.md', copyPath: kept.copyPath, at: NOW + 1 }, { path: 'notes/a.md', copyPath: copy2, at: NOW + 1 }];
    expect(keptAfterPull(existing, found, new Set([kept.copyPath, copy2]))).toEqual([kept, { path: 'notes/a.md', copyPath: copy2, at: NOW + 1 }]);
  });

  it('persists the list, reads a corrupt or odd file as empty, and dismissal empties the list', async () => {
    const files = memoryFileStore();
    await saveKept(files, [kept]);
    expect(await loadKept(files)).toEqual([kept]);
    files.files.set('kept.json', '{not json');
    expect(await loadKept(files)).toEqual([]);
    files.files.set('kept.json', JSON.stringify({ path: 'x' }));
    expect(await loadKept(files)).toEqual([]);
    files.files.set('kept.json', JSON.stringify([kept, { path: 1 }]));
    expect(await loadKept(files)).toEqual([kept]);
    await saveKept(files, []);
    expect(await loadKept(files)).toEqual([]);
    expect(await loadKept(memoryFileStore())).toEqual([]);
  });
});

describe('other devices and unlisted files', () => {
  it('is Syncing for other devices only after the waiting rule', () => {
    expect(emptyStatus().othersPending).toBe(0);
    expect(deriveState(ready({ othersPending: 3 }))).toBe('syncing');
    expect(deriveState(ready({ othersPending: 3, pendingCount: 1 }))).toBe('waiting');
    expect(deriveState(ready({ othersPending: 3, kept: [kept] }))).toBe('attention');
  });

  it('tells whether this device itself is syncing', () => {
    expect(isSyncingHere(ready({ othersPending: 3 }), NOW)).toBe(false);
    expect(isSyncingHere(ready({ pushing: true }), NOW)).toBe(true);
    expect(isSyncingHere(ready({ syncingNow: true }), NOW)).toBe(true);
    expect(isSyncingHere(ready({ pullStartedAt: NOW - 500 }), NOW)).toBe(false);
    expect(isSyncingHere(ready({ pullStartedAt: NOW - 1500 }), NOW)).toBe(true);
  });

  it('words the status line', () => {
    const line = (patch: Partial<StatusData>) => statusLine({ ...ready(patch), state: deriveState(ready(patch)) }, NOW).title;
    expect(line({ othersPending: 3 })).toBe('Syncing. 3 files are still uploading from another device.');
    expect(line({ othersPending: 1 })).toBe('Syncing. 1 file is still uploading from another device.');
    expect(line({ othersPending: 3, pushing: true })).toBe('Syncing changes.');
    expect(line({ unlisted: ['a.md', 'b.md'] })).toBe('2 items are not synced.');
    expect(line({ unlisted: ['a.md'] })).toBe('1 item is not synced.');
  });
});
