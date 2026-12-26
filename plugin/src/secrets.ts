import { fromB64u, isKid } from '../../packages/sync-format/src/index.js';

export interface SecretStorage {
  getSecret(key: string): string | null;
  setSecret(key: string, value: string): void;
}

export type SecretName = 'password' | 'vaultKeys' | 'authorityPublic';

// Obsidian's setSecret accepts only lowercase alphanumeric ids with optional dashes.
const SECRET_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEBAB: Record<SecretName, string> = { password: 'password', vaultKeys: 'vault-keys', authorityPublic: 'authority-public' };

function secretId(vaultId: string, name: SecretName): string | null {
  const scope = vaultId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unpaired';
  const id = `slatio-sync-${scope}-${KEBAB[name]}`;
  return SECRET_ID.test(id) ? id : null;
}

// Ids written before 0.0.12. Read only: a value under the new id, even an empty one, wins.
const legacyId = (vaultId: string, name: SecretName): string => `slatio-sync-${vaultId}-${name}`;

function reason(error: unknown): string {
  const message = (error instanceof Error ? error.message : '').replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9_+/=-]{40,}/g, '[redacted]').slice(0, 120);
  return message || 'Invalid secret value';
}

function validate(name: SecretName, value: string): void {
  if (name === 'password') return;
  if (name === 'vaultKeys') {
    let keys: unknown;
    try { keys = JSON.parse(value); } catch { throw new Error('Vault keys must be a JSON object'); }
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys) || Object.keys(keys).length === 0) throw new Error('Vault keys must be a non-empty JSON object');
    for (const [kid, encoded] of Object.entries(keys)) {
      if (!isKid(kid) || typeof encoded !== 'string') throw new Error('Vault keys must map valid key ids to base64url keys');
      try { if (fromB64u(encoded).length !== 32) throw new Error(); } catch { throw new Error('Vault keys contain an invalid base64url key'); }
    }
    return;
  }
  try { const raw = fromB64u(value); if (raw.length !== 65 || raw[0] !== 0x04) throw new Error(); } catch { throw new Error('Authority public key must be a 65-byte uncompressed P-256 point in base64url'); }
}

/** True when this app holds a non-empty Slatio key under any vault id. Used when the folder is not bound to a vault yet. */
export function hasAnyStoredKeys(storage: SecretStorage & { listSecrets(): string[] }): boolean {
  return storage.listSecrets().some(id => id.startsWith('slatio-sync-') && (storage.getSecret(id) ?? '') !== '');
}

export function createSecrets(storage: SecretStorage, vaultId: () => string) {
  const read = (name: SecretName): string | null => {
    const id = secretId(vaultId(), name);
    return (id !== null ? storage.getSecret(id) : null) ?? storage.getSecret(legacyId(vaultId(), name));
  };
  return {
    get(name: SecretName): string | null { return read(name); },
    has(name: SecretName): boolean { const value = read(name); return value !== null && value !== ''; },
    set(name: SecretName, value: string): { ok: true } | { ok: false; error: string } {
      try {
        validate(name, value);
        const id = secretId(vaultId(), name);
        if (id === null) return { ok: false, error: 'invalid secret id' };
        storage.setSecret(id, value);
        return { ok: true };
      } catch (error) { return { ok: false, error: reason(error) }; }
    },
    clear(name: SecretName): void { const id = secretId(vaultId(), name); if (id !== null) storage.setSecret(id, ''); },
  };
}
