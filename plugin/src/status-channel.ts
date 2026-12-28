// Device status channel (docs/STATUS-CHANNEL.md sections 4 to 8). Write-only towards st:<deviceId>, read-only for sn:.
// Never awaited by pull, push or scan, and never inside their serial queue. Its failures change nothing else.
import { importAuthorityPublic } from '../../packages/sync-format/src/keys.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { MARKER_ID, MAX_ACK, MAX_SEQ, openNotices, openStatus, sealStatus, verifyMarker, type DeviceStatus, type Notice as SignedNotice, type StatusReason, type StatusState } from '../../packages/sync-format/src/status.js';
import { CouchError } from './couch.js';
import type { CouchClient } from './couch.js';
import { seenStore, type FileStore } from './file-store.js';
import { CODE_WORDING, messageRow, type CodeWording, type MessageRow } from './notices.js';
import type { StatusSnapshot } from './status.js';
import { isRecord } from './is-record.js';

export const CHANNEL_FILE = 'status-channel.json';
const DEBOUNCE_MS = 5_000;
const TIMEOUT_MS = 5_000;
const MIN_WRITE_S = 300;
const DAILY_CAP = 300;
const MAX_FAILURES = 5;
const HOUR_MS = 3_600_000;
const MARKER_TTL_MS = HOUR_MS;
const NOTICE_EVERY_MS = 900_000;
// Slatio accepts a status seq at most this far above the last accepted one.
const MAX_JUMP = 10_000;
// shortcut: a stored seq at or above this is never adopted; a device at the 300-a-day cap cannot reach it, so a planted value is ignored, not followed. Upgrade if the write cap rises.
const ADOPT_CEILING = 1_000_000_000;
// Expiry prunes the remembered ids first. This bound is a safety only: far above the 10 notices per document a host sends.
const SHOWN_MAX = 200;
const LOG_MAX = 20;

/** Panel state plus the two counts the panel does not show. */
export type ChannelInput = StatusSnapshot & { skippedLarge: number };
type Mapped = { state: StatusState; reason: StatusReason | null };
type LogEntry = { at: string; state: StatusState; reason: StatusReason | null };
type Remembered = { id: string; exp: number };

const STATE_OF: Partial<Record<StatusSnapshot['state'], StatusState>> = { synced: 'ok', syncing: 'work', waiting: 'wait', attention: 'attn', stopped: 'stop' };

/** Our state and reason as the contract's. Off (null) writes nothing. Reasons only where the contract lists one. */
export function statusFor(input: ChannelInput): Mapped | null {
  const state = STATE_OF[input.state];
  if (!state) return null;
  let reason: StatusReason | null = null;
  if (state === 'wait' || state === 'attn' || state === 'stop') {
    reason = input.trustReason !== null ? 'integrity'
      : !input.storageOk ? 'storage'
        : input.restoreReason !== null ? 'needs_repair'
          : input.brake ? 'brake'
            : input.kept.length > 0 ? 'conflicts'
              : input.transient ? 'offline' : null;
  }
  return { state, reason };
}

/** The document as the signed format sees it: CouchDB's _rev is not part of the signed or sealed fields. */
const plain = (doc: Record<string, unknown>): Doc => { const { _rev: _ignored, ...rest } = doc; return rest; };

const brakeFiles = (input: ChannelInput): number => input.brake ? (input.brake.deleted ?? 0) + (input.brake.edited ?? 0) + (input.brake.added ?? 0) : 0;
const iso = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const kindOf = (error: unknown): string => error instanceof CouchError ? error.kind : error instanceof Error ? error.name : 'unknown';
const sameMapped = (a: Mapped, b: Mapped | null): boolean => b !== null && a.state === b.state && a.reason === b.reason;
const fingerprintOf = (m: Mapped, input: ChannelInput, gen: number, ack: string[]): string =>
  JSON.stringify([m.state, m.reason, input.pendingCount, input.kept.length, brakeFiles(input), input.skippedLarge, gen, ack]);

/** Device-local channel state: seq, the shown and dismissed notice ids, the log ring, and the write cadence and cap. */
interface Saved {
  seq: number;
  shown: Remembered[];
  dismissed: Remembered[];
  log: LogEntry[];
  last: Mapped | null;
  written: { key: string; fp: string; at: number } | null;
  day: string;
  today: number;
  failures: number;
  retryAt: number;
  noticeAt: number | null;
}
const fresh = (): Saved => ({ seq: 0, shown: [], dismissed: [], log: [], last: null, written: null, day: '', today: 0, failures: 0, retryAt: 0, noticeAt: null });

class ChannelTimeout extends Error {
  constructor() { super('timeout'); this.name = 'ChannelTimeout'; }
}

export interface StatusChannelDeps {
  couch: Pick<CouchClient, 'getDoc' | 'putDoc'>;
  deviceId: string;
  vid: Uint8Array;
  /** Raw authority public key, pinned at pairing. */
  authorityPublic: Uint8Array;
  vaultKey(kid: string): Uint8Array;
  /** The active key id from the trusted header, or null before one is checked. */
  activeKid(): string | null;
  plugin: string;
  platform: string;
  /** Current panel state and skippedLarge. Pure read. */
  read(): ChannelInput;
  files: FileStore;
  onMessages(rows: MessageRow[]): void;
  /** Called once for each security notice, the first time it is shown. */
  onShow?(row: MessageRow): void;
  now?(): number;
  timers?: { set(fn: () => void, ms: number): unknown; clear(timer: unknown): void };
  log?: { warn(event: string, fields?: object): void };
  /** Test seam for the notice opener. */
  openNotices?: typeof openNotices;
  /** Plugin wording per code. Defaults to the approved codes in notices.ts. */
  codeWording?: CodeWording;
}

export interface StatusChannel {
  /** Called on every panel update. Starts the 5 s debounce when the state or reason changed. */
  observe(): void;
  /** Called after a sync cycle. Reads notices when due and writes when the cadence allows. */
  cycle(): Promise<void>;
  dismiss(id: string): Promise<void>;
  stop(): void;
}

async function loadSaved(files: FileStore): Promise<Saved> {
  const text = await files.read(CHANNEL_FILE);
  if (text === null) return fresh();
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return fresh();
    // A damaged entry is dropped alone; the rest of the saved list still counts.
    const remembered = (list: unknown): Remembered[] => Array.isArray(list)
      ? list.filter((s: unknown): s is Remembered => typeof s === 'object' && s !== null && 'id' in s && typeof s.id === 'string' && 'exp' in s && typeof s.exp === 'number')
      : [];
    return { ...fresh(), ...parsed, shown: remembered(parsed.shown), dismissed: remembered(parsed.dismissed) };
  }
  catch { return fresh(); }
}

export function createStatusChannel(deps: StatusChannelDeps): StatusChannel {
  const now = (): number => (deps.now ? deps.now() : Date.now());
  const timers = deps.timers ?? { set: (fn: () => void, ms: number) => window.setTimeout(fn, ms), clear: (timer: unknown) => window.clearTimeout(timer as ReturnType<typeof setTimeout>) };
  const open = deps.openNotices ?? openNotices;
  const wording = deps.codeWording ?? CODE_WORDING;
  const loading = loadSaved(deps.files);
  loading.catch(() => undefined); // every task awaits it again and logs the failure
  let saved = fresh();
  let loaded = false;
  let stopped = false;
  let debounce: unknown;
  let marker: { at: number; seconds: number | null } | undefined;
  let authority: Promise<CryptoKey> | undefined;
  let messages: MessageRow[] = [];
  const expiry = new Map<string, number>(); // notice id to expiresAt, from the reads of this session
  let chain: Promise<void> = Promise.resolve();

  // Every task runs after the one before it, and never throws out: a failure is logged by kind only.
  const queue = (task: () => Promise<void>): Promise<void> => {
    const run = chain.then(async () => {
      if (stopped) return;
      try {
        if (!loaded) { saved = await loading; loaded = true; }
        await task();
      } catch (error) { deps.log?.warn('status.failed', { kind: kindOf(error) }); }
    });
    chain = run;
    return run;
  };
  const persist = async () => { if (!stopped) await deps.files.write(CHANNEL_FILE, JSON.stringify(saved)); };
  const ackIds = (): string[] => saved.shown.slice(-MAX_ACK).map(s => s.id);
  const deadline = <T>(promise: Promise<T>): Promise<T> => {
    let timer: unknown;
    const timeout = new Promise<never>((_, reject) => { timer = timers.set(() => reject(new ChannelTimeout()), TIMEOUT_MS); });
    return Promise.race([promise, timeout]).finally(() => timers.clear(timer));
  };
  const authorityKey = () => authority ??= importAuthorityPublic(deps.authorityPublic);
  /** Our own st: document: `raw` is its seq when it decrypts and is well formed, else null. A 404 is no document (raw null). Any other read error throws. */
  const readOwn = async (): Promise<{ raw: number | null; rev: string | undefined }> => {
    const doc = await deadline(deps.couch.getDoc(`st:${deps.deviceId}`));
    if (!doc) return { raw: null, rev: undefined };
    let raw: number | null = null;
    try { raw = (await openStatus(plain(doc), deps.vid, (kid) => deps.vaultKey(kid))).seq; }
    catch (error) { deps.log?.warn('status.seq.ignored', { kind: kindOf(error) }); }
    return { raw, rev: typeof doc._rev === 'string' ? doc._rev : undefined };
  };
  /** The stored seq that counts, or 0. Local is authoritative once above 0: a stored value above the ceiling, or more than MAX_JUMP above local, is ignored. */
  const adoptable = (raw: number | null, local: number): number =>
    raw !== null && raw < ADOPT_CEILING && (local === 0 || raw <= local + MAX_JUMP) ? raw : 0;
  /** The next seq, from the same rule on both the normal and the 409 path: above any adopted stored seq, and above local otherwise. */
  const nextSeq = (raw: number | null, local: number): number => Math.max(local, adoptable(raw, local)) + 1;
  const failed = async (at: number, event: string, kind: string): Promise<void> => {
    // Dropped: the next cycle sends fresh state. After five failures, one attempt an hour.
    saved.failures += 1;
    if (saved.failures >= MAX_FAILURES) saved.retryAt = at + HOUR_MS;
    deps.log?.warn(event, { kind });
    await persist();
  };
  const checkpointGen = (): Promise<number> => seenStore(deps.files).load().then(seen => seen.checkpoint?.gen ?? 0, () => 0);

  /** Seconds the marker asks for, or null when there is no valid marker. Re-read at most once an hour. */
  const markerSeconds = async (): Promise<number | null> => {
    if (marker && now() - marker.at < MARKER_TTL_MS) return marker.seconds;
    let doc: Awaited<ReturnType<typeof deps.couch.getDoc>>;
    try { doc = await deadline(deps.couch.getDoc(MARKER_ID)); }
    catch (error) {
      // Unreachable, 401, 403 or 5xx: keep the last verdict and ask again in an hour, as after a success.
      deps.log?.warn('status.marker.failed', { kind: kindOf(error) });
      marker = { at: now(), seconds: marker?.seconds ?? null };
      return marker.seconds;
    }
    let seconds: number | null = null;
    try { seconds = doc ? (await verifyMarker(plain(doc), await authorityKey())).minWriteSeconds : null; }
    catch (error) { deps.log?.warn('status.marker.invalid', { kind: kindOf(error) }); }
    marker = { at: now(), seconds };
    return seconds;
  };

  const put = async (doc: Doc, rev: string | undefined): Promise<void> => {
    if (stopped) return;
    await deadline(deps.couch.putDoc({ ...doc, _id: String(doc._id), ...(rev ? { _rev: rev } : {}) }));
  };

  const readNotices = async (at: number): Promise<void> => {
    const rows = new Map<string, MessageRow>();
    let complete = true;
    for (const id of [`sn:${deps.deviceId}`, 'sn:all']) {
      let doc: Awaited<ReturnType<typeof deps.couch.getDoc>>;
      try { doc = await deadline(deps.couch.getDoc(id)); }
      catch { complete = false; continue; }
      if (!doc) continue;
      let list: SignedNotice[];
      try { list = await open(plain(doc), deps.vid, (kid) => deps.vaultKey(kid), await authorityKey(), at); }
      catch (error) { deps.log?.warn('status.notice.ignored', { kind: kindOf(error) }); continue; }
      for (const notice of list) {
        expiry.set(notice.id, Date.parse(notice.expiresAt));
        const row = messageRow(notice, wording);
        if (row && !saved.dismissed.some(d => d.id === row.id)) rows.set(row.id, row);
      }
    }
    // A failed read keeps what the panel shows; the next read is due in 15 minutes either way.
    if (stopped || !complete) return;
    saved.shown = saved.shown.filter(s => s.exp > at);
    saved.dismissed = saved.dismissed.filter(s => s.exp > at);
    for (const row of rows.values()) {
      if (saved.shown.some(s => s.id === row.id)) continue;
      saved.shown = [...saved.shown, { id: row.id, exp: expiry.get(row.id) ?? 0 }].slice(-SHOWN_MAX);
      if (row.type === 'security') deps.onShow?.(row);
    }
    messages = [...rows.values()];
    deps.onMessages(messages);
    await persist();
  };

  const send = async (m: Mapped, input: ChannelInput, gen: number): Promise<void> => {
    const kid = deps.activeKid();
    if (!kid) return;
    const at = now();
    if (saved.failures >= MAX_FAILURES && at < saved.retryAt) return;
    if (saved.day !== dayOf(at)) Object.assign(saved, { day: dayOf(at), today: 0 });
    const local = saved.seq;
    let own: Awaited<ReturnType<typeof readOwn>>;
    try { own = await readOwn(); }
    catch (error) { await failed(at, 'status.seq.read.failed', kindOf(error)); return; }
    if (stopped) return;
    let seq = nextSeq(own.raw, local);
    if (seq > MAX_SEQ) { await failed(at, 'status.seq.exhausted', 'limit'); return; }
    const fp = fingerprintOf(m, input, gen, ackIds());
    saved.seq = seq;
    saved.today += 1;
    await persist();
    const base: Omit<DeviceStatus, 'seq'> = {
      v: 1, dev: deps.deviceId, client: 'obsidian-plugin', plugin: deps.plugin, platform: deps.platform, at: iso(at)!,
      state: m.state, reason: m.reason, lastPullAt: iso(input.lastPullAt), lastPushAt: iso(input.lastPushAt), checkpointGen: gen,
      pending: input.pendingCount, conflicts: input.kept.length, brakeFiles: brakeFiles(input), skippedLarge: input.skippedLarge,
      ack: ackIds(), log: saved.log,
    };
    const sealed = (n: number) => sealStatus(deps.vaultKey(kid), deps.vid, kid, { ...base, seq: n });
    try {
      try { await put(await sealed(seq), own.rev); }
      catch (error) {
        if (!(error instanceof CouchError && error.kind === 'conflict')) throw error;
        // Another write landed first: continue above the stored seq, and never write at or below it.
        const again = await readOwn();
        seq = nextSeq(again.raw, local);
        if (seq > MAX_SEQ) throw new Error('seq-exhausted');
        saved.seq = seq;
        await persist();
        await put(await sealed(seq), again.rev);
      }
    } catch (error) {
      await failed(at, 'status.write.failed', kindOf(error));
      return;
    }
    saved.failures = 0;
    saved.written = { key: `${m.state}|${m.reason ?? ''}`, fp, at };
    await persist();
  };

  const writeOnStateChange = async (): Promise<void> => {
    const input = deps.read();
    const m = statusFor(input);
    if (!m || (saved.written && saved.written.key === `${m.state}|${m.reason ?? ''}`)) return;
    if ((await markerSeconds()) === null) return;
    await send(m, input, await checkpointGen());
  };

  const cycleNow = async (): Promise<void> => {
    const input = deps.read();
    const m = statusFor(input);
    if (!m) return;
    const at = now();
    const seconds = await markerSeconds();
    if (seconds === null) return;
    if (saved.noticeAt === null || at - saved.noticeAt >= NOTICE_EVERY_MS) {
      saved.noticeAt = at;
      await readNotices(at);
    }
    const gen = await checkpointGen();
    const fp = fingerprintOf(m, input, gen, ackIds());
    // Idle: an ok device whose content did not change writes nothing.
    if (m.state === 'ok' && fp === saved.written?.fp) return;
    if (saved.today >= DAILY_CAP) return;
    if (saved.written && at - saved.written.at < Math.max(MIN_WRITE_S, seconds) * 1000) return;
    await send(m, input, gen);
  };

  return {
    observe(): void {
      void queue(async () => {
        const m = statusFor(deps.read());
        if (!m || sameMapped(m, saved.last)) return;
        saved.last = m;
        saved.log = [...saved.log, { at: iso(now())!, state: m.state, reason: m.reason }].slice(-LOG_MAX);
        await persist();
        if (stopped) return;
        timers.clear(debounce);
        debounce = timers.set(() => { void queue(writeOnStateChange); }, DEBOUNCE_MS);
      });
    },
    cycle: () => queue(cycleNow),
    dismiss(id: string): Promise<void> {
      return queue(async () => {
        const exp = expiry.get(id);
        if (exp !== undefined && !saved.dismissed.some(d => d.id === id)) saved.dismissed = [...saved.dismissed, { id, exp }].slice(-SHOWN_MAX);
        messages = messages.filter(row => row.id !== id);
        deps.onMessages(messages);
        await persist();
      });
    },
    stop(): void {
      stopped = true;
      timers.clear(debounce);
    },
  };
}

/** Unpair: the channel's device state goes. The server's st: and sn: documents are never deleted by the plugin. */
export const clearStatusChannel = (files: Pick<FileStore, 'remove'>): Promise<void> => files.remove(CHANNEL_FILE);
