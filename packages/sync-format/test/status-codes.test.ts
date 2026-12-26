// Approved status codes (docs/STATUS-CHANNEL.md section 7) and docKind routing of reserved status ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docKind } from '../src/documents.js';
import { ACTION_NEEDED_CODES, SECURITY_CODES, parseNotices } from '../src/status.js';

const ID16 = 'zch6ghca5gaznm6v2ciutcbg5i';
const msg = (type: string, code: string) => ({ id: ID16, type, params: { code }, createdAt: '2026-11-26T08:00:00Z', expiresAt: '2026-12-26T08:00:00Z' });

test('approved codes are the four owner codes per type', () => {
  assert.deepEqual([...ACTION_NEEDED_CODES], ['plugin_too_old', 'notes_held_back']);
  assert.deepEqual([...SECURITY_CODES], ['device_paired', 'server_data_check_failed']);
});

test('approved codes pass as notices; a code under the other type is ignored', () => {
  for (const code of ACTION_NEEDED_CODES) assert.deepEqual(parseNotices({ v: 1, messages: [msg('action_needed', code)] }).map(n => n.params), [{ code }]);
  for (const code of SECURITY_CODES) assert.deepEqual(parseNotices({ v: 1, messages: [msg('security', code)] }).map(n => n.params), [{ code }]);
  assert.deepEqual(parseNotices({ v: 1, messages: [msg('action_needed', 'device_paired')] }), []);
  assert.deepEqual(parseNotices({ v: 1, messages: [msg('security', 'plugin_too_old')] }), []);
});

test('docKind skips every sm:, st: and sn: id whatever its t', () => {
  for (const id of ['sm:slatio', `st:${ID16}`, 'sn:all', `sn:${ID16}`, 'sm:other']) {
    for (const t of ['h', 'cp', 'f', 'c', 'kw', 'cpp', 'sm', 'st', 'sn', 'x', undefined]) {
      assert.equal(docKind({ _id: id, t, v: 1 } as never), 'skip', `${id} t=${String(t)}`);
    }
  }
});
