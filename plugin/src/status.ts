import type { FileStore } from './file-store.js';
import type { BrakeItem } from './pull-context.js';
import type { MessageRow } from './notices.js';

export type StatusState = 'synced' | 'syncing' | 'waiting' | 'attention' | 'stopped' | 'off';
export const STATE_WORDS: Record<StatusState, string> = { synced: 'Synced', syncing: 'Syncing', waiting: 'Waiting', attention: 'Needs you', stopped: 'Stopped', off: 'Off' };
/** A pull longer than this shows Syncing; a quick 30 s poll never does. */
export const PULL_SYNCING_MS = 1000;

export interface BrakeHold {
  source: 'scan' | 'pull';
  /** Scan brakes: held counts. Pull brakes: deleted and changed (edited) counts from the engine's brake items. */
  deleted?: number; edited?: number; added?: number;
  paths: { deleted: string[]; edited: string[]; added: string[] };
  /** Pull brakes only: the record keys Apply changes approves, exactly as the engine reported them. */
  keys?: string[];
  /** Scan brakes only: false when the vault lists no files or the listing is unstable, so no Send button. */
  canSend?: boolean;
  /** Scan brakes only: set when a Send changes press found held paths the dialog had not shown. */
  changed?: boolean;
  /** Scan brakes only: content hash of each held edited and added path, as the dialog drew it. Never logged. */
  hashes?: Record<string, string>;
}
export interface KeptEntry { path: string; copyPath: string; at: number }

/** The pull brake the panel and dialog show. changed marks a list that moved since the dialog was drawn. */
export function pullBrakeHold(items: BrakeItem[], changed: boolean): BrakeHold {
  const deleted = items.filter(item => item.action === 'delete').map(item => item.path);
  const edited = items.filter(item => item.action === 'change').map(item => item.path);
  return { source: 'pull', deleted: deleted.length, edited: edited.length, paths: { deleted, edited, added: [] }, keys: items.map(item => item.key), changed };
}

export interface StatusData {
  paired: boolean;
  /** Folder copied from another device, or the vault needs pairing again. */
  copied: boolean;
  /** Trust alarm reason; null when trusted or not yet checked. */
  trustReason: string | null;
  storageOk: boolean;
  settingsValid: boolean;
  /** The runtime has started; false while paired means sync has not begun yet. */
  ready: boolean;
  brake: BrakeHold | null;
  kept: KeptEntry[];
  pullStartedAt: number | null;
  syncingNow: boolean;
  pushing: boolean;
  /** The last pull or push ended with a transient failure (server unreachable). */
  transient: boolean;
  pendingCount: number;
  /** Files the vault's other devices report as still to be sent. Never written to our own status document. */
  othersPending: number;
  /** Paths on disk that Obsidian does not list. Panel only: never logged or sent. */
  unlisted: string[];
  vault: string;
  host: string;
  device: string;
  lastPullAt: number | null;
  lastPushAt: number | null;
  /** Panel lines: counts and reasons only. */
  notes: string[];
  stoppedReason: string;
  /** Why a pending Restore from Slatio cannot finish (no paths); set means Stopped until the owner gives it up. */
  restoreReason: string | null;
  /** A paired device whose sync is gated off, with no trust alarm: Stopped until the user restarts or pairs again. */
  syncOff: boolean;
  /** Server notices the panel shows (plugin wording). Empty hides the Messages area. */
  messages: MessageRow[];
  /** Paired and not yet checked: the first pull since sync started has not ended. */
  loading: boolean;
}
export interface StatusSnapshot extends StatusData { state: StatusState }

export function emptyStatus(): StatusData {
  return {
    paired: false, copied: false, trustReason: null, storageOk: true, settingsValid: true, ready: false, brake: null, kept: [],
    pullStartedAt: null, syncingNow: false, pushing: false, transient: false, pendingCount: 0, othersPending: 0, unlisted: [],
    vault: '', host: '', device: '', lastPullAt: null, lastPushAt: null, notes: [], stoppedReason: '', restoreReason: null, syncOff: false, messages: [], loading: false,
  };
}

/** True while this device itself pushes, runs Sync now, or is in a slow pull. */
export function isSyncingHere(s: Pick<StatusData, 'pushing' | 'syncingNow' | 'pullStartedAt'>, now: number): boolean {
  return s.pushing || s.syncingNow || (s.pullStartedAt !== null && now - s.pullStartedAt > PULL_SYNCING_MS);
}

/** The first rule that matches wins: Off, Stopped, Needs you, Syncing, Waiting, Synced. */
export function deriveState(input: StatusData & { now: number }): StatusState {
  if (!input.paired || input.copied || input.trustReason === 'revoked') return 'off';
  if (input.trustReason !== null || !input.storageOk || !input.settingsValid || input.syncOff || input.restoreReason !== null) return 'stopped';
  if (input.brake !== null || input.kept.length > 0) return 'attention';
  if (isSyncingHere(input, input.now)) return 'syncing';
  if (!input.ready || input.transient || input.pendingCount > 0) return 'waiting';
  if (input.othersPending > 0) return 'syncing';
  return 'synced';
}

/** Loading only hides a state that nothing has confirmed yet; Stopped, Needs you, Syncing and Off still show. */
export function isChecking(s: StatusSnapshot): boolean {
  return s.loading && (s.state === 'synced' || s.state === 'waiting');
}

/** Holds the panel data. Each set re-derives the state and tells subscribers; nothing else is kept. */
export function createStatusStore(initial: StatusData, clock: () => number = Date.now) {
  let data = initial;
  let snapshot: StatusSnapshot = { ...data, state: deriveState({ ...data, now: clock() }) };
  const listeners = new Set<(snapshot: StatusSnapshot) => void>();
  return {
    get: (): StatusSnapshot => snapshot,
    set(patch: Partial<StatusData>): void {
      data = { ...data, ...patch };
      snapshot = { ...data, state: deriveState({ ...data, now: clock() }) };
      for (const listener of listeners) { try { listener(snapshot); } catch { /* one broken listener must not stop the rest or the caller */ } }
    },
    subscribe(listener: (snapshot: StatusSnapshot) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Relative time for the panel: "just now", "N s ago", "N min ago", "N h ago", "N d ago", or "Never". */
export function ago(at: number | null, now: number): string {
  if (at === null) return 'Never';
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** The stop line for an unfinished restore, or null when none is pending. Shared by the status line and the panel row. */
export function restoreNote(s: Pick<StatusData, 'restoreReason'>): string | null {
  return s.restoreReason === null ? null : `A restore could not finish: ${s.restoreReason}.`;
}

/** The panel's status line: a bold sentence and a muted one. Pure: the clock is passed in. */
export function statusLine(s: StatusSnapshot, now: number): { title: string; detail: string } {
  const pending = s.pendingCount;
  if (isChecking(s)) return { title: 'Loading…', detail: '' };
  switch (s.state) {
    case 'off':
      if (s.trustReason === 'revoked') return { title: 'This device was removed in Slatio. Pair it again to keep syncing.', detail: '' };
      if (s.copied) return { title: 'This device is not paired.', detail: 'This vault folder was copied from another device. Pair it again.' };
      return { title: 'This device is not paired.', detail: 'Pair it with a link from Slatio to start syncing.' };
    case 'stopped': {
      const reason = s.restoreReason === null ? s.stoppedReason : `a restore could not finish (${s.restoreReason})`;
      return { title: reason ? `Stopped: ${reason}. Your notes are safe.` : 'Sync stopped. Your notes are safe.', detail: '' };
    }
    case 'attention': {
      const count = (s.brake ? 1 : 0) + s.kept.length;
      return {
        title: `${count === 1 ? '1 thing needs' : `${count} things need`} you.`,
        detail: s.brake?.source === 'pull' ? 'Changes from your other devices are not applied yet.' : 'Sync continues for everything else.',
      };
    }
    case 'syncing':
      if (s.othersPending > 0 && !isSyncingHere(s, now)) return { title: `Syncing. ${s.othersPending} ${s.othersPending === 1 ? 'file is' : 'files are'} still uploading from another device.`, detail: '' };
      return { title: pending > 0 ? `Syncing ${pending} ${pending === 1 ? 'change' : 'changes'}.` : 'Syncing changes.', detail: '' };
    case 'waiting':
      if (s.transient) return { title: 'Server not reachable. Retrying.', detail: `Edits are saved on this device and sent when it is back.${pending > 0 ? ` ${pending} waiting.` : ''}` };
      return { title: 'Waiting to send.', detail: pending > 0 ? `${pending} waiting.` : '' };
    case 'synced':
      return { title: s.unlisted.length === 0 ? 'Everything is synced.' : `${s.unlisted.length} ${s.unlisted.length === 1 ? 'item is' : 'items are'} not synced.`, detail: s.lastPullAt === null ? '' : `Last pull ${ago(s.lastPullAt, now)}.` };
  }
}

/** Conflict copies of `path` in its own folder: `Name (conflict, device, stamp).ext` as conflictCopyName writes them. */
export function conflictCopiesOf(path: string, files: readonly string[]): string[] {
  const slash = path.lastIndexOf('/');
  const folder = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const prefix = `${folder}${dot > 0 ? name.slice(0, dot) : name} (conflict, `;
  return files.filter(file => file.startsWith(prefix) && !file.slice(folder.length).includes('/'));
}

/** Existing entries first, then new ones; entries whose copy file is gone are dropped and each copy is listed once. */
export function keptAfterPull(current: KeptEntry[], found: KeptEntry[], files: ReadonlySet<string>): KeptEntry[] {
  const out: KeptEntry[] = [];
  for (const entry of [...current, ...found]) if (files.has(entry.copyPath) && !out.some(item => item.copyPath === entry.copyPath)) out.push(entry);
  return out;
}

const isKeptEntry = (value: unknown): value is KeptEntry => {
  const row = value as Partial<KeptEntry> | null;
  return typeof row === 'object' && row !== null && typeof row.path === 'string' && typeof row.copyPath === 'string' && typeof row.at === 'number';
};

/** True when the two lists name a different set of copies. Order and timestamps do not count. */
export function keptChanged(before: KeptEntry[], after: KeptEntry[]): boolean {
  const old = new Set(before.map(entry => entry.copyPath));
  const next = new Set(after.map(entry => entry.copyPath));
  return old.size !== next.size || [...next].some(copyPath => !old.has(copyPath));
}

/** A corrupt or odd kept.json reads as an empty list; it never throws. */
export async function loadKept(files: Pick<FileStore, 'read'>): Promise<KeptEntry[]> {
  try {
    const value: unknown = JSON.parse(await files.read('kept.json') ?? '[]');
    return Array.isArray(value) ? value.filter(isKeptEntry) : [];
  } catch { return []; }
}

export async function saveKept(files: Pick<FileStore, 'write'>, kept: KeptEntry[]): Promise<void> {
  await files.write('kept.json', JSON.stringify(kept));
}
