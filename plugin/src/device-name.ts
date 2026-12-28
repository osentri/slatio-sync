// Two-way device name (docs/PAIRING.md, Rename). Slatio and this plugin hold one name per device.
// Apply stores pendingRename; the next sync sends it. The newest `at` wins: Slatio answers 409 with its newer name.
import { basicAuth } from './couch.js';
import type { Transport } from './transport.js';
import { isRecord } from './is-record.js';

export const NAME_MAX = 64;
export type PendingRename = { name: string; at: number };
export interface NameState { deviceName: string; nameAt?: number | undefined; pendingRename?: PendingRename | undefined }
export interface NameLink { pairingHost: string; vaultId: string; deviceId: string; login: string; password: string }
export type NameLog = (event: string, fields: { status: number }) => void;

/** Slatio's stripLabel (src/sync/pairing/sessions.ts): the same rule, no cut. Keep in step with the server. */
export function sanitizeDeviceName(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⠀]/gu, '').replace(/\s+/gu, ' ').trim();
}

/** Slatio refuses a rename that is empty or longer than 64 code points after cleaning. Nothing is cut. */
export function nameProblem(name: string): 'empty' | 'long' | null {
  if (name === '') return 'empty';
  return [...name].length > NAME_MAX ? 'long' : null;
}

/** Apply from the settings field. The agreed name (deviceName) changes only when Slatio accepts the send. A refused name is stored nowhere. */
export function applyDeviceName<T extends NameState>(state: T, draft: string, now: number): { ok: true; state: T } | { ok: false; notice: string } {
  const name = sanitizeDeviceName(draft);
  const problem = nameProblem(name);
  if (problem === 'empty') return { ok: false, notice: 'Enter a device name before you apply it.' };
  if (problem === 'long') return { ok: false, notice: `Name is too long: ${NAME_MAX} characters at most.` };
  return { ok: true, state: { ...state, pendingRename: { name, at: now } } };
}

/** Merges a finished send into the settings that are current now. A pending rename applied during the send is kept; the agreed name and nameAt always move forward. */
export function settleRename<T extends NameState>(current: T, sent: PendingRename | undefined, next: NameState): T {
  if (current.pendingRename === sent) return { ...current, deviceName: next.deviceName, nameAt: next.nameAt, pendingRename: next.pendingRename };
  return (next.nameAt ?? 0) > (current.nameAt ?? 0) ? { ...current, deviceName: next.deviceName, nameAt: next.nameAt } : current;
}

/** The base address for the stored host, with the path when Slatio is served under one. HTTPS only; plain HTTP is allowed for a loopback test server. Null when the stored value is anything else. */
export function renameBase(pairingHost: string): string | null {
  let url: URL;
  try { url = new URL(`https://${pairingHost}`); } catch { return null; }
  if (url.host + url.pathname.replace(/\/+$/, '') !== pairingHost) return null;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return `${loopback ? 'http' : 'https'}://${pairingHost}`;
}

/** A server name is adopted only when it is a valid name; Slatio never sends an over-long one. */
const adopt = (json: unknown): { name: string; nameAt: number } | null => {
  if (!isRecord(json)) return null;
  const { name: raw, nameAt } = json;
  if (typeof raw !== 'string' || typeof nameAt !== 'number' || !Number.isSafeInteger(nameAt) || nameAt < 0) return null;
  const name = sanitizeDeviceName(raw);
  return nameProblem(name) ? null : { name, nameAt };
};

/** One sync step: send a pending name, then (when nothing is pending) adopt a newer name from Slatio. A network error or 401/429/5xx keeps the pending name. */
export async function syncDeviceName(state: NameState, link: NameLink, transport: Transport, log: NameLog = () => undefined): Promise<NameState> {
  const base = renameBase(link.pairingHost);
  if (!base) return state;
  const url = `${base}/sync/device/${encodeURIComponent(link.vaultId)}/${encodeURIComponent(link.deviceId)}/name`;
  const headers = { Authorization: basicAuth(link.login, link.password), Accept: 'application/json', 'Content-Type': 'application/json' };
  const { pendingRename: _sent, ...rest } = state;
  let next: NameState = state;
  const pending = state.pendingRename;
  // Never send a name Slatio refuses (a stored value that was not checked on the way in is dropped, not sent).
  if (pending && nameProblem(pending.name)) return { ...rest };
  if (pending) {
    let res: { status: number; json: unknown };
    try { res = await transport.request({ url, method: 'PUT', headers, body: JSON.stringify({ name: pending.name, at: pending.at }) }); }
    catch { return state; }
    log('rename.put', { status: res.status });
    if (res.status === 204) next = { ...rest, deviceName: pending.name, nameAt: pending.at };
    else if (res.status === 409 && adopt(res.json)) { const server = adopt(res.json)!; next = { ...rest, deviceName: server.name, nameAt: server.nameAt }; }
    else if (res.status === 404 || res.status === 400) return { ...rest }; // 404: no active device record, stop; 400: refused, do not retry
    else return state; // 401, 429, 5xx, no response: keep the pending name for the next sync
  }
  let got: { status: number; json: unknown };
  try { got = await transport.request({ url, method: 'GET', headers }); }
  catch { return next; }
  const server = got.status === 200 ? adopt(got.json) : null;
  return server && server.nameAt > (next.nameAt ?? 0) ? { ...next, deviceName: server.name, nameAt: server.nameAt } : next;
}
