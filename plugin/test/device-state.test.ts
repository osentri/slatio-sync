import { describe, expect, it } from 'vitest';
import { b32, b64u, isId16 } from '../../packages/sync-format/src/index.js';
import { DEFAULT_SETTINGS, chooseDeviceId, type SyncSettings } from '../src/settings.js';
import { addMarker, canStoreDeviceIdentity, type DeviceLocal, markersOf, newDeviceMarker, obsidianDeviceLocal, readDeviceIdentity, resolveDeviceState } from '../src/device-store.js';
import { armReplaceKeys, claimDevice, forgetKeptNotice, guardedSave, loadDeviceSession, mayStartSync, offerReplaceKeys, refreshDeviceMarker, saveDeviceState, takeReplaceKeys, type DeviceSession } from '../src/device-session.js';
import { clearPairing, forgetVaultBinding, makePairStore, mergeFloor, secretGate } from '../src/pair-glue.js';
import { indexedDbFileStore, loadRecordStore, memoryFileStore, saveRecordStore, seenStore } from '../src/file-store.js';
import { RecordStore } from '../src/records-state.js';
import { createSecrets, hasAnyStoredKeys } from '../src/secrets.js';
import { MemoryDeviceLocal } from '../test-support/memory-device-store.js';
import { LocalStorageFake, fakeObsidianApp } from '../test-support/obsidian-adapter.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';
import { COPIED_NOTICE, REPAIR_NOTICE } from '../src/notices.js';

// Plan section 5 tests 1, 2, 3, 6, 7, 7b, 10. Test 3 (copy starts empty) is todo until S3.
// Test 8 (trust floor) and test 11 (logs) are in their own files.

const idOf = (fill: number) => b32(new Uint8Array(16).fill(fill));
const OVID = idOf(1);
const DEVICE_A = idOf(2);
const DEVICE_B = idOf(3);
const DEVICE_COPY = idOf(4);
const RANDOM = idOf(5);
const MARK_A = 'a'.repeat(32);
const MARK_B = 'b'.repeat(32);

const always = () => true;
const never = () => false;

/** The shared vault folder: one data.json, visible to every device that opens it. */
type Folder = { data: Record<string, unknown> | null };
const copyOf = <T>(value: T): T => structuredClone(value);

/** A device: its own device-local storage. */
function device() {
  return { local: new MemoryDeviceLocal() };
}

async function open(dev: { local: DeviceLocal }, folder: Folder, credentialsOk: (settings: SyncSettings) => boolean = always) {
  return loadDeviceSession(copyOf(folder.data), dev.local, credentialsOk);
}

async function persist(dev: { local: DeviceLocal }, folder: Folder, session: DeviceSession, settings: SyncSettings) {
  return saveDeviceState({ session, settings, pairingHost: '', disk: copyOf(folder.data), local: dev.local, saveData: async data => { folder.data = data; } });
}

/** Pairs `dev` with `folder` the way pair-ui does: load, fill in the bundle, claim, save. */
async function pairDevice(dev: { local: DeviceLocal }, folder: Folder, deviceId: string) {
  const loaded = await open(dev, folder);
  const settings = { ...loaded.settings, vaultId: 'vault-1', ovid: OVID, couchUrl: 'https://couch.example', dbName: 'vault-db', username: `user-${deviceId.slice(0, 4)}`, deviceId, deviceName: 'Mac' };
  claimDevice(loaded.session);
  await persist(dev, folder, loaded.session, settings);
  return { session: loaded.session, settings };
}

describe('device store fakes and markers (green)', () => {
  it('reads the markers listed in data.json, including a legacy single deviceMarker, deduplicated and capped to the newest 16', () => {
    expect(markersOf({ deviceMarker: MARK_A })).toEqual([MARK_A]);
    expect(markersOf({ deviceMarker: MARK_A, deviceMarkers: [MARK_A, MARK_B] })).toEqual([MARK_A, MARK_B]);
    expect(markersOf({ deviceMarkers: [MARK_A, 7, '', null] })).toEqual([MARK_A]);
    expect(markersOf(null)).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(32, '0'));
    expect(markersOf({ deviceMarkers: many })).toEqual(many.slice(-16));
  });

  it('makes random markers distinct and adds a marker as the newest entry', () => {
    expect(newDeviceMarker()).toMatch(/^[0-9a-f]{32}$/);
    expect(newDeviceMarker()).not.toBe(newDeviceMarker());
    expect(addMarker([MARK_A], MARK_B)).toEqual([MARK_A, MARK_B]);
    expect(addMarker([MARK_A, MARK_B], MARK_A)).toEqual([MARK_B, MARK_A]);
  });
});

describe('device-local identity seam', () => {
  it('round-trips per ovid through Obsidian localStorage', () => {
    const local = obsidianDeviceLocal(new LocalStorageFake());
    local.save(OVID, JSON.stringify({ deviceMarker: MARK_A }));
    expect(local.load(OVID)).toBe(JSON.stringify({ deviceMarker: MARK_A }));
    expect(local.load(DEVICE_A)).toBeNull();
    local.save(OVID, null);
    expect(local.load(OVID)).toBeNull();
  });

  it('treats a missing or throwing localStorage as no local state', () => {
    const absent = obsidianDeviceLocal({});
    absent.save(OVID, 'x');
    expect(absent.load(OVID)).toBeNull();
    const throwing = obsidianDeviceLocal({ loadLocalStorage: () => { throw new Error('storage unavailable'); } });
    expect(throwing.load(OVID)).toBeNull();
  });

  it('reads only a JSON object as identity; junk is no identity', () => {
    for (const text of ['not json', '[1,2]', '"text"', '42', 'null']) {
      const local = new MemoryDeviceLocal();
      local.save(OVID, text);
      expect(readDeviceIdentity(local, OVID)).toBeNull();
    }
    expect(readDeviceIdentity(new MemoryDeviceLocal(), '')).toBeNull();
  });

  it('allows pairing only when both localStorage calls exist', () => {
    expect(canStoreDeviceIdentity(new LocalStorageFake())).toBe(true);
    expect(canStoreDeviceIdentity({ loadLocalStorage: () => null })).toBe(false);
    expect(canStoreDeviceIdentity({})).toBe(false);
  });
});

describe('copy detection (resolveDeviceState)', () => {
  it('precondition: fixture ids are valid record ids', () => {
    expect([OVID, DEVICE_A, DEVICE_B, DEVICE_COPY, RANDOM].every(isId16)).toBe(true);
  });

  // Plan test 1 (resolver half): a copy with no device-local state is unpaired and writes nothing.
  it('1: a copied folder is unpaired on the copy and writes nothing to device-local state', async () => {
    const copyLocal = new MemoryDeviceLocal();
    const before = copyLocal.snapshot();
    const result = await resolveDeviceState({ ovid: OVID, data: { deviceMarkers: [MARK_A], deviceId: DEVICE_A }, local: copyLocal });
    expect(result).toEqual({ paired: false, source: 'copy' });
    expect(copyLocal.snapshot()).toBe(before);
  });

  // Plan test 2: same device restart uses device-local state, no migration.
  it('2: same device restart uses device-local state and writes nothing', async () => {
    const local = new MemoryDeviceLocal();
    local.save(OVID, JSON.stringify({ deviceMarker: MARK_A, deviceId: DEVICE_A }));
    const before = local.snapshot();
    const result = await resolveDeviceState({ ovid: OVID, data: { deviceMarkers: [MARK_A] }, local });
    expect(result).toEqual({ paired: true, source: 'device', deviceId: DEVICE_A });
    expect(local.snapshot()).toBe(before);
  });

  // Plan test 3: legacy data.json without a marker is unpaired, never adopted.
  it('3: legacy data.json without a marker is unpaired and nothing is adopted', async () => {
    const local = new MemoryDeviceLocal();
    const result = await resolveDeviceState({ ovid: OVID, data: { deviceId: DEVICE_A }, local });
    expect(result).toEqual({ paired: false, source: 'legacy' });
    expect(local.snapshot()).toBe(new MemoryDeviceLocal().snapshot());
  });

  it('a single deviceMarker from an S2 data.json is read as a one-element list', async () => {
    const local = new MemoryDeviceLocal();
    local.save(OVID, JSON.stringify({ deviceMarker: MARK_A, deviceId: DEVICE_A }));
    expect(await resolveDeviceState({ ovid: OVID, data: { deviceMarker: MARK_A }, local })).toEqual({ paired: true, source: 'device', deviceId: DEVICE_A });
  });

  // Plan test 7: a copied deviceId never wins over the device-local id.
  it('7: copied data.json deviceId never wins over the device-local id', async () => {
    const local = new MemoryDeviceLocal();
    local.save(OVID, JSON.stringify({ deviceMarker: MARK_B, deviceId: DEVICE_B }));
    const result = await resolveDeviceState({ ovid: OVID, data: { deviceMarkers: [MARK_B], deviceId: DEVICE_COPY }, local });
    expect(result.deviceId).toBe(DEVICE_B);
  });

  // Plan test 7 (chooseDeviceId, settings.ts): the device-local id beats the settings id.
  it('7b: chooseDeviceId prefers the device-local id over the copied settings id', () => {
    expect(chooseDeviceId({ settingsId: DEVICE_COPY, storedId: DEVICE_B, random: RANDOM })).toBe(DEVICE_B);
  });
});

describe('device session: the seam main.ts uses', () => {
  // Plan test 1: a copied folder keeps each device apart; device A's local state is byte-identical after B runs.
  it('1: device B on a copy loads no identity and device A local state is byte-identical', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const before = JSON.stringify([a.local.snapshot(), folder.data]);

    const b = device();
    const copy: Folder = { data: copyOf(folder.data) };
    const loaded = await open(b, copy);
    expect(loaded.session).toMatchObject({ paired: false, source: 'copy' });
    expect(loaded.settings).toMatchObject({ vaultId: '', couchUrl: '', username: '', deviceId: '' });
    await persist(b, copy, loaded.session, loaded.settings);

    expect(b.local.snapshot()).toBe(new MemoryDeviceLocal().snapshot());
    expect(JSON.stringify([a.local.snapshot(), folder.data])).toBe(before);
  });

  // Plan test 2: restart of the same device uses the device-local identity.
  it('2: same device restart loads its identity from device-local state', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const data = copyOf(folder.data);
    const loaded = await loadDeviceSession(data, a.local, always);
    expect(loaded.session).toMatchObject({ paired: true, owned: true, source: 'device', storedDeviceId: DEVICE_A });
    expect(loaded.settings).toMatchObject({ vaultId: 'vault-1', couchUrl: 'https://couch.example', deviceId: DEVICE_A });
    expect(folder.data).toEqual(data);
  });

  // Plan test 3: legacy data.json is not paired; its identity is kept as is on disk.
  it('3: legacy data.json loads no identity and a save keeps the file as it was', async () => {
    const dev = device();
    const folder: Folder = { data: { ovid: OVID, vaultId: 'vault-1', couchUrl: 'https://old.example', username: 'old', deviceId: DEVICE_A, logLevel: 'info' } };
    const loaded = await open(dev, folder);
    expect(loaded.session).toMatchObject({ paired: false, source: 'legacy' });
    expect(loaded.settings).toMatchObject({ couchUrl: '', username: '', deviceId: '', vaultId: '' });
    await persist(dev, folder, loaded.session, loaded.settings);
    expect(folder.data).toEqual({ ovid: OVID, vaultId: 'vault-1', couchUrl: 'https://old.example', username: 'old', deviceId: DEVICE_A, logLevel: 'info', statusLocation: 'both' });
  });

  // Plan test 6: device-local state cleared, copied data.json present: unpaired, its identity and vault id are not used.
  it('6: cleared device-local state with a copied data.json is unpaired and loads no identity', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const loaded = await open(device(), folder);
    expect(loaded.session.paired).toBe(false);
    expect(loaded.settings).toMatchObject({ vaultId: '', couchUrl: '', dbName: '', username: '' });
    expect(loaded.pairingHost).toBe('');
  });

  // Plan test 10: ovid survives a copy; forgetting the binding clears ovid and the identity kept for it on that device.
  it('10: a copy keeps ovid, and forgetting the binding clears ovid and the copy identity kept for it', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const copy = device();
    copy.local.save(OVID, JSON.stringify({ deviceMarker: MARK_B, deviceId: DEVICE_B }));
    const loaded = await open(copy, folder);
    expect(loaded.settings.ovid).toBe(OVID);
    const forgotten = forgetVaultBinding(loaded.settings, copy.local);
    expect(forgotten.ovid).toBe('');
    expect(copy.local.load(OVID)).toBeNull();
    expect(a.local.load(OVID)).not.toBeNull();
  });

  // Finding 1 (round 1): an unclaimed save writes back the file as found, markers included.
  it('an unclaimed save keeps the on-disk markers of the device that owns the folder', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const b = device();
    const loaded = await open(b, folder);
    await persist(b, folder, loaded.session, { ...loaded.settings, logLevel: 'debug' });
    expect(folder.data).toMatchObject({ deviceMarkers: [expect.any(String)], logLevel: 'debug' });
    expect((await open(a, folder)).session.paired).toBe(true);
  });

  it('an unclaimed save keeps a legacy single deviceMarker in data.json', async () => {
    const b = device();
    const folder: Folder = { data: { ovid: OVID, deviceMarker: MARK_A } };
    const loaded = await open(b, folder);
    await persist(b, folder, loaded.session, loaded.settings);
    expect(folder.data).toEqual({ ovid: OVID, deviceMarker: MARK_A, logLevel: 'info', statusLocation: 'both' });
  });

  it('an unclaimed save keeps a changed status location across a reload', async () => {
    const b = device();
    const folder: Folder = { data: { ovid: OVID, deviceMarkers: [MARK_A] } };
    const loaded = await open(b, folder);
    await persist(b, folder, loaded.session, { ...loaded.settings, statusLocation: 'ribbon' });
    expect((await open(b, folder)).settings.statusLocation).toBe('ribbon');
  });

  // Round 1 finding 2: typed identity on a copy is not written and the copy stays unpaired.
  it('typed identity on an unpaired copy is not written and the device stays unpaired', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const before = copyOf(folder.data);
    const b = device();
    const copy: Folder = { data: copyOf(folder.data) };
    const loaded = await open(b, copy);
    await persist(b, copy, loaded.session, { ...loaded.settings, couchUrl: 'https://attacker.example', dbName: 'x', username: 'x', vaultId: 'vault-1' });
    expect(loaded.session.paired).toBe(false);
    expect(copy.data).toEqual({ ...before, logLevel: 'info' });
    expect(b.local.snapshot()).toBe(new MemoryDeviceLocal().snapshot());
  });

  // Round 1 finding 3: two devices pair the same folder, and neither loses pairing.
  it('two devices pair the same folder and neither loses pairing', async () => {
    const a = device();
    const b = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const markerA = (await open(a, folder)).session.localMarker;
    expect(folder.data?.deviceMarkers).toEqual([markerA]);

    await pairDevice(b, folder, DEVICE_B);
    const markerB = (await open(b, folder)).session.localMarker;
    expect(markerB).not.toBe(markerA);
    expect([...(folder.data?.deviceMarkers as string[])].sort()).toEqual([markerA, markerB].sort());

    expect((await open(a, folder)).session.paired).toBe(true);
    expect((await open(b, folder)).session.paired).toBe(true);

    // A saves again while B is listed: the folder keeps B's marker.
    const again = await open(a, folder);
    await persist(a, folder, again.session, again.settings);
    expect([...(folder.data?.deviceMarkers as string[])].sort()).toEqual([markerA, markerB].sort());
    expect((await open(b, folder)).session.paired).toBe(true);
  });

  // Round 1 finding 4: a re-pair with a new device id must not keep the old id for sync.
  it('4: after re-pairing with a new device id, the sync id uses the new id', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const loaded = await open(a, folder);
    expect(loaded.session.storedDeviceId).toBe(DEVICE_A);
    claimDevice(loaded.session);
    await persist(a, folder, loaded.session, { ...loaded.settings, deviceId: DEVICE_B });
    const reopened = await open(a, folder);
    expect(chooseDeviceId({ settingsId: DEVICE_B, storedId: reopened.session.storedDeviceId, random: RANDOM })).toBe(DEVICE_B);
  });
});

describe('round 2 review findings (written red first)', () => {
  // F1: a copy with no local marker must not overwrite the secrets the original vault already has on this device.
  it('F1: a copy with no local marker cannot overwrite the secrets of the vault it copied', async () => {
    const storage = new StrictSecretStorage();
    createSecrets(storage, () => 'vault-1').set('password', 'original');
    const dev = device();
    const folder: Folder = { data: { ovid: OVID, vaultId: 'vault-1', deviceMarkers: [MARK_A] } };
    const loaded = await open(dev, folder);
    const store = makePairStore({
      secretsFor: vaultId => createSecrets(storage, () => vaultId), ownsFolder: () => loaded.session.owned, replaceVault: null,
      loadSettings: () => loaded.settings, saveSettings: () => undefined, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => undefined }),
    });
    const result = store.setSecret('password', 'copy', 'vault-1');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Keys for this vault are already stored in this app');
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('original');
  });

  it('F1: a device that owns the folder may replace its own vault secrets', async () => {
    const storage = new StrictSecretStorage();
    createSecrets(storage, () => 'vault-1').set('password', 'original');
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const loaded = await open(a, folder);
    const store = makePairStore({
      secretsFor: vaultId => createSecrets(storage, () => vaultId), ownsFolder: () => loaded.session.owned, replaceVault: null,
      loadSettings: () => loaded.settings, saveSettings: () => undefined, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => undefined }),
    });
    expect(store.setSecret('password', 'renewed', 'vault-1').ok).toBe(true);
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('renewed');
  });

  // F2: removing pairing on one device of a shared folder keeps the others paired.
  it('F2: devices A and B share a folder; B removes pairing; A restarts and is still paired', async () => {
    const a = device();
    const b = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const paired = await pairDevice(b, folder, DEVICE_B);
    let settingsB = paired.settings;
    clearPairing({ secrets: { clear: () => undefined }, settings: settingsB, save: next => { settingsB = next; } });
    await persist(b, folder, paired.session, settingsB);

    const restarted = await open(a, folder);
    expect(restarted.session.paired).toBe(true);
    expect(restarted.settings.vaultId).toBe('vault-1');
    expect(folder.data).toMatchObject({ vaultId: 'vault-1', ovid: OVID });
    expect(folder.data?.deviceMarkers).not.toContain(paired.session.localMarker);
  });

  it('F2: a device takes its vault id from its own device-local identity, not from the shared data.json', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    folder.data = { ...folder.data, vaultId: 'vault-other' };
    expect((await open(a, folder)).settings.vaultId).toBe('vault-1');
  });

  // F3: state is device-local (IndexedDB per ovid), so a copy's folder files are never read and the pairing device starts empty.
  it('S3: a copy that pairs starts from empty sync state, replays no pending.json', async () => {
    const a = device();
    const folder: Folder = { data: null };
    const idbA = new FakeIndexedDb();
    await pairDevice(a, folder, DEVICE_A);
    await indexedDbFileStore('app', OVID, idbA.asFactory()).write('pending.json', '["notes/gone.md"]');
    const { adapter } = fakeObsidianApp();
    const oldFolderFiles = ['sync-state.json', 'seen.json', 'records.json', 'pending.json', 'bases/aaaaaaaaaaaaaaaaaaaaaaaaaa.txt'];
    for (const name of oldFolderFiles) adapter.files.set(`plugins/slatio-sync/${name}`, '{"copied":true}');
    const reads: string[] = [];
    const read = adapter.read.bind(adapter);
    adapter.read = async (path: string) => { reads.push(path); return read(path); };
    const copy: Folder = { data: copyOf(folder.data) };
    const b = device();
    await pairDevice(b, copy, DEVICE_COPY);
    const idbB = new FakeIndexedDb();
    const stateB = indexedDbFileStore('app', OVID, idbB.asFactory());
    for (const name of ['pending.json', 'sync-state.json', 'records.json', 'seen.json', `bases/${'a'.repeat(26)}.txt`]) expect(await stateB.read(name)).toBeNull();
    expect(reads).toEqual([]);
    expect(await indexedDbFileStore('app', OVID, idbA.asFactory()).read('pending.json')).toBe('["notes/gone.md"]');
  });

  it('M1: a copy dropped on a device that already paired this vault heals with that device\'s own identity and state, never the folder\'s', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const idbA = new FakeIndexedDb();
    await indexedDbFileStore('app', OVID, idbA.asFactory()).write('seen.json', 'device-own');
    // The folder's markers were rewritten by another device: this device's marker is no longer listed.
    const copied: Folder = { data: { ...copyOf(folder.data), deviceMarkers: [MARK_B] } };
    const loaded = await open(a, copied);
    expect(loaded.session.paired).toBe(true);
    expect(loaded.settings.deviceId).toBe(DEVICE_A);
    expect(await indexedDbFileStore('app', OVID, idbA.asFactory()).read('seen.json')).toBe('device-own');
  });

  it('guardedSave keeps the gate closed while any save is still running, and reopens when the last one finishes', async () => {
    const gate = { stopped: false };
    let finishFirst!: () => void;
    const first = guardedSave(gate, () => new Promise<{ paired: boolean }>(resolve => { finishFirst = () => resolve({ paired: true }); }));
    await guardedSave(gate, async () => ({ paired: true }));
    expect(gate.stopped).toBe(true);
    finishFirst();
    await first;
    expect(gate.stopped).toBe(false);
  });

  it('guardedSave stays stopped when the save throws', async () => {
    const gate = { stopped: false };
    await expect(guardedSave(gate, async () => { throw new Error('disk'); })).rejects.toThrow('disk');
    expect(gate.stopped).toBe(true);
  });

  // F4: a failed local write reports unpaired and does not throw out of the save.
  it('F4: a failing localStorage write makes the save report unpaired', async () => {
    const storage = { loadLocalStorage: () => null, saveLocalStorage: () => { throw new Error('quota'); } };
    const dev = { local: obsidianDeviceLocal(storage) };
    const folder: Folder = { data: null };
    const loaded = await open(dev, folder);
    const settings = { ...loaded.settings, vaultId: 'vault-1', ovid: OVID, couchUrl: 'https://couch.example', deviceId: DEVICE_A };
    claimDevice(loaded.session);
    const result = await persist(dev, folder, loaded.session, settings);
    expect(result.paired).toBe(false);
  });

  // F5: forgetting on a copy persists: ovid leaves data.json when no other device is listed.
  it('F5: forgetting the binding on a copy with no other device listed clears ovid in data.json', async () => {
    const dev = device();
    const folder: Folder = { data: { ovid: OVID, vaultId: 'vault-1', logLevel: 'info' } };
    const loaded = await open(dev, folder);
    await persist(dev, folder, loaded.session, forgetVaultBinding(loaded.settings, dev.local));
    expect(folder.data).toMatchObject({ ovid: '' });
    expect(forgetKeptNotice(folder.data)).toBeNull();
  });

  it('F5: forgetting the binding on a copy while another device is listed clears nothing shared', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const copy = device();
    const loaded = await open(copy, folder);
    await persist(copy, folder, loaded.session, forgetVaultBinding(loaded.settings, copy.local));
    expect(folder.data).toMatchObject({ ovid: OVID, vaultId: 'vault-1' });
    // The user is told, with the way out that works for a copy: without data.json nothing is bound.
    expect(forgetKeptNotice(folder.data)).toBe('The vault binding was kept: a paired device is listed for this folder. If this folder is a copy, delete data.json in its Slatio Sync plugin folder and restart Obsidian. Then pair.');
    const fresh = await open(copy, { data: null });
    expect(fresh.settings.ovid).toBe('');
    expect(forgetKeptNotice(null)).toBeNull();
  });

  // F6: a restarting device moves its marker to the newest slot, so later pairings do not evict it.
  it('F6: a paired restart moves its marker to the newest slot so 16 later pairings do not evict it', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const others = Array.from({ length: 16 }, (_, i) => (i + 1).toString(16).padStart(32, '0'));
    for (const other of others.slice(0, 15)) folder.data = { ...folder.data, deviceMarkers: addMarker(markersOf(folder.data), other) };
    const loaded = await open(a, folder);
    await refreshDeviceMarker(loaded.session, copyOf(folder.data), async data => { folder.data = data; });
    folder.data = { ...folder.data, deviceMarkers: addMarker(markersOf(folder.data), others[15]!) };
    expect((await open(a, folder)).session.paired).toBe(true);
  });

  // F7: a matching marker without credentials (after a Remove pairing, or a wiped keychain) is not paired and stays stopped.
  it('F7: a matching marker without credentials is not paired and stays stopped', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const loaded = await open(a, folder, never);
    expect(loaded.session.paired).toBe(false);
    expect(loaded.stopped).toBe(true);
    expect(loaded.settings.couchUrl).toBe('');
  });

  // F8: a legacy folder that had a vault asks for a new pairing; a fresh folder and a copy get their own notices.
  it('F8: a legacy folder with a vault shows the repair notice, a fresh folder none, a copy the copy notice', async () => {
    const legacy = await open(device(), { data: { ovid: OVID, vaultId: 'vault-1' } });
    expect(legacy.notice).toBe(REPAIR_NOTICE);
    const fresh = await open(device(), { data: null });
    expect(fresh.notice).toBeNull();
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    expect((await open(device(), folder)).notice).toBe(COPIED_NOTICE);
  });

  // F9: claiming a device marks it paired at once, so the settings can unlock without a restart.
  it('F9: claiming a device marks it paired and owned at once', async () => {
    const loaded = await open(device(), { data: null });
    claimDevice(loaded.session);
    expect(loaded.session).toMatchObject({ paired: true, owned: true, claimed: true });
  });

  // F10: a copy pairing into its own state leaves the original device's local state unchanged.
  it('F10: a copy pairing into its own state leaves the original device local state unchanged', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const before = a.local.snapshot();
    const copy: Folder = { data: copyOf(folder.data) };
    await pairDevice(device(), copy, DEVICE_B);
    expect(a.local.snapshot()).toBe(before);
  });
});

describe('round 3 review findings (written red first)', () => {
  // H1: sync starts only when the save kept this device paired and the session is paired.
  it('H1: sync may start only when the save reported paired and the session is paired', () => {
    const session = (over: Partial<DeviceSession>): DeviceSession => ({ owned: true, paired: true, claimed: true, source: 'device', storedDeviceId: DEVICE_A, localMarker: MARK_A, ...over });
    expect(mayStartSync(session({}), true)).toBe(true);
    expect(mayStartSync(session({}), false)).toBe(false);
    expect(mayStartSync(session({ paired: false }), true)).toBe(false);
  });

  // H2 (session side): a copy that does not claim keeps its state out of the folder; see pair-ui-flow for seen.json.

  // H3: a secret write over existing keys needs ownership or the one-shot override; the override is consumed once.
  it('H3: a secret write over existing keys is refused unless the device owns the folder or the override is armed', () => {
    expect(secretGate({ owned: false, replaceOnce: false, hasSecrets: true })).toBe('refuse');
    expect(secretGate({ owned: false, replaceOnce: true, hasSecrets: true })).toBe('replace');
    expect(secretGate({ owned: true, replaceOnce: false, hasSecrets: true })).toBe('ok');
    expect(secretGate({ owned: false, replaceOnce: false, hasSecrets: false })).toBe('ok');
  });

  it('H3: the replace override is one-shot', () => {
    const armed = { armed: true };
    expect(takeReplaceKeys(armed)).toBe(true);
    expect(takeReplaceKeys(armed)).toBe(false);
  });

  it('H4: the pairing dialog offers the replacement only for an unowned folder with stored keys', () => {
    expect(offerReplaceKeys({ owned: true, hasStored: true })).toBe(false);
    expect(offerReplaceKeys({ owned: false, hasStored: false })).toBe(false);
    expect(offerReplaceKeys({ owned: false, hasStored: true })).toBe(true);
  });

  it('H4b: an unbound folder sees stored keys of any vault; empty or foreign entries do not count', () => {
    const storage = new StrictSecretStorage();
    expect(hasAnyStoredKeys(storage)).toBe(false);
    storage.setSecret('other-plugin-key', 'x');
    createSecrets(storage, () => 'vault-9').set('password', 'p');
    createSecrets(storage, () => 'vault-9').clear('password');
    expect(hasAnyStoredKeys(storage)).toBe(false);
    createSecrets(storage, () => 'vault-9').set('password', 'p');
    expect(hasAnyStoredKeys(storage)).toBe(true);
  });

  it('H5: the dialog toggle arms the override for the folder vault only when it is on', () => {
    const state = { armed: false, vaultId: '' };
    armReplaceKeys(state, 'vault-1', false);
    expect(state).toEqual({ armed: false, vaultId: '' });
    armReplaceKeys(state, 'vault-1', true);
    expect(state).toEqual({ armed: true, vaultId: 'vault-1' });
    expect(takeReplaceKeys(state)).toBe(true);
    expect(state.armed).toBe(false);
  });

  it('H5b: from an unbound folder the toggle arms the wildcard, which applies once to the bundle vault only', () => {
    const storage = new StrictSecretStorage();
    createSecrets(storage, () => 'vault-1').set('password', 'original');
    createSecrets(storage, () => 'vault-2').set('password', 'second');
    const state = { armed: false, vaultId: '' };
    armReplaceKeys(state, '', false);
    expect(state).toEqual({ armed: false, vaultId: '' });
    armReplaceKeys(state, '', true);
    expect(state).toEqual({ armed: true, vaultId: '*' });
    const build = (replaceVault: string | null) => makePairStore({
      secretsFor: vaultId => createSecrets(storage, () => vaultId), ownsFolder: () => false, replaceVault,
      loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: () => undefined, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => undefined }),
    });
    const armedStore = build(state.armed ? state.vaultId : null);
    expect(armedStore.setSecret('password', 'new', 'vault-1').ok).toBe(true);
    expect(armedStore.replacedExisting()).toBe(true);
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('new');
    expect(storage.getSecret('slatio-sync-vault-2-password')).toBe('second');
    expect(takeReplaceKeys(state)).toBe(true);
    // After the one pairing the override is gone: a later pairing is refused, and an unarmed one is refused too.
    expect(build(state.armed ? state.vaultId : null).setSecret('password', 'again', 'vault-2').ok).toBe(false);
    expect(build(null).setSecret('password', 'again', 'vault-1').ok).toBe(false);
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('new');
    expect(storage.getSecret('slatio-sync-vault-2-password')).toBe('second');
  });

  // H3 + L1: with the override the pairing replaces the keys and says so; a rollback restores the keys it replaced.
  it('H3/L1: with the override a pairing replaces the existing keys, reports it, and rollback restores them', () => {
    const storage = new StrictSecretStorage();
    createSecrets(storage, () => 'vault-1').set('password', 'original');
    const store = makePairStore({
      secretsFor: vaultId => createSecrets(storage, () => vaultId), ownsFolder: () => false, replaceVault: 'vault-1',
      loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: () => undefined, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => undefined }),
    });
    expect(store.setSecret('password', 'new', 'vault-1').ok).toBe(true);
    expect(store.replacedExisting()).toBe(true);
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('new');
    store.rollbackSecret('password', 'vault-1');
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('original');
  });

  // L2: Remove clears the connection fields in data.json when no other device is listed, and keeps them otherwise.
  it('L2: removing the last device pairing clears the connection fields in data.json', async () => {
    const a = device();
    const folder: Folder = { data: null };
    const paired = await pairDevice(a, folder, DEVICE_A);
    let settings = paired.settings;
    clearPairing({ secrets: { clear: () => undefined }, settings, save: next => { settings = next; } });
    await persist(a, folder, paired.session, settings);
    expect(folder.data).toMatchObject({ couchUrl: '', username: '', deviceId: '', dbName: '' });
  });

  it('L2: removing a pairing while another device is listed clears the connection fields too; the other device keeps its own identity', async () => {
    const a = device();
    const b = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const paired = await pairDevice(b, folder, DEVICE_B);
    let settings = paired.settings;
    clearPairing({ secrets: { clear: () => undefined }, settings, save: next => { settings = next; } });
    await persist(b, folder, paired.session, settings);
    expect(folder.data).toMatchObject({ couchUrl: '', username: '', deviceId: '', dbName: '' });
  });

  // M1: a device whose own identity is kept locally and whose credentials exist re-lists its marker; a copy with no local identity stays a copy.
  it('M1: a device with its own identity and credentials, whose marker was dropped from the folder, is paired and re-lists it', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const mine = (await open(a, folder)).session.localMarker;
    folder.data = { ...folder.data, deviceMarkers: ['c'.repeat(32)] };
    const loaded = await open(a, folder);
    expect(loaded.session).toMatchObject({ paired: true, owned: true });
    await refreshDeviceMarker(loaded.session, copyOf(folder.data), async data => { folder.data = data; });
    expect(folder.data?.deviceMarkers).toContain(mine);
  });

  it('M1: a copy with no device-local identity stays a copy and is not re-listed', async () => {
    const a = device();
    const folder: Folder = { data: null };
    await pairDevice(a, folder, DEVICE_A);
    const copy = device();
    const loaded = await open(copy, folder);
    expect(loaded.session).toMatchObject({ paired: false, owned: false, source: 'copy' });
  });
});

describe('round 4 review findings (written red first)', () => {
  // H: the stored floor only rises. The merge takes the higher checkpoint generation and its digest.
  it('H: a stored floor is never lowered by a seed, and a lower stored floor is raised', () => {
    const seed = { headerGen: 3, checkpointGen: 5, checkpointDigest: 'seed', checkpointV: 1 as const };
    expect(mergeFloor({ checkpoint: { gen: 9, digest: 'stored', v: 1 } }, seed).checkpoint).toEqual({ gen: 9, digest: 'stored', v: 1 });
    expect(mergeFloor({ checkpoint: { gen: 1, digest: 'old', v: 1 } }, seed).checkpoint).toEqual({ gen: 5, digest: 'seed', v: 1 });
    expect(mergeFloor({}, seed).checkpoint).toEqual({ gen: 5, digest: 'seed', v: 1 });
  });


  // M1: the override names one vault; a store armed for another vault refuses to replace this vault's keys.
  it('M1: the replace override applies only to the armed vault', () => {
    const storage = new StrictSecretStorage();
    createSecrets(storage, () => 'vault-1').set('password', 'original');
    const store = makePairStore({
      secretsFor: vaultId => createSecrets(storage, () => vaultId), ownsFolder: () => false, replaceVault: 'vault-2',
      loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: () => undefined, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => undefined }),
    });
    expect(store.setSecret('password', 'new', 'vault-1').ok).toBe(false);
    expect(storage.getSecret('slatio-sync-vault-1-password')).toBe('original');
  });

  // M2: a save that throws after the identity was written restores the previous identity and reports unpaired.
  it('M2: a save that throws after the identity was written restores the previous identity and reports unpaired', async () => {
    const a = device();
    const folder: Folder = { data: null };
    const paired = await pairDevice(a, folder, DEVICE_A);
    const before = a.local.snapshot();
    const session = paired.session;
    const result = await saveDeviceState({
      session, settings: { ...paired.settings, deviceName: 'changed' }, pairingHost: '', disk: copyOf(folder.data), local: a.local,
      saveData: async () => { throw new Error('disk full'); },
    });
    expect(result.paired).toBe(false);
    expect(a.local.snapshot()).toBe(before);
    expect(session.paired).toBe(false);
    expect(mayStartSync(session, result.paired)).toBe(false);
  });
});

describe('round 5 review findings (written red first)', () => {
  // M1: two stores over one folder. A stale replica that loaded before the other wrote must not lower the floor.
  it('M1: a stale seen store cannot lower the floor another store already wrote', async () => {
    const files = memoryFileStore();
    const fresh = seenStore(files), stale = seenStore(files);
    const digest = (n: number) => b64u(new Uint8Array(32).fill(n));
    await fresh.save({ checkpoint: { gen: 9, digest: digest(9), v: 1 } });
    await stale.save({ checkpoint: { gen: 4, digest: digest(4), v: 1 } });
    expect(await seenStore(files).load()).toMatchObject({ checkpoint: { gen: 9, digest: digest(9) } });
  });

  // M3: sync stays stopped for the whole write and reopens only when the save kept the device paired.
  it('M3: the gate is closed during the write and reopens only after a paired save', async () => {
    const gate = { stopped: false };
    let seenDuringWrite: boolean | undefined;
    await guardedSave(gate, async () => { seenDuringWrite = gate.stopped; return { paired: true }; });
    expect(seenDuringWrite).toBe(true);
    expect(gate.stopped).toBe(false);
    await guardedSave(gate, async () => ({ paired: false }));
    expect(gate.stopped).toBe(true);
    await expect(guardedSave(gate, async () => { throw new Error('disk'); })).rejects.toThrow('disk');
    expect(gate.stopped).toBe(true);
  });
});

describe('a vault folder copied between two Mac profiles', () => {
  it('keeps the login, seen.json and records.json of each device apart and outside the folder', async () => {
    const a = device(), b = device();
    const idbA = new FakeIndexedDb(), idbB = new FakeIndexedDb();
    const original: Folder = { data: null };
    await pairDevice(a, original, DEVICE_A);
    const storeA = indexedDbFileStore('app', OVID, idbA.asFactory());
    const digest = b64u(new Uint8Array(32).fill(1));
    const record = (path: string) => { const records = new RecordStore(); records.set({ fid: DEVICE_A, record: { g: 1, p: path, d: false }, ctDigest: digest, digest: '0'.repeat(32) }); return records; };
    await seenStore(storeA).save({ checkpoint: { gen: 9, digest, v: 1 } });
    await saveRecordStore(storeA, record('a.md'));

    const copy: Folder = { data: copyOf(original.data) };
    expect((await open(b, copy)).session).toMatchObject({ paired: false, source: 'copy' });
    await pairDevice(b, copy, DEVICE_B);
    const storeB = indexedDbFileStore('app', OVID, idbB.asFactory());
    expect(await seenStore(storeB).load()).toEqual({});
    expect((await loadRecordStore(storeB)).all()).toEqual([]);
    await seenStore(storeB).save({ checkpoint: { gen: 2, digest, v: 1 } });
    await saveRecordStore(storeB, record('b.md'));

    // The copy travels back: A opens the folder B has written.
    const backAtA = await open(a, copy);
    expect(backAtA.settings.deviceId).toBe(DEVICE_A);
    expect(backAtA.settings.username).toBe(`user-${DEVICE_A.slice(0, 4)}`);
    expect((await open(b, copy)).settings.deviceId).toBe(DEVICE_B);
    expect(await seenStore(storeA).load()).toMatchObject({ checkpoint: { gen: 9 } });
    expect(await seenStore(storeB).load()).toMatchObject({ checkpoint: { gen: 2 } });
    expect((await loadRecordStore(storeA)).all().map(row => row.record.p)).toEqual(['a.md']);
    expect((await loadRecordStore(storeB)).all().map(row => row.record.p)).toEqual(['b.md']);
    expect(JSON.stringify(copy.data)).not.toMatch(/user-|couch\.example|vault-db|a\.md|b\.md/);
  });
});
