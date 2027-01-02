import type { PullResult } from './pull.js';
import type { PushResult } from './push.js';
import type { Notice as SignedNotice } from '../../packages/sync-format/src/status.js';

type NoticeResult = PullResult | PushResult | { status: string; [key: string]: unknown };

export interface NoticeContext { reason?: string | null; detail?: string | null }
export interface Notice { cause: string; text: string; action?: { label: string; kind: 'pair' | 'open-panel' } }

export const REVOKED_NOTICE = 'This device was removed in Slatio. Pair it again to keep syncing.';
export const REKEY_NOTICE = 'Pair this device again: the vault key changed and this device cannot receive it. Remove the pairing first. Your files are kept and nothing is uploaded.';
export const COPIED_NOTICE = 'This vault folder was copied from another device. Pair it again.';
export const REPAIR_NOTICE = 'This vault needs to be paired again.';
export const BRAKE_NOTICE = 'Slatio Sync paused: a large change needs your review';
export const UNLISTED_OWN_WRITE_NOTICE = 'Slatio Sync saw a change it did not make. Open Sync status.';
const TOAST_GAP_MS = 600_000;

/** Toasts only the causes the user must act on or that answer a command. Everything else stays in the panel and the log. */
export function noticeFor(result: NoticeResult, ctx: NoticeContext): Notice | null {
  if (result.status === 'brake') return { cause: 'brake', text: BRAKE_NOTICE };
  if (result.status !== 'alarm') return null;
  if (ctx.reason === 'revoked') return { cause: 'revoked', text: REVOKED_NOTICE, action: { label: 'Pair again', kind: 'pair' } };
  if (ctx.reason === 'needs-pairing') return { cause: 'needs-pairing', text: REKEY_NOTICE };
  // A detail with a path in it stays out of the toast; it is still in the log and the panel.
  const detail = ctx.detail && !ctx.detail.includes('/') ? ctx.detail.slice(0, 80) : '';
  if (ctx.reason === 'storage') return { cause: 'stopped', text: `Slatio Sync stopped: could not save local sync state (${detail || 'storage error'})` };
  const reason = ctx.reason && /^[a-z0-9-]+$/.test(ctx.reason) ? ctx.reason : 'integrity';
  return { cause: 'stopped', text: `Slatio Sync stopped: integrity check failed (${reason}${detail ? `: ${detail}` : ''})` };
}

// ---- Server notices (docs/STATUS-CHANNEL.md section 7): the plugin owns every word ----

export interface MessageRow { id: string; type: string; title: string; sub: string; needsYou: boolean; dismissible?: boolean }
export type CodeWording = Record<'action_needed' | 'security', Record<string, { title: string; sub: string }>>;
/** Owner wording for the approved codes (STATUS-CHANNEL.md section 7). Any other code shows no row. */
export const CODE_WORDING: CodeWording = {
  action_needed: {
    plugin_too_old: { title: 'Update Slatio Sync on this device.', sub: '' },
    notes_held_back: { title: 'Some notes are held back by a safety check. Ask your admin to open Slatio.', sub: '' },
  },
  security: {
    device_paired: { title: 'A new device was paired with this vault. If you did not expect it, tell your admin.', sub: '' },
    server_data_check_failed: { title: 'The sync database failed a safety check (it looks older or changed). Ask your admin before relying on sync.', sub: '' },
  },
};

/** The row a notice shows as, or null when it has no wording (an unlisted code). */
export function messageRow(notice: SignedNotice, codes: CodeWording = CODE_WORDING): MessageRow | null {
  const { id, type, params } = notice;
  const base = { id, type, needsYou: type === 'action_needed' };
  if (type === 'update_available') return { ...base, title: `Slatio Sync ${params.version ?? ''} is available`, sub: 'Update the plugin the way you installed it.' };
  if (type === 'maintenance') {
    const local = (iso: string | undefined) => new Date(iso ?? '').toLocaleString();
    return { ...base, title: 'Slatio maintenance', sub: `From ${local(params.from)} to ${local(params.until)}.` };
  }
  if (type !== 'action_needed' && type !== 'security') return null;
  const table = codes[type];
  const code = params.code ?? '';
  return Object.hasOwn(table, code) ? { ...base, title: table[code]!.title, sub: table[code]!.sub } : null;
}

/** True when this cause has not toasted in the last ten minutes; records the toast when it is due. */
export function toastDue(sent: Map<string, number>, cause: string, now: number): boolean {
  const last = sent.get(cause);
  if (last !== undefined && now - last < TOAST_GAP_MS) return false;
  sent.set(cause, now);
  return true;
}
