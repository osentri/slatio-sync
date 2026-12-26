// Two Obsidian vaults of one app share one IndexedDB origin and can hold the same binding id (ovid).
// Their per-file sync state must not be shared.
import { describe, expect, it } from 'vitest';
import { newOvid } from '../../packages/sync-format/src/index.js';
import { claimStateScope } from '../src/file-store.js';
import SlatioSyncPlugin from '../src/main.js';
import { makeDevice, queue, settle, world, type Device } from '../test-support/devices.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';
import { LocalStorageFake } from '../test-support/obsidian-adapter.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';

globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval } as unknown as Window & typeof globalThis;

const OVID = newOvid();
const NOTES = ['one.md', 'two.md', 'three.md'];

/** A plugin instance of one Obsidian vault. `paired` gives it the stored identity and secrets of an earlier pairing. */
function vault(appId: string | undefined, idb: FakeIndexedDb, paired: boolean, onDisk: () => string[] = () => []) {
  const local = new LocalStorageFake(), secretStorage = new StrictSecretStorage();
  const data = paired ? { ovid: OVID, vaultId: 'v'.repeat(26), deviceMarkers: ['marker'] } : null;
  if (paired) {
    local.saveLocalStorage(`slatio-sync-identity:${OVID}`, JSON.stringify({ deviceMarker: 'marker', couchUrl: 'https://couch.test', dbName: 'db', username: 'u', vaultId: 'v'.repeat(26), ovid: OVID, deviceId: 'd'.repeat(26) }));
    for (const name of ['password', 'vault-keys', 'authority-public']) secretStorage.setSecret(`slatio-sync-${'v'.repeat(26)}-${name}`, 'x');
  }
  const app = {
    ...(appId === undefined ? {} : { appId }), secretStorage,
    loadLocalStorage: (key: string) => local.loadLocalStorage(key), saveLocalStorage: (key: string, value: unknown) => local.saveLocalStorage(key, value),
    vault: { getName: () => 'Test vault', configDir: '.obsidian', adapter: { exists: async (path: string) => onDisk().includes(path), mkdir: async () => {}, append: async () => {}, write: async () => {}, stat: async () => null } },
    workspace: { onLayoutReady: () => {} },
  };
  const plugin = new SlatioSyncPlugin(app as never, { id: 'test', dir: 'plugins/test', version: '0.0.0' } as never) as any;
  plugin.deviceDb = idb.asFactory();
  plugin.loadData = async () => data;
  plugin.saveData = async () => {};
  plugin.mountStatus = () => {};
  plugin.notify = () => {};
  plugin.settings.ovid = OVID;
  return plugin;
}

const stored = (idb: FakeIndexedDb) => [...idb.data].sort(([a], [b]) => a.localeCompare(b));
/** Rewrites a scope's entries to the keys of 0.0.80 and earlier, as an install before the upgrade holds them. */
function toLegacy(idb: FakeIndexedDb, appId: string): void {
  for (const [key, value] of [...idb.data]) {
    if (!key.startsWith(`${appId}/${OVID}/`)) continue;
    idb.data.delete(key);
    if (!key.endsWith('/scoped')) idb.data.set(key.slice(appId.length + 1), value);
  }
}
const deletes = (changes: Array<{ kind: string; path?: string }>) => changes.filter(change => change.kind === 'delete').map(change => change.path);

async function syncedVault(idb: FakeIndexedDb) {
  const { fake, slatio } = await world('vault-scope');
  const plugin = vault('appa', idb, true);
  const a: Device = await makeDevice('A', fake, slatio, 1, undefined, { files: plugin.stateFiles() });
  for (const path of NOTES) { a.io.setText(path, `${path} text\n`); queue(a, { kind: 'upsert', path }); }
  await settle([a], slatio);
  return { fake, slatio, a };
}

describe('device state is scoped per Obsidian vault', () => {
  it('a second fresh vault downloads every file, queues no delete and leaves the first vault alone', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio } = await syncedVault(idb);
    const before = stored(idb);
    const b = await makeDevice('B', fake, slatio, 2, undefined, { files: vault('appb', idb, false).stateFiles() });
    expect((await b.runtime.pull()).written).toBe(3);
    expect(b.io.list().sort()).toEqual(['one.md', 'three.md', 'two.md']);
    expect(deletes((await b.runtime.scanLocal({})).changes)).toEqual([]);
    expect(stored(idb).filter(([key]) => !key.startsWith('appb/'))).toEqual(before);
  });

  it('an upgrade with a queued delete is not adopted: legacy entries stay, nothing is deleted, the file is downloaded again', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio, a } = await syncedVault(idb);
    toLegacy(idb, 'appa');
    idb.data.set(`${OVID}/pending.json`, '["two.md"]');
    a.io.remove('two.md');
    const legacy = stored(idb);

    const plugin = vault('appa', idb, true, () => a.io.list());
    await plugin.onload();
    expect(plugin.stateReady).toBe(true);
    expect(stored(idb).filter(([key]) => !key.startsWith('appa/'))).toEqual(legacy);

    const upgraded = await makeDevice('A', fake, slatio, 1, undefined, { files: plugin.stateFiles(), io: a.io });
    expect((await upgraded.runtime.pull()).written).toBe(1);
    expect(a.io.list().sort()).toEqual(['one.md', 'three.md', 'two.md']);
    expect(deletes((await upgraded.runtime.scanLocal({})).changes)).toEqual([]);
  });

  it('a queued edit of a tracked file that is absent is not read as a delete: the second vault does not adopt and sends none', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio, a } = await syncedVault(idb);
    toLegacy(idb, 'appa');
    idb.data.set(`${OVID}/pending.json`, '["two.md"]'); // pending.json keeps no operation, so this may be an edit
    a.io.remove('two.md');
    const legacy = stored(idb);

    const second = vault('appb', idb, true, () => a.io.list());
    await second.onload();
    expect(stored(idb).filter(([key]) => !key.startsWith('appb/'))).toEqual(legacy);

    const b = await makeDevice('B', fake, slatio, 2, undefined, { files: second.stateFiles(), io: a.io });
    expect(deletes((await b.runtime.scanLocal({})).changes)).toEqual([]);
  });

  it('an upgrade with every tracked file present adopts the state', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio, a } = await syncedVault(idb);
    toLegacy(idb, 'appa');

    const plugin = vault('appa', idb, true, () => a.io.list());
    await plugin.onload();
    expect([...idb.data.keys()].filter(key => key.startsWith(`${OVID}/`))).toEqual([]);
    expect(idb.data.has(`appa/${OVID}/sync-state.json`)).toBe(true);
    const upgraded = await makeDevice('A', fake, slatio, 1, undefined, { files: plugin.stateFiles(), io: a.io });
    expect((await upgraded.runtime.pull()).written).toBe(0);
    expect(deletes((await upgraded.runtime.scanLocal({})).changes)).toEqual([]);
  });

  it('with two paired vaults the empty one loading first takes nothing and deletes nothing; the full one then takes it', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio, a } = await syncedVault(idb);
    toLegacy(idb, 'appa');
    const legacy = stored(idb);

    const empty = vault('appb', idb, true);
    await empty.onload();
    expect(stored(idb).filter(([key]) => !key.startsWith('appb/'))).toEqual(legacy);
    expect([...idb.data.keys()].filter(key => key.startsWith('appb/'))).toEqual([`appb/${OVID}/scoped`]);
    const b = await makeDevice('B', fake, slatio, 2, undefined, { files: empty.stateFiles() });
    expect((await b.runtime.pull()).written).toBe(3);
    expect(deletes((await b.runtime.scanLocal({})).changes)).toEqual([]);

    await vault('appa', idb, true, () => a.io.list()).onload();
    expect([...idb.data.keys()].filter(key => key.startsWith(`${OVID}/`))).toEqual([]);
    expect(idb.data.has(`appa/${OVID}/sync-state.json`)).toBe(true);
  });

  it('with one tracked file missing nothing is taken: the file is downloaded again, not deleted', async () => {
    const idb = new FakeIndexedDb();
    const { fake, slatio, a } = await syncedVault(idb);
    toLegacy(idb, 'appa');
    a.io.remove('three.md');
    const legacy = stored(idb);

    const plugin = vault('appa', idb, true, () => a.io.list());
    await plugin.onload();
    expect(stored(idb).filter(([key]) => !key.startsWith('appa/'))).toEqual(legacy);
    const upgraded = await makeDevice('A', fake, slatio, 1, undefined, { files: plugin.stateFiles(), io: a.io });
    expect((await upgraded.runtime.pull()).written).toBe(1);
    expect(a.io.list().sort()).toEqual(['one.md', 'three.md', 'two.md']);
    expect(deletes((await upgraded.runtime.scanLocal({})).changes)).toEqual([]);
  });

  it('an unpaired vault does not take legacy entries at load', async () => {
    const idb = new FakeIndexedDb();
    idb.data.set(`${OVID}/pending.json`, '["x.md"]');
    const plugin = vault('appb', idb, false);
    await plugin.onload();
    expect(stored(idb)).toEqual([[`${OVID}/pending.json`, '["x.md"]']]);
  });

  it('a freshly paired vault stays without legacy entries on its next load, even before its first sync', async () => {
    const idb = new FakeIndexedDb();
    idb.data.set(`${OVID}/pending.json`, '["x.md"]');
    await claimStateScope('appb', OVID, idb.asFactory()); // what pairing does
    await vault('appb', idb, true).onload();
    expect(stored(idb)).toEqual([[`appb/${OVID}/scoped`, '1'], [`${OVID}/pending.json`, '["x.md"]']].sort(([a], [b]) => a!.localeCompare(b!)));
  });

  it('a vault with state of its own, or already decided, never takes legacy entries', async () => {
    const idb = new FakeIndexedDb();
    await vault('appa', idb, true).onload();
    idb.data.set(`${OVID}/pending.json`, '["x.md"]'); // written later by a vault still on the old plugin
    await vault('appa', idb, true).onload();
    expect(stored(idb)).toEqual([[`appa/${OVID}/scoped`, '1'], [`${OVID}/pending.json`, '["x.md"]']].sort(([a], [b]) => a!.localeCompare(b!)));
  });

  it('a failed move changes nothing, keeps sync off, and the next load retries', async () => {
    const idb = new FakeIndexedDb();
    idb.data.set(`${OVID}/pending.json`, '["x.md"]');
    idb.failWrite = new Error('QuotaExceededError');
    const first = vault('appa', idb, true);
    await first.onload();
    expect([first.stateReady, first.stopped]).toEqual([false, true]);
    expect(stored(idb)).toEqual([[`${OVID}/pending.json`, '["x.md"]']]);
    const second = vault('appa', idb, true);
    await second.onload();
    expect(second.stateReady).toBe(true);
    expect(stored(idb)).toEqual([[`appa/${OVID}/pending.json`, '["x.md"]'], [`appa/${OVID}/scoped`, '1']]);
  });

  it('without an app id sync stays off and the shared key is never used', async () => {
    const idb = new FakeIndexedDb();
    idb.data.set(`${OVID}/pending.json`, '["x.md"]');
    const plugin = vault(undefined, idb, true);
    await plugin.onload();
    expect([plugin.stateReady, plugin.stopped]).toEqual([false, true]);
    await expect(plugin.stateFiles().read('pending.json')).rejects.toThrow('no app id for device state');
    expect(stored(idb)).toEqual([[`${OVID}/pending.json`, '["x.md"]']]);
  });
});
