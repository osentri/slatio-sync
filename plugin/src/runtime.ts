import { b32, b64u, fromB32, fromB64u } from '../../packages/sync-format/src/encoding.js';
import { contentHash } from '../../packages/sync-format/src/records.js';
import { deriveKeySet, importAuthorityPublic, type KeySet } from '../../packages/sync-format/src/keys.js';
import { activeKid, type HeaderBody } from '../../packages/sync-format/src/signed.js';
import { CouchClient, CouchError } from './couch.js';
import { adoptKeys } from './adopt.js';
import { loadRecordStore, saveRecordStore, seenStore, syncStateStore, type FileStore } from './file-store.js';
import { PullEngine, type PullResult } from './pull.js';
import { createBaseStore } from './base-store.js';
import { PushEngine, type PushChange, type PushResult } from './push.js';
import { RecordStore } from './records-state.js';
import { isAllowedCouchUrl, type SyncSettings } from './settings.js';
import type { SecretName } from './secrets.js';
import type { Transport } from './transport.js';
import { TrustChecker, describeFailure } from './trust.js';
import { caseKey, type VaultIO } from './vault-io.js';
import type { Logger } from './log.js';
import { emptyScanCounts, scanLocalVault, type ScanApproval, type ScanOutcome } from './startup-scan.js';

interface RuntimeSecrets {
  get(name: SecretName): string | null;
  set?(name: SecretName, value: string): { ok: boolean };
}

/** What restoreHeld did: done, stopped at a failed move, list-changed (show the new lists), or aborted with nothing changed. */
export type RestoreOutcome =
  | { status: 'done'; restored: string[]; notRestored: string[]; changed: number }
  | { status: 'stopped' }
  | { status: 'list-changed'; scan: ScanOutcome }
  | { status: 'aborted'; reason: string };

/** Give up restore without a runtime: drops the pending restore record. Local versions not yet in .trash stay where they are. Only the owner's button calls it. */
export const giveUpRestore = (files: Pick<FileStore, 'remove'>): Promise<void> => files.remove('restore.json');

export function createRuntime(deps: {
  settings: SyncSettings;
  secrets: RuntimeSecrets;
  files: FileStore;
  io: VaultIO;
  maxFileBytes: number;
  transport: Transport;
  /** Carries only the long-poll (waitForChange); left unlogged so the poll does not flood the log. Defaults to transport. */
  waitTransport?: Transport;
  now: () => number;
  deviceId: string;
  /** This device's long-term private key, for keys rotated after pairing. Null or absent: a rotation asks for pairing again. */
  deviceKey?: () => Promise<CryptoKey | null>;
  newFid?: () => string;
  onChanged?: (paths: string[], deletedPaths?: string[]) => void;
  /** Reports the pull that push() runs itself, so the caller can apply its result. Not called for runtime.pull(). */
  onPulled?: (result: PullResult) => void;
  /** A note was renamed because it differed from another only in letter case. */
  onCaseRenamed?: (from: string, to: string) => void;
  /** The new name of a local rename from this path that is queued and not yet sent. */
  pendingRenameTo?: (from: string) => string | undefined;
  log?: Logger;
  /** Test seam: the pause between the two listings of a startup scan. */
  scanSleep?: (ms: number) => Promise<void>;
}) {
  const mode = 'serial';
  // Set by stop() (unpair, unload): a Restore from Slatio halts before its next move and the next start finishes it.
  let stopRequested = false;
  const newCid = () => crypto.randomUUID().slice(0, 8);
  deps.log?.info('runtime.start', { mode });
  const couchUrlMissing = () => !isAllowedCouchUrl(deps.settings.couchUrl);
  const missing = () => [
    ...(['couchUrl', 'dbName', 'username', 'vaultId'] as const).filter(name => !deps.settings[name]),
    ...(!deps.settings.couchUrl || !couchUrlMissing() ? [] : ['couchUrl (https required)']),
    ...(['password', 'vaultKeys', 'authorityPublic'] as const).filter(name => !deps.secrets.get(name)),
  ];
  // shortcut: own writes are tracked in memory only, a restart forgets them; persist them if warnings must survive restarts.
  const ownWrites = new Map<string, { g: number; at: number }>();
  const warnedUnlisted = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
  let initialized: Promise<{
    client: CouchClient;
    waitClient: CouchClient;
    records: RecordStore;
    state: ReturnType<typeof syncStateStore>;
    trust: TrustChecker;
    pull: PullEngine;
    push: PushEngine;
    keysFor(kid: string): KeySet;
    setHeader(header: HeaderBody): void;
    baseStore: ReturnType<typeof createBaseStore>;
  }> | undefined;
  let trustRef: TrustChecker | undefined;
  // Key id of the last header a scan or push trusted: the status channel seals its document with it.
  let headerKid: string | null = null;
  const initialize = () => initialized ??= (async () => {
    if (missing().length) throw new Error('sync runtime is not ready');
    try {
      const { settings, secrets } = deps;
      const rawKeys: unknown = JSON.parse(secrets.get('vaultKeys')!);
      if (!rawKeys || typeof rawKeys !== 'object' || Array.isArray(rawKeys)) throw new Error();
      const keys = new Map<string, KeySet>();
      for (const [kid, value] of Object.entries(rawKeys)) {
        if (typeof value !== 'string') throw new Error();
        keys.set(kid, await deriveKeySet(fromB64u(value), fromB32(settings.vaultId), kid));
      }
      const keysFor = (kid: string): KeySet => {
        const key = keys.get(kid);
        if (!key) throw new Error('unknown vault key');
        return key;
      };
      const authority = await importAuthorityPublic(fromB64u(secrets.get('authorityPublic')!));
      const couchOptions = { baseUrl: settings.couchUrl, db: settings.dbName, username: settings.username, password: secrets.get('password')! };
      const client = new CouchClient({ transport: deps.transport, ...couchOptions });
      const waitClient = new CouchClient({ transport: deps.waitTransport ?? deps.transport, ...couchOptions });
      // The trust floor fails closed. The other two stores can be rebuilt from the server, so damage resets them.
      await seenStore(deps.files).load();
      const resetIfDamaged = async <T>(file: string, load: () => Promise<T>, reset: () => Promise<T>): Promise<T> => {
        try { return await load(); }
        catch (error) {
          if (!(error instanceof Error && error.message === `invalid ${file}`)) throw error;
          deps.log?.warn('store.reset', { file });
          return reset();
        }
      };
      const records = await resetIfDamaged('records.json', () => loadRecordStore(deps.files), async () => {
        const empty = new RecordStore();
        await saveRecordStore(deps.files, empty);
        return empty;
      });
      const state = syncStateStore(deps.files);
      const loaded = await resetIfDamaged('sync-state.json', () => state.load(), async () => {
        await state.save({ seq: 0, files: {} });
        return state.load();
      });
      // Records that are missing come back only if the feed is read again from the start.
      // A marker-only store (newer record versions, FORMAT.md 8.1 step 6) is not an empty one: its rows survive restarts.
      // A record older than its state entry (a kill between the two saves, in builds that saved state first) would fail the coverage check on every pull.
      if (loaded.seq !== 0 && (!records.localRecords().size || Object.entries(loaded.files).some(([fid, entry]) => !records.get(fid) || records.get(fid)!.record.g < entry.g))) {
        await state.save({ ...loaded, seq: 0 });
      }
      const trust = new TrustChecker({
        client,
        vid: settings.vaultId,
        authorityPublic: authority,
        keysFor,
        store: seenStore(deps.files),
        localRecords: async () => records.localRecords(),
        adopt: (header, previous) => adoptKeys({
          client, vid: settings.vaultId, authorityPublic: authority, keysFor,
          deviceId: settings.deviceId || deps.deviceId,
          deviceKey: deps.deviceKey ?? (async () => null),
          has: kid => keys.has(kid),
          hasRecords: () => records.all().some(item => !item.record?.d),
          add: async (kid, vaultKey, set) => {
            const stored = JSON.parse(secrets.get('vaultKeys')!) as Record<string, string>;
            if (!secrets.set?.('vaultKeys', JSON.stringify({ ...stored, [kid]: b64u(vaultKey) })).ok) throw new Error('could not store the new vault key');
            keys.set(kid, set);
            deps.log?.info('key.adopted', { kid });
          },
        }, header, previous),
        ...(deps.log ? { log: deps.log } : {}),
      });
      let trustedHeader: HeaderBody | undefined;
      const baseStore = createBaseStore(deps.files);
      const renamedTo = (from: string) => pushingRename?.from === from ? pushingRename.to : deps.pendingRenameTo?.(from);
      const pull = new PullEngine({ client, trust, recordStore: records, stateStore: state, io: deps.io, keysFor, baseStore, maxFileBytes: deps.maxFileBytes, ownWrites, now: deps.now, deviceId: deps.deviceId, saveRecords: () => saveRecordStore(deps.files, records), renamedTo });
      const push = new PushEngine({
        client, trust, header: () => {
          if (!trustedHeader) throw new Error('trusted header unavailable');
          return trustedHeader;
        }, keysFor, stateStore: state, recordStore: records, io: deps.io,
        now: deps.now, deviceId: deps.deviceId, deviceName: () => deps.settings.deviceName, baseStore, maxFileBytes: deps.maxFileBytes,
        newFid: deps.newFid ?? (() => b32(crypto.getRandomValues(new Uint8Array(16)))),
      });
      // A successful explicit trust run is the sole source of the push header.
      const setHeader = (header: HeaderBody) => { trustedHeader = header; headerKid = activeKid(header); };
      trustRef = trust;
      return { client, waitClient, records, state, trust, pull, push, keysFor, setHeader, baseStore };
    } catch (error) {
      if (error instanceof Error && ['records.json', 'seen.json', 'sync-state.json'].some(name => error.message.includes(name))) throw error;
      throw new Error('sync runtime configuration is invalid');
    }
  })().catch(error => { initialized = undefined; throw error; });

  let pulledOk = false;
  let mintPulledAt: number | undefined;
  // The rename push() is sending: the queue no longer lists it while it is in flight, and its own pull must see it.
  let pushingRename: { from: string; to: string } | undefined;

  // Extra state load per pull for the seq fields; a failed load only blanks the field.
  const seqOf = async (state: Awaited<ReturnType<typeof initialize>>['state']) => {
    try { return (await state.load()).seq; } catch { return null; }
  };
  // shortcut: cid is not sent on transport requests (CouchClient has no log hook); cid tags runtime events only.
  const caseRenamed = (cycle: Logger | undefined, { from, to }: { from: string; to: string }): void => {
    // Vault paths are logged only at debug level (the log lives in the vault folder).
    cycle?.info('file.case-renamed', {});
    cycle?.debug('file.case-renamed.path', { path: to });
    try { deps.onCaseRenamed?.(from, to); } catch (error) { cycle?.error('error', { where: 'onCaseRenamed', error }); }
  };
  const runPull = async (runtime: Awaited<ReturnType<typeof initialize>>, cycle?: Logger, approved?: ReadonlySet<string>): Promise<PullResult> => {
    const span = cycle?.span('sync.pull');
    const seqBefore = await seqOf(runtime.state);
    let result: PullResult;
    try { result = await runtime.pull.pull(approved ? { approved } : {}); }
    catch (error) { span?.fail(error); throw error; }
    if (result.status !== 'alarm') await saveRecordStore(deps.files, runtime.records);
    if (result.status === 'ok' || result.status === 'retry' || result.status === 'brake') pulledOk = true;
    const changed = [...new Set([...(result.merged ?? []), ...(result.restored ?? []), ...(result.conflicts ?? []), ...(result.moved ?? [])])];
    if (result.pendingDeletes.length) deps.onChanged?.(changed, result.pendingDeletes);
    else if (changed.length) deps.onChanged?.(changed);
    for (const renamed of result.caseRenamed ?? []) caseRenamed(cycle, renamed);
    // Paths at debug level only; the sync.pull span carries the counts.
    for (const path of result.merged ?? []) cycle?.debug('merge', { path, result: 'merged' });
    for (const path of result.conflicts ?? []) cycle?.debug('conflict.copy', { path });
    for (const fid of warnedUnlisted) if (!ownWrites.has(fid)) warnedUnlisted.delete(fid);
    const fids = (result.unlistedOwnWrites ?? []).filter(fid => !warnedUnlisted.has(fid));
    for (const fid of fids) warnedUnlisted.add(fid);
    // Fids only, never paths.
    if (fids.length) cycle?.warn('checkpoint.own-write-unlisted', { fids, count: fids.length });
    span?.end({
      status: result.status, applied: result.written, skipped: result.skippedLarge, conflicts: result.conflicts?.length ?? 0,
      merged: result.merged?.length ?? 0, deleted: result.trashed, retry: result.retry.length,
      held: Object.keys(result.heldReasons ?? {}).length, brakeItems: result.brakeItems?.length ?? 0, changes: result.changes ?? 0, seqBefore, seqAfter: await seqOf(runtime.state),
      alarm: result.status === 'alarm',
    });
    return result;
  };

  const pushCounts = (change: PushChange, result: PushResult) => ({
    status: result.status,
    ...(result.status === 'refused' || result.status === 'transient' || result.status === 'alarm' ? { reason: result.reason, detail: result.detail } : {}),
    uploaded: result.status === 'pushed' ? 1 : 0,
    // Tombstone pushes return no count; they write exactly one record doc.
    records: result.records ?? (result.status === 'pushed' ? 1 : 0),
    renamed: change.kind === 'rename' && result.status === 'pushed' ? 1 : 0,
    deleted: change.kind === 'delete' && result.status === 'pushed' ? 1 : 0,
    conflicts409: result.status === 'conflict' && result.reason === 'record-409' ? 1 : 0,
  });

  const initAlarm = (error: unknown) => {
    const file = error instanceof Error ? ['records.json', 'seen.json', 'sync-state.json'].find(name => error.message.includes(name)) : undefined;
    return file ? { reason: file } : {};
  };

  const skipped = (reason: string): ScanOutcome => ({ status: 'skipped', reason, changes: [], brake: false, canSend: false, notices: [], counts: emptyScanCounts(), stamps: new Map(), held: { deleted: [], added: [], edited: [], moved: [], hashes: new Map() } });
  const transient = (): PullResult => ({ status: 'transient', written: 0, trashed: 0, pendingDeletes: [], localChanged: [], moved: [], skippedLarge: 0, retry: [], damaged: [], collisions: [] });

  // restore.json holds one pending Restore from Slatio: the affected paths and each discarded path with its content hash.
  // Written before the state save; removed after the moves. Every pull, scan and push finishes it first (inside the serial queue).
  type PendingRestore = { kid: string; affected: string[]; discard: Array<{ path: string; hash: string }> };
  const readPending = async (): Promise<PendingRestore | null> => {
    const text = await deps.files.read('restore.json');
    if (text === null) return null;
    const value = JSON.parse(text) as PendingRestore;
    if (typeof value.kid !== 'string' || !Array.isArray(value.affected) || !Array.isArray(value.discard)
      || !value.discard.every(item => typeof item?.path === 'string' && typeof item.hash === 'string')) throw new Error('invalid restore.json');
    return value;
  };
  // False when the pending restore cannot be finished: the caller then does not pull, scan or push, and the next call tries again.
  // restoreFailure names why, for the panel. A discarded file changed since the restore is left alone and counted; it is never deleted.
  // An alarmed trust check returns true without touching anything, so the caller's own alarm path runs.
  let restoreFailure: string | null = null;
  const finishRestore = async (runtime: Awaited<ReturnType<typeof initialize>>, cycle: Logger | undefined): Promise<boolean> => {
    const fail = (reason: string, error?: unknown): false => {
      restoreFailure = reason;
      // Kind only: a parse error can quote part of restore.json, which holds vault paths.
      cycle?.error('error', { where: 'restore.recover', reason, error: error instanceof Error ? error.name : typeof error });
      return false;
    };
    let pending: PendingRestore | null;
    try { pending = await readPending(); } catch (error) { return fail('the restore record is damaged', error); }
    if (!pending) { restoreFailure = null; return true; }
    // Nothing moves unless the header check verifies. A transient result (server unreachable) keeps the record and blocks the caller.
    const check = await runtime.trust.refreshHeader().catch(() => ({ status: 'transient' as const }));
    if (check.status === 'transient') return false;
    if (runtime.trust.alarmed && runtime.trust.alarmReason !== 'unchecked') return true;
    let keys: KeySet;
    try { keys = runtime.keysFor(pending.kid); } catch (error) { return fail('a vault key is missing', error); }
    let fids: string[];
    try {
      const state = await runtime.state.load();
      const affectedKeys = new Set(pending.affected.map(caseKey));
      fids = Object.keys(state.files).filter(fid => affectedKeys.has(caseKey(state.files[fid]!.path)));
      if (fids.length) {
        const files = { ...state.files };
        for (const fid of fids) delete files[fid];
        await runtime.state.save({ seq: 0, files, restoring: [...(state.restoring ?? []), ...fids] });
        for (const fid of fids) await runtime.baseStore.remove(fid).catch(() => undefined);
      }
    } catch (error) { return fail('device storage is unavailable', error); }
    // Each file on its own: one failed move does not stop the rest. The record stays until every file is done.
    let trashed = 0;
    let changed = 0;
    let failed = 0;
    for (const { path, hash } of pending.discard) {
      try {
        if (!await deps.io.exists(path)) continue;
        if (await contentHash(keys, await deps.io.read(path)) !== hash) { changed++; continue; }
        await deps.io.trashLocal(path);
        trashed++;
      } catch { failed++; }
    }
    if (failed) return fail('a file could not be moved to .trash');
    try { await deps.files.remove('restore.json'); } catch (error) { return fail('the restore record is damaged', error); }
    restoreFailure = null;
    cycle?.info('restore.recovered', { dropped: fids.length, trashed, changed });
    return true;
  };
  // The approval for a path holds only when the dialog's hash for it still equals the scan's.
  const sameHash = (approved: ReadonlyMap<string, string>, path: string, hashes: ReadonlyMap<string, string>) => hashes.get(path) !== undefined && approved.get(path) === hashes.get(path);


  // One scan under the serial queue, after initialization. Shared by scanLocal and restoreHeld.
  const scanNow = async (runtime: Awaited<ReturnType<typeof initialize>>, cycle: Logger | undefined, options: { approved?: ScanApproval }): Promise<ScanOutcome> => {
    if (runtime.trust.alarmed && runtime.trust.alarmReason !== 'unchecked') return skipped('trust');
    const list = deps.io.listFiles?.bind(deps.io);
    if (!list) return skipped('no-listing');
    cycle?.info('scan.start', {});
    try {
      const check = await runtime.trust.refreshHeader();
      if (check.status === 'transient') return skipped('header-transient');
      if (check.status === 'alarm') return skipped('header-alarm');
      runtime.setHeader(check.header);
      const kid = activeKid(check.header);
      const keys = runtime.keysFor(kid);
      if (keys.kid !== kid) return skipped('key-mismatch');
      const recordsMissing = async () => Object.keys((await runtime.state.load()).files).some(fid => !runtime.records.get(fid));
      // Lost records are rebuilt by a pull; only then is the listing compared with them.
      if (await recordsMissing()) {
        const pulled = await runPull(runtime, cycle);
        try { deps.onPulled?.(pulled); } catch (error) { cycle?.error('error', { where: 'onPulled', error }); }
      }
      const tombstoned = new Set<string>();
      const live = new Set<string>();
      for (const { record } of runtime.records.all()) (record.d ? tombstoned : live).add(caseKey(record.p));
      for (const key of live) tombstoned.delete(key);
      const state = await runtime.state.load();
      // A tracked file with no record would read as a new note plus a delete (lost or damaged records.json): fail closed.
      if (await recordsMissing()) return { ...skipped('records-missing'), notices: ['Local sync records are missing. The startup scan was skipped.'] };
      const scan = await scanLocalVault({ io: deps.io, list, state, keys, kid, keysFor: id => runtime.keysFor(id), maxFileBytes: deps.maxFileBytes, ...(options.approved ? { approved: options.approved } : {}), tombstoned, ...(deps.scanSleep ? { sleep: deps.scanSleep } : {}) });
      cycle?.info('scan.done', { ...scan.counts, brake: scan.brake });
      if (scan.counts.unstable) cycle?.info('scan.unstable', { tracked: scan.counts.tracked, local: scan.counts.local });
      if (scan.brake) cycle?.info('scan.brake', { missing: scan.counts.missing, tracked: scan.counts.tracked });
      // Stamps are saved only for files the scan just verified unchanged.
      if (scan.stamps.size) {
        const latest = await runtime.state.load();
        const next = { ...latest, files: { ...latest.files } };
        for (const [fid, stamp] of scan.stamps) if (next.files[fid]) next.files[fid] = { ...next.files[fid], ...stamp };
        await runtime.state.save(next);
      }
      return { status: 'ok', kid, changes: scan.changes, brake: scan.brake, canSend: scan.canSend, notices: scan.notices, counts: scan.counts, stamps: scan.stamps, held: scan.held };
    } catch (error) {
      cycle?.error('error', { where: 'scan', error });
      return skipped('error');
    }
  };

  return {
    ready(): { ok: true } | { ok: false; missing: string[] } {
      const names = missing();
      return names.length ? { ok: false, missing: names } : { ok: true };
    },
    // approved (from the brake dialog's Apply changes) lets a braked pull through only for the keys it lists.
    pull(approved?: ReadonlySet<string>): Promise<PullResult> {
      return serial(async () => {
        const cycle = deps.log?.child({ cid: newCid() });
        let runtime: Awaited<ReturnType<typeof initialize>>;
        try { runtime = await initialize(); }
        catch (error) { cycle?.error('error', { where: 'initialize', error }); return { status: 'alarm', ...initAlarm(error), written: 0, trashed: 0, pendingDeletes: [], localChanged: [], moved: [], skippedLarge: 0, retry: [], damaged: [], collisions: [] }; }
        if (!await finishRestore(runtime, cycle)) return transient();
        return runPull(runtime, cycle, approved);
      });
    },
    // Long-poll only: applies and saves nothing, and runs outside the serial queue so it never blocks a pull or push.
    // Only file records wake it; status and other documents would make every device pull after each status write.
    async waitForChange(since?: string | number): Promise<{ seq: string | number; changed: boolean }> {
      const runtime = await initialize();
      try {
        const from = since ?? (await runtime.state.load()).seq;
        const { results, last_seq } = await runtime.waitClient.changes({ since: from, includeDocs: false });
        const changed = results.some(row => { const id = (row as { id?: unknown }).id; return typeof id === 'string' && id.startsWith('f:'); });
        return { seq: last_seq, changed };
      } catch (error) {
        // Kind only: the error text can carry a URL.
        deps.log?.warn('wait.failed', { kind: error instanceof CouchError ? error.kind : error instanceof Error ? error.name : 'unknown' });
        throw error;
      }
    },
    push(change: PushChange): Promise<PushResult> {
      const pushCycle = async (cycle: Logger | undefined): Promise<PushResult> => {
        let runtime: Awaited<ReturnType<typeof initialize>>;
        try { runtime = await initialize(); }
        catch (error) { cycle?.error('error', { where: 'initialize', error }); return { status: 'alarm', reason: initAlarm(error).reason ?? 'initialize', detail: describeFailure(error) }; }
        if (!await finishRestore(runtime, cycle)) return { status: 'transient', reason: 'restore-recovery', detail: 'a pending restore did not finish' };
        if (runtime.trust.alarmed && runtime.trust.alarmReason !== 'unchecked') return { status: 'alarm', reason: 'trust', detail: runtime.trust.alarmDetail ?? runtime.trust.alarmReason ?? 'trust alarm' };
        try {
          // A change that mints a new fid (its name has no sync record) pulls first, so a live remote holder of that name is seen.
          const minted = change.kind !== 'delete' && !Object.values((await runtime.state.load()).files).some(entry => caseKey(entry.path) === caseKey(change.kind === 'rename' ? change.to : change.path));
          // shortcut: a remote create of the same name in the 2 s after a mint pull is missed until the next pull; only mint pulls are reused, so a plain pull never skips.
          const reuse = mintPulledAt !== undefined && deps.now() - mintPulledAt < 2000;
          if (!pulledOk || (minted && !reuse)) {
            pushingRename = change.kind === 'rename' ? change : undefined;
            const pulled = await runPull(runtime, cycle).finally(() => { pushingRename = undefined; });
            // A callback failure must not fail the push: the pull already happened and its result is on disk.
            try { deps.onPulled?.(pulled); } catch (error) { cycle?.error('error', { where: 'onPulled', error }); }
            if (pulled.status === 'alarm') return { status: 'alarm', reason: 'pull-alarm', detail: 'pull stopped with an integrity alarm' };
            if (pulled.status === 'transient') return { status: 'transient', reason: 'pull-transient', detail: 'pull did not complete' };
            if (minted) mintPulledAt = deps.now();
          }
          const check = await runtime.trust.refreshHeader();
          if (check.status === 'transient') return { status: 'transient', reason: 'header-transient', detail: 'header check did not complete' };
          if (check.status === 'alarm') return { status: 'alarm', reason: 'header-alarm', detail: 'header check failed its integrity check' };
          let header = check.header;
          runtime.setHeader(header);
          // A send with an unknown outcome may have created a record this device does not track, so the mint pull is reused only after a sure one.
          const mintPullTime = mintPulledAt;
          mintPulledAt = undefined;
          let result = await runtime.push.push(change);
          // A refused write after a device removal means the key changed: take the new header and send again under it.
          // An unchanged header leaves the change pending. Lost access shows up as refused reads.
          if (result.status === 'transient' && result.reason === 'write-forbidden') {
            const fresh = await runtime.trust.refreshHeader();
            if (fresh.status === 'alarm') return { status: 'alarm', reason: 'header-alarm', detail: 'header check failed its integrity check' };
            if (fresh.status === 'ok' && activeKid(fresh.header) !== activeKid(header)) {
              runtime.setHeader(header = fresh.header);
              result = await runtime.push.push(change);
            }
          }
          if (result.caseRenamed) caseRenamed(cycle, result.caseRenamed);
          // A rotation during the upload leaves the record under a retiring key, which other devices drop (FORMAT 8.2).
          // A rotation after this check came after the write, so the record is covered. A tombstone cannot be re-sent.
          let unchecked: PushResult | undefined;
          if (result.status === 'pushed' && change.kind !== 'delete') {
            const after = await runtime.trust.refreshHeader();
            // A check that did not complete may hide a rotation: the change is retried, and 'unchanged' then needs the active kid.
            if (after.status === 'transient') unchecked = { status: 'transient', reason: 'header-transient', detail: 'header check after the send did not complete' };
            else if (after.status === 'alarm') unchecked = { status: 'alarm', reason: 'header-alarm', detail: 'header check failed its integrity check' };
            else if (activeKid(after.header) !== activeKid(header)) {
              runtime.setHeader(after.header);
              cycle?.warn('push.rekey', { fid: result.fid });
              result = await runtime.push.push({ kind: 'upsert', path: result.caseRenamed?.to ?? (change.kind === 'rename' ? change.to : change.path) });
            }
          }
          if (result.status !== 'transient' && result.status !== 'refused' && result.status !== 'conflict') mintPulledAt = mintPullTime;
          if (result.status === 'pushed') ownWrites.set(result.fid!, { g: runtime.records.get(result.fid!)!.record.g, at: deps.now() });
          // Fids only at info level and above; the path goes to debug.
          const logged = (ev: string) => cycle?.debug(`${ev}.path`, { path: change.kind === 'rename' ? change.to : change.path });
          if (result.status === 'skipped-large') { cycle?.info('file.skip.size', { fid: result.fid ?? null, bytes: result.bytes, limit: deps.maxFileBytes }); logged('file.skip.size'); }
          if (unchecked) return unchecked;
          if (result.status === 'pushed' && result.xDropped) { cycle?.warn('file.drop.x', { fid: result.fid ?? null, reason: 'x-too-large' }); logged('file.drop.x'); }
          if (result.status === 'skipped' && result.reason === 'still-exists') { cycle?.info('file.skip.exists', { fid: result.fid ?? null }); logged('file.skip.exists'); }
          return result;
        }
        finally { await saveRecordStore(deps.files, runtime.records); }
      };
      return serial(async () => {
        const cycle = deps.log?.child({ cid: newCid() });
        const span = cycle?.span('sync.push', { events: 1 });
        try {
          const result = await pushCycle(cycle);
          span?.end(pushCounts(change, result));
          return result;
        } catch (error) { span?.fail(error); throw error; }
      });
    },
    // Queues nothing itself: the caller pushes the returned changes through push() or the change queue.
    // approved (from the brake dialog's Send changes) lifts a brake only for the exact held paths it lists; nothing else lifts one.
    scanLocal(options: { approved?: ScanApproval } = {}): Promise<ScanOutcome> {
      return serial(async () => {
        const cycle = deps.log?.child({ cid: newCid() });
        let runtime: Awaited<ReturnType<typeof initialize>>;
        try { runtime = await initialize(); }
        catch (error) { cycle?.error('error', { where: 'initialize', error }); return skipped('initialize'); }
        if (!await finishRestore(runtime, cycle)) return skipped('restore-recovery');
        return scanNow(runtime, cycle, options);
      });
    },
    // Restore from Slatio (B6 design), one serial call. Discards only held edited notes and held moved copies, to .trash.
    // Never pushes: no record is written, so no tombstone can be sent at any interruption point.
    restoreHeld(approved: ScanApproval): Promise<RestoreOutcome> {
      return serial(async (): Promise<RestoreOutcome> => {
        const cycle = deps.log?.child({ cid: newCid() });
        let runtime: Awaited<ReturnType<typeof initialize>>;
        try { runtime = await initialize(); }
        catch (error) { cycle?.error('error', { where: 'initialize', error }); return { status: 'aborted', reason: 'initialize' }; }
        if (!await finishRestore(runtime, cycle)) return { status: 'aborted', reason: 'recovery' };
        if (runtime.trust.alarmed && runtime.trust.alarmReason !== 'unchecked') return { status: 'aborted', reason: 'trust' };
        // 1. Pull first: nothing is touched when the server is unreachable or a check fails.
        if (stopRequested) return { status: 'stopped' };
        let pulled: PullResult;
        try { pulled = await runPull(runtime, cycle); }
        catch { return { status: 'aborted', reason: 'pull-error' }; }
        if (pulled.status !== 'ok') return { status: 'aborted', reason: `pull-${pulled.status}` };
        // 2. Scan again without approval: a held path the user did not see, or an empty or unstable listing, stops here.
        if (stopRequested) return { status: 'stopped' };
        const scan = await scanNow(runtime, cycle, {});
        if (scan.status !== 'ok') return { status: 'aborted', reason: `scan-${scan.reason}` };
        if (!scan.canSend) return { status: 'aborted', reason: 'cannot-send' };
        if (!scan.brake) return { status: 'aborted', reason: 'no-brake' };
        const seen = scan.held.deleted.every(path => approved.deleted.has(path))
          && scan.held.edited.every(path => sameHash(approved.edited, path, scan.held.hashes))
          && scan.held.added.every(path => sameHash(approved.added, path, scan.held.hashes));
        if (!seen) return { status: 'list-changed', scan };
        // 3. Discard held edited notes and held moved copies. Genuinely new notes are never moved.
        const discard = [...scan.held.edited, ...scan.held.moved];
        const affected = [...scan.held.deleted, ...scan.held.edited];
        if (discard.some(path => scan.held.hashes.get(path) === undefined) || !scan.kid) return { status: 'aborted', reason: 'no-hash' };
        // 4. Record the pending discard, then drop the affected records from the sync state and reset seq. A quit from here on
        // is finished by the next start (finishRestore): the local versions go to .trash and no tombstone is ever sent.
        const keys = runtime.keysFor(scan.kid);
        const pending: PendingRestore = { kid: scan.kid, affected, discard: discard.map(path => ({ path, hash: scan.held.hashes.get(path)! })) };
        const affectedKeys = new Set(affected.map(caseKey));
        const state = await runtime.state.load();
        const fids = Object.keys(state.files).filter(fid => affectedKeys.has(caseKey(state.files[fid]!.path)));
        try {
          await deps.files.write('restore.json', JSON.stringify(pending));
          if (fids.length) {
            const files = { ...state.files };
            for (const fid of fids) delete files[fid];
            await runtime.state.save({ seq: 0, files, restoring: [...(state.restoring ?? []), ...fids] });
          }
        } catch {
          // Nothing was moved; the state save is all or nothing, so the pending record is dropped as well.
          await deps.files.remove('restore.json').catch(() => undefined);
          return { status: 'aborted', reason: 'state-save' };
        }
        for (const fid of fids) await runtime.baseStore.remove(fid).catch(() => undefined);
        // 5. Move each local version to .trash. Stops at the first failure or stop signal and never deletes.
        const trashed: string[] = [];
        const kept = new Set<string>();
        let stopped = false;
        for (const path of discard) {
          if (stopRequested) { stopped = true; break; }
          try {
            if (!await deps.io.exists(path)) continue;
            // Checked just before the move, as finishRestore does: an edit made after the scan stays in place and is counted.
            if (await contentHash(keys, await deps.io.read(path)) !== scan.held.hashes.get(path)) { kept.add(path); continue; }
            await deps.io.trashLocal(path);
            trashed.push(path);
          } catch { stopped = true; break; }
        }
        // Vault delete events for these paths reach the change queue: their state is gone, so the push sends nothing.
        deps.onChanged?.([], trashed);
        if (stopped) { cycle?.warn('restore.stopped', { trashed: trashed.length }); return { status: 'stopped' }; }
        try { await deps.files.remove('restore.json'); }
        catch { cycle?.warn('restore.stopped', { trashed: trashed.length }); return { status: 'stopped' }; }
        // 6. The normal pull writes the server copies back, with its usual signature and hash checks.
        let pullStatus = 'error';
        try { pullStatus = (await runPull(runtime, cycle)).status; } catch { /* the next pull writes them */ }
        // 7. Restored means the affected path exists again.
        const restored: string[] = [];
        const notRestored: string[] = [];
        for (const path of affected) if (!kept.has(path)) (await deps.io.exists(path) ? restored : notRestored).push(path);
        cycle?.info('restore.done', { restored: restored.length, notRestored: notRestored.length, trashed: trashed.length, changed: kept.size, pull: pullStatus });
        return { status: 'done', restored, notRestored, changed: kept.size };
      });
    },
    // Halts a Restore from Slatio before its next move (unpair, unload). The pending restore.json stays for the next start.
    stop(): void { stopRequested = true; deps.log?.info('runtime.stop', { mode }); },
    // Resolves when every call queued so far is done: a replaced runtime must not save over its successor's stores.
    drain(): Promise<void> { return serial(async () => undefined); },
    // The reason a pending restore cannot finish, or null. Sync stays blocked while it is set.
    restoreFailure(): string | null { return restoreFailure; },
    // Give up restore through the serial queue, so no recovery or restore move runs after it resolves.
    giveUp(): Promise<void> { return serial(async () => { await deps.files.remove('restore.json'); restoreFailure = null; }); },
    activeKid: (): string | null => headerKid,
    trustStatus(): { alarmed: boolean; reason: string | null; detail: string | null } {
      // Until initialization, trust has not been checked and is reported as unchecked.
      return trustRef ? { alarmed: trustRef.alarmed, reason: trustRef.alarmReason, detail: trustRef.alarmDetail } : { alarmed: true, reason: 'unchecked', detail: null };
    },
  };
}
