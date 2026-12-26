import { describe, expect, it } from 'vitest';
import { COPIED_NOTICE, REPAIR_NOTICE, REVOKED_NOTICE, noticeFor, toastDue } from '../src/notices.js';

const BRAKE = 'Slatio Sync paused: a large change needs your review';

describe('noticeFor', () => {
  it('toasts the safety brake with the fixed review message', () => {
    expect(noticeFor({ status: 'brake' }, {})).toEqual({ cause: 'brake', text: BRAKE });
  });

  it('is silent for offline, send refusals, conflicts, skipped large files and merge, restore and kept-both counts', () => {
    const silent: Array<[{ status: string; [key: string]: unknown }, Record<string, unknown>?]> = [
      [{ status: 'transient' }],
      [{ status: 'refused' }, { reason: 'path:dot-segment', detail: 'x' }],
      [{ status: 'conflict' }],
      [{ status: 'ok', skippedLarge: 3 }],
      [{ status: 'skipped-large' }],
      [{ status: 'ok', merged: ['private/merged.md'], restored: ['private/restored.md'], conflicts: ['private/conflict.md'] }],
      [{ status: 'ok', retry: ['secret/path'], localChanged: [], damaged: [], collisions: [] }],
      [{ status: 'ok', retry: [], localChanged: ['secret/path'], damaged: [], collisions: [] }],
      [{ status: 'ok', retry: [], localChanged: [], damaged: [], collisions: [['secret/path']] }],
      [{ status: 'ok', retry: [], localChanged: [], damaged: ['secret/path'], collisions: [] }],
      [{ status: 'ok' }],
      [{ status: 'pushed' }],
      [{ status: 'unchanged' }],
    ];
    for (const [result, ctx] of silent) expect(noticeFor(result, ctx ?? {}), JSON.stringify(result)).toBeNull();
  });

  it('toasts the device removed notice without detail', () => {
    expect(noticeFor({ status: 'alarm' }, { reason: 'revoked', detail: 'CouchError: 401' })).toEqual({ cause: 'revoked', text: REVOKED_NOTICE, action: { label: 'Pair again', kind: 'pair' } });
    expect(REVOKED_NOTICE).toBe('This device was removed in Slatio. Pair it again to keep syncing.');
  });

  it('has a path-free unlisted-own-write notice', async () => {
    const { UNLISTED_OWN_WRITE_NOTICE } = await import('../src/notices.js');
    expect(UNLISTED_OWN_WRITE_NOTICE).toBe('Slatio Sync saw a change it did not make. Open Sync status.');
    expect(UNLISTED_OWN_WRITE_NOTICE).not.toContain('/');
  });

  it('keeps the stopped texts for storage and integrity alarms', () => {
    expect(noticeFor({ status: 'alarm' }, { reason: 'storage' })).toEqual({ cause: 'stopped', text: 'Slatio Sync stopped: could not save local sync state (storage error)' });
    expect(noticeFor({ status: 'alarm' }, { reason: 'unexpected', detail: 'TypeError: boom at x' })).toEqual({ cause: 'stopped', text: 'Slatio Sync stopped: integrity check failed (unexpected: TypeError: boom at x)' });
    const long = noticeFor({ status: 'alarm' }, { reason: 'unexpected', detail: 'y'.repeat(200) });
    expect(long?.text).toBe(`Slatio Sync stopped: integrity check failed (unexpected: ${'y'.repeat(80)})`);
    expect(noticeFor({ status: 'alarm' }, { reason: 'access-denied' })?.text).toBe('Slatio Sync stopped: integrity check failed (access-denied)');
    expect(noticeFor({ status: 'alarm' }, { reason: 'secret/path' })?.text).toBe('Slatio Sync stopped: integrity check failed (integrity)');
  });

  it('drops an alarm detail that contains a path from the toast', () => {
    expect(noticeFor({ status: 'alarm' }, { reason: 'unexpected', detail: 'notes/private.md: boom' })?.text).toBe('Slatio Sync stopped: integrity check failed (unexpected)');
    expect(noticeFor({ status: 'alarm' }, { reason: 'storage', detail: 'EACCES notes/private.md' })?.text).toBe('Slatio Sync stopped: could not save local sync state (storage error)');
  });

  it('never puts a path in a toast', () => {
    const results = [
      noticeFor({ status: 'brake', paths: { deleted: ['notes/a.md'], edited: ['notes/b.md'], added: ['notes/c.md'] } }, { reason: 'notes/d.md', detail: 'notes/e.md' }),
      noticeFor({ status: 'alarm' }, { reason: 'unexpected', detail: 'notes/f.md' }),
      noticeFor({ status: 'alarm' }, { reason: 'storage', detail: 'notes/g.md' }),
    ];
    for (const notice of results) expect(notice?.text).not.toContain('/');
  });

  it('keeps the copy and repair notices unchanged', () => {
    expect(COPIED_NOTICE).toBe('This vault folder was copied from another device. Pair it again.');
    expect(REPAIR_NOTICE).toBe('This vault needs to be paired again.');
    expect(COPIED_NOTICE).not.toMatch(/Replace stored keys/);
    expect(REPAIR_NOTICE).not.toMatch(/Replace stored keys/);
  });
});

describe('toastDue', () => {
  it('allows one toast per cause every ten minutes', () => {
    const sent = new Map<string, number>();
    const now = 1_000_000;
    expect(toastDue(sent, 'brake', now)).toBe(true);
    expect(toastDue(sent, 'brake', now + 599_999)).toBe(false);
    expect(toastDue(sent, 'brake', now + 600_000)).toBe(true);
    expect(toastDue(sent, 'revoked', now + 1)).toBe(true);
  });
});
