import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/encoding.js';
import { claimDevice, mayScrub, saveDeviceState, type DeviceSession } from '../src/device-session.js';
import { scrubOldState } from '../src/file-store.js';
import { sanitizeSettings } from '../src/settings.js';
import { MemoryDeviceLocal } from '../test-support/memory-device-store.js';
import { ObsidianAdapterFake } from '../test-support/obsidian-adapter.js';

const DIR = '.obsidian/plugins/slatio-sync';
const FOLDER = { configDir: '.obsidian', pluginId: 'slatio-sync' };
const OVID = b32(new Uint8Array(16).fill(1));
const DEVICE = b32(new Uint8Array(16).fill(2));
const BASE = 'abcdefghijklmnopqrstuvwxyz';
const OLD = ['seen.json', 'seen.json.tmp', 'records.json', 'records.json.tmp', 'sync-state.json', 'sync-state.json.tmp', 'pending.json', 'pending.json.tmp'];
const KEEP = ['data.json', 'main.js', 'manifest.json', 'styles.css', 'logs/slatio-sync.log', 'net-selftest.txt'];
const BASE_OLD = [`bases/${BASE}.txt`, `bases/${BASE}.txt.tmp`];
const BASE_KEEP = ['bases/notes.md', 'bases/short.txt', `bases/${BASE.toUpperCase()}.txt`];

function folder(names: string[]): ObsidianAdapterFake {
  const adapter = new ObsidianAdapterFake();
  adapter.folders.add(`${DIR}/bases`);
  for (const name of names) adapter.files.set(`${DIR}/${name}`, 'x');
  return adapter;
}
const pathsOf = (adapter: ObsidianAdapterFake) => [...adapter.files.keys()].sort();
const expected = (names: string[]) => names.map(name => `${DIR}/${name}`).sort();

function logSink() {
  const events: [string, object | undefined][] = [];
  return { events, log: { error: (event: string, fields?: object) => { events.push([event, fields]); }, warn: (event: string, fields?: object) => { events.push([event, fields]); } } };
}

describe('scrub of old plugin-folder state (plan test 12)', () => {
  it('removes the named old files, their tmp copies and matching bases files, and nothing else', async () => {
    const adapter = folder([...OLD, ...KEEP, ...BASE_OLD, ...BASE_KEEP]);
    await scrubOldState(adapter as never, DIR, FOLDER, logSink().log);
    expect(pathsOf(adapter)).toEqual(expected([...KEEP, ...BASE_KEEP]));
    expect(adapter.folders.has(`${DIR}/bases`)).toBe(true);
  });

  it('removes the bases folder when it is left empty', async () => {
    const adapter = folder([...BASE_OLD]);
    await scrubOldState(adapter as never, DIR, FOLDER, logSink().log);
    expect(pathsOf(adapter)).toEqual([]);
    expect(adapter.folders.has(`${DIR}/bases`)).toBe(false);
  });

  it('is a no-op when no old files exist', async () => {
    const adapter = folder(KEEP);
    const before = new Map(adapter.files);
    const sink = logSink();
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    expect(adapter.files).toEqual(before);
    expect(sink.events).toEqual([]);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const adapter = folder([...OLD, ...KEEP, ...BASE_OLD]);
    const sink = logSink();
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    const once = pathsOf(adapter);
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    expect(pathsOf(adapter)).toEqual(once);
    expect(sink.events).toEqual([]);
  });

  it('a failing delete is logged by kind only and does not throw', async () => {
    const adapter = folder([...OLD, ...KEEP]);
    adapter.remove = async () => { throw new Error(`EPERM: ${DIR}/seen.json`); };
    const sink = logSink();
    await expect(scrubOldState(adapter as never, DIR, FOLDER, sink.log)).resolves.toBeUndefined();
    expect(sink.events).toEqual([['store.scrub.failed', { kind: 'Error' }]]);
    expect(JSON.stringify(sink.events)).not.toContain(DIR);
  });

  it('a failing empty-folder removal is a warning with the error code, keeps the old files gone, and does not throw', async () => {
    const adapter = folder([...OLD, ...KEEP, ...BASE_OLD]);
    adapter.rmdir = async () => { throw Object.assign(new Error(`EBUSY: resource busy ${DIR}/bases`), { code: 'EBUSY' }); };
    const sink = logSink();
    await expect(scrubOldState(adapter as never, DIR, FOLDER, sink.log)).resolves.toBeUndefined();
    expect(pathsOf(adapter)).toEqual(expected(KEEP));
    expect(sink.events).toEqual([['store.scrub.rmdir_failed', { code: 'EBUSY' }]]);
    expect(JSON.stringify(sink.events)).not.toMatch(/resource busy|obsidian|slatio-sync|bases/);
  });

  it('a failing empty-folder removal without a code logs code none', async () => {
    const adapter = folder([...OLD, ...KEEP]);
    adapter.rmdir = async () => { throw new Error('boom'); };
    const sink = logSink();
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    expect(sink.events).toEqual([['store.scrub.rmdir_failed', { code: 'none' }]]);
    expect(JSON.stringify(sink.events)).not.toMatch(/boom/);
  });

  it('retries the empty folder recursively only when it is still empty', async () => {
    const adapter = folder([...BASE_OLD]);
    const calls: [string, boolean][] = [];
    adapter.rmdir = async (path: string, recursive: boolean) => {
      calls.push([path, recursive]);
      if (!recursive) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      adapter.folders.delete(path);
    };
    const sink = logSink();
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    expect(calls).toEqual([[`${DIR}/bases`, false], [`${DIR}/bases`, true]]);
    expect(adapter.folders.has(`${DIR}/bases`)).toBe(false);
    expect(sink.events).toEqual([]);
  });

  it('never removes bases while a file that is not old state remains in it', async () => {
    const adapter = folder([...BASE_OLD, 'bases/notes.md']);
    const calls: string[] = [];
    const rmdir = adapter.rmdir.bind(adapter);
    adapter.rmdir = (path: string, recursive: boolean) => { calls.push(`${path}:${recursive}`); return rmdir(path, recursive); };
    const sink = logSink();
    await scrubOldState(adapter as never, DIR, FOLDER, sink.log);
    expect(calls).toEqual([]);
    expect(pathsOf(adapter)).toEqual(expected(['bases/notes.md']));
    expect(sink.events).toEqual([]);
  });

  it('runs only for a paired device that owns the folder, never for a copy, legacy or unpaired state', () => {
    const base: DeviceSession = { owned: false, paired: false, claimed: false, source: 'legacy', storedDeviceId: '', localMarker: '' };
    const owner = { ...base, owned: true, paired: true, claimed: true, source: 'device' as const, localMarker: 'm1' };
    const freshPairing = { ...base };
    claimDevice(freshPairing);
    expect(mayScrub(owner, true)).toBe(true);
    expect(mayScrub(freshPairing, true)).toBe(true);
    expect(mayScrub(base, true)).toBe(false);
    expect(mayScrub({ ...base, source: 'copy' }, true)).toBe(false);
    // A healed copy is paired at load but is not the owner: its folder is not scrubbed.
    expect(mayScrub({ ...owner, source: 'copy' }, true)).toBe(false);
  });

  it('never runs when device storage is not ready, even for the owner', () => {
    const owner: DeviceSession = { owned: true, paired: true, claimed: true, source: 'device', storedDeviceId: '', localMarker: 'm1' };
    expect(mayScrub(owner, false)).toBe(false);
  });

  it('refuses any plugin folder other than this plugin folder, and makes no adapter call', async () => {
    const odd = ['', '/', '..', '.obsidian/plugins/slatio-sync/..', '.obsidian/plugins/other', 'plugins/slatio-sync', '/.obsidian/plugins/slatio-sync', '.obsidian/plugins/slatio-sync/../x', 'x/.obsidian/plugins/slatio-sync'];
    for (const dir of odd) {
      const adapter = folder([...OLD, ...KEEP, ...BASE_OLD]);
      const calls: string[] = [];
      for (const method of ['exists', 'list', 'remove', 'rmdir'] as const) {
        const real = adapter[method].bind(adapter) as (...args: unknown[]) => unknown;
        (adapter as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => { calls.push(`${method}:${String(args[0])}`); return real(...args); };
      }
      const before = new Map(adapter.files);
      await scrubOldState(adapter as never, dir, FOLDER, logSink().log);
      expect(calls, JSON.stringify(dir)).toEqual([]);
      expect(adapter.files, JSON.stringify(dir)).toEqual(before);
    }
  });

  it('refuses when the expected folder is incomplete', async () => {
    for (const cfg of [{ configDir: '', pluginId: 'slatio-sync' }, { configDir: '.obsidian', pluginId: '' }]) {
      const adapter = folder([...OLD]);
      await scrubOldState(adapter as never, DIR, cfg, logSink().log);
      expect(adapter.files.has(`${DIR}/seen.json`)).toBe(true);
    }
  });

  it('accepts the plugin folder with a trailing slash', async () => {
    const adapter = folder([...OLD, ...KEEP]);
    await scrubOldState(adapter as never, `${DIR}/`, FOLDER, logSink().log);
    expect(pathsOf(adapter)).toEqual(expected(KEEP));
  });

  it('a paired owner data.json has no identity after the first save, and keeps the shared fields', async () => {
    const local = new MemoryDeviceLocal();
    const session: DeviceSession = { owned: false, paired: false, claimed: false, source: 'legacy', storedDeviceId: '', localMarker: '' };
    claimDevice(session);
    const settings = sanitizeSettings({ ovid: OVID, vaultId: 'vault-1', couchUrl: 'https://couch.example', username: 'device-login', dbName: 'vault-db', deviceId: DEVICE, deviceName: 'Mac', logLevel: 'debug' });
    let written: Record<string, unknown> = {};
    const result = await saveDeviceState({ session, settings, pairingHost: 'slatio.example', disk: null, local, saveData: async data => { written = data; } });
    expect(result.paired).toBe(true);
    for (const key of ['couchUrl', 'username', 'deviceId', 'dbName', 'deviceName', 'pairingHost']) expect(written).not.toHaveProperty(key);
    expect(written).toMatchObject({ vaultId: 'vault-1', ovid: OVID, logLevel: 'debug', deviceMarkers: [session.localMarker] });
    expect(local.load(OVID)).toContain('https://couch.example');
  });
});
