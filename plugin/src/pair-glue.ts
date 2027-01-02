import type { SyncSettings } from './settings.js';
import type { SecretName } from './secrets.js';
import type { DeviceLocal } from './device-store.js';
import { forgetDeviceIdentity } from './device-session.js';
import { withTimeout, type Transport } from './transport.js';

type PairSettings = { slatioUrl: string; vaultId: string; couchUrl: string; database: string; user: string; deviceId: string; deviceName: string; vaultName: string; activeKid: string; ovid: string };
type Floor = { headerGen: number; checkpointGen: number; checkpointDigest: string; checkpointV: 1 | 2 };
export type Seen = { header?: { gen: number; digest?: string }; checkpoint?: { gen: number; digest: string; v: 1 | 2 } };

/** Removes the link, URLs of any scheme, secret-like runs of 40 or more characters, password JSON and `password=` values and `t=` values from text shown or logged. */
export function redactPairingError(message: string, sensitiveLink = ''): string {
  return (sensitiveLink ? message.split(sensitiveLink).join('[redacted]') : message).replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[redacted]')
    .replace(/[A-Za-z0-9_+/-]{40,}={0,2}/g, '[redacted]')
    .replace(/("[^"]*password[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"?/gi, '$1"[redacted]"')
    .replace(/(password\w*\s*[=:]\s*)[^\s&,;"]+/gi, '$1[redacted]')
    .replace(/(^|[^A-Za-z0-9_])t=[^&\s?#]*/g, '$1t=[redacted]')
    .slice(0, 200);
}

/** Error name and message redacted by redactPairingError; logs the failure. */
function failure(error: unknown) {
  const e = error instanceof Error ? error : new Error(String(error));
  const message = redactPairingError(e.message).slice(0, 120);
  console.warn('[slatio-sync] request failed', e.name, message);
  return { cause: e.name, message };
}

export function obsidianHttp(requestUrlFn: (req: { url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; contentType?: string; throw: false }) => Promise<{ status: number; json?: unknown; text?: string }>) {
  const transport: Transport = { async request(req) {
    try {
      const response = await requestUrlFn({ url: req.url, method: req.method as 'GET' | 'POST', ...(req.headers ? { headers: req.headers } : {}), ...(req.body === undefined ? {} : { body: req.body, contentType: 'application/json' }), throw: false });
      let json: unknown;
      try { json = response.json ?? JSON.parse(response.text ?? ''); } catch { json = null; }
      return { status: response.status, json, text: response.text ?? '' };
    } catch (error) {
      return { status: 0, json: { error: 'request_failed', ...failure(error) }, text: '' };
    }
  } };
  const timed = withTimeout(transport, 15_000);
  return async (req: { url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }) => {
    try { const { status, json } = await timed.request(req); return { status, json: json ?? null }; }
    catch (error) { return { status: 0, json: { error: 'request_failed', ...failure(error) } }; }
  };
}

/** Shown after "Pairing failed: secret storage failed (<name>): " (about 60 chars), so the whole text must fit the 200-char redaction. */
export const PAIR_REFUSED = 'Keys for this vault are already stored in this app. Pair again and turn on Replace the stored keys in this dialog.';
const SECRET_NAMES = ['password', 'vaultKeys', 'authorityPublic'] as const;

/**
 * The stored floor only rises. The header floor is stored without a digest (the bundle has none; the first verified
 * header fills it in). The checkpoint floor keeps its own digest. The two merge independently.
 */
export function mergeFloor(current: Seen, floor: Floor): Seen {
  const header = floor.headerGen >= 1 && (!current.header || current.header.gen < floor.headerGen) ? { gen: floor.headerGen } : current.header;
  const checkpoint = current.checkpoint && current.checkpoint.gen >= floor.checkpointGen ? current.checkpoint : { gen: floor.checkpointGen, digest: floor.checkpointDigest, v: floor.checkpointV };
  return { ...(header ? { header } : {}), checkpoint };
}

/** Overwriting keys stored for a vault needs an owner of the folder, or the one-shot recovery override. */
export function secretGate(input: { owned: boolean; replaceOnce: boolean; hasSecrets: boolean }): 'ok' | 'refuse' | 'replace' {
  if (!input.hasSecrets || input.owned) return 'ok';
  return input.replaceOnce ? 'replace' : 'refuse';
}

export function makePairStore(input: {
  /** Secrets of one vault. Pairing names the vault from the bundle: current settings still hold the old vault id. */
  secretsFor: (vaultId: string) => { get(name: SecretName): string | null; has(name: SecretName): boolean; set(name: SecretName, value: string): { ok: boolean; error?: string }; clear(name: SecretName): void };
  /** True when this device already owns the folder (its marker is listed). Only an owner may overwrite the vault's secrets. */
  ownsFolder: () => boolean;
  /** The recovery override is armed for this vault only: it applies when the bundle names it. */
  replaceVault: string | null;
  loadSettings: () => SyncSettings;
  saveDeviceKey?: (deviceId: string, privateKey: CryptoKey) => Promise<void>;
  saveSettings: (settings: SyncSettings) => void | Promise<void>;
  /** The trust floor of one vault, device-local. Opened once the bundle names the vault. */
  rememberedStore: (ovid: string) => { load(): Seen | Promise<Seen>; save(value: Seen): void | Promise<void>; restore(value: Seen): void | Promise<void> };
}) {
  // Decided once per pairing attempt, on the first secret write, so the attempt either writes all three or none.
  let gate: ReturnType<typeof secretGate> | undefined;
  let replaced = false;
  let seeded: { store: ReturnType<typeof input.rememberedStore>; prior: Seen } | undefined;
  const previous = new Map<SecretName, string | null>();
  return {
    setSecret(name: SecretName, value: string, vaultId: string) {
      const secrets = input.secretsFor(vaultId);
      if (gate === undefined) gate = secretGate({ owned: input.ownsFolder(), replaceOnce: input.replaceVault === vaultId || input.replaceVault === '*', hasSecrets: SECRET_NAMES.some(n => secrets.has(n)) });
      if (gate === 'refuse') return { ok: false, error: PAIR_REFUSED };
      if (!previous.has(name)) previous.set(name, secrets.get(name));
      if (gate === 'replace') replaced = true;
      return secrets.set(name, value);
    },
    /** Restores what this attempt overwrote; a name it never wrote is left alone. */
    rollbackSecret(name: SecretName, vaultId: string) {
      if (!previous.has(name)) return;
      const before = previous.get(name) ?? null;
      const secrets = input.secretsFor(vaultId);
      if (before === null) secrets.clear(name);
      else secrets.set(name, before);
    },
    replacedExisting(): boolean { return replaced; },
    saveDeviceKey: async (deviceId: string, privateKey: CryptoKey) => { await input.saveDeviceKey?.(deviceId, privateKey); },
    saveSettings(pair: PairSettings) {
      const current = input.loadSettings();
      // A new pairing starts a new name record: no name agreed yet, and no rename from an earlier pairing.
      return input.saveSettings({ ...current, vaultId: pair.vaultId, couchUrl: pair.couchUrl, dbName: pair.database, username: pair.user, deviceName: pair.deviceName, deviceId: pair.deviceId, ovid: pair.ovid, nameAt: 0, pendingRename: undefined });
    },
    /** Merges the bundle floor into the stored floor and writes it. 'fork' when the same generation has another digest: nothing is written. */
    async seedRemembered(floor: Floor | null, ovid: string): Promise<'ok' | 'fork'> {
      if (!floor) return 'ok';
      const store = input.rememberedStore(ovid);
      const current = await store.load();
      const stored = current.checkpoint;
      if (stored && stored.gen === floor.checkpointGen && stored.digest !== floor.checkpointDigest) return 'fork';
      seeded = { store, prior: current };
      await store.save(mergeFloor(current, floor));
      return 'ok';
    },
    /** Puts back the floor this attempt replaced; a no-op when it wrote nothing. */
    async restoreRemembered(): Promise<void> {
      if (seeded) await seeded.store.restore(seeded.prior);
    },
  };
}

export function isPaired(settings: Pick<SyncSettings, 'vaultId' | 'couchUrl'>, secrets: { get(name: SecretName): string | null }): boolean {
  return Boolean(settings.vaultId && settings.couchUrl && secrets.get('password') && secrets.get('vaultKeys') && secrets.get('authorityPublic'));
}

/** Remove pairing keeps `ovid` and `deviceId`: the device id identifies this install to the server registry and stays the record `dv`. */
export function clearPairing(input: { secrets: { clear(name: SecretName): void }; settings: SyncSettings; save(settings: SyncSettings): void }): void {
  for (const name of ['password', 'vaultKeys', 'authorityPublic'] as const) input.secrets.clear(name);
  input.save({ ...input.settings, vaultId: '', couchUrl: '', dbName: '', username: '', deviceName: '', nameAt: 0, pendingRename: undefined });
}

/** Forget vault binding: the device-local identity kept for the old ovid goes too. */
export function forgetVaultBinding(settings: SyncSettings, local: DeviceLocal): SyncSettings {
  forgetDeviceIdentity(local, settings.ovid);
  return { ...settings, ovid: '' };
}
