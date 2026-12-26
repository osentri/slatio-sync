import { sanitizeSettings, type SyncSettings } from './settings.js';
import { addMarker, markersOf, newDeviceMarker, readDeviceIdentity, resolveDeviceState, type DeviceLocal, type DeviceStateSource } from './device-store.js';
import { COPIED_NOTICE, REPAIR_NOTICE } from './notices.js';
import type { FileStore } from './file-store.js';

/** What this device knows about the vault folder it sits in. */
export interface DeviceSession {
  /** This device's marker is listed in the folder's data.json. A copy is not owned. */
  owned: boolean;
  /** Owned and has credentials: sync may start. */
  paired: boolean;
  /** Pairing wrote this device's identity and marker to the folder; saves may write the folder's binding. */
  claimed: boolean;
  source: DeviceStateSource;
  /** Device-local id. Input to chooseDeviceId, ahead of any data.json id. */
  storedDeviceId: string;
  /** This device's marker from device-local state, or '' when it has none. */
  localMarker: string;
}

export interface LoadedDevice {
  settings: SyncSettings;
  session: DeviceSession;
  pairingHost: string;
  /** The folder's vault id from data.json, kept for the recovery action when settings carry none. */
  folderVaultId: string;
  /** True unless paired: sync must not start. */
  stopped: boolean;
  /** One line for the user when this device must pair again, or null. */
  notice: string | null;
}

const str = (value: unknown): string => typeof value === 'string' ? value : '';
const BLANK = { username: '', dbName: '', couchUrl: '', deviceId: '', deviceName: '', vaultId: '' };

/** The notice for a device that is not paired: a copy, or a vault folder that needs a new pairing. */
export function pairingNotice(source: DeviceStateSource, hasOvid: boolean): string | null {
  if (source === 'copy') return COPIED_NOTICE;
  return hasOvid ? REPAIR_NOTICE : null;
}

/**
 * Settings for this device, from data.json and device-local state. Identity and the vault id come from device-local
 * state only when this device's marker is listed and `credentialsOk` agrees. Otherwise nothing identity-like is loaded.
 */
export async function loadDeviceSession(data: Record<string, unknown> | null, local: DeviceLocal, credentialsOk: (settings: SyncSettings) => boolean): Promise<LoadedDevice> {
  const raw = data ?? {};
  const ovid = str(raw.ovid);
  const resolved = await resolveDeviceState({ ovid, data: raw, local });
  const identity = readDeviceIdentity(local, ovid);
  const withIdentity = (use: boolean) => sanitizeSettings({ ...raw, ...BLANK, ...(use ? identity ?? {} : {}) });
  const kept = withIdentity(true);
  // A marker dropped from the folder while this device keeps its own identity and credentials: the folder is still this device's.
  // A copy has no device-local identity, so it never heals.
  // Safe to trust the folder's re-listing: the folder carries no sync state (device store only), so this heal reads this device's own state.
  const healed = resolved.source === 'copy' && !!identity?.deviceMarker && credentialsOk(kept);
  const owned = resolved.paired || healed;
  const paired = owned && credentialsOk(kept);
  return {
    settings: paired ? kept : withIdentity(false),
    folderVaultId: str(raw.vaultId),
    pairingHost: paired ? str(identity?.pairingHost) : '',
    stopped: !paired,
    notice: paired ? null : pairingNotice(resolved.source, ovid !== ''),
    session: {
      owned, paired, claimed: paired, source: resolved.source,
      storedDeviceId: paired ? str(identity?.deviceId) : '',
      localMarker: str(identity?.deviceMarker),
    },
  };
}

/**
 * Sync stays stopped while any save runs. The gate reopens only when the last running save finishes and kept this device paired.
 * A throw leaves it stopped. After unload it never reopens.
 */
export async function guardedSave<T extends { paired: boolean }>(gate: { stopped: boolean; saving?: number; unloading?: AbortController }, write: () => Promise<T>): Promise<T> {
  gate.saving = (gate.saving ?? 0) + 1;
  gate.stopped = true;
  let result: T;
  try { result = await write(); }
  finally { gate.saving -= 1; }
  if (gate.saving === 0) gate.stopped = !result.paired || gate.unloading?.signal.aborted === true;
  return result;
}

/**
 * Recovery action: forgets the trust floor (seen.json) in the device store only. The next checkpoint is then accepted from the
 * server without a check against history. Callers confirm with the user first.
 */
export async function resetTrustMemory(files: Pick<FileStore, 'remove'>): Promise<void> {
  await files.remove('seen.json');
}

/** Sync may start only when the save kept this device paired and the session agrees. */
export function mayStartSync(session: DeviceSession, saved: boolean): boolean {
  return saved && session.paired;
}

/** One-shot recovery override: returns the armed flag and disarms it, so it covers one pairing only. */
export function takeReplaceKeys(state: { armed: boolean }): boolean {
  const armed = state.armed;
  state.armed = false;
  return armed;
}

/** Wildcard vault id: an unbound folder does not know its vault before the claim, so the bundle's vault is the one. */
export const ANY_VAULT = '*';

/** The pairing dialog offers the override only for a folder this device does not own, with keys stored. hasStored is for the folder's vault, or for any vault when the folder has no vault id yet. */
export function offerReplaceKeys(input: { owned: boolean; hasStored: boolean }): boolean {
  return !input.owned && input.hasStored;
}

/** The dialog toggle arms the override for the folder's vault, or for the bundle's vault when the folder has none. Off leaves the state as it is. */
export function armReplaceKeys(state: { armed: boolean; vaultId: string }, folderVaultId: string, wanted: boolean): void {
  if (!wanted) return;
  state.armed = true;
  state.vaultId = folderVaultId || ANY_VAULT;
}

/** Pairing: this device now owns the folder. Its marker joins the folder's list; other devices' markers stay. */
export function claimDevice(session: DeviceSession): void {
  session.localMarker ||= newDeviceMarker();
  session.owned = true;
  session.claimed = true;
  session.paired = true;
  session.source = 'device';
}

/** Old folder state (plan section 4) is removed only when device storage is ready and this device paired and owns the folder: never a copy, legacy or unpaired state. */
export function mayScrub(session: DeviceSession, stateReady: boolean): boolean {
  return stateReady && session.paired && session.claimed && session.source !== 'copy';
}

/** Forget vault binding: the identity kept for this ovid goes too. */
export function forgetDeviceIdentity(local: DeviceLocal, ovid: string): void {
  if (ovid) local.save(ovid, null);
}

/** What to tell the user when Forget vault binding left the folder's binding in place (saveDeviceState keeps it while devices are listed), or null. */
export function forgetKeptNotice(disk: Record<string, unknown> | null): string | null {
  if (!str(disk?.ovid) || markersOf(disk).length === 0) return null;
  return 'The vault binding was kept: a paired device is listed for this folder. If this folder is a copy, delete data.json in its Slatio Sync plugin folder and restart Obsidian. Then pair.';
}

/** data.json without the single-marker key of S2 files. */
function withoutLegacyMarker(disk: Record<string, unknown> | null): Record<string, unknown> {
  const { deviceMarker: _legacy, ...rest } = disk ?? {};
  return rest;
}

/** A paired device rewrites its marker at the newest slot on start, so later pairings cannot evict it. */
export async function refreshDeviceMarker(session: DeviceSession, disk: Record<string, unknown> | null, saveData: (data: Record<string, unknown>) => Promise<void>): Promise<void> {
  if (!session.paired) return;
  await saveData({ ...withoutLegacyMarker(disk), deviceMarkers: addMarker(markersOf(disk), session.localMarker) });
}

/**
 * Writes device state and reports whether this device is still paired. `disk` is data.json as it is now (the caller re-reads it).
 * A device that does not own the folder writes back the file as found. A device whose identity is removed drops only its own marker.
 * The folder's vault id and ovid are written only when no other device is listed for the folder.
 */
export async function saveDeviceState(input: {
  session: DeviceSession; settings: SyncSettings; pairingHost: string; disk: Record<string, unknown> | null; local: DeviceLocal;
  saveData: (data: Record<string, unknown>) => Promise<void>;
}): Promise<{ paired: boolean }> {
  const { session, settings, pairingHost, disk, local } = input;
  const listed = markersOf(disk);
  const file = withoutLegacyMarker(disk);
  if (session.claimed && !settings.couchUrl) {
    // Remove pairing: this device's identity and marker go; the shared binding stays for the other devices.
    forgetDeviceIdentity(local, settings.ovid);
    const others = listed.filter(marker => marker !== session.localMarker);
    Object.assign(session, { owned: false, paired: false, claimed: false, localMarker: '' });
    // The connection fields leave data.json for every device; each device reads its own local identity.
    await input.saveData({ ...file, logLevel: settings.logLevel, deviceMarkers: others, couchUrl: '', username: '', deviceId: '', dbName: '' });
    return { paired: false };
  }
  if (!session.claimed) {
    // Not this device's folder: write back what is on disk. Forget (empty ovid) clears the shared ovid only when no device is listed.
    const forgotten = settings.ovid === '' && listed.length === 0;
    await input.saveData({ ...(disk ?? {}), logLevel: settings.logLevel, statusLocation: settings.statusLocation, ...(forgotten ? { ovid: '' } : {}) });
    return { paired: false };
  }
  const previous = settings.ovid ? local.load(settings.ovid) : null;
  const saved = settings.ovid !== '' && local.save(settings.ovid, JSON.stringify({
    deviceMarker: session.localMarker, username: settings.username, dbName: settings.dbName, couchUrl: settings.couchUrl,
    deviceId: settings.deviceId, deviceName: settings.deviceName, nameAt: settings.nameAt, pendingRename: settings.pendingRename, vaultId: settings.vaultId, ovid: settings.ovid, pairingHost,
  }));
  if (!saved) {
    // Fail closed: identity was not kept on this device, so the folder is not claimed here.
    Object.assign(session, { owned: false, paired: false, claimed: false });
    return { paired: false };
  }
  session.storedDeviceId = settings.deviceId;
  session.paired = true;
  session.owned = true;
  const shared = listed.some(marker => marker !== session.localMarker);
  const binding = shared ? { vaultId: str(file.vaultId), ovid: str(file.ovid) } : { vaultId: settings.vaultId, ovid: settings.ovid };
  try {
    // Identity lives device-local only; data.json keeps the folder's shared fields (plan section 4).
    const { couchUrl: _couchUrl, username: _username, dbName: _dbName, deviceId: _deviceId, deviceName: _deviceName, nameAt: _nameAt, pendingRename: _pendingRename, ...folderFields } = sanitizeSettings(settings);
    await input.saveData({ ...folderFields, ...binding, deviceMarkers: addMarker(listed, session.localMarker) });
  } catch {
    // The folder was not written: put back the identity this save replaced, and fail closed.
    if (settings.ovid) local.save(settings.ovid, previous);
    Object.assign(session, { owned: false, paired: false, claimed: false });
    return { paired: false };
  }
  return { paired: true };
}
