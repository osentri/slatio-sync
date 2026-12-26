import { describe, expect, it } from 'vitest';
import { DEFAULT_SYNC_STATE, sanitizeSyncState, type SyncState, type SyncStateStore } from '../src/sync-state.js';

const fid = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('sanitizeSyncState', () => {
  it('round trips valid state through a store', async () => {
    const state: SyncState = { seq: '12-abc', files: { [fid]: { path: 'notes/a.md', rev: '3-x', g: 2, kid: 'v1', syncedHash: 'A'.repeat(43), orphan: 'notes/old.md' } } };
    let stored: SyncState = DEFAULT_SYNC_STATE;
    const store: SyncStateStore = { async load() { return sanitizeSyncState(stored); }, async save(value) { stored = sanitizeSyncState(value); } };
    await store.save(state);
    expect(await store.load()).toEqual(state);
  });

  it('drops an unsafe orphan path without dropping its file entry', () => {
    expect(sanitizeSyncState({ seq: 4, files: { [fid]: { path: 'notes/a.md', rev: '1', g: 1, kid: 'v1', syncedHash: '', orphan: '../old.md' } } }))
      .toEqual({ seq: 4, files: { [fid]: { path: 'notes/a.md', rev: '1', g: 1, kid: 'v1', syncedHash: '' } } });
  });

  it('drops unknown keys', () => {
    expect(sanitizeSyncState({ seq: 1, extra: true, files: { [fid]: { path: 'a', rev: '1', g: 1, kid: 'v1', syncedHash: '' , extra: 2 } } }))
      .toEqual({ seq: 1, files: { [fid]: { path: 'a', rev: '1', g: 1, kid: 'v1', syncedHash: '' } } });
  });

  it('resets malformed sequence or non-object input', () => {
    expect(sanitizeSyncState({ seq: NaN, files: {} })).toEqual(DEFAULT_SYNC_STATE);
    expect(sanitizeSyncState(null)).toEqual(DEFAULT_SYNC_STATE);
  });

  it('drops bad file ids and malformed entries', () => {
    expect(sanitizeSyncState({ seq: 1, files: { bad: { path: 'a', rev: '1', g: 1, kid: 'v1', syncedHash: '' } } }))
      .toEqual({ seq: 0, files: {} });
    expect(sanitizeSyncState({ seq: 1, files: { [fid]: { path: 'a', rev: '1', g: 1 } } }))
      .toEqual(DEFAULT_SYNC_STATE);
  });

  it('drops entries with a key id outside the format grammar', () => {
    expect(sanitizeSyncState({ seq: 1, files: { [fid]: { path: 'a', rev: '1', g: 1, kid: 'v0', syncedHash: '' } } }))
      .toEqual(DEFAULT_SYNC_STATE);
  });

  it('keeps valid entries and resets the sequence if any entry is dropped', () => {
    expect(sanitizeSyncState({ seq: '99-abc', files: {
      [fid]: { path: 'notes/a.md', rev: '1-a', g: 1, kid: 'v1', syncedHash: '' },
      bad: { path: 'notes/b.md', rev: '1-b', g: 1, kid: 'v1', syncedHash: '' },
    } })).toEqual({ seq: 0, files: { [fid]: { path: 'notes/a.md', rev: '1-a', g: 1, kid: 'v1', syncedHash: '' } } });
  });

  it('resets an invalid sequence and drops entries with unsafe paths or fields', () => {
    expect(sanitizeSyncState({ seq: -1.5, files: { [fid]: { path: '.obsidian/x', g: -3, rev: '1-a', kid: 'v1', syncedHash: 'x' } } }))
      .toEqual({ seq: 0, files: {} });
    expect(sanitizeSyncState({ seq: 0, files: { [fid]: { path: 'notes/a.md', g: 1, rev: '1-a', kid: 'v1', syncedHash: '' } } }))
      .toEqual({ seq: 0, files: { [fid]: { path: 'notes/a.md', g: 1, rev: '1-a', kid: 'v1', syncedHash: '' } } });
  });

  it('keeps a valid applying marker and drops a bad one', () => {
    const entry = { path: 'a.md', rev: '1', g: 1, kid: 'v1', syncedHash: '' };
    expect(sanitizeSyncState({ seq: 1, files: { [fid]: { ...entry, applying: 'B'.repeat(43) } } }).files[fid]).toEqual({ ...entry, applying: 'B'.repeat(43) });
    expect(sanitizeSyncState({ seq: 1, files: { [fid]: { ...entry, applying: 'short' } } })).toEqual({ seq: 1, files: { [fid]: entry } });
  });
});
