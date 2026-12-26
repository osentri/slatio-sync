import { describe, expect, it } from 'vitest';
import { createSecrets } from '../src/secrets.js';
import { b64u, exportPublicRaw, generateAuthorityKey } from '../../packages/sync-format/src/index.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';

describe('secret storage', () => {
  it('accepts a real authority public key and rejects malformed points', async () => {
    const storage = new StrictSecretStorage();
    const secrets = createSecrets(storage, () => 'test-vault');
    const pair = await generateAuthorityKey();
    const publicKey = b64u(await exportPublicRaw(pair.publicKey));
    expect(secrets.set('authorityPublic', publicKey)).toEqual({ ok: true });
    expect(secrets.has('authorityPublic')).toBe(true);

    expect(secrets.set('authorityPublic', b64u(new Uint8Array(64))).ok).toBe(false);
    const badPrefix = new Uint8Array(65);
    badPrefix[0] = 0x05;
    expect(secrets.set('authorityPublic', b64u(badPrefix)).ok).toBe(false);
  });

  it('accepts a valid 32-byte vault key', () => {
    const storage = new StrictSecretStorage();
    const secrets = createSecrets(storage, () => 'test-vault');
    expect(secrets.set('vaultKeys', JSON.stringify({ v1: b64u(new Uint8Array(32)) }))).toEqual({ ok: true });
    expect(secrets.has('vaultKeys')).toBe(true);
  });

  it('rejects malformed vault keys and authority key without echoing input', () => {
    const storage = new StrictSecretStorage();
    const secrets = createSecrets(storage, () => 'test-vault');
    for (const [name, value] of [['vaultKeys', '{"kid":"not a key"}'], ['authorityPublic', 'fake-authority-value']] as const) {
      const result = secrets.set(name, value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).not.toContain(value);
    }
    expect(storage.values.size).toBe(0);
  });

  it('writes secrets under the vault scoped name and supports presence and clearing', () => {
    const storage = new StrictSecretStorage();
    const secrets = createSecrets(storage, () => 'test-vault');
    expect(secrets.set('password', 'fake-password')).toEqual({ ok: true });
    expect(secrets.has('password')).toBe(true);
    expect(secrets.get('password')).toBe('fake-password');
    expect([...storage.values.keys()]).toEqual(['slatio-sync-test-vault-password']);
    secrets.clear('password');
    expect(secrets.has('password')).toBe(false);
  });

  it('uses lowercase dashed ids that Obsidian accepts, scoped to the vault id', () => {
    const storage = new StrictSecretStorage();
    const secrets = createSecrets(storage, () => 'Ab_C.d');
    expect(secrets.set('vaultKeys', JSON.stringify({ v1: b64u(new Uint8Array(32)) }))).toEqual({ ok: true });
    expect(secrets.set('password', 'fake-password')).toEqual({ ok: true });
    expect([...storage.values.keys()].sort()).toEqual(['slatio-sync-ab-c-d-password', 'slatio-sync-ab-c-d-vault-keys']);
  });

  it('uses unpaired as the scope when no vault id is set', () => {
    const storage = new StrictSecretStorage();
    expect(createSecrets(storage, () => '').set('password', 'fake-password')).toEqual({ ok: true });
    expect([...storage.values.keys()]).toEqual(['slatio-sync-unpaired-password']);
  });

  it('reads legacy camelCase ids but writes and clears only the new ids', () => {
    const storage = new StrictSecretStorage();
    storage.values.set('slatio-sync-test-vault-vaultKeys', 'legacy-keys');
    const secrets = createSecrets(storage, () => 'test-vault');
    expect(secrets.get('vaultKeys')).toBe('legacy-keys');
    expect(secrets.has('vaultKeys')).toBe(true);
    expect(secrets.set('vaultKeys', JSON.stringify({ v1: b64u(new Uint8Array(32)) }))).toEqual({ ok: true });
    expect(storage.values.has('slatio-sync-test-vault-vault-keys')).toBe(true);
    expect(storage.values.get('slatio-sync-test-vault-vaultKeys')).toBe('legacy-keys');
    secrets.clear('vaultKeys');
    expect(secrets.has('vaultKeys')).toBe(false);
  });

  it('returns the storage reason with URLs and long tokens removed', () => {
    const failing = { getSecret: () => null, setSecret: () => { throw new Error(`rejected by https://couch.test/db token ${'A'.repeat(50)} ${'x'.repeat(200)}`); } };
    const result = createSecrets(failing, () => 'test-vault').set('password', 'fake-password');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('rejected by');
      expect(result.error).not.toContain('https://');
      expect(result.error).not.toContain('A'.repeat(40));
      expect(result.error.length).toBeLessThanOrEqual(120);
    }
  });
});
