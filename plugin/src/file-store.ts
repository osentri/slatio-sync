import type { DataAdapter } from 'obsidian';
import { fromB64u } from '../../packages/sync-format/src/encoding.js';
import type { SeenSigned } from '../../packages/sync-format/src/signed.js';
import { RecordStore } from './records-state.js';
import { sanitizeSyncState, type SyncState, type SyncStateStore } from './sync-state.js';
import { createBaseStore } from './base-store.js';

export interface FileStore {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** Read, change, write under the name's lock: no other write to `name` interleaves. A throwing change writes nothing. */
  update(name: string, change: (text: string | null) => string): Promise<void>;
}

const FILES = new Set(['sync-state.json', 'seen.json', 'records.json', 'pending.json', 'kept.json', 'restore.json', 'status-channel.json']);
const checkName = (name: string) => {
  if (!FILES.has(name) && !/^bases\/[a-z2-7]{26}\.txt$/.test(name)) throw new Error('invalid plugin data file');
};

class InvalidStoredDataError extends Error {}

// One queue per key, shared by every store instance, so two stores on the same state serialize.
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).then(() => task());
  locks.set(key, run.catch(() => undefined));
  return run;
}

/** Old per-device state the plugin folder held before device storage moved to IndexedDB. Nothing reads these now. */
const OLD_FOLDER_FILES = ['seen.json', 'records.json', 'sync-state.json', 'pending.json'];
const OLD_BASE_FILE = /^[a-z2-7]{26}\.txt(\.tmp)?$/;

/**
 * Deletes the old per-device state from the plugin folder: the named files with their .tmp copies, and bases/ files of
 * base-file shape (an emptied bases/ goes too). Logs, data.json, manifest, main.js and styles are never touched.
 * Never throws: a failure is logged by kind only.
 */
export async function scrubOldState(adapter: Pick<DataAdapter, 'exists' | 'list' | 'remove' | 'rmdir'>, pluginDir: string, folder: { configDir: string; pluginId: string }, log?: { error(event: string, fields?: object): void; warn(event: string, fields?: object): void }): Promise<void> {
  const dir = pluginDir.replace(/\/+$/, '');
  // Only this plugin's own folder: an empty or odd path would reach the vault root or another folder.
  if (!folder.configDir || !folder.pluginId || dir !== `${folder.configDir}/plugins/${folder.pluginId}`) return;
  const removeIfExists = async (path: string) => { if (await adapter.exists(path)) await adapter.remove(path); };
  try {
    for (const name of OLD_FOLDER_FILES) {
      await removeIfExists(`${dir}/${name}`);
      await removeIfExists(`${dir}/${name}.tmp`);
    }
    const bases = `${dir}/bases`;
    if (!await adapter.exists(bases)) return;
    for (const file of (await adapter.list(bases)).files) {
      if (OLD_BASE_FILE.test(file.slice(file.lastIndexOf('/') + 1))) await adapter.remove(file);
    }
    const left = await adapter.list(bases);
    if (left.files.length === 0 && left.folders.length === 0) await removeEmptyBases(adapter, bases, log);
  } catch (error) {
    log?.error('store.scrub.failed', { kind: error instanceof Error ? error.name : 'unknown' });
  }
}

/** The old files are already gone, so a failure to remove the empty folder is only a warning, by code and a path-free message. */
async function removeEmptyBases(adapter: Pick<DataAdapter, 'list' | 'rmdir'>, bases: string, log?: { warn(event: string, fields?: object): void }): Promise<void> {
  try {
    await adapter.rmdir(bases, false);
  } catch (error) {
    try {
      // Re-checked just before the recursive call, so it can only remove an empty folder.
      const again = await adapter.list(bases);
      if (again.files.length === 0 && again.folders.length === 0) { await adapter.rmdir(bases, true); return; }
    } catch { /* reported below with the first error */ }
    const code = (error as { code?: unknown } | null)?.code;
    log?.warn('store.scrub.rmdir_failed', { code: typeof code === 'string' ? code : 'none' });
  }
}

export function memoryFileStore(): FileStore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async read(name) { checkName(name); return files.get(name) ?? null; },
    async write(name, text) { checkName(name); files.set(name, text); },
    async remove(name) { checkName(name); files.delete(name); },
    async update(name, change) { checkName(name); files.set(name, change(files.get(name) ?? null)); },
  };
}

export type DeviceDbFactory = Pick<IDBFactory, 'open'>;
const DB_NAME = 'slatio-sync-device';
const STORE = 'state';
const openDbs = new WeakMap<DeviceDbFactory, Promise<IDBDatabase>>();

/** Opens the device database once per factory. A failed open stays failed until reload, so the device fails closed. */
export function openDeviceDb(factory: DeviceDbFactory): Promise<IDBDatabase> {
  let open = openDbs.get(factory);
  if (!open) {
    open = new Promise((resolve, reject) => {
      const request = factory.open(DB_NAME, 1);
      let blocked = false;
      request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE); };
      request.onsuccess = () => {
        // The open was reported blocked and already failed: this late connection is closed, not kept.
        if (blocked) { request.result.close(); return; }
        const db = request.result;
        // A version change or an unexpected close drops the handle: the next use reconnects. A failed open is not dropped (fail closed).
        const forget = () => { openDbs.delete(factory); };
        db.onversionchange = () => { db.close(); forget(); };
        db.onclose = forget;
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      // Blocked by another context's older connection: fail closed for now; a late success is closed by its version change.
      request.onblocked = () => { blocked = true; reject(new Error('IndexedDB open blocked')); };
    });
    openDbs.set(factory, open);
  }
  return open;
}

/** True when device storage opens. False stops sync for the session; the vault folder is never used for state instead. */
export async function deviceStoreOpens(factory: DeviceDbFactory): Promise<boolean> {
  return openDeviceDb(factory).then(() => true, () => false);
}

const readOne = (db: IDBDatabase, key: string) => new Promise<string | null>((resolve, reject) => {
  const tx = db.transaction(STORE, 'readonly');
  const request = tx.objectStore(STORE).get(key);
  tx.oncomplete = () => resolve((request.result as string | undefined) ?? null);
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('IndexedDB read failed'));
});

const writeOne = (db: IDBDatabase, apply: (store: IDBObjectStore) => void) => new Promise<void>((resolve, reject) => {
  const tx = db.transaction(STORE, 'readwrite');
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write failed'));
  apply(tx.objectStore(STORE));
});

// IndexedDB is shared by every vault of one Obsidian app, and two of them can hold one ovid: the app id keeps them apart.
function statePrefix(appId: string, ovid: string): string {
  if (!appId) throw new Error('no app id for device state');
  if (!ovid) throw new Error('no vault id for device state');
  return `${appId}/${ovid}/`;
}

// The unscoped entries do not say which vault wrote them: only a folder holding every tracked file may take them.
async function holdsTrackedFiles(db: IDBDatabase, legacy: string, isGone: (path: string) => Promise<boolean>): Promise<boolean> {
  const stateText = await readOne(db, `${legacy}sync-state.json`);
  if (stateText === null) return true;
  let state: unknown;
  try { state = JSON.parse(stateText); } catch { return false; }
  if (!isSyncState(state)) return false;
  for (const { path } of Object.values(sanitizeSyncState(state).files)) {
    if (await isGone(path)) return false;
  }
  return true;
}

/**
 * Decides this vault's scope once; the `scoped` marker alone records that it was decided. With `isGone` (a load of an
 * already paired install) the unscoped `${ovid}/` entries of 0.0.80 and earlier are moved in, in one transaction, if this
 * folder holds their files. Otherwise they stay for the vault that does, and this scope starts empty.
 */
export async function claimStateScope(appId: string, ovid: string, factory: DeviceDbFactory, isGone?: (path: string) => Promise<boolean>): Promise<void> {
  const scope = statePrefix(appId, ovid);
  const marker = `${scope}scoped`;
  const legacy = `${ovid}/`;
  const db = await openDeviceDb(factory);
  if (await readOne(db, marker) !== null) return;
  // Checked before the write: a transaction cannot stay open across file system calls.
  const adopt = isGone !== undefined && await holdsTrackedFiles(db, legacy, isGone);
  await writeOne(db, store => {
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      const all = keys.result.map(String);
      if (all.includes(marker)) return;
      for (const key of adopt ? all.filter(key => key.startsWith(legacy)) : []) {
        const get = store.get(key);
        get.onsuccess = () => { store.put(get.result, scope + key.slice(legacy.length)); store.delete(key); };
      }
      store.put('1', marker);
    };
  });
}

/** Device-local state of one vault, in IndexedDB keyed `${appId}/${ovid}/${name}`. Each write is one transaction: all of it or none. */
export function indexedDbFileStore(appId: string, ovid: string, factory: DeviceDbFactory): FileStore {
  const key = (name: string) => {
    checkName(name);
    return statePrefix(appId, ovid) + name;
  };
  const lock = (name: string) => `idb\0${appId}/${ovid}/${name}`;
  return {
    read: (name) => serialized(lock(name), async () => readOne(await openDeviceDb(factory), key(name))),
    write: (name, text) => serialized(lock(name), async () => { const k = key(name); await writeOne(await openDeviceDb(factory), store => store.put(text, k)); }),
    remove: (name) => serialized(lock(name), async () => { const k = key(name); await writeOne(await openDeviceDb(factory), store => store.delete(k)); }),
    // Read and write in one readwrite transaction, chained on the get: no await between them, so no other context can interleave.
    update: (name, change) => serialized(lock(name), async () => {
      const k = key(name);
      const db = await openDeviceDb(factory);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        let failure: unknown;
        tx.oncomplete = () => resolve();
        // An Error passes through unchanged; any other failure value is wrapped in one.
        const asError = (value: unknown): Error => value instanceof Error ? value : new Error(String(value));
        tx.onerror = tx.onabort = () => reject(asError(failure ?? tx.error ?? 'IndexedDB update failed'));
        const get = store.get(k);
        get.onsuccess = () => {
          try { store.put(change((get.result as string | undefined) ?? null), k); }
          catch (error) { failure = error; tx.abort(); }
        };
      });
    }),
  };
}

const parseText = (name: string, text: string): unknown => {
  try { return JSON.parse(text); }
  catch { throw new InvalidStoredDataError(`invalid ${name}`); }
};

const parse = async (files: FileStore, name: string): Promise<unknown> => {
  const text = await files.read(name);
  return text === null ? undefined : parseText(name, text);
};

function isSyncState(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (typeof row.seq === 'string' && row.seq.length > 0 ||
      typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 0) &&
    !!row.files && typeof row.files === 'object' && !Array.isArray(row.files);
}

export function syncStateStore(files: FileStore): SyncStateStore {
  return Object.assign({
    async load() {
      const value = await parse(files, 'sync-state.json');
      if (value === undefined) return sanitizeSyncState(undefined);
      if (!isSyncState(value)) throw new InvalidStoredDataError('invalid sync-state.json');
      return sanitizeSyncState(value);
    },
    async save(state: SyncState) { await files.write('sync-state.json', JSON.stringify(sanitizeSyncState(state))); },
  }, { baseStore: createBaseStore(files) });
}

function validSeen(value: unknown, checkpoint = false): value is SeenSigned {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  try {
    const fields = Object.keys(row).sort().join(',');
    // Only a header may lack its digest (the pairing floor); a digest present must still be valid.
    const shape = checkpoint ? fields === 'digest,gen,v' : fields === 'digest,gen' || fields === 'gen';
    return shape && Number.isSafeInteger(row.gen) && (row.gen as number) > 0 &&
      (!('digest' in row) || (typeof row.digest === 'string' && fromB64u(row.digest).length === 32)) &&
      (!checkpoint || row.v === 1 || row.v === 2) && (checkpoint || row.v === undefined);
  } catch { return false; }
}

/** Validates a parsed seen.json: exact fields, safe-integer generations, 32-byte digests. Throws on anything else. */
export function seenFromValue(value: unknown): { header?: SeenSigned; checkpoint?: SeenSigned } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidStoredDataError('invalid seen.json');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !['header', 'checkpoint'].includes(key)) ||
      (row.header !== undefined && !validSeen(row.header)) ||
      (row.checkpoint !== undefined && !validSeen(row.checkpoint, true))) {
    throw new InvalidStoredDataError('invalid seen.json');
  }
  return {
    ...(validSeen(row.header) ? { header: row.header } : {}),
    ...(validSeen(row.checkpoint, true) ? { checkpoint: row.checkpoint } : {}),
  };
}

/** The entry with the higher generation; on a tie the new one, which is what a verified write carries, unless it has no digest and the current one has. */
function keepHigher<T extends { gen: number; digest?: string }>(current: T | undefined, next: T | undefined): T | undefined {
  if (!current) return next;
  if (!next) return current;
  if (current.gen !== next.gen) return current.gen > next.gen ? current : next;
  return next.digest === undefined && current.digest !== undefined ? current : next;
}

type SeenFile = { header?: SeenSigned; checkpoint?: SeenSigned };

export function seenStore(files: FileStore): { load(): Promise<SeenFile>; save(value: SeenFile, loaded?: SeenFile): Promise<void> } {
  const parseSeen = (text: string | null): SeenFile => text === null ? {} : seenFromValue(parseText('seen.json', text));
  return {
    async load() { return parseSeen(await files.read('seen.json')); },
    // One locked read-merge-write, keeping the higher generation per key: a stale replica never lowers the shared floor.
    // `loaded` is what the caller read before its check. A field it had that is gone now was reset meanwhile: it is not written back.
    async save(value: SeenFile, loaded: SeenFile = {}) {
      await files.update('seen.json', text => {
        const current = parseSeen(text);
        const header = loaded.header && !current.header ? undefined : keepHigher(current.header, value.header);
        const checkpoint = loaded.checkpoint && !current.checkpoint ? undefined : keepHigher(current.checkpoint, value.checkpoint);
        return JSON.stringify({ ...(header ? { header } : {}), ...(checkpoint ? { checkpoint } : {}) });
      });
    },
  };
}

export async function loadRecordStore(files: FileStore): Promise<RecordStore> {
  const value = await parse(files, 'records.json');
  if (value === undefined) return new RecordStore();
  try { return RecordStore.fromJSON(value); }
  catch { throw new InvalidStoredDataError('invalid records.json'); }
}

export async function saveRecordStore(files: FileStore, store: RecordStore): Promise<void> {
  await files.write('records.json', JSON.stringify(store.toJSON()));
}


const deviceKeyName = (appId: string, deviceId: string) => {
  if (!appId) throw new Error('no app id for device state');
  return `${appId}/device-key/${deviceId}`;
};

/** The device's long-term private key: a non-extractable CryptoKey, so it lives in IndexedDB only. Lost storage means pairing again. */
export async function saveDeviceKey(factory: DeviceDbFactory, appId: string, deviceId: string, key: CryptoKey): Promise<void> {
  const name = deviceKeyName(appId, deviceId);
  await writeOne(await openDeviceDb(factory), store => store.put(key, name));
}

export async function loadDeviceKey(factory: DeviceDbFactory, appId: string, deviceId: string): Promise<CryptoKey | null> {
  const name = deviceKeyName(appId, deviceId);
  return await readOne(await openDeviceDb(factory), name) as CryptoKey | null;
}
