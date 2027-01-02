import { describe, expect, it, vi } from 'vitest';
import { b32, b64u, buildPairLink, exportPublicRaw, formatCode, generateAuthorityKey, generateDeviceKey, newOvid, newVaultId, newVaultKey, pairCommit, pairContext, pairSecrets, sealBundle, authProof, verifyProof, fromB64u } from '../../packages/sync-format/src/index.js';
import { sealBundlePlaintextWithNonce } from '../../packages/sync-format/src/pairing.js';
import { pairWithSlatio } from '../src/pair-client.js';
import { obsidianHttp, redactPairingError } from '../src/pair-glue.js';

const floor = { headerGen: 3, checkpointGen: 2, checkpointDigest: b64u(new Uint8Array(32).fill(7)), checkpointV: 1 as const };

async function fixture(options: { state?: string; tamper?: boolean; expMs?: number; exp?: string; sid?: string; claimStatus?: number; claimError?: string; poll?: Array<number | string>; bundleVersion?: 1 | 2; bundleOvid?: string; claimPv?: unknown; spk?: string; revealStatus?: number; revealJson?: any } = {}) {
  const token = new Uint8Array(32).fill(9), link = buildPairLink('https://slatio.test', token);
  const server = await generateDeviceKey(), authority = await generateAuthorityKey();
  const rawAuthority = await exportPublicRaw(authority.publicKey), sid = new Uint8Array(16).fill(4);
  const kid = 'v1', vaultKey = newVaultKey();
  const bundle = { v: 2 as const, vid: b32(newVaultId()), ovid: options.bundleOvid ?? newOvid(), vaultName: 'Test vault', authorityPublic: b64u(rawAuthority), keys: { [kid]: b64u(vaultKey) }, activeKid: kid, couch: { url: 'https://couch.test', db: 'vault-db', user: 'device-user', password: 'private-password' }, deviceId: b32(new Uint8Array(16).fill(4)), floor };
  let claim: any, session: { kAuth: Uint8Array; sid: Uint8Array; n: string; ct: string; code: string } | undefined;
  let now = 1_000, polls = 0;
  const requests: any[] = [], stored: Array<[string,string]> = [], cleared: string[] = [], settings: any[] = [], remembered: any[] = [], shown: string[] = [], sleeps: number[] = [];
  const http = async (req: any) => {
    requests.push(req);
    if (req.url.endsWith('/claim')) {
      if (options.claimStatus !== undefined) return { status: options.claimStatus, json: options.claimError ? { error: options.claimError } : {} };
      claim = JSON.parse(req.body);
      const pv = 'claimPv' in options ? (options.claimPv === undefined ? {} : { pv: options.claimPv }) : { pv: 2 };
      return { status: 200, json: { ...pv, sid: options.sid ?? b64u(sid), spk: options.spk ?? b64u(await exportPublicRaw(server.publicKey)), exp: options.exp ?? new Date(now + (options.expMs ?? 10_000)).toISOString() } };
    }
    if (req.url.endsWith('/reveal')) {
      if (options.revealStatus !== undefined) return { status: options.revealStatus, json: options.revealJson ?? {} };
      const body = JSON.parse(req.body), dpk = fromB64u(body.dpk), spk = await exportPublicRaw(server.publicKey);
      const commit = await pairCommit({ token, dpk, nd: fromB64u(body.nd), name: claim.name, platform: claim.platform, lpk: claim.lpk, ovid: claim.ovid, ovname: claim.ovname });
      expect(body.t).toBe(claim.t);
      expect(body.sid).toBe(b64u(sid));
      expect(b64u(commit)).toBe(claim.c);
      const keys = await pairSecrets({ ownPrivate: server.privateKey, otherPublicRaw: dpk, token, sid, dpk, spk, commit });
      const context = pairContext(sid, dpk, spk, commit);
      const sealed = options.bundleVersion === 1
        ? await sealBundlePlaintextWithNonce(keys.kSeal, context, JSON.stringify({ ...bundle, v: 1, ovid: undefined }), new Uint8Array(12).fill(5))
        : await sealBundle(keys.kSeal, context, bundle);
      session = { kAuth: keys.kAuth, sid, n: sealed.n, ct: options.tamper ? sealed.ct.slice(0,-1) + (sealed.ct.endsWith('A') ? 'B' : 'A') : sealed.ct, code: formatCode(keys.code) };
      return { status: 204, json: options.revealJson ?? null };
    }
    if (req.url.includes('/result?')) {
      const outcome = options.poll?.[polls++];
      if (typeof outcome === 'number') return { status: outcome, json: {} };
      if (outcome === 'throw') throw new Error('network failure');
      if (outcome === 'allowed' || (!outcome && options.state === 'allowed')) return { status: 200, json: { state: 'allowed', n: session!.n, ct: session!.ct } };
      if (outcome === 'denied' || (!outcome && options.state === 'denied')) return { status: 200, json: { state: 'denied' } };
      if (outcome === 'expired' || (!outcome && options.state === 'expired')) return { status: 200, json: { state: 'expired' } };
      return { status: 200, json: { state: 'pending' } };
    }
    if (req.url.endsWith('/ack')) {
      const ack = JSON.parse(req.body);
      const expected = await authProof(session!.kAuth, 'ack', sid);
      expect(ack.sid).toBe(b64u(sid));
      expect(verifyProof(expected, fromB64u(ack.proof))).toBe(true);
      return { status: 200, json: {} };
    }
    throw new Error('unexpected request');
  };
  const deviceKeys: unknown[] = [];
  const store = { saveDeviceKey: (id: string, key: unknown) => { deviceKeys.push([id, key]); }, setSecret: (name: string, value: string) => { stored.push([name,value]); return { ok: true }; }, rollbackSecret: (name: string) => { cleared.push(name); }, saveSettings: (s: any) => settings.push(s), seedRemembered: (f: any) => remembered.push(f) };
  const deps = (overrides: any = {}) => ({ link, deviceName: 'Test device', platform: 'macos' as const, http, confirmHost: async () => true, showCode: (s: string) => shown.push(s), alreadyPaired: () => false, obsidianVaultName: () => 'Test vault', store, now: () => now, sleep: async (ms: number, signal?: AbortSignal) => { sleeps.push(ms); if (signal?.aborted) throw new Error('aborted'); now += ms; }, ...overrides });
  return { deps, deviceKeys, requests, stored, cleared, settings, remembered, shown, sleeps, advance: (ms: number) => { now += ms; }, link, bundle, token, server, getSession: () => session };
}

describe('pair client', () => {
  it('claims, displays code, stores secrets/settings, seeds floor, and verifies the ack proof', async () => {
    const f = await fixture({ state: 'allowed' });
    const result = await pairWithSlatio(f.deps());
    expect(result).toEqual({ ok: true, binding: 'assigned' });
    expect(f.shown).toEqual([f.getSession()!.code]);
    expect(f.stored).toEqual([['vaultKeys', JSON.stringify(f.bundle.keys)], ['authorityPublic', f.bundle.authorityPublic], ['password', f.bundle.couch.password]]);
    expect(f.settings).toEqual([{ slatioUrl: 'https://slatio.test', vaultId: f.bundle.vid, couchUrl: f.bundle.couch.url, database: f.bundle.couch.db, user: f.bundle.couch.user, deviceId: f.bundle.deviceId, deviceName: 'Test device', vaultName: f.bundle.vaultName, activeKid: f.bundle.activeKid, ovid: f.bundle.ovid }]);
    expect(f.remembered).toEqual([floor]);
    // The long-term key: its public half is claimed (and committed), its private half is stored non-extractable.
    expect(fromB64u(JSON.parse(f.requests[0].body).lpk)).toHaveLength(65);
    expect(f.deviceKeys).toEqual([[f.bundle.deviceId, expect.objectContaining({ type: 'private', extractable: false })]]);
    expect(f.requests.at(-1).url).toBe('https://slatio.test/sync/pair/ack');
    expect(f.requests.filter((r: any) => r.url.endsWith('/claim'))).toHaveLength(1);
  });

  it('refuses before requesting and already-paired performs no network', async () => {
    const f = await fixture();
    expect(await pairWithSlatio(f.deps({ confirmHost: async () => false }))).toEqual({ ok: false, reason: 'refused' });
    expect(f.requests).toHaveLength(0);
    expect(await pairWithSlatio(f.deps({ alreadyPaired: () => true }))).toEqual({ ok: false, reason: 'already_paired' });
    expect(f.requests).toHaveLength(0);
  });

  it('rejects malformed links, including credentials and query strings in u, without network access', async () => {
    const f = await fixture();
    const credential = f.link.replace('https%3A%2F%2Fslatio.test', 'https%3A%2F%2Fuser%3Apass%40slatio.test');
    const query = f.link.replace('https%3A%2F%2Fslatio.test', 'https%3A%2F%2Fslatio.test%3Fx%3D1');
    for (const link of ['bad', f.link + '&extra=1', f.link.replace(/t=[^&]+/, 't=short'), f.link.replace('https%3A%2F%2Fslatio.test', 'http%3A%2F%2Fevil.test'), credential, query]) {
      expect(await pairWithSlatio(f.deps({ link }))).toEqual({ ok: false, reason: 'link_invalid' });
    }
    expect(f.requests).toHaveLength(0);
  });

  it('handles claim and poll unavailable and rate limits with bounded backoff', async () => {
    const missingClaim = await fixture({ claimStatus: 404 });
    expect(await pairWithSlatio(missingClaim.deps())).toEqual({ ok: false, reason: 'unavailable' });
    const limitedClaim = await fixture({ claimStatus: 429 });
    expect(await pairWithSlatio(limitedClaim.deps())).toEqual({ ok: false, reason: 'rate_limited' });
    const missingPoll = await fixture({ poll: [404] });
    expect(await pairWithSlatio(missingPoll.deps())).toEqual({ ok: false, reason: 'unavailable' });
    const limitedPoll = await fixture({ expMs: 30_000, poll: [429, 429, 429, 'allowed'] });
    expect(await pairWithSlatio(limitedPoll.deps())).toEqual({ ok: true, binding: 'assigned' });
    expect(limitedPoll.sleeps).toEqual([2_000, 4_000, 8_000]);
  });

  it('returns safe diagnostic details for claim failures', async () => {
    const badRequest = await fixture({ claimStatus: 500, claimError: 'internal' });
    const badResult = await pairWithSlatio(badRequest.deps());
    expect(badResult).toEqual({ ok: false, reason: 'network', detail: 'claim: HTTP 500 internal' });
    expect(JSON.stringify(badResult)).not.toContain(new URLSearchParams(badRequest.link.split('?')[1]).get('t')!);
    const noResponse = await fixture({ claimStatus: 0 });
    expect(await pairWithSlatio(noResponse.deps())).toEqual({ ok: false, reason: 'network', detail: 'claim: no response' });
    const diagnostic = await fixture({ claimStatus: 0 });
    expect(await pairWithSlatio(diagnostic.deps({ http: async () => ({ status: 0, json: { error: 'request_failed', cause: 'Error', message: 'net::ERR_NAME_NOT_RESOLVED' } }) }))).toEqual({ ok: false, reason: 'network', detail: 'claim: no response request failed (Error: net::ERR_NAME_NOT_RESOLVED)' });
  });

  it('recovers from a poll 5xx and network errors and reports error at expiry as network', async () => {
    const recovered = await fixture({ poll: [503, 'allowed'] });
    expect(await pairWithSlatio(recovered.deps())).toEqual({ ok: true, binding: 'assigned' });
    expect(recovered.sleeps).toEqual([2_000]);
    const networkRecovered = await fixture({ poll: ['throw', 'allowed'] });
    expect(await pairWithSlatio(networkRecovered.deps())).toEqual({ ok: true, binding: 'assigned' });
    expect(networkRecovered.sleeps).toEqual([2_000]);
    const failed = await fixture({ expMs: 2_000, poll: [500] });
    const failedResult = await pairWithSlatio(failed.deps());
    expect(failedResult).toEqual({ ok: false, reason: 'network', detail: 'result poll: HTTP 500' });
    expect(JSON.stringify(failedResult)).not.toContain(new URLSearchParams(failed.link.split('?')[1]).get('t')!);
    const cleanPending = await fixture({ expMs: 2_000 });
    expect(await pairWithSlatio(cleanPending.deps())).toEqual({ ok: false, reason: 'expired' });
  });

  it('validates expiry, session id, and server public key before showing code', async () => {
    for (const options of [{ exp: 'not-an-iso-date' }, { exp: '2026-02-30T12:00:00Z' }, { exp: new Date(1_000 + 12 * 60_000).toISOString() }, { sid: b64u(new Uint8Array(15)) }]) {
      const f = await fixture(options);
      expect(await pairWithSlatio(f.deps())).toEqual({ ok: false, reason: 'unavailable' });
      expect(f.shown).toEqual([]);
    }
  });

  it('handles denial and expiry', async () => {
    const denied = await fixture({ state: 'denied' });
    expect(await pairWithSlatio(denied.deps())).toEqual({ ok: false, reason: 'denied' });
    const expired = await fixture({ state: 'pending', expMs: 100 });
    expect(await pairWithSlatio(expired.deps())).toEqual({ ok: false, reason: 'expired' });
  });

  it('rolls back secrets for bundle, secret, remembered-state, and settings failures and never acks', async () => {
    const bad = await fixture({ state: 'allowed', tamper: true });
    expect(await pairWithSlatio(bad.deps())).toEqual({ ok: false, reason: 'bundle_invalid' });
    expect(bad.stored).toEqual([]);

    const partial = await fixture({ state: 'allowed' });
    const partialStore = { ...partial.deps().store, setSecret: (name: string, value: string) => { partial.stored.push([name,value]); return { ok: name !== 'authorityPublic' }; } };
    expect(await pairWithSlatio(partial.deps({ store: partialStore }))).toMatchObject({ ok: false, reason: 'internal', detail: expect.stringContaining('internal error at store: Error: secret storage failed') });
    expect(partial.cleared).toEqual(['vaultKeys']);
    expect(partial.settings).toEqual([]);
    expect(partial.requests.some((r: any) => r.url.endsWith('/ack'))).toBe(false);

    const seedFail = await fixture({ state: 'allowed' });
    const seedResult = await pairWithSlatio(seedFail.deps({ store: { ...seedFail.deps().store, seedRemembered() { throw new Error(`fail ${'A'.repeat(43)}`); } } }));
    expect(seedResult).toMatchObject({ ok: false, reason: 'internal', detail: expect.stringContaining('internal error at store: Error: fail [redacted]') });
    expect(seedResult.ok ? '' : seedResult.detail).not.toContain('A'.repeat(43));
    expect(seedFail.cleared).toEqual(['vaultKeys', 'authorityPublic', 'password']);
    // The trust seed is written before the claim, so a seed failure claims nothing.
    expect(seedFail.settings).toEqual([]);
    expect(seedFail.requests.some((r: any) => r.url.endsWith('/ack'))).toBe(false);

    const saveFail = await fixture({ state: 'allowed' });
    // The trust floor seeded before the failed save is put back: a failed claim leaves the stored floor as it was.
    const restoreRemembered = vi.fn();
    expect(await pairWithSlatio(saveFail.deps({ store: { ...saveFail.deps().store, restoreRemembered, saveSettings() { throw new Error('fail'); } } }))).toMatchObject({ ok: false, reason: 'internal', detail: expect.stringContaining('internal error at store: Error: fail') });
    expect(restoreRemembered).toHaveBeenCalledTimes(1);
    expect(saveFail.cleared).toEqual(['vaultKeys', 'authorityPublic', 'password']);
    expect(saveFail.requests.some((r: any) => r.url.endsWith('/ack'))).toBe(false);
  });

  it('names the rejected secret and the storage reason in the failure detail', async () => {
    const f = await fixture({ state: 'allowed' });
    const store = { ...f.deps().store, setSecret: (name: string) => name === 'vaultKeys' ? { ok: false, error: 'Secret ID must be lowercase alphanumeric with optional dashes' } : { ok: true } };
    expect(await pairWithSlatio(f.deps({ store }))).toEqual({ ok: false, reason: 'internal', detail: 'internal error at store: Error: secret storage failed (vaultKeys): Secret ID must be lowercase alphanumeric with optional dashes' });
    expect(f.settings).toEqual([]);
  });

  it('returns aborted during sleep and during a hung HTTP call', async () => {
    const sleeping = await fixture({ state: 'pending' });
    const sleepController = new AbortController();
    let enteredSleep!: () => void;
    const inSleep = new Promise<void>(resolve => { enteredSleep = resolve; });
    const sleepResult = pairWithSlatio(sleeping.deps({ signal: sleepController.signal, sleep: (_ms: number, signal?: AbortSignal) => new Promise<void>((_, reject) => { enteredSleep(); signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }) }));
    await inSleep;
    sleepController.abort();
    expect(await sleepResult).toEqual({ ok: false, reason: 'aborted' });
    expect(sleeping.stored).toEqual([]);

    const hung = await fixture();
    const httpController = new AbortController();
    const http = (req: any) => req.url.endsWith('/claim') ? new Promise<any>(() => {}) : hung.deps().http(req);
    const result = pairWithSlatio(hung.deps({ signal: httpController.signal, http }));
    httpController.abort();
    expect(await result).toEqual({ ok: false, reason: 'aborted' });
    expect(hung.stored).toEqual([]);
  });

  it('redacts links, URLs and token values from an internal error before it reaches the result or the log', async () => {
    const f = await fixture({ state: 'allowed' });
    const result = await pairWithSlatio(f.deps({ store: { ...f.deps().store, seedRemembered() { throw new Error('fail obsidian://slatio-sync?u=https://slatio.test&t=abc123 at https://x.test/a'); } } }));
    expect(result).toMatchObject({ ok: false, reason: 'internal' });
    const detail = result.ok ? '' : result.detail ?? '';
    expect(detail).toContain('internal error at store: Error: fail [redacted] at [redacted]');
    expect(detail).not.toContain('abc123');
    expect(detail).not.toContain('https://');
  });

  it('leaves no fragment of a token that starts at character 100 of an internal error', async () => {
    const f = await fixture({ state: 'allowed' });
    const token = 'Q7'.repeat(21) + 'Z';
    const result = await pairWithSlatio(f.deps({ store: { ...f.deps().store, seedRemembered() { throw new Error('x '.repeat(50) + token); } } }));
    const detail = result.ok ? '' : result.detail ?? '';
    expect(detail).toContain('[redacted]');
    expect(detail).not.toContain('Q7');
  });

  it('redacts uppercase and non-http URLs, long secret runs and password values', () => {
    expect(redactPairingError('at HTTPS://user:pw@host.test/a and CouchDB+Srv://user:pw@host.test')).toBe('at [redacted] and [redacted]');
    expect(redactPairingError(`key a+/${'B'.repeat(60)} end`)).not.toContain('BBB');
    expect(redactPairingError(`pad ${'C'.repeat(42)}== end`)).toBe('pad [redacted] end');
    expect(redactPairingError('body {"password":"pw1","user":"u"}')).toBe('body {"password":"[redacted]","user":"u"}');
  });

  it('redacts unquoted password values', () => {
    expect(redactPairingError('password=pw1&u=a Password: pw2, end')).toBe('password=[redacted]&u=a Password: [redacted], end');
  });

  it('redacts a bare t= value and leaves limit=5 untouched', () => {
    expect(redactPairingError('t=abc ?t=def&limit=5')).toBe('t=[redacted] ?t=[redacted]&limit=5');
  });

  it('redacts the message that a failed request logs and returns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const http = obsidianHttp(async () => { throw new Error('refused FTP://user:pw@host.test'); });
      const response = await http({ url: 'https://slatio.test', method: 'GET' });
      expect(response.json).toEqual({ error: 'request_failed', cause: 'Error', message: 'refused [redacted]' });
      expect(warn.mock.calls).toEqual([['[slatio-sync] request failed', 'Error', 'refused [redacted]']]);
    } finally { warn.mockRestore(); }
  });

  it('does not expose secret text in errors or requests', async () => {
    const f = await fixture({ state: 'allowed' });
    await pairWithSlatio(f.deps());
    expect(JSON.stringify(f.requests)).not.toContain('private-password');
  });

  it('sends ovid only when the device has one, and the sanitized Obsidian vault name', async () => {
    const f = await fixture({ state: 'allowed' });
    const named = { obsidianVaultName: () => 'Family‮\u0007 notes ' + 'x'.repeat(80) };
    await pairWithSlatio(f.deps(named));
    const claim = JSON.parse(f.requests.find((r: any) => r.url.endsWith('/claim')).body);
    expect(claim).not.toHaveProperty('ovid');
    expect(claim.ovname).toBe(('Family notes ' + 'x'.repeat(80)).slice(0, 64));

    const withOvid = await fixture({ state: 'allowed' });
    const ovid = withOvid.bundle.ovid;
    expect(await pairWithSlatio(withOvid.deps({ ovid }))).toEqual({ ok: true, binding: 'kept' });
    expect(JSON.parse(withOvid.requests.find((r: any) => r.url.endsWith('/claim')).body).ovid).toBe(ovid);
    expect(withOvid.settings[0].ovid).toBe(ovid);
  });

  it('omits ovname when the Obsidian vault name is empty after sanitizing', async () => {
    const f = await fixture({ state: 'allowed' });
    await pairWithSlatio(f.deps({ obsidianVaultName: () => '​‮⁦\u0007' }));
    const claim = JSON.parse(f.requests.find((r: any) => r.url.endsWith('/claim')).body);
    expect(claim).not.toHaveProperty('ovname');
  });

  it('strips bidi controls, zero-width characters and marks from the Obsidian vault name', async () => {
    const f = await fixture({ state: 'allowed' });
    await pairWithSlatio(f.deps({ obsidianVaultName: () => 'A‎b‏c؜d‪e‫f‬g‭h‮i⁦j⁧k⁨l⁩m​n‌o‍p⁠q﻿r' }));
    const claim = JSON.parse(f.requests.find((r: any) => r.url.endsWith('/claim')).body);
    expect(claim.ovname).toBe('Abcdefghijklmnopqr');
  });

  it('refuses a binding mismatch at claim with its own result, without storing anything', async () => {
    const f = await fixture({ claimStatus: 409, claimError: 'binding_mismatch' });
    expect(await pairWithSlatio(f.deps({ ovid: 'a'.repeat(26) }))).toEqual({ ok: false, reason: 'binding_mismatch' });
    expect(f.stored).toEqual([]);
    expect(f.settings).toEqual([]);
  });

  it('refuses a v1 bundle with a plain update hint and stores nothing', async () => {
    const f = await fixture({ state: 'allowed', bundleVersion: 1 });
    expect(await pairWithSlatio(f.deps())).toEqual({ ok: false, reason: 'bundle_invalid', detail: 'unsupported bundle version: update the plugin or the server' });
    expect(f.stored).toEqual([]);
    expect(f.settings).toEqual([]);
    expect(f.requests.some((r: any) => r.url.endsWith('/ack'))).toBe(false);
  });

  it('refuses a bundle whose ovid differs from the device ovid before storing anything', async () => {
    const f = await fixture({ state: 'allowed', bundleOvid: 'e'.repeat(26) });
    expect(await pairWithSlatio(f.deps({ ovid: 'a'.repeat(26) }))).toEqual({ ok: false, reason: 'bundle_invalid', detail: 'vault binding does not match this device' });
    expect(f.stored).toEqual([]);
    expect(f.settings).toEqual([]);
    expect(f.remembered).toEqual([]);
  });

  it('abort after the claim does not undo a committed pairing', async () => {
    const f = await fixture({ state: 'allowed' });
    const controller = new AbortController();
    const result = await pairWithSlatio(f.deps({ signal: controller.signal, store: { ...f.deps().store, saveSettings: async () => { controller.abort(); } } }));
    expect(result).toMatchObject({ ok: true });
    expect(f.cleared).toEqual([]);
  });

  it('an equal-generation checkpoint with a different digest is refused before the claim, and the secrets are rolled back', async () => {
    const f = await fixture({ state: 'allowed' });
    const result = await pairWithSlatio(f.deps({ store: { ...f.deps().store, seedRemembered: async () => 'fork' } }));
    expect(result).toEqual({ ok: false, reason: 'checkpoint_fork' });
    expect(f.settings).toEqual([]);
    expect(f.cleared).toEqual(['vaultKeys', 'authorityPublic', 'password']);
  });

  const urls = (f: { requests: any[] }) => f.requests.map((r: any) => r.url.replace('https://slatio.test/sync/pair/', '').split('?')[0]);

  it('protocol 2: the claim carries a commitment and no dpk or nd; the reveal follows once, then the code', async () => {
    const f = await fixture({ state: 'allowed' }), order: string[] = [];
    const result = await pairWithSlatio(f.deps({ ovid: f.bundle.ovid, http: async (req: any) => { order.push(req.url.split('/').pop()!.split('?')[0]!); return (await f.deps()).http(req); }, showCode: (s: string) => { order.push('code'); f.shown.push(s); } }));
    expect(result).toEqual({ ok: true, binding: 'kept' });
    expect(order).toEqual(['claim', 'reveal', 'code', 'result', 'ack']);
    const claim = JSON.parse(f.requests[0].body), reveal = JSON.parse(f.requests[1].body);
    expect(Object.keys(claim).sort()).toEqual(['c', 'lpk', 'name', 'ovid', 'ovname', 'platform', 'pv', 't']);
    expect(claim.pv).toBe(2);
    expect(fromB64u(claim.c)).toHaveLength(32);
    expect(JSON.stringify(claim)).not.toContain(reveal.dpk);
    expect(JSON.stringify(claim)).not.toContain(reveal.nd);
    expect(Object.keys(reveal).sort()).toEqual(['dpk', 'nd', 'sid', 't']);
    expect(fromB64u(reveal.nd)).toHaveLength(32);
    expect(f.shown).toEqual([f.getSession()!.code]);
  });

  it('each attempt uses a fresh device key and nonce', async () => {
    const a = await fixture({ state: 'allowed' }), b = await fixture({ state: 'allowed' });
    await pairWithSlatio(a.deps()); await pairWithSlatio(b.deps());
    const ra = JSON.parse(a.requests[1].body), rb = JSON.parse(b.requests[1].body);
    expect(ra.dpk).not.toBe(rb.dpk);
    expect(ra.nd).not.toBe(rb.nd);
  });

  it('a malformed claim reply sends no reveal and shows no code', async () => {
    const offCurve = b64u(new Uint8Array([4, ...new Uint8Array(64).fill(1)]));
    for (const options of [{ exp: 'not-an-iso-date' }, { sid: b64u(new Uint8Array(15)) }, { spk: b64u(new Uint8Array(64)) }, { spk: offCurve }, { claimStatus: 200 }]) {
      const f = await fixture(options);
      expect((await pairWithSlatio(f.deps())).ok).toBe(false);
      expect(urls(f)).toEqual(['claim']);
      expect(f.shown).toEqual([]);
      expect(f.stored).toEqual([]);
    }
  });

  it('a failed reveal shows no code, stores nothing and is never retried', async () => {
    const cases: Array<[any, any]> = [
      [{ revealStatus: 404 }, { ok: false, reason: 'unavailable' }],
      [{ revealStatus: 429 }, { ok: false, reason: 'rate_limited' }],
      [{ revealStatus: 500, revealJson: { error: 'internal' } }, { ok: false, reason: 'network', detail: 'reveal: HTTP 500 internal' }],
      [{ revealStatus: 200 }, { ok: false, reason: 'network', detail: 'reveal: HTTP 200' }],
      [{ revealStatus: 0 }, { ok: false, reason: 'network', detail: 'reveal: no response' }],
    ];
    for (const [options, expected] of cases) {
      const f = await fixture({ state: 'allowed', ...options });
      expect(await pairWithSlatio(f.deps())).toEqual(expected);
      expect(urls(f)).toEqual(['claim', 'reveal']);
      expect(f.shown).toEqual([]);
      expect(f.stored).toEqual([]);
    }
    const thrown = await fixture({ state: 'allowed' });
    const http = async (req: any) => { if (req.url.endsWith('/reveal')) { thrown.requests.push(req); throw new Error('socket closed'); } return thrown.deps().http(req); };
    expect(await pairWithSlatio(thrown.deps({ http }))).toEqual({ ok: false, reason: 'network', detail: 'reveal: no response' });
    expect(urls(thrown)).toEqual(['claim', 'reveal']);
    expect(thrown.shown).toEqual([]);
  });

  it('an abort during the reveal returns aborted with no code', async () => {
    const f = await fixture({ state: 'allowed' }), controller = new AbortController();
    const http = (req: any) => req.url.endsWith('/reveal') ? (controller.abort(), new Promise<any>(() => {})) : f.deps().http(req);
    expect(await pairWithSlatio(f.deps({ signal: controller.signal, http }))).toEqual({ ok: false, reason: 'aborted' });
    expect(f.shown).toEqual([]);
  });

  it('ignores a sid or spk in the reveal reply', async () => {
    const other = b64u(await exportPublicRaw((await generateDeviceKey()).publicKey));
    const f = await fixture({ state: 'allowed', revealJson: { sid: b64u(new Uint8Array(16).fill(1)), spk: other } });
    expect(await pairWithSlatio(f.deps())).toEqual({ ok: true, binding: 'assigned' });
    expect(f.shown).toEqual([f.getSession()!.code]);
  });

  it('downgrade: a claim refused as bad_request, or a reply without pv 2, is server_outdated with no reveal and no code', async () => {
    for (const options of [{ claimStatus: 400, claimError: 'bad_request' }, { claimPv: undefined }, { claimPv: 1 }, { claimPv: '2' }, { claimPv: 3 }]) {
      const f = await fixture({ state: 'allowed', ...options });
      expect(await pairWithSlatio(f.deps()), JSON.stringify(options)).toEqual({ ok: false, reason: 'server_outdated' });
      expect(urls(f)).toEqual(['claim']);
      expect(f.shown).toEqual([]);
      expect(f.stored).toEqual([]);
    }
  });
});
