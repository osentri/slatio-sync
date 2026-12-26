import { describe, expect, it, vi } from 'vitest';
import { clearPairing, isPaired, makePairStore, mergeFloor, obsidianHttp, type Seen } from '../src/pair-glue.js';
import { DEFAULT_SETTINGS, type SyncSettings } from '../src/settings.js';
import { createSecrets } from '../src/secrets.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';
import { b32, b64u, generateAuthorityKey, newVaultId, signHeader, type HeaderBody } from '../../packages/sync-format/src/index.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { memoryFileStore, seenStore } from '../src/file-store.js';
import { TrustChecker } from '../src/trust.js';
import type { CouchClient } from '../src/couch.js';

describe('pair store glue', () => {
  it('maps bundle connection values to existing settings fields', () => {
    const saveSettings = vi.fn();
    const store = makePairStore({ ownsFolder: () => true, replaceVault: null, secretsFor: () => ({ get: () => null, has: () => false, set: vi.fn(() => ({ ok: true })), clear: vi.fn() }), loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: vi.fn() }) });
    store.saveSettings({ slatioUrl: 'https://slatio.test', vaultId: 'vid', couchUrl: 'https://couch.test', database: 'vault-db', user: 'device', deviceId: 'did', deviceName: 'Laptop', vaultName: 'Vault', activeKid: 'kid', ovid: 'a'.repeat(26) });
    expect(saveSettings).toHaveBeenCalledWith({ ...DEFAULT_SETTINGS, vaultId: 'vid', couchUrl: 'https://couch.test', dbName: 'vault-db', username: 'device', deviceName: 'Laptop', deviceId: 'did', ovid: 'a'.repeat(26) });
  });

  it('seeds the checkpoint trust floor but never lowers it', async () => {
    let state: Seen = { checkpoint: { gen: 8, digest: 'higher', v: 2 } };
    const store = makePairStore({ ownsFolder: () => true, replaceVault: null, secretsFor: () => ({ get: () => null, has: () => false, set: () => ({ ok: true }), clear: vi.fn() }), loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: () => {}, rememberedStore: () => ({ restore: () => undefined, load: () => state, save: value => { state = value; } }) });
    await store.seedRemembered({ headerGen: 7, checkpointGen: 4, checkpointDigest: 'lower', checkpointV: 1 }, 'o'.repeat(26));
    expect(state.checkpoint).toEqual({ gen: 8, digest: 'higher', v: 2 });
    await store.seedRemembered({ headerGen: 7, checkpointGen: 9, checkpointDigest: 'new', checkpointV: 2 }, 'o'.repeat(26));
    expect(state.checkpoint).toEqual({ gen: 9, digest: 'new', v: 2 });
    await store.seedRemembered(null, 'o'.repeat(26));
    expect(state.checkpoint?.gen).toBe(9);
  });

  it('rollback clears only a secret this attempt wrote, and leaves the others alone', () => {
    const clear = vi.fn();
    const store = makePairStore({ ownsFolder: () => true, replaceVault: null, secretsFor: () => ({ get: () => null, has: () => false, set: () => ({ ok: true }), clear }), loadSettings: () => ({ ...DEFAULT_SETTINGS }), saveSettings: () => {}, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => {} }) });
    store.setSecret('authorityPublic', 'x', 'vid');
    store.rollbackSecret('authorityPublic', 'vid');
    expect(clear).toHaveBeenCalledWith('authorityPublic');
    store.rollbackSecret('password', 'vid');
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('stores pairing secrets under the paired vault id, so the device counts as paired', () => {
    let settings: SyncSettings = { ...DEFAULT_SETTINGS };
    const storage = new StrictSecretStorage();
    const stored = storage.values;
    const secretsFor = (vaultId: string) => createSecrets(storage, () => vaultId);
    const store = makePairStore({ secretsFor, ownsFolder: () => true, replaceVault: null, loadSettings: () => settings, saveSettings: next => { settings = next; }, rememberedStore: () => ({ restore: () => undefined, load: () => ({}), save: () => {} }) });
    const vid = '44dugrp7ss5fplyk7xskr7sfgu';
    expect(store.setSecret('vaultKeys', JSON.stringify({ v1: 'A'.repeat(43) }), vid).ok).toBe(true);
    expect(store.setSecret('authorityPublic', 'BJhXZKkvli_yC6d6V8aHbdV3NzYwNCj_l8mxQTg9MxPwwEO8XDhd6Rn14mmAjk6G4EkK60PTKh2ekMYUc6Eh1XY', vid).ok).toBe(true);
    expect(store.setSecret('password', 'pw', vid).ok).toBe(true);
    store.saveSettings({ slatioUrl: 'https://slatio.test', vaultId: vid, couchUrl: 'https://couch.test', database: 'db', user: 'u', deviceId: 'd', deviceName: 'n', vaultName: 'v', activeKid: 'v1', ovid: 'a'.repeat(26) });
    expect([...stored.keys()].every(key => key.startsWith(`slatio-sync-${vid}-`))).toBe(true);
    expect(isPaired(settings, secretsFor(settings.vaultId))).toBe(true);
  });
});

describe('pairing floor for the header (written red first)', () => {
  const digest = (n: number) => b64u(new Uint8Array(32).fill(n));
  const floor = (headerGen: number, checkpointGen = 5) => ({ headerGen, checkpointGen, checkpointDigest: digest(checkpointGen), checkpointV: 1 as const });
  const headerBody = (vid: string, gen: number): HeaderBody => ({ vid, gen, at: 1, keys: [{ kid: 'v1', state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } });
  /** The remembered floor of one vault is one seenStore; only seedRemembered is used here. */
  const pairOn = (files: ReturnType<typeof memoryFileStore>) => {
    const store = seenStore(files);
    const pair = makePairStore({
      secretsFor: () => { throw new Error('not used'); },
      ownsFolder: () => false,
      replaceVault: null,
      loadSettings: () => ({ ...DEFAULT_SETTINGS }),
      saveSettings: () => undefined,
      rememberedStore: () => ({ load: () => store.load() as Promise<Seen>, save: (v: Seen) => store.save(v), restore: () => undefined }),
    });
    return { store, pair };
  };
  /** The real trust check of the header, reading the header the test serves and the floor seen.json holds. */
  async function refreshHeader(files: ReturnType<typeof memoryFileStore>, header: Doc, vid: string, authorityPublic: CryptoKey) {
    const checker = new TrustChecker({
      client: { getDoc: async (id: string) => (id === 'vault:header' ? header : null) } as unknown as Pick<CouchClient, 'getDoc' | 'docsByIds'>,
      vid,
      authorityPublic,
      keysFor: () => { throw new Error('not used'); },
      store: seenStore(files),
      localRecords: async () => new Map(),
    });
    return { checker, result: await checker.refreshHeader() };
  }

  // runtime passes no sleep, so the real re-read delay runs.
  it('a fresh pairing refuses a header below the floor and accepts the floor header, which then stores a digest', async () => {
    const vid = b32(newVaultId());
    const authority = await generateAuthorityKey();

    const lowFiles = memoryFileStore();
    expect(await pairOn(lowFiles).pair.seedRemembered(floor(7), 'ovid')).toBe('ok');
    const low = await refreshHeader(lowFiles, await signHeader(authority.privateKey, headerBody(vid, 6)), vid, authority.publicKey);
    expect(low.result.status).toBe('alarm');
    expect(low.checker.alarmReason).toBe('header-rollback');

    const floorFiles = memoryFileStore();
    await pairOn(floorFiles).pair.seedRemembered(floor(7), 'ovid');
    const atFloor = await refreshHeader(floorFiles, await signHeader(authority.privateKey, headerBody(vid, 7)), vid, authority.publicKey);
    expect(atFloor.result.status).toBe('ok');
    const stored = (await seenStore(floorFiles).load()).header;
    expect(stored?.gen).toBe(7);
    expect(typeof stored?.digest).toBe('string');
  }, 15000);

  it('a stored higher checkpoint still gets the header floor', async () => {
    const files = memoryFileStore();
    const { store, pair } = pairOn(files);
    await store.save({ checkpoint: { gen: 10, digest: digest(10), v: 1 } });
    await pair.seedRemembered(floor(7, 5), 'ovid');
    const stored = await store.load();
    expect(stored.header).toStrictEqual({ gen: 7 });
    expect(stored.checkpoint).toStrictEqual({ gen: 10, digest: digest(10), v: 1 });
  });

  // S9: the bundle carries only headerGen, with no digest; pairing must still save it on its own.
  it('a fresh pairing saves the bundle headerGen alone, without a digest', async () => {
    const files = memoryFileStore();
    expect(await pairOn(files).pair.seedRemembered(floor(7), 'ovid')).toBe('ok');
    expect((await seenStore(files).load()).header).toStrictEqual({ gen: 7 });
  });

  it('a header floor of 0 stores no header', async () => {
    const files = memoryFileStore();
    await pairOn(files).pair.seedRemembered(floor(0), 'ovid');
    expect((await seenStore(files).load()).header).toBeUndefined();
  });

  it('a stored higher header is not lowered by the seed', () => {
    expect(mergeFloor({ header: { gen: 9, digest: digest(9) } }, floor(7)).header).toStrictEqual({ gen: 9, digest: digest(9) });
    expect(mergeFloor({}, floor(7)).header).toStrictEqual({ gen: 7 });
  });

  it('a seed that finds a fork at the checkpoint generation writes nothing, header included', async () => {
    const files = memoryFileStore();
    const { store, pair } = pairOn(files);
    await store.save({ checkpoint: { gen: 5, digest: digest(1), v: 1 } });
    expect(await pair.seedRemembered(floor(7, 5), 'ovid')).toBe('fork');
    expect((await store.load()).header).toBeUndefined();
  });
});

describe('pair state helpers', () => {
  it('requires all connection settings and secrets', () => {
    const secrets = { get: (name: string) => name === 'password' ? 'p' : name === 'vaultKeys' ? 'k' : 'a' };
    expect(isPaired({ vaultId: 'v', couchUrl: 'https://c' }, secrets)).toBe(true);
    expect(isPaired({ vaultId: '', couchUrl: 'https://c' }, secrets)).toBe(false);
    expect(isPaired({ vaultId: 'v', couchUrl: '' }, secrets)).toBe(false);
    expect(isPaired({ vaultId: 'v', couchUrl: 'https://c' }, { get: n => n === 'password' ? null : 'x' })).toBe(false);
  });

  it('clears pairing secrets and settings, preserving unrelated settings', () => {
    const cleared: string[] = [];
    let saved: SyncSettings | undefined;
    clearPairing({ secrets: { clear: name => cleared.push(name) }, settings: { ...DEFAULT_SETTINGS, vaultId: 'v', couchUrl: 'https://c', dbName: 'd', username: 'u', deviceName: 'n' }, save: settings => { saved = settings; } });
    expect(cleared).toEqual(['password', 'vaultKeys', 'authorityPublic']);
    expect(saved).toEqual(DEFAULT_SETTINGS);
  });
});

describe('Obsidian HTTP adapter', () => {
  it('returns JSON responses for success and HTTP errors and null for invalid JSON', async () => {
    const requestUrl = vi.fn().mockResolvedValueOnce({ status: 200, json: { ok: true } }).mockResolvedValueOnce({ status: 404, json: { error: 'missing' } }).mockResolvedValueOnce({ status: 200, text: 'nope' });
    const http = obsidianHttp(requestUrl);
    await expect(http({ url: 'https://x', method: 'GET' })).resolves.toEqual({ status: 200, json: { ok: true } });
    await expect(http({ url: 'https://x', method: 'GET' })).resolves.toEqual({ status: 404, json: { error: 'missing' } });
    await expect(http({ url: 'https://x', method: 'GET' })).resolves.toEqual({ status: 200, json: null });
    expect(requestUrl).toHaveBeenCalledWith({ url: 'https://x', method: 'GET', throw: false });
    await http({ url: 'https://x', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(requestUrl).toHaveBeenLastCalledWith({ url: 'https://x', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', contentType: 'application/json', throw: false });
  });

  it('maps request failures to a sanitized diagnostic', async () => {
    const http = obsidianHttp(async () => { throw new TypeError(`offline https://secret.test/path ${'A'.repeat(43)}`); });
    const result = await http({ url: 'https://x', method: 'GET' });
    expect(result).toMatchObject({ status: 0, json: { error: 'request_failed', cause: 'TypeError' } });
    expect(result.json).toMatchObject({ message: 'offline [redacted] [redacted]' });
    expect(JSON.stringify(result)).not.toContain('secret.test');
    expect(JSON.stringify(result)).not.toContain('A'.repeat(43));
  });

  it('reports the error name and a sanitised message when the transport throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const http = obsidianHttp(async () => { throw new TypeError(`bad https://secret.test/x ${'B'.repeat(43)}`); });
    const result = await http({ url: 'https://example.test', method: 'GET' });
    expect(result.status).toBe(0);
    expect(result.json).toMatchObject({ error: 'request_failed', cause: 'TypeError' });
    const message = (result.json as { message: string }).message;
    expect(message).toContain('bad');
    expect(message).not.toContain('secret.test');
    expect(message).not.toContain('B'.repeat(43));
    expect(warn).toHaveBeenCalledWith('[slatio-sync] request failed', 'TypeError', message);
    warn.mockRestore();
  });
});
