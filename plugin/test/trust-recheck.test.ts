import { describe, expect, it, vi } from 'vitest';
import { b32, b64u, jcs, newVaultId, newVaultKey, deriveKeySet, generateAuthorityKey, signHeader, signCheckpoint } from '../../packages/sync-format/src/index.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { signP1363 } from '../../packages/sync-format/src/keys.js';
import type { LocalRecord, PartEntry, VerifiedParts } from '../../packages/sync-format/src/checkpoint.js';
import { sealPart } from '../../packages/sync-format/src/checkpoint.js';
import type { HeaderBody, SeenSigned } from '../../packages/sync-format/src/signed.js';

import { CouchError, type CouchClient } from '../src/couch.js';
import { RECHECK_DELAY_MS, TrustChecker, type TrustHooks } from '../src/trust.js';

type Stored = { header?: SeenSigned; checkpoint?: SeenSigned };

const vidBytes = newVaultId();
const vid = b32(vidBytes);
const authority = await generateAuthorityKey();
const rogue = await generateAuthorityKey();
const keys: KeySet = await deriveKeySet(newVaultKey(), vidBytes, 'v1');
const keysFor = (kid: string): KeySet => {
  if (kid !== 'v1') throw new Error('unknown key');
  return keys;
};
const entry: PartEntry = { fid: b32(Uint8Array.from([3, ...Array(15).fill(0)])), g: 2, digest: '11'.repeat(16) };
const local = new Map<string, LocalRecord | null>([[entry.fid, { g: entry.g, digest: entry.digest }]]);
const part = await sealPart(keys, 3, [entry]);

const headerBody = (gen = 1, at = 1): HeaderBody => ({ vid, gen, at, keys: [{ kid: 'v1', state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } });
const header = (gen = 1, at = 1, key = authority.privateKey) => signHeader(key, headerBody(gen, at));
const checkpoint = (gen = 1, at = 1, key = authority.privateKey) => {
  const parts = Array<string>(256).fill('');
  parts[3] = part.id;
  return signCheckpoint(key, { vid, gen, headerGen: 1, at, count: 1, parts });
};
// A v1 (legacy) checkpoint, as in trust.test.ts.
async function signLegacy(gen = 1): Promise<Doc> {
  const body = { t: 'cp', v: 1, vid, gen, headerGen: 1, at: 1, count: 0, root: b64u(new Uint8Array(32)) };
  return { _id: 'vault:checkpoint', ...body, sig: b64u(await signP1363(authority.privateKey, new TextEncoder().encode(jcs(body)))) };
}
const throws = (fn: () => void): boolean => { try { fn(); return false; } catch { return true; } };

// The served state is mutable: `during` runs inside the injected sleep, between the two reads.
function rig(opts: {
  header: Doc; checkpoint: Doc; stored?: Stored; localFails?: number;
  onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void>;
}) {
  const served = {
    header: opts.header as Doc | null, checkpoint: opts.checkpoint as Doc | null, parts: [part.doc] as Doc[],
    localFails: opts.localFails ?? 0, headerReads: 0, failGet: undefined as CouchError | undefined,
    during: undefined as (() => void | Promise<void>) | undefined,
    onGet: undefined as (() => void) | undefined,
  };
  const state: Stored = { ...opts.stored };
  const saves: Array<{ value: Stored; loaded: Stored }> = [];
  const sleep = vi.fn(async (ms: number) => { if (ms === RECHECK_DELAY_MS) await served.during?.(); });
  const client = {
    async getDoc(id: string) {
      served.onGet?.();
      if (served.failGet) throw served.failGet;
      if (id === 'vault:header') served.headerReads++;
      return id === 'vault:header' ? served.header : served.checkpoint;
    },
    async docsByIds(ids: string[]) { return ids.map((id) => served.parts.find((d) => d._id === id) ?? null); },
  } as Pick<CouchClient, 'getDoc' | 'docsByIds'>;
  const checker = new TrustChecker({
    client, vid, authorityPublic: authority.publicKey, keysFor,
    store: {
      async load() { return { ...state }; },
      async save(value, loaded) { saves.push({ value, loaded }); state.header = value.header; if (value.checkpoint) state.checkpoint = value.checkpoint; },
    },
    async localRecords() { if (served.localFails > 0) { served.localFails--; return new Map(); } return local; },
    sleep,
    ...(opts.onVerified ? { onVerified: opts.onVerified } : {}),
  });
  return { checker, served, saves, sleep, state };
}

describe('trust recheck: transient mismatches recover without an alarm', () => {
  it('recovers a coverage gap when onVerified is rerun-safe', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    const collected: string[] = [];
    const hooks: TrustHooks = { rerunSafe: true, onVerified: async () => { collected.splice(0, collected.length, 'rec'); } };
    expect((await r.checker.run(hooks)).status).toBe('ok');
    expect(r.checker.alarmed).toBe(false);
    expect(r.sleep).toHaveBeenCalledWith(RECHECK_DELAY_MS);
    expect(collected).toEqual(['rec']);
  });

  it('recovers a coverage gap with no onVerified hook', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    expect((await r.checker.run()).status).toBe('ok');
    expect(r.checker.alarmed).toBe(false);
    expect(r.sleep).toHaveBeenCalledWith(RECHECK_DELAY_MS);
  });

  it('recovers a header signature failure', async () => {
    const r = rig({ header: await header(1, 1, rogue.privateKey), checkpoint: await checkpoint() });
    r.served.during = async () => { r.served.header = await header(); };
    expect((await r.checker.run()).status).toBe('ok');
    expect(r.checker.alarmed).toBe(false);
    expect(r.sleep).toHaveBeenCalledWith(RECHECK_DELAY_MS);
  });

  it('recovers a missing part', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    r.served.parts = [];
    r.served.during = () => { r.served.parts = [part.doc]; };
    expect((await r.checker.run()).status).toBe('ok');
    expect(r.checker.alarmed).toBe(false);
    expect(r.sleep).toHaveBeenCalledWith(RECHECK_DELAY_MS);
  });

  it('a record rollback alarms at once, even when onVerified is rerun-safe', async () => {
    let verifies = 0;
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    const hooks: TrustHooks = {
      rerunSafe: true,
      onVerified: async () => { if (++verifies === 1) r.checker.reportAlarm('record-rollback'); },
    };
    expect(await r.checker.run(hooks)).toMatchObject({ status: 'alarm', reason: 'record-rollback' });
    expect(verifies).toBe(1);
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('recovers a header refresh rollback', async () => {
    const r = rig({ header: await header(2), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.header = await header(1);
    r.served.during = async () => { r.served.header = await header(2); };
    expect((await r.checker.refreshHeader()).status).toBe('ok');
    expect(r.checker.alarmed).toBe(false);
    expect(r.sleep).toHaveBeenCalledWith(RECHECK_DELAY_MS);
  });

  it('keeps the stored mark as the save argument, and saves the newer header', async () => {
    const r = rig({ header: await header(1), checkpoint: await checkpoint(), localFails: 0 });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.header = await header(2);
    r.served.localFails = 1;
    expect((await r.checker.run()).status).toBe('ok');
    const last = r.saves.at(-1)!;
    expect(last.value.header?.gen).toBe(2);
    expect(last.loaded.header?.gen).toBe(1);
  });
});

describe('trust recheck: persistent failures and timing', () => {
  it('blocks writes through the second read, and lifts them after recovery', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    const blocked: boolean[] = [];
    // Reads after the sleep belong to the second attempt.
    r.served.onGet = () => { if (r.sleep.mock.calls.length > 0) blocked.push(throws(() => r.checker.assertMayChange())); };
    expect((await r.checker.run()).status).toBe('ok');
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked.every(Boolean)).toBe(true);
    expect(() => r.checker.assertMayChange()).not.toThrow();
  });

  it('a sleep that rejects ends in the first alarm and lifts the write block', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.sleep.mockRejectedValueOnce(new Error('sleep failed'));
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'coverage' });
    expect(r.checker.alarmReason).toBe('coverage');
    expect(r.served.headerReads).toBe(1);
    // The block was released in the finally: a later passing run can write.
    expect((await r.checker.run()).status).toBe('ok');
    expect(() => r.checker.assertMayChange()).not.toThrow();
  });

  it('alarms after exactly two attempts, with one delay of RECHECK_DELAY_MS', async () => {
    const r = rig({ header: await header(1, 1, rogue.privateKey), checkpoint: await checkpoint() });
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'header-signature' });
    expect(r.served.headerReads).toBe(2);
    expect(r.sleep.mock.calls).toEqual([[RECHECK_DELAY_MS]]);
    expect(r.checker.alarmReason).toBe('header-signature');
  });

  it('keeps the no-writes rule during the wait and clears it after', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    const savesBefore = r.saves.length;
    const seen: Record<string, unknown> = {};
    r.served.during = () => {
      seen.threw = throws(() => r.checker.assertMayChange());
      seen.saves = r.saves.length;
      seen.alarmed = r.checker.alarmed;
    };
    r.served.localFails = 1;
    expect((await r.checker.run()).status).toBe('ok');
    expect(seen).toEqual({ threw: true, saves: savesBefore, alarmed: false });
    expect(() => r.checker.assertMayChange()).not.toThrow();
  });

  it('shows the pre-call latch during the wait, not the unchecked latch', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    const seen: Record<string, unknown> = {};
    r.served.during = () => { seen.alarmed = r.checker.alarmed; seen.reason = r.checker.alarmReason; };
    expect((await r.checker.run()).status).toBe('ok');
    expect(seen).toEqual({ alarmed: true, reason: 'unchecked' });
  });
});

describe('trust recheck: evidence from the first read binds the second', () => {
  it('a header verified in the first read cannot be rolled back by the second', async () => {
    const r = rig({ header: await header(2), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = async () => { r.served.header = await header(1); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'header-rollback' });
    expect(r.sleep.mock.calls).toEqual([[RECHECK_DELAY_MS]]);
  });

  it('a header verified in the first read cannot be forked by the second', async () => {
    const r = rig({ header: await header(2), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = async () => { r.served.header = await header(2, 9); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'header-fork' });
  });

  it('a checkpoint verified in the first read cannot be rolled back by the second', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(2), localFails: 1 });
    r.served.during = async () => { r.served.checkpoint = await checkpoint(1); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'checkpoint-rollback' });
  });

  it('a checkpoint verified in the first read cannot be forked by the second', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(2), localFails: 1 });
    r.served.during = async () => { r.served.checkpoint = await checkpoint(2, 9); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'checkpoint-fork' });
  });

  it('a stored mark that a persisting rollback contradicts still alarms', async () => {
    const r = rig({ header: await header(2), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.header = await header(1);
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'header-rollback' });
    expect(r.sleep.mock.calls).toEqual([[RECHECK_DELAY_MS]]);
  });
});

describe('trust recheck: forks, access and local errors alarm at once', () => {
  it('a stored header with a different digest is a fork, with no delay', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    const before = r.served.headerReads;
    r.served.header = await header(1, 9);
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'header-fork' });
    expect(r.served.headerReads - before).toBe(1);
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a stored checkpoint with a different digest is a fork, with no delay', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.checkpoint = await checkpoint(1, 9);
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'checkpoint-fork' });
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a record fork reported by onVerified alarms at once', async () => {
    let verifies = 0;
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    const hooks: TrustHooks = { rerunSafe: true, onVerified: async () => { verifies++; r.checker.reportAlarm('record-fork'); } };
    expect(await r.checker.run(hooks)).toMatchObject({ status: 'alarm', reason: 'record-fork' });
    expect(verifies).toBe(1);
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a coverage gap after onVerified alarms at once when onVerified is not rerun-safe', async () => {
    let verifies = 0;
    const r = rig({
      header: await header(), checkpoint: await checkpoint(), localFails: 1,
      onVerified: async () => { verifies++; },
    });
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'coverage' });
    expect(verifies).toBe(1);
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a 401 is revoked and a 403 is access, with no delay', async () => {
    const auth = rig({ header: await header(), checkpoint: await checkpoint() });
    auth.served.failGet = new CouchError('auth', 401);
    expect(await auth.checker.run()).toMatchObject({ status: 'alarm', reason: 'revoked' });
    const forbidden = rig({ header: await header(), checkpoint: await checkpoint() });
    forbidden.served.failGet = new CouchError('forbidden', 403);
    expect(await forbidden.checker.run()).toMatchObject({ status: 'alarm', reason: 'access' });
    expect(auth.sleep).not.toHaveBeenCalled();
    expect(forbidden.sleep).not.toHaveBeenCalled();
  });

  it('an unexpected error from onVerified alarms at once', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    const hooks: TrustHooks = { rerunSafe: true, onVerified: async () => { throw new Error('boom'); } };
    expect(await r.checker.run(hooks)).toMatchObject({ status: 'alarm', reason: 'unexpected' });
    expect(r.sleep).not.toHaveBeenCalled();
  });
});

describe('trust recheck: onVerified and reset', () => {
  it('a rerun replaces what onVerified collected, so nothing is duplicated', async () => {
    const events: string[] = [];
    const collected: string[] = [];
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    const hooks: TrustHooks = {
      rerunSafe: true,
      onVerified: async () => { events.push('verify'); collected.splice(0, collected.length, 'rec'); },
    };
    expect((await r.checker.run(hooks)).status).toBe('ok');
    expect(events).toEqual(['verify', 'verify']);
    expect(collected).toEqual(['rec']);
  });

  it('a second read refused with 401 alarms as revoked', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = () => { r.served.failGet = new CouchError('auth', 401); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'revoked' });
  });

  it('a record alarm reported during the wait stays latched when the second read is good', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = () => { r.checker.reportAlarm('record-fork'); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'record-fork' });
    expect(r.checker.alarmReason).toBe('record-fork');
  });

  it('a record alarm reported during the wait stays latched for a header refresh', async () => {
    const r = rig({ header: await header(1, 1, rogue.privateKey), checkpoint: await checkpoint() });
    r.served.during = async () => { r.checker.reportAlarm('record-fork'); r.served.header = await header(); };
    expect(await r.checker.refreshHeader()).toMatchObject({ status: 'alarm', reason: 'record-fork' });
    expect(r.checker.alarmReason).toBe('record-fork');
  });

  it('an alarm reported before the wait is not re-read', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    const hooks: TrustHooks = { rerunSafe: true, onVerified: async () => { r.checker.reportAlarm('unexpected'); } };
    expect(await r.checker.run(hooks)).toMatchObject({ status: 'alarm', reason: 'unexpected' });
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a v1 checkpoint over a stored v2 alarms at once, with no re-read', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.checkpoint = await signLegacy(1);
    r.served.during = async () => { r.served.checkpoint = await checkpoint(); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'checkpoint-rollback' });
    expect(r.sleep).not.toHaveBeenCalled();
    expect(r.served.headerReads).toBe(2);
  });

  it('a higher-generation v1 checkpoint over a stored v2 is never re-read', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    expect((await r.checker.run()).status).toBe('ok');
    r.served.checkpoint = await signLegacy(2);
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'checkpoint-rollback' });
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a latched record alarm keeps its reason when the second read fails differently', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = async () => { r.checker.reportAlarm('record-fork'); r.served.header = await header(1, 1, rogue.privateKey); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'record-fork' });
    expect(r.checker.alarmReason).toBe('record-fork');
  });

  it('a latched record alarm keeps its reason when the second read throws', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = () => { r.checker.reportAlarm('record-fork'); r.served.failGet = new CouchError('network'); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'record-fork' });
    expect(r.checker.alarmReason).toBe('record-fork');
  });

  it('a record-rollback coverage case is not re-read', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint() });
    const hooks: TrustHooks = { rerunSafe: true, onVerified: async () => { r.checker.reportAlarm('record-rollback'); } };
    expect(await r.checker.run(hooks)).toMatchObject({ status: 'alarm', reason: 'record-rollback' });
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('a transient second read returns the first alarm and stays latched', async () => {
    const r = rig({ header: await header(), checkpoint: await checkpoint(), localFails: 1 });
    r.served.during = () => { r.served.failGet = new CouchError('network'); };
    expect(await r.checker.run()).toMatchObject({ status: 'alarm', reason: 'coverage' });
    expect(r.checker.alarmed).toBe(true);
    expect(r.checker.alarmReason).toBe('coverage');
  });
});
