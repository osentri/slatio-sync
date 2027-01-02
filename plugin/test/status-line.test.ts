import { statusView } from '../src/status-chip.js';
import { describe, expect, it } from 'vitest';
import { ago, deriveState, emptyStatus, statusLine, type StatusData, type StatusSnapshot } from '../src/status.js';

const NOW = 1_000_000_000;
function snap(patch: Partial<StatusData> = {}): StatusSnapshot {
  const data: StatusData = { ...emptyStatus(), paired: true, ready: true, ...patch };
  return { ...data, state: deriveState({ ...data, now: NOW }) };
}

describe('ago', () => {
  it.each([
    [null, 'Never'],
    [NOW + 3000, 'just now'],
    [NOW - 4999, 'just now'],
    [NOW - 5000, '5 s ago'],
    [NOW - 59_000, '59 s ago'],
    [NOW - 60_000, '1 min ago'],
    [NOW - 3_599_000, '59 min ago'],
    [NOW - 3_600_000, '1 h ago'],
    [NOW - 86_400_000, '1 d ago'],
  ])('%s reads as %s', (at, text) => {
    expect(ago(at as number | null, NOW)).toBe(text);
  });
});

describe('statusLine', () => {
  it('synced says so with the last pull', () => {
    expect(statusLine(snap({ lastPullAt: NOW - 120_000 }), NOW)).toEqual({ title: 'Everything is synced.', detail: 'Last pull 2 min ago.' });
  });

  it('synced without a pull time has no detail', () => {
    expect(statusLine(snap({ lastPullAt: null }), NOW)).toEqual({ title: 'Everything is synced.', detail: '' });
  });

  it('paired but not ready never claims everything is synced', () => {
    const line = statusLine(snap({ ready: false, lastPullAt: NOW }), NOW);
    expect(line.title).not.toBe('Everything is synced.');
  });

  it('syncing with no pending edits', () => {
    expect(statusLine(snap({ syncingNow: true }), NOW)).toEqual({ title: 'Syncing changes.', detail: '' });
  });

  it('syncing counts pending edits', () => {
    expect(statusLine(snap({ syncingNow: true, pendingCount: 3 }), NOW).title).toBe('Syncing 3 changes.');
    expect(statusLine(snap({ syncingNow: true, pendingCount: 1 }), NOW).title).toBe('Syncing 1 change.');
  });

  it('transient waiting explains that edits are kept', () => {
    expect(statusLine(snap({ transient: true, pendingCount: 4 }), NOW)).toEqual({
      title: 'Server not reachable. Retrying.',
      detail: 'Edits are saved on this device and sent when it is back. 4 waiting.',
    });
  });

  it('waiting without a transient failure counts what is waiting', () => {
    expect(statusLine(snap({ ready: false, pendingCount: 2 }), NOW)).toEqual({ title: 'Waiting to send.', detail: '2 waiting.' });
    expect(statusLine(snap({ ready: false }), NOW)).toEqual({ title: 'Waiting to send.', detail: '' });
  });

  it('attention says one thing needs you, with a scan brake', () => {
    const brake = { source: 'scan' as const, deleted: 1, edited: 0, added: 0, paths: { deleted: ['a'], edited: [], added: [] } };
    expect(statusLine(snap({ brake }), NOW)).toEqual({ title: '1 thing needs you.', detail: 'Sync continues for everything else.' });
  });

  it('attention counts kept versions and names the pull brake', () => {
    const brake = { source: 'pull' as const, paths: { deleted: [], edited: [], added: [] } };
    const kept = [{ path: 'a.md', copyPath: 'a (conflict, x).md', at: NOW }, { path: 'b.md', copyPath: 'b (conflict, x).md', at: NOW }];
    expect(statusLine(snap({ brake, kept }), NOW)).toEqual({
      title: '3 things need you.',
      detail: 'Changes from your other devices are not applied yet.',
    });
  });

  it('stopped gives the reason', () => {
    expect(statusLine(snap({ trustReason: 'checkpoint', stoppedReason: 'integrity check failed' }), NOW)).toEqual({
      title: 'Stopped: integrity check failed. Your notes are safe.',
      detail: '',
    });
  });

  it('loading hides only an unconfirmed Synced or Waiting', () => {
    expect(statusLine(snap({ loading: true }), NOW)).toEqual({ title: 'Loading…', detail: '' });
    expect(statusLine(snap({ loading: true, trustReason: 'checkpoint', stoppedReason: 'x' }), NOW).title).toBe('Stopped: x. Your notes are safe.');
    expect(statusView('waiting', true)).toMatchObject({ word: 'Checking…', glyph: '', dot: false });
  });

  it('off when not paired', () => {
    expect(statusLine(snap({ paired: false }), NOW)).toEqual({
      title: 'This device is not paired.',
      detail: 'Pair it with a link from Slatio to start syncing.',
    });
  });

  it('off for a copied folder asks for pairing again', () => {
    expect(statusLine(snap({ copied: true }), NOW)).toEqual({
      title: 'This device is not paired.',
      detail: 'This vault folder was copied from another device. Pair it again.',
    });
  });

  it('off after the device was removed in Slatio', () => {
    expect(statusLine(snap({ trustReason: 'revoked' }), NOW)).toEqual({
      title: 'This device was removed in Slatio. Pair it again to keep syncing.',
      detail: '',
    });
  });
});
