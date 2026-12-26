import { isId16, isOvid } from '../../packages/sync-format/src/index.js';

export interface SyncSettings {
  couchUrl: string;
  dbName: string;
  username: string;
  vaultId: string;
  deviceName: string;
  /** Server-assigned device id (pairing bundle). Used as the record `dv`; the name above is display only. */
  deviceId: string;
  /** Device name as of the last rename Slatio agreed (ms since epoch), 0 when none. Device-local, never in data.json. */
  nameAt?: number | undefined;
  /** Apply made but not yet sent (offline or not synced). Device-local. */
  pendingRename?: { name: string; at: number } | undefined;
  /** Vault binding id (not secret): survives Remove pairing, cleared by Forget vault binding. */
  ovid: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  /** Where the desktop status shows. Phones have no status bar and always use the ribbon. */
  statusLocation?: StatusLocation;
}

export type StatusLocation = 'both' | 'statusbar' | 'ribbon';

export const DEFAULT_SETTINGS: SyncSettings = {
  couchUrl: '',
  dbName: '',
  username: '',
  vaultId: '',
  deviceName: '',
  deviceId: '',
  nameAt: 0,
  ovid: '',
  logLevel: 'info',
  statusLocation: 'both',
};

export function isAllowedCouchUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch { return false; }
}

const FIELDS = Object.keys(DEFAULT_SETTINGS) as (keyof SyncSettings)[];

export function sanitizeSettings(value: unknown): SyncSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_SETTINGS };
  const input = value as Record<string, unknown>;
  const settings = Object.fromEntries(FIELDS.map((key) => [key, key === 'logLevel' ? (['debug', 'info', 'warn', 'error'].includes(String(input[key])) ? input[key] : DEFAULT_SETTINGS.logLevel) : key === 'statusLocation' ? (['both', 'statusbar', 'ribbon'].includes(String(input[key])) ? input[key] : 'both') : key === 'ovid' ? (isOvid(input[key]) ? input[key] : '') : key === 'deviceId' ? (isId16(input[key]) ? input[key] : '') : key === 'nameAt' ? (Number.isSafeInteger(input[key]) && (input[key] as number) >= 0 ? input[key] : 0) : typeof input[key] === 'string' ? input[key] : DEFAULT_SETTINGS[key]])) as unknown as SyncSettings;
  const pending = input.pendingRename as { name?: unknown; at?: unknown } | null | undefined;
  const valid = typeof pending === 'object' && pending !== null && typeof pending.name === 'string' && pending.name !== '' && Number.isSafeInteger(pending.at) && (pending.at as number) >= 0;
  return valid ? { ...settings, pendingRename: { name: pending.name as string, at: pending.at as number } } : settings;
}

/** The record device id (`dv`). The device-local id wins (a copied data.json must not decide it); then the settings id; then a new random id. Never the device name. */
export function chooseDeviceId(input: { settingsId: string; storedId: string; random: string }): string {
  if (isId16(input.storedId)) return input.storedId;
  if (isId16(input.settingsId)) return input.settingsId;
  return input.random;
}
