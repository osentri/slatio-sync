import { b32, deriveKeySet, fromB32, fromB64u, newVaultId, openFileRecord } from '../../packages/sync-format/src/index.js';
import { contentHash } from '../../packages/sync-format/src/records.js';
import { createRuntime } from '../src/runtime.js';
import { memoryFileStore, type FileStore } from '../src/file-store.js';
import type { PushChange, PushResult } from '../src/push.js';
import { isReallyGone } from '../src/startup-scan.js';
import type { PullResult } from '../src/pull.js';
import type { SyncSettings } from '../src/settings.js';
import type { Transport } from '../src/transport.js';
import type { Logger } from '../src/log.js';
import { ChangeQueue } from '../src/watcher.js';
import { FakeCouch } from './fake-couch.js';
import { memoryVault, type MemoryVault } from './memory-vault.js';
import { SimSlatio } from './sim-slatio.js';
import { instantTimers, seededBytes, seededFid } from './seeded.js';
import { checkInvariants, invariantsEnabled, type InvariantFailure } from './invariants.js';
import { envFlag } from './env.js';

export type Device = {
  name: string;
  io: MemoryVault;
  files: ReturnType<typeof memoryFileStore>;
  runtime: ReturnType<typeof createRuntime>;
  keySets: Map<string, Awaited<ReturnType<typeof deriveKeySet>>>;
  changed: string[];
  deleted: string[];
  dirty: Map<string, PushChange>;
  pullResults: PullResult[];
  pushResults: PushResult[];
  requestCalls: Array<{ method: string; path: string }>;
  alarmEver: boolean;
  alarmEvents: string[];
  conflictFids: Set<string>;
  decisionLog: string[];
  /** Opt-in: the real ChangeQueue on a manual clock. When set, queue() notifies it and settle() drains it. */
  cq?: RealQueue;
  /** Paths the device already holds: a queued change for any other path is a create, as Obsidian reports it. */
  seen: Set<string>;
};

export type RealQueue = { queue: ChangeQueue<PushResult>; hooks: { before?(change: PushChange): void; after?(change: PushChange, result: PushResult): Promise<void> | void }; run(advanceMs?: number): Promise<void>; pending(): PushChange[] };

/** Gives the device the real ChangeQueue. Timers never fire: run() advances the clock and drains, as the plugin's timers would. */
export function useRealQueue(device: Device): RealQueue {
  let now = 1_000_000;
  const hooks: RealQueue['hooks'] = {};
  // As main.ts: content fingerprints let the queue pair a delete with a create of the same bytes into a rename.
  const maxHashSize = 200 * 1024 * 1024;
  const hashOf = async (path: string): Promise<string | undefined> => {
    try {
      if ((await device.io.size(path) ?? Infinity) > maxHashSize) return undefined;
      const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(await device.io.read(path)));
      return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    } catch { return undefined; }
  };
  const queue: ChangeQueue<PushResult> = new ChangeQueue<PushResult>({
    hashOf,
    sizeOf: async path => await device.io.size(path) ?? undefined,
    maxHashSize,
    handler: async change => {
      hooks.before?.(change);
      const result = await device.runtime.push(change);
      device.pushResults.push(result);
      await hooks.after?.(change, result);
      return result;
    },
    timers: { set: () => 0, clear: () => undefined, now: () => now },
  });
  const cq: RealQueue = {
    queue, hooks,
    async run(advanceMs = 400_000) { now += advanceMs; await queue.flush(); await queue.flush(); },
    pending: () => [...(queue as unknown as { pending: Map<number, { change: PushChange & { kind: string } }> }).pending.values()].map(item => item.change),
  };
  device.cq = cq;
  return cq;
}

export async function makeDevice(name: string, fake: FakeCouch, slatio: SimSlatio, seed?: number, fixedFid?: () => string, extra: { waitTransport?: Transport; log?: Logger; files?: FileStore; io?: MemoryVault; deviceKey?: CryptoKey | null; deviceId?: string; secrets?: Map<string, string> } = {}): Promise<Device> {
  const custody = await slatio.custody();
  const rawKeys = JSON.parse(custody.vaultKeys) as Record<string, string>;
  const keySets = new Map(await Promise.all(Object.entries(rawKeys).map(async ([kid, key]) => [
    kid,
    await deriveKeySet(fromB64u(key), fromB32(slatio.vid), kid),
  ] as const)));
  const io = extra.io ?? memoryVault();
  const files = (extra.files ?? memoryFileStore()) as ReturnType<typeof memoryFileStore>;
  const changed: string[] = [];
  const deleted: string[] = [];
  const dirty = new Map<string, PushChange>();
  const pullResults: PullResult[] = [];
  const pushResults: PushResult[] = [];
  const requestCalls: Array<{ method: string; path: string }> = [];
  const alarmEvents: string[] = [];
  const settings: SyncSettings = {
    couchUrl: 'https://couch.test',
    dbName: fake.dbName,
    username: 'device',
    vaultId: slatio.vid,
    deviceName: name,
    deviceId: '',
    ovid: '',
  };
  let clock = 1_800_000_000_000;
  const stored = new Map<string, string>();
  const runtime = createRuntime({
    settings,
    secrets: {
      set(key, value) { (extra.secrets ?? stored).set(key, value); return { ok: true }; },
      get(key) {
        const saved = (extra.secrets ?? stored).get(key);
        if (saved !== undefined) return saved;
        if (key === 'password') return 'simulated-password';
        if (key === 'vaultKeys') return custody.vaultKeys;
        if (key === 'authorityPublic') return custody.authorityPublic;
        return null;
      },
    },
    files,
    io,
    transport: fake,
    ...(extra.waitTransport ? { waitTransport: extra.waitTransport } : {}),
    ...(extra.log ? { log: extra.log } : {}),
    now: () => ++clock,
    deviceId: extra.deviceId ?? (seed === undefined ? b32(newVaultId()) : b32(seededBytes(seed ^ 0x44455649, 16))),
    ...(extra.deviceKey !== undefined ? { deviceKey: async () => extra.deviceKey! } : {}),
    ...(fixedFid ? { newFid: fixedFid } : seed === undefined ? {} : { newFid: seededFid(seed ^ 0x464944) }),
    maxFileBytes: 200 * 1024 * 1024,
    onChanged: (paths, deletes = []) => { changed.push(...paths); deleted.push(...deletes); },
  });
  return { name, io, files, runtime, keySets, changed, deleted, dirty, pullResults, pushResults, requestCalls, alarmEver: false, alarmEvents, conflictFids: new Set(), decisionLog: [], seen: new Set() };
}

export function queue(device: Device, change: PushChange): void {
  const created = change.kind === 'upsert' && !device.seen.has(change.path);
  if (change.kind === 'rename') { device.seen.delete(change.from); device.seen.add(change.to); }
  else if (change.kind === 'delete') device.seen.delete(change.path);
  else device.seen.add(change.path);
  if (device.cq) {
    // force: the harness writes files without the plugin's expectWrite, as a scan or onChanged notify does.
    device.cq.queue.notify(change.kind === 'rename' ? change : { kind: change.kind === 'delete' ? 'delete' : created ? 'create' : 'modify', path: change.path }, { force: true });
    return;
  }
  const key = change.kind === 'rename' ? change.from : change.path;
  device.dirty.set(key, change);
}

export async function recordPullChanges(device: Device, pendingRetry: string[] = []): Promise<void> {
  for (const path of device.changed.splice(0)) {
    queue(device, device.io.list().includes(path) ? { kind: 'upsert', path } : { kind: 'delete', path });
  }
  for (const path of device.deleted.splice(0)) queue(device, { kind: 'delete', path });
  const stateText = await device.files.read('sync-state.json');
  const stateTextFiles = stateText ? JSON.parse(stateText) as { files?: Record<string, { path?: string; kid?: string; syncedHash?: string }> } : {};
  const tracked = Object.values(stateTextFiles.files ?? {}).filter(file => typeof file.path === 'string');
  const localPaths = new Set(device.io.list());
  // A file the pull wrote is already on the device: its next edit is a modify.
  for (const file of tracked) if (localPaths.has(file.path!)) device.seen.add(file.path!);
  for (const file of tracked) {
    const path = file.path!;
    if (!localPaths.has(path)) {
      queue(device, { kind: 'delete', path });
      continue;
    }
    const keys = device.keySets.get(file.kid ?? '');
    if (keys && file.syncedHash && await contentHash(keys, await device.io.read(path)) !== file.syncedHash) {
      queue(device, { kind: 'upsert', path });
    }
  }
  const syncedPaths = new Set(tracked.map(file => file.path));
  const retryPaths = new Set(pendingRetry.flatMap(fid => {
    const entry = stateTextFiles.files?.[fid];
    return typeof entry?.path === 'string' ? [entry.path] : [];
  }));
  const trashedPaths = new Set(device.io.trashList.map(file => file.path));
  const conflictCopyOfRetry = (path: string) => {
    const match = /^(.*) \(conflict, .*\)(\.[^./]+)?$/.exec(path);
    if (!match) return false;
    const source = `${match[1]}${match[2] ?? ''}`;
    return retryPaths.has(source) && / \(conflict, /.test(source);
  };
  for (const path of [...localPaths].sort()) {
    if (!syncedPaths.has(path) && !trashedPaths.has(path) && !conflictCopyOfRetry(path)) {
      queue(device, { kind: 'upsert', path });
    }
  }
}

export async function settle(
  devices: Device[],
  slatio: SimSlatio,
  pushPaths: Map<Device, PushChange[]> = new Map(),
  maxRounds = 20,
  invariantContext?: { seed: number; failures: InvariantFailure[] },
): Promise<void> {
  const diag = envFlag('DIAG');
  const previousDiag = new Map<string, { signature: string; count: number }>();
  const traceSeedOne = envFlag('ALL_STRICT') && envFlag('SEED');
  for (const [device, changes] of pushPaths) for (const change of changes) queue(device, change);
  for (let round = 0; round < maxRounds; round++) {
    await slatio.checkpoint();
    let writes = 0;
    let pendingPushes = 0;
    let pendingRetry = 0;
    for (const device of devices) {
      const pullCallStart = slatio.fake.calls.length;
      const pulled = await device.runtime.pull();
      device.requestCalls.push(...slatio.fake.calls.slice(pullCallStart));
      device.pullResults.push(pulled);
      pendingRetry += pulled.retry.length;
      if (diag) {
        const pullRecords = await allFileRecords(slatio.fake, slatio);
        device.decisionLog.push(...pullRecords.map(record => `${device.name} pull status=${pulled.status} fid=${record.fid.slice(0, 6)} p=${record.p} dv=${record.dv} g=${record.g} retry=${pulled.retry.includes(record.fid)} pendingDeletes=${JSON.stringify(pulled.pendingDeletes)}`));
      }
      if (diag) {
        const stateText = await device.files.read('sync-state.json');
        const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string; rev: string; g: number }> } : {};
        const records = await allFileRecords(slatio.fake, slatio);
        const byFid = new Map(records.map(record => [record.fid, record]));
        const held = await Promise.all(pulled.retry.map(async fid => {
          const entry = state.files?.[fid];
          const record = byFid.get(fid);
          const localPath = entry?.path ?? record?.p ?? pulled.localChanged[0] ?? null;
          const localText = localPath ? device.io.text(localPath) : undefined;
          const baseText = await device.files.read(`bases/${fid}.txt`);
          return { fid, reason: pulled.heldReasons?.[fid] ?? 'unknown', state: entry ? { rev: entry.rev, g: entry.g } : null,
            record: record ? { g: record.g, p: record.p } : null,
            localEqualsBase: localText !== undefined && baseText !== null ? localText === baseText : null, localPath };
        }));
        const line = { round: round + 1, device: device.name, held };
        const signature = JSON.stringify({ device: line.device, held: line.held });
        const previous = previousDiag.get(device.name);
        const count = previous?.signature === signature ? previous.count + 1 : 1;
        previousDiag.set(device.name, { signature, count });
        if (count <= 3) console.debug(`[DIAG] ${JSON.stringify(line)}`);
      }
      if (invariantsEnabled()) {
        const messages = await checkInvariants(device, slatio.fake, slatio);
        for (const message of messages) {
          const invariant = message.slice(0, message.indexOf(':'));
          invariantContext?.failures.push({ seed: invariantContext.seed, round: round + 1, device: device.name, pullStatus: pulled.status, invariant, detail: message.slice(message.indexOf(':') + 1).trim() });
        }
      }
      if (traceSeedOne) console.debug(`[settle ${round + 1}] ${device.name} pull ${JSON.stringify({ status: pulled.status, written: pulled.written, merged: pulled.merged, conflicts: pulled.conflicts, retry: pulled.retry, localChanged: pulled.localChanged })}`);
      if (pulled.status === 'alarm') { device.alarmEver = true; device.alarmEvents.push(`pull:${JSON.stringify(device.runtime.trustStatus())}`); }
      if (pulled.status === 'alarm' || pulled.status === 'brake') throw new Error(`${device.name} pull did not settle: ${pulled.status}`);
      await recordPullChanges(device, pulled.retry);
      if (device.cq) {
        const before = device.pushResults.length;
        if (pulled.status !== 'transient') device.cq.queue.retryNow();
        await device.cq.run();
        writes += device.pushResults.slice(before).filter(result => result.status === 'pushed').length;
        pendingPushes += device.cq.queue.pendingCount();
        if (diag) for (const result of device.pushResults.slice(before)) device.decisionLog.push(`${device.name} push status=${result.status} reason=${result.reason ?? '-'} fid=${result.fid?.slice(0, 6) ?? '-'}`);
        continue;
      }
      const dirty = [...device.dirty.entries()];
      for (const [key, change] of dirty) {
        const diagnosticPath = change.kind === 'rename' ? change.to : change.path;
        const pushCallStart = slatio.fake.calls.length;
        const event = await watcherEvent(device, change);
        const result = await device.runtime.push(event);
        device.requestCalls.push(...slatio.fake.calls.slice(pushCallStart));
        device.pushResults.push(result);
        if (diag) device.decisionLog.push(`${device.name} push status=${result.status} reason=${result.reason ?? '-'} fid=${result.fid?.slice(0, 6) ?? '-'} path=${diagnosticPath}`);
        if (diag && result.status === 'conflict') {
          const stateText = await device.files.read('sync-state.json');
          const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string; rev: string; g: number }> } : {};
          const storeText = await device.files.read('records.json');
          const store = storeText ? JSON.parse(storeText) as Array<{ fid: string; g: number; path: string; d?: boolean }> : [];
          const db = await allFileRecords(slatio.fake, slatio);
          const holders = store.filter(row => row.path.toLocaleLowerCase() === diagnosticPath.toLocaleLowerCase()).map(row => {
            const live = db.find(record => record.fid === row.fid && !record.d);
            return { fid: row.fid, g: row.g, d: row.d ?? false, p: row.path, tombstone: row.d === true, dbLivePath: live?.p ?? null, dbDifferentPath: !!live && live.p.toLocaleLowerCase() !== row.path.toLocaleLowerCase() };
          });
          const entry = Object.entries(state.files ?? {}).find(([, file]) => file.path.toLocaleLowerCase() === diagnosticPath.toLocaleLowerCase());
          const stateStoreRow = entry ? store.find(row => row.fid === entry[0]) : undefined;
          const stateDb = entry ? db.find(record => record.fid === entry[0]) : undefined;
          console.debug(`[DIAG-CONFLICT round=${round + 1} device=${device.name}] ${JSON.stringify({ branch: result.reason, path: diagnosticPath, state: entry ? { fid: entry[0], ...entry[1] } : null, stateStore: stateStoreRow ?? null, stateDb: stateDb ? { g: stateDb.g, p: stateDb.p, d: stateDb.d, rev: slatio.fake.snapshot()[`f:${stateDb.fid}`]?._rev } : null, holders })}`);
        }
        if (invariantsEnabled() && result.status === 'conflict') {
          const stateText = await device.files.read('sync-state.json');
          const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string }> } : {};
          for (const [fid, entry] of Object.entries(state.files ?? {})) if (entry.path === diagnosticPath) device.conflictFids.add(fid);
        }
        if (traceSeedOne) {
          const stateText = await device.files.read('sync-state.json');
          const state = stateText ? JSON.parse(stateText) as { seq?: string | number; files?: Record<string, { path: string; rev: string; g: number; syncedHash: string; kid: string }> } : {};
          const entry = Object.entries(state.files ?? {}).find(([, file]) => file.path === diagnosticPath)?.[1];
          if (diagnosticPath === 'notes/e.md') {
            const current = entry ? (await allFileRecords(slatio.fake, slatio)).find(record => record.fid === Object.entries(state.files ?? {}).find(([, file]) => file.path === diagnosticPath)?.[0]) : undefined;
            const local = device.io.text(diagnosticPath);
            const base = entry ? await device.files.read(`bases/${Object.entries(state.files ?? {}).find(([, file]) => file.path === diagnosticPath)?.[0]}.txt`) : null;
            console.debug(`[settle ${round + 1}] ${device.name} ${JSON.stringify({ push: result, path: diagnosticPath, fid: Object.entries(state.files ?? {}).find(([, file]) => file.path === diagnosticPath)?.[0]?.slice(0, 6) ?? null, seq: state.seq, state: entry ? { rev: entry.rev, g: entry.g, syncedHash: entry.syncedHash } : null, current: current ? { rev: slatio.fake.snapshot()[`f:${current.fid}`]?._rev, g: current.g } : null, localEqualsBase: local !== undefined && base !== null ? local === base : null })}`);
          } else console.debug(`[settle ${round + 1}] ${device.name} push ${diagnosticPath} ${result.status}`);
        }
        if (result.status === 'alarm') { device.alarmEver = true; device.alarmEvents.push(`push:${JSON.stringify(device.runtime.trustStatus())}`); }
        if (result.status === 'pushed') {
          writes++;
          device.dirty.delete(key);
        } else if (await settledOutcome(event, result)) {
          device.dirty.delete(key);
        } else {
          pendingPushes++;
        }
      }
    }
    if (writes === 0 && pendingPushes === 0 && pendingRetry === 0 && devices.every(device => device.dirty.size === 0 && (device.cq?.queue.pendingCount() ?? 0) === 0)) return;
  }
  const firstInvariant = invariantContext?.failures[0];
  throw new Error(`${devices.length}-device sync did not settle within ${maxRounds} rounds; dirty=${devices.map(device => `${device.name}:${[...device.dirty.values(), ...device.cq?.pending() ?? []].map(change => JSON.stringify(change)).join(',')}`).join(';')}; pushes=${devices.map(device => `${device.name}:${device.pushResults.slice(-8).map(result => result.status).join(',')}`).join(';')}; alarms=${devices.map(device => `${device.name}:${device.alarmEvents.join(',') || 'none'}`).join(';')}${firstInvariant ? `; first invariant=${JSON.stringify(firstInvariant)}` : ''}`);
}

/**
 * The event the watcher would raise for a dirty change: an upsert whose file is really gone becomes a delete.
 * A file that is only missing from the index (hiddenFromIndex) is still on disk and stays an upsert.
 */
export async function watcherEvent(device: Pick<Device, 'io'>, change: PushChange): Promise<PushChange> {
  return change.kind === 'upsert' && await isReallyGone(device.io, change.path) ? { kind: 'delete', path: change.path } : change;
}

/**
 * Whether a non-pushed outcome settles a dirty change. Only these settle: unchanged, skipped-large, a delete skipped
 * because the file still exists. A refused result never settles,
 * so the oracle reports a stall instead of hiding it.
 */
export async function settledOutcome(change: PushChange, result: PushResult): Promise<boolean> {
  if (result.status === 'unchanged' || result.status === 'skipped-large') return true;
  return result.status === 'skipped' && change.kind === 'delete' && result.reason === 'still-exists';
}

export async function world(prefix: string,options: { seed?: number; instant?: boolean; devices?: 2 | 3; fids?: { a?: () => string; b?: () => string; c?: () => string } } = {}) {
  const fake = new FakeCouch(`test-${prefix}`, options.instant ? { timers: instantTimers } : {});
  const slatio = new SimSlatio(fake, { ...(options.seed === undefined ? {} : { seed: options.seed }) });
  await slatio.init();
  await slatio.checkpoint();
  const a = await makeDevice('A', fake, slatio, options.seed === undefined ? undefined : options.seed ^ 0x41, options.fids?.a);
  const b = await makeDevice('B', fake, slatio, options.seed === undefined ? undefined : options.seed ^ 0x42, options.fids?.b);
  const c = options.devices === 3 ? await makeDevice('C', fake, slatio, options.seed === undefined ? undefined : options.seed ^ 0x43, options.fids?.c) : undefined;
  for (const device of c ? [a, b, c] : [a, b]) {
    const callStart = fake.calls.length;
    const result = await device.runtime.pull();
    device.requestCalls.push(...fake.calls.slice(callStart));
    device.pullResults.push(result);
    if (result.status === 'alarm') { device.alarmEver = true; device.alarmEvents.push(`initial-pull:${JSON.stringify(device.runtime.trustStatus())}`); }
    if (result.status !== 'ok') throw new Error(`${device.name} initial pull failed: ${result.status}`);
  }
  a.changed.splice(0);
  b.changed.splice(0);
  c?.changed.splice(0);
  return { fake, slatio, a, b, c: c as Device };
}

export async function allFileRecords(fake: FakeCouch, slatio: SimSlatio) {
  const keys = new Map([['v1', await deriveKeySet(slatio.vaultKey, fromB32(slatio.vid), 'v1')]]);
  const records = [];
  for (const doc of Object.values(fake.snapshot())) {
    if (!doc._id.startsWith('f:')) continue;
    const opened = await openFileRecord(doc, kid => keys.get(kid)!);
    if (!opened.record.d) records.push({ fid: opened.fid, ...opened.record });
  }
  return records;
}
