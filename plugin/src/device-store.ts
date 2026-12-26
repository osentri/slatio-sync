/** Small device identity and trust (per-vault localStorage, keyed by ovid). `null` clears the entry. `save` returns false when the write failed. */
export interface DeviceLocal {
  load(ovid: string): string | null;
  save(ovid: string, value: string | null): boolean;
}

/** Random marker stored device-local; data.json lists the markers of every device that paired the folder. */
export function newDeviceMarker(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Cap on markers in data.json. The newest are kept; the oldest drop out. */
export const MAX_DEVICE_MARKERS = 16;

/** Markers listed in data.json: `deviceMarkers` (current) plus a single legacy `deviceMarker` from S2 files. Deduplicated, newest last. */
export function markersOf(data: { deviceMarker?: unknown; deviceMarkers?: unknown } | null | undefined): string[] {
  const list = Array.isArray(data?.deviceMarkers) ? data.deviceMarkers : [];
  const markers = [...new Set([data?.deviceMarker, ...list].filter((m): m is string => typeof m === 'string' && m !== ''))];
  return markers.slice(-MAX_DEVICE_MARKERS);
}

/** Adds `marker` as the newest entry, without removing any other device's marker (except a repeat of the same one). */
export function addMarker(markers: readonly string[], marker: string): string[] {
  return [...markers.filter(m => m !== marker), marker].slice(-MAX_DEVICE_MARKERS);
}

export type DeviceStateSource = 'device' | 'copy' | 'legacy';

export interface DeviceStateResult {
  paired: boolean;
  source: DeviceStateSource;
  /** Only set when source is 'device': the device-local id, never the data.json one. */
  deviceId?: string;
}

/** Identity kept device-local per ovid (JSON). `deviceMarker` must be listed in data.json to be used. */
export interface DeviceIdentity {
  deviceMarker: string;
  username: string;
  dbName: string;
  couchUrl: string;
  deviceId: string;
  deviceName: string;
  pairingHost: string;
}

/** The device-local identity for `ovid`, or null when absent, not a JSON object, or no ovid. */
export function readDeviceIdentity(local: DeviceLocal, ovid: string): Partial<DeviceIdentity> | null {
  const text = ovid ? local.load(ovid) : null;
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Partial<DeviceIdentity> : null;
  } catch { return null; }
}

/** Copy detection (plan section 3). Uses only data.json markers and device-local state. */
export async function resolveDeviceState(input: { ovid: string; data: Record<string, unknown> | null; local: DeviceLocal }): Promise<DeviceStateResult> {
  // No ovid (never paired, or binding forgotten) or no listed marker: nothing to compare with, so legacy.
  const markers = markersOf(input.data);
  if (markers.length === 0 || !input.ovid) return { paired: false, source: 'legacy' };
  const identity = readDeviceIdentity(input.local, input.ovid);
  if (typeof identity?.deviceMarker !== 'string' || !markers.includes(identity.deviceMarker)) return { paired: false, source: 'copy' };
  const deviceId = identity.deviceId;
  return { paired: true, source: 'device', ...(typeof deviceId === 'string' ? { deviceId } : {}) };
}

/** Obsidian's per-vault app id (not in its typings), the scope loadLocalStorage uses. '' when absent. */
export function obsidianAppId(app: unknown): string {
  const id = (app as { appId?: unknown }).appId;
  return typeof id === 'string' ? id : '';
}

/** Obsidian's per-vault localStorage (1.8.7+). A read that throws counts as no local state (fail closed). */
export function obsidianDeviceLocal(app: { loadLocalStorage?: (key: string) => unknown; saveLocalStorage?: (key: string, data: unknown) => void }): DeviceLocal {
  const key = (ovid: string) => `slatio-sync-identity:${ovid}`;
  return {
    load(ovid) {
      try {
        const value = app.loadLocalStorage?.(key(ovid));
        return typeof value === 'string' ? value : null;
      } catch { return null; }
    },
    save(ovid, value) {
      try { app.saveLocalStorage?.(key(ovid), value); return true; } catch { return false; }
    },
  };
}

/** Pairing stores identity device-local, so it needs both Obsidian localStorage calls (1.8.7+). */
export function canStoreDeviceIdentity(app: { loadLocalStorage?: unknown; saveLocalStorage?: unknown }): boolean {
  return typeof app.loadLocalStorage === 'function' && typeof app.saveLocalStorage === 'function';
}
