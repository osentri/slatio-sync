// Owner wording for the approved status codes (docs/STATUS-CHANNEL.md section 7).
import { describe, expect, it } from 'vitest';
import { CODE_WORDING, messageRow } from '../src/notices.js';

const ID16 = 'zch6ghca5gaznm6v2ciutcbg5i';
const row = (type: 'action_needed' | 'security', code: string) =>
  messageRow({ id: ID16, type, params: { code }, createdAt: '2026-11-26T08:00:00Z', expiresAt: '2026-12-26T08:00:00Z' }, CODE_WORDING);

describe('approved status codes', () => {
  it('shows the owner wording for each approved code', () => {
    expect(row('action_needed', 'plugin_too_old')).toEqual({ id: ID16, type: 'action_needed', title: 'Update Slatio Sync on this device.', sub: '', needsYou: true });
    expect(row('action_needed', 'notes_held_back')).toEqual({ id: ID16, type: 'action_needed', title: 'Some notes are held back by a safety check. Ask your admin to open Slatio.', sub: '', needsYou: true });
    expect(row('security', 'device_paired')).toEqual({ id: ID16, type: 'security', title: 'A new device was paired with this vault. If you did not expect it, tell your admin.', sub: '', needsYou: false });
    expect(row('security', 'server_data_check_failed')).toEqual({ id: ID16, type: 'security', title: 'The sync database failed a safety check (it looks older or changed). Ask your admin before relying on sync.', sub: '', needsYou: false });
  });

  it('shows no row for a code under the other type or an unknown code', () => {
    expect(row('security', 'plugin_too_old')).toBeNull();
    expect(row('action_needed', 'device_paired')).toBeNull();
    expect(row('action_needed', 'made_up')).toBeNull();
  });
});
