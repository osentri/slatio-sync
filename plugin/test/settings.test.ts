import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/index.js';
import { chooseDeviceId, isAllowedCouchUrl, sanitizeSettings } from '../src/settings.js';

describe('device id', () => {
  const paired = b32(Uint8Array.from([7, ...Array(15).fill(0)]));
  const stored = b32(Uint8Array.from([8, ...Array(15).fill(0)]));
  const random = b32(Uint8Array.from([9, ...Array(15).fill(0)]));

  it('keeps a valid settings deviceId and drops any other value', () => {
    expect(sanitizeSettings({ deviceId: paired }).deviceId).toBe(paired);
    expect(sanitizeSettings({ deviceId: 'Obsidian on macOS' }).deviceId).toBe('');
    expect(sanitizeSettings({}).deviceId).toBe('');
  });

  it('uses the device-local stored id first, then the settings id, then the new random id, and never the device name', () => {
    expect(chooseDeviceId({ settingsId: paired, storedId: stored, random })).toBe(stored);
    expect(chooseDeviceId({ settingsId: paired, storedId: '', random })).toBe(paired);
    expect(chooseDeviceId({ settingsId: '', storedId: stored, random })).toBe(stored);
    expect(chooseDeviceId({ settingsId: 'Obsidian on macOS', storedId: 'Obsidian on macOS', random })).toBe(random);
    expect(chooseDeviceId({ settingsId: '', storedId: '', random })).toBe(random);
  });
});

describe('settings persistence boundary', () => {
  it('keeps only plain fields even when secret properties pollute settings', () => {
    const data = sanitizeSettings({ couchUrl: 'https://example.test', password: 'fake-pass', vaultKeys: '{"k":"fake"}', authorityPublic: 'fake' });
    expect(data).toEqual({ couchUrl: 'https://example.test', dbName: '', username: '', vaultId: '', deviceName: '', deviceId: '', nameAt: 0, ovid: '', logLevel: 'info', statusLocation: 'both' });
    expect(data).not.toHaveProperty('password');
    expect(data).not.toHaveProperty('vaultKeys');
    expect(data).not.toHaveProperty('authorityPublic');
  });

  it('validates the diagnostic log level', () => {
    expect(sanitizeSettings({ logLevel: 'debug' }).logLevel).toBe('debug');
    expect(sanitizeSettings({ logLevel: 'trace' }).logLevel).toBe('info');
  });

  it('drops unknown keys and replaces malformed field values with defaults', () => {
    expect(sanitizeSettings({ dbName: 'test-db', extra: true, username: 12 })).toEqual({ couchUrl: '', dbName: 'test-db', username: '', vaultId: '', deviceName: '', deviceId: '', nameAt: 0, ovid: '', logLevel: 'info', statusLocation: 'both' });
  });
});

describe('CouchDB URL policy', () => {
  it('allows HTTPS and localhost HTTP only', () => {
    for (const url of ['https://couch.test', 'http://localhost:5984', 'http://127.0.0.1:5984', 'http://[::1]:5984']) expect(isAllowedCouchUrl(url)).toBe(true);
    expect(isAllowedCouchUrl('http://couch.test')).toBe(false);
  });
});
