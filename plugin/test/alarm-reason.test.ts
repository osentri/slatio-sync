import { describe, expect, it } from 'vitest';
import { unexpectedReason } from '../src/trust.js';
import { noticeFor } from '../src/notices.js';

const ctx = { now: 0 };

describe('alarm reason for a local failure', () => {
  it.each([
    'Destination file already exists!',
    'ENOENT: no such file or directory, open x',
    'EACCES: permission denied',
    'EEXIST: file exists',
    'ENOSPC: no space left on device',
  ])('labels "%s" as storage', message => {
    expect(unexpectedReason(new Error(message))).toBe('storage');
  });

  it('keeps unexpected for other errors', () => {
    expect(unexpectedReason(new TypeError('boom'))).toBe('unexpected');
    expect(unexpectedReason('not an error')).toBe('unexpected');
  });

  it('tells the user that local state could not be saved', () => {
    expect(noticeFor({ status: 'alarm' }, { ...ctx, reason: 'storage', detail: 'Error: Destination file already exists!' })?.text)
      .toBe('Slatio Sync stopped: could not save local sync state (Error: Destination file already exists!)');
  });
});
