import { MemoryDeviceLocal } from '../test-support/memory-device-store.js';
import { describe, expect, it, vi } from 'vitest';
import { clearPairing, forgetVaultBinding, makePairStore } from '../src/pair-glue.js';
import { DEFAULT_SETTINGS, sanitizeSettings, type SyncSettings } from '../src/settings.js';
import { newOvid } from '../../packages/sync-format/src/index.js';

const OVID = newOvid();

describe('vault binding settings', () => {
  it('keeps a valid ovid and drops anything else', () => {
    expect(sanitizeSettings({ ovid: OVID }).ovid).toBe(OVID);
    expect(sanitizeSettings({ ovid: 'NOT-AN-OVID' }).ovid).toBe('');
    expect(sanitizeSettings({ ovid: 42 }).ovid).toBe('');
    expect(sanitizeSettings({}).ovid).toBe(DEFAULT_SETTINGS.ovid);
  });

  it('stores the bundle ovid with the plain settings and never with secrets', () => {
    const saved: SyncSettings[] = [];
    const store = makePairStore({ ownsFolder: () => true, replaceVault: null, secretsFor: () => ({ get: () => null, has: () => false, set: () => ({ ok: true }), clear: vi.fn() }), loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: next => { saved.push(next); }, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => {} }) });
    store.saveSettings({ slatioUrl: 'https://slatio.test', vaultId: 'vid', couchUrl: 'https://couch.test', database: 'db', user: 'u', deviceId: 'd', deviceName: 'n', vaultName: 'v', activeKid: 'v1', ovid: OVID });
    expect(saved[0]!.ovid).toBe(OVID);
    expect(Object.values(saved[0]!)).not.toContain('private-password');
  });

  it('keeps the ovid when pairing is removed', () => {
    const cleared: string[] = [];
    let saved: SyncSettings | undefined;
    clearPairing({ secrets: { clear: name => cleared.push(name) }, settings: { ...DEFAULT_SETTINGS, vaultId: 'v', couchUrl: 'https://c', dbName: 'd', username: 'u', deviceName: 'n', ovid: OVID }, save: s => { saved = s; } });
    expect(cleared).toEqual(['password', 'vaultKeys', 'authorityPublic']);
    expect(saved?.ovid).toBe(OVID);
    expect(saved?.vaultId).toBe('');
  });

  it('forget vault binding clears only the ovid', () => {
    const before: SyncSettings = { ...DEFAULT_SETTINGS, vaultId: 'v', deviceName: 'n', ovid: OVID };
    expect(forgetVaultBinding(before, new MemoryDeviceLocal())).toEqual({ ...before, ovid: '' });
  });
});
