import { PAIR_REFUSED, redactPairingError } from './pair-glue.js';
import { isRecord } from './is-record.js';
import { authProof, b64u, exportPublicRaw, formatCode, fromB64u, generateDeviceKey, openBundle, pairCommit, pairContext, pairSecrets, parsePairLink } from '../../packages/sync-format/src/index.js';

export interface PairClientDeps {
  link: string;
  deviceName: string;
  platform: 'macos' | 'ios' | 'other';
  http: (req: { url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json: unknown }>;
  confirmHost: (host: string) => Promise<boolean>;
  showCode: (formatted: string) => void;
  alreadyPaired: () => boolean;
  /** The device's vault binding id, '' when it has none. The device never creates one: Slatio assigns it at the first binding and the bundle carries it. */
  ovid?: string;
  /** The folder's binding from data.json when other devices are listed for it; a different bundle vault or binding is refused before any write. */
  folderBinding?: { vaultId: string; ovid: string };
  /** Obsidian vault name, display only on the Slatio side. */
  obsidianVaultName?: () => string;
  store: {
    setSecret(name: 'password' | 'vaultKeys' | 'authorityPublic', value: string, vaultId: string): { ok: boolean; error?: string };
    rollbackSecret(name: 'password' | 'vaultKeys' | 'authorityPublic', vaultId: string): void;
    saveDeviceKey?(deviceId: string, privateKey: CryptoKey): void | Promise<void>;
    saveSettings(s: { slatioUrl: string; vaultId: string; couchUrl: string; database: string; user: string; deviceId: string; deviceName: string; vaultName: string; activeKid: string; ovid: string }): void | Promise<void>;
    seedRemembered(floor: { headerGen: number; checkpointGen: number; checkpointDigest: string; checkpointV: 1 | 2 } | null, ovid: string): void | 'ok' | 'fork' | Promise<void | 'ok' | 'fork'>;
    restoreRemembered(): void | Promise<void>;
  };
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export type PairFailure = 'checkpoint_fork' | 'refused' | 'already_paired' | 'link_invalid' | 'unavailable' | 'denied' | 'expired' | 'bundle_invalid' | 'binding_mismatch' | 'network' | 'internal' | 'aborted' | 'rate_limited' | 'storage_failed' | 'key_refused' | 'server_outdated';
export type PairResult = { ok: true; binding: 'assigned' | 'kept' } | { ok: false; reason: PairFailure; detail?: string };
const fail = (reason: PairFailure, detail?: string): PairResult => ({ ok: false, reason, ...(detail ? { detail } : {}) });
/** Strips control, bidi and zero-width characters, keeps 64 characters: the Slatio side shows it as plain text. */
const displayName = (text: string) => [...text.replace(/[\p{Cc}\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu, '')].slice(0, 64).join('').trim();
/** A server reply as a record when it is an object, else {}: reads of its fields stay typed and checked by the caller. */
const asRecord = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
function serverCode(json: unknown): string {
  const { error } = asRecord(json);
  return typeof error === 'string' && /^[a-z_]{1,40}$/.test(error) ? ` ${error}` : '';
}
function requestCause(json: unknown): string {
  const { cause, message } = asRecord(json);
  return typeof cause === 'string' && /^[A-Za-z_$][\w$]{0,39}$/.test(cause) ? ` request failed (${cause}${typeof message === 'string' && message ? `: ${redactPairingError(message).slice(0, 120)}` : ''})` : '';
}

class Forked extends Error {}
// A keys refusal is shown as its own text: it is longer than the detail a generic failure keeps.
class KeysRefused extends Error {}
class Aborted extends Error {}
function validUtcExpiry(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const year = Number(y), month = Number(mo), day = Number(d), hour = Number(h), minute = Number(mi), second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}
async function deadline<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
  if (signal?.aborted) throw new Aborted();
  let timer: number | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error('request timeout')), timeoutMs);
    if (signal) {
      onAbort = () => reject(new Aborted());
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try { return await Promise.race([promise, stopped]); }
  finally {
    if (timer) window.clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export async function pairWithSlatio(deps: PairClientDeps): Promise<PairResult> {
  if (deps.alreadyPaired()) return fail('already_paired');
  let link;
  try { link = parsePairLink(deps.link); } catch { return fail('link_invalid'); }
  let host: string;
  try { host = new URL(link.u).host; } catch { return fail('link_invalid'); }
  try { if (!(await deps.confirmHost(host))) return fail('refused'); } catch { return fail(deps.signal?.aborted ? 'aborted' : 'refused'); }
  if (deps.signal?.aborted) return fail('aborted');
  let stage = 'generate key';
  try {
    const eph = await generateDeviceKey();
    stage = 'export key';
    const dpk = await exportPublicRaw(eph.publicKey);
    // Pairing protocol 2 (docs/PAIRING.md 4.2): the claim carries only a commitment to dpk and nd; they are revealed
    // after Slatio has fixed its key. Claim and reveal are each sent once: a retry would give a party in the middle another try.
    const nd = crypto.getRandomValues(new Uint8Array(32)), token = fromB64u(link.t);
    // The long-term key: Slatio wraps later vault keys to its public half (docs/FORMAT.md section 9).
    const longTerm = await generateDeviceKey();
    const lpk = b64u(await exportPublicRaw(longTerm.publicKey));
    const ovname = displayName(deps.obsidianVaultName?.() ?? '');
    const info = { name: deps.deviceName, platform: deps.platform, lpk, ...(deps.ovid ? { ovid: deps.ovid } : {}), ...(ovname ? { ovname } : {}) };
    stage = 'commit';
    const commit = await pairCommit({ token, dpk, nd, ...info });
    stage = 'claim';
    let claimed: { status: number; json: unknown };
    try {
      claimed = await deadline(deps.http({ url: `${link.u}/sync/pair/claim`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pv: 2, t: link.t, c: b64u(commit), ...info }) }), deps.signal);
    } catch (error) { if (error instanceof Aborted) return fail('aborted'); return fail('network', 'claim: no response'); }
    // A server without protocol 2 refuses a claim without dpk as bad_request; nothing was revealed.
    const claimedBody = asRecord(claimed.json);
    if (claimed.status === 400 && claimedBody.error === 'bad_request') return fail('server_outdated');
    if (claimed.status === 404) return fail('unavailable');
    if (claimed.status === 429) return fail('rate_limited');
    if (claimed.status === 409 && claimedBody.error === 'binding_mismatch') return fail('binding_mismatch');
    if (claimed.status !== 200) return fail('network', claimed.status === 0 ? `claim: no response${requestCause(claimed.json)}` : `claim: HTTP ${claimed.status}${serverCode(claimed.json)}`);
    if (claimedBody.pv !== 2) return fail('server_outdated');
    const { sid: sidText, spk: spkText, exp: expText } = claimedBody;
    if (typeof sidText !== 'string' || typeof spkText !== 'string' || typeof expText !== 'string') return fail('unavailable');
    let sid: Uint8Array, spk: Uint8Array;
    const exp = validUtcExpiry(expText);
    if (exp === null || exp > deps.now() + 11 * 60_000 || exp <= deps.now()) return fail('unavailable');
    try {
      sid = fromB64u(sidText);
      spk = fromB64u(spkText);
      if (sid.length !== 16 || b64u(sid) !== sidText || spk.length !== 65 || spk[0] !== 4 || b64u(spk) !== spkText) return fail('unavailable');
    } catch { return fail('unavailable'); }
    stage = 'derive secrets';
    await crypto.subtle.importKey('raw', new Uint8Array(spk).buffer, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const keys = await pairSecrets({ ownPrivate: eph.privateKey, otherPublicRaw: spk, token, sid, dpk, spk, commit });
    const ctx = pairContext(sid, dpk, spk, commit);
    stage = 'reveal';
    let revealed: { status: number; json: unknown };
    try {
      revealed = await deadline(deps.http({ url: `${link.u}/sync/pair/reveal`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: link.t, sid: sidText, dpk: b64u(dpk), nd: b64u(nd) }) }), deps.signal);
    } catch (error) { if (error instanceof Aborted) return fail('aborted'); return fail('network', 'reveal: no response'); }
    if (revealed.status === 404) return fail('unavailable');
    if (revealed.status === 429) return fail('rate_limited');
    // Only 204 counts: the reply body is ignored, so a sid or spk in it cannot change the keys.
    if (revealed.status !== 204) return fail('network', revealed.status === 0 ? `reveal: no response${requestCause(revealed.json)}` : `reveal: HTTP ${revealed.status}${serverCode(revealed.json)}`);
    if (deps.signal?.aborted) return fail('aborted');
    deps.showCode(formatCode(keys.code));
    let allowed: Record<string, unknown> | undefined, sawError = false, lastPollDetail: string | undefined, rateDelay = 2_000;
    while (deps.now() < exp) {
      if (deps.signal?.aborted) return fail('aborted');
      let delay = 2_000;
      stage = 'poll';
      try {
        const proof = await authProof(keys.kAuth, 'result', sid);
        let response: { status: number; json: unknown } | undefined;
        try { response = await deadline(deps.http({ url: `${link.u}/sync/pair/result?sid=${encodeURIComponent(sidText)}`, method: 'GET', headers: { Authorization: `Pair ${b64u(proof)}` } }), deps.signal); }
        catch (error) { if (error instanceof Aborted) return fail('aborted'); sawError = true; lastPollDetail = 'result poll: no response'; }
        if (response) {
        if (response.status === 404) return fail('unavailable');
        if (response.status === 429) { sawError = true; lastPollDetail = 'result poll: HTTP 429' + serverCode(response.json); delay = rateDelay; rateDelay = Math.min(rateDelay * 2, 10_000); }
        else if (response.status < 200 || response.status >= 300) { sawError = true; lastPollDetail = response.status === 0 ? `result poll: no response${requestCause(response.json)}` : `result poll: HTTP ${response.status}${serverCode(response.json)}`; }
        else {
          sawError = false;
          lastPollDetail = undefined;
          rateDelay = 2_000;
          const reply = asRecord(response.json);
          if (reply.state === 'denied') return fail('denied');
          if (reply.state === 'expired') return fail('expired');
          if (reply.state === 'allowed') { allowed = reply; break; }
        }
        }
      } catch (error) {
        if (error instanceof Aborted) return fail('aborted');
        throw error;
      }
      if (deps.now() >= exp) break;
      stage = 'poll';
      try { await deadline(deps.sleep(Math.min(delay, exp - deps.now()), deps.signal), deps.signal, Math.max(20_000, Math.min(delay, exp - deps.now()) + 1)); }
      catch (error) { if (error instanceof Aborted || deps.signal?.aborted) return fail('aborted'); return fail('network', 'result poll: no response'); }
    }
    if (!allowed) return sawError ? fail('network', lastPollDetail ?? 'result poll: no response until expiry') : fail('expired');
    stage = 'open bundle';
    let bundle;
    try {
      // A non-text n or ct is refused here as a bad bundle, the same outcome as openBundle rejecting it.
      const { n, ct } = allowed;
      if (typeof n !== 'string' || typeof ct !== 'string') throw new Error('bundle envelope is not text');
      bundle = await openBundle(keys.kSeal, ctx, n, ct);
    }
    catch (error) { return fail('bundle_invalid', error instanceof Error && error.message.includes('unsupported bundle version') ? 'unsupported bundle version: update the plugin or the server' : undefined); }
    if (deps.signal?.aborted) return fail('aborted');
    // Defense in depth: the server checks this at claim. A device keeps its own binding, so nothing is stored on a mismatch.
    if (deps.ovid && bundle.ovid !== deps.ovid) return fail('bundle_invalid', 'vault binding does not match this device');
    const folder = deps.folderBinding;
    if (folder && ((folder.vaultId !== '' && folder.vaultId !== bundle.vid) || (folder.ovid !== '' && folder.ovid !== bundle.ovid))) return fail('binding_mismatch');
    const settings = { slatioUrl: link.u, vaultId: bundle.vid, couchUrl: bundle.couch.url, database: bundle.couch.db, user: bundle.couch.user, deviceId: bundle.deviceId, deviceName: deps.deviceName, vaultName: bundle.vaultName, activeKid: bundle.activeKid, ovid: bundle.ovid };
    const writes: Array<['vaultKeys'|'authorityPublic'|'password', string]> = [
      ['vaultKeys', JSON.stringify(bundle.keys)], ['authorityPublic', bundle.authorityPublic], ['password', bundle.couch.password],
    ];
    const written: Array<'vaultKeys'|'authorityPublic'|'password'> = [];
    let seeded = false;
    stage = 'store';
    try {
      for (const [name, value] of writes) {
        if (deps.signal?.aborted) throw new Aborted();
        const stored = deps.store.setSecret(name, value, bundle.vid);
        if (!stored?.ok) { console.warn('[slatio-sync] pairing secret rejected', name); if (stored?.error === PAIR_REFUSED) throw new KeysRefused(); throw new Error(`secret storage failed (${name}): ${stored?.error ?? 'no reason given'}`); }
        written.push(name);
      }
      if (deps.signal?.aborted) throw new Aborted();
      seeded = true;
      if ((await deps.store.seedRemembered(bundle.floor, bundle.ovid)) === 'fork') throw new Forked();
      if (deps.signal?.aborted) throw new Aborted();
      await deps.store.saveDeviceKey?.(bundle.deviceId, longTerm.privateKey);
      // The claim is the last step that can fail: once saveSettings returns, the pairing is committed and nothing below throws.
      await deps.store.saveSettings(settings);
    } catch (error) {
      if (seeded) { try { await deps.store.restoreRemembered(); } catch { /* best effort rollback */ } }
      for (const name of written) { try { deps.store.rollbackSecret(name, bundle.vid); } catch { /* best effort rollback */ } }
      if (error instanceof Forked) return fail('checkpoint_fork');
      if (error instanceof KeysRefused) return fail('key_refused');
      if (error instanceof Aborted || deps.signal?.aborted) return fail('aborted');
      throw error;
    }
    let ackError: string | undefined;
    try {
      const ack = await deadline(deps.http({ url: `${link.u}/sync/pair/ack`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: sidText, proof: b64u(await authProof(keys.kAuth, 'ack', sid)) }) }), deps.signal);
      if (ack.status < 200 || ack.status >= 300) ackError = ack.status === 0 ? `ack: no response${requestCause(ack.json)}` : `ack: HTTP ${ack.status}${serverCode(ack.json)}`;
    } catch (error) { ackError = `ack: no response${error instanceof Error ? ` (${error.name})` : ''}`; }
    void ackError; // Ack is best effort; retain only its safe diagnostic locally.
    return { ok: true, binding: deps.ovid ? 'kept' : 'assigned' };
  } catch (error) {
    if (error instanceof Aborted || deps.signal?.aborted) return fail('aborted');
    const e = error instanceof Error ? error : new Error(String(error));
    return fail('internal', redactPairingError(`internal error at ${stage}: ${e.name}: ${e.message}`));
  }
}
