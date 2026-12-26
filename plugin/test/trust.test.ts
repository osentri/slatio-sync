import { describe, expect, it } from 'vitest';
import { b32, b64u, fromB64u, jcs, newVaultId, newVaultKey, deriveKeySet, generateAuthorityKey, signHeader, signCheckpoint } from '../../packages/sync-format/src/index.js';
import { signP1363 } from '../../packages/sync-format/src/keys.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import type { LocalRecord, PartEntry, VerifiedParts } from '../../packages/sync-format/src/checkpoint.js';
import { sealPart } from '../../packages/sync-format/src/checkpoint.js';
import type { CheckpointBody, HeaderBody, SeenSigned } from '../../packages/sync-format/src/signed.js';

import { CouchError, type CouchClient } from '../src/couch.js';
import { TrustChecker, type AlarmReason } from '../src/trust.js';
import { FormatError } from '../../packages/sync-format/src/errors.js';
import type { Logger } from '../src/log.js';

const damageCiphertext = (ct: string) => { const bytes = fromB64u(ct); bytes[Math.floor(bytes.length / 2)]! ^= 1; return b64u(bytes); };

const vidBytes = newVaultId();
const vid = b32(vidBytes);
const authority = await generateAuthorityKey();
const vaultKey = newVaultKey();
const keys = await deriveKeySet(vaultKey, vidBytes, 'v1');
const keysFor = (kid: string): KeySet => {
  if (kid !== 'v1') throw new Error('unknown key');
  return keys;
};
const headerBody: HeaderBody = { vid, gen: 1, at: 1, keys: [{ kid: 'v1', state: 'active' }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } };
const entry: PartEntry = { fid: b32(Uint8Array.from([3, ...Array(15).fill(0)])), g: 2, digest: '11'.repeat(16) };
const local = new Map<string, LocalRecord | null>([[entry.fid, { g: entry.g, digest: entry.digest }]]);

async function signLegacy(gen = 1, headerGen = 1): Promise<Doc> {
  const body = { t: 'cp', v: 1, vid, gen, headerGen, at: 1, count: 0, root: b64u(new Uint8Array(32)) };
  return { _id: 'vault:checkpoint', ...body, sig: b64u(await signP1363(authority.privateKey, new TextEncoder().encode(jcs(body)))) };
}

async function makeV2(options: { entries?: PartEntry[]; count?: number; header?: HeaderBody; checkpointGen?: number; headerGen?: number } = {}) {
  const entries = options.entries ?? [entry];
  const partDocs: Doc[] = [];
  const parts = Array<string>(256).fill('');
  if (entries.length) {
    const bucket = 3;
    const sealed = await sealPart(keys, bucket, entries);
    parts[bucket] = sealed.id;
    partDocs.push(sealed.doc);
  }
  const checkpointBody: CheckpointBody = {
    vid, gen: options.checkpointGen ?? 1, headerGen: options.headerGen ?? 1, at: 1,
    count: options.count ?? entries.length, parts,
  };
  const header = await signHeader(authority.privateKey, options.header ?? headerBody);
  const checkpoint = await signCheckpoint(authority.privateKey, checkpointBody);
  return { header, checkpoint, partDocs, checkpointBody };
}

function setup(docs: { header?: Doc | null; checkpoint?: Doc | null; parts?: Doc[]; partDocs?: Doc[]; localRecords?: ReadonlyMap<string, LocalRecord | null>; localError?: unknown; absent?: Set<string>; failGet?: CouchError; failParts?: CouchError; sleep?: (ms: number) => Promise<void>; getDocHook?: (id: string, call: number) => Promise<Doc | null>; events?: string[]; onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void>; log?: Logger } ) {
  const state: { header?: SeenSigned; checkpoint?: SeenSigned } = {};
  const saved: Array<{ header: SeenSigned; checkpoint?: SeenSigned }> = [];
  const calls: string[][] = [];
  const getDocCalls: string[] = [];
  let getCount = 0;
  const client = {
    async getDoc(id: string) { getDocCalls.push(id); if (docs.failGet) throw docs.failGet; if (docs.getDocHook) return docs.getDocHook(id, ++getCount); return id === 'vault:header' ? docs.header ?? null : docs.checkpoint ?? null; },
    async docsByIds(ids: string[]) {
      if (docs.failParts) throw docs.failParts;
      calls.push([...ids]);
      const byId = new Map((docs.parts ?? docs.partDocs ?? []).map((doc) => [doc._id, doc]));
      return ids.map((id) => docs.absent?.has(id) ? null : byId.get(id) ?? null);
    },
  } as Pick<CouchClient, 'getDoc' | 'docsByIds'>;
  const checker = new TrustChecker({
    client, vid, authorityPublic: authority.publicKey, keysFor,
    store: {
      async load() { return { ...state }; },
      // Same rule as seenStore.save: a field the check loaded and that is gone now was reset, and is not written back.
      async save(value, loaded = {}) { saved.push(value); if (value.header && !(loaded.header && !state.header)) state.header = value.header; if (value.checkpoint && !(loaded.checkpoint && !state.checkpoint)) state.checkpoint = value.checkpoint; },
    },
    async localRecords() { docs.events?.push('coverage'); if (docs.localError) throw docs.localError; return docs.localRecords ?? local; },
    ...(docs.onVerified ? { onVerified: docs.onVerified } : {}),
    sleep: docs.sleep ?? (async () => {}),
    ...(docs.log ? { log: docs.log } : {}),
  });
  return { checker, saved, calls, getDocCalls, state, docs };
}

async function expectAlarm(result: Awaited<ReturnType<TrustChecker['run']>>, reason: AlarmReason) {
  expect(result).toMatchObject({ status: 'alarm', reason });
}

describe('TrustChecker', () => {
  it('starts unchecked and blocks changes until a successful run', async () => {
    const { checker } = setup(await makeV2());
    expect(checker.alarmed).toBe(true);
    expect(checker.alarmReason).toBe('unchecked');
    expect(() => checker.assertMayChange()).toThrowError('integrity alarm');
    expect((await checker.run()).status).toBe('ok');
    expect(checker.alarmed).toBe(false);
  });

  it('latches reported record alarms until a successful run', async () => {
    const { checker } = setup(await makeV2());
    expect((await checker.run()).status).toBe('ok');
    checker.reportAlarm('record-fork');
    expect(checker.alarmed).toBe(true);
    expect(checker.alarmReason).toBe('record-fork');
    expect(() => checker.assertMayChange()).toThrowError('integrity alarm');
    expect((await checker.run()).status).toBe('ok');
    expect(checker.alarmed).toBe(false);
  });

  it('serializes overlapping runs so the later alarm remains latched', async () => {
    const docs = await makeV2();
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let headerCalls = 0;
    const { checker } = setup({
      ...docs,
      getDocHook: async (id) => {
        if (id !== 'vault:header') return docs.checkpoint!;
        if (++headerCalls === 1) { enteredFirst(); await firstGate; return docs.header!; }
        return { ...docs.header!, gen: 2 };
      },
    });
    const older = checker.run();
    await firstEntered;
    const newer = checker.run();
    releaseFirst();
    expect((await older).status).toBe('ok');
    await expectAlarm(await newer, 'header-signature');
    expect(checker.alarmReason).toBe('header-signature');
  });

  it('retries transient errors and returns ok without alarming', async () => {
    const docs = await makeV2();
    let calls = 0;
    const base = setup({ ...docs, getDocHook: async (id) => { if (id === 'vault:header' && ++calls < 3) throw new CouchError('network'); return id === 'vault:header' ? docs.header! : docs.checkpoint!; } });
    expect((await base.checker.run()).status).toBe('ok');
    expect(calls).toBe(3);
    expect(base.checker.alarmed).toBe(false);
  });

  it('leaves the latch unchanged after transient exhaustion', async () => {
    // Exhaust retries through the same public entry point.
    const exhausted = setup({ ...await makeV2(), sleep: async () => {}, failGet: new CouchError('network') });
    expect(await exhausted.checker.run()).toEqual({ status: 'transient' });
    expect(exhausted.checker.alarmReason).toBe('unchecked');
    const transientLatched = setup({ header: null, sleep: async () => {} });
    await transientLatched.checker.run();
    expect(transientLatched.checker.alarmReason).toBe('missing-root');
    // Existing alarm remains through transient exhaustion.
    transientLatched.docs.failGet = new CouchError('network');
    expect(await transientLatched.checker.run()).toEqual({ status: 'transient' });
    expect(transientLatched.checker.alarmReason).toBe('missing-root');
  });

  // M1: a reset that lands while the header check is in flight must not bring back the checkpoint the check loaded before it.
  it('a reset during an in-flight header check does not resurrect the old checkpoint', async () => {
    const docs = await makeV2() as Parameters<typeof setup>[0];
    const { checker, state } = setup(docs);
    expect((await checker.run()).status).toBe('ok');
    expect(state.checkpoint).toBeDefined();
    docs.header = await signHeader(authority.privateKey, { ...headerBody, gen: 2 });
    docs.getDocHook = async (id) => {
      // The header read happens after the store load: the reset lands here.
      if (id === 'vault:header') for (const key of Object.keys(state)) delete (state as Record<string, unknown>)[key];
      return id === 'vault:header' ? docs.header ?? null : docs.checkpoint ?? null;
    };
    expect((await checker.refreshHeader()).status).toBe('ok');
    expect(state.checkpoint).toBeUndefined();
    expect(state.header).toBeUndefined();
  });

  it('refreshes only the header, returns the verified newer header, and saves its seen value', async () => {
    const docs = await makeV2({ header: { ...headerBody, gen: 2 } });
    const { checker, saved, getDocCalls, calls } = setup(docs);
    const result = await checker.refreshHeader();
    expect(result.status).toBe('ok');
    if (result.status === 'ok') expect(result.header.gen).toBe(2);
    expect(getDocCalls).toEqual(['vault:header']);
    expect(calls).toEqual([]);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.header.gen).toBe(2);
    expect(saved[0]?.checkpoint).toBeUndefined();
  });

  it('latches a header rollback during refresh and only a full successful run clears it', async () => {
    const docs = await makeV2();
    const { checker, state } = setup(docs);
    expect((await checker.run()).status).toBe('ok');
    const newerHeader = await signHeader(authority.privateKey, { ...headerBody, gen: 2 });
    docs.header = newerHeader;
    expect((await checker.refreshHeader()).status).toBe('ok');
    docs.header = await signHeader(authority.privateKey, headerBody);
    expect(await checker.refreshHeader()).toMatchObject({ status: 'alarm', reason: 'header-rollback' });
    expect(checker.alarmReason).toBe('header-rollback');
    docs.header = newerHeader;
    expect((await checker.run()).status).toBe('ok');
    expect(checker.alarmed).toBe(false);
  });

  it('leaves an existing alarm latched when header refresh is transient', async () => {
    const { checker, docs } = setup({ ...await makeV2(), sleep: async () => {} });
    checker.reportAlarm('record-fork');
    docs.failGet = new CouchError('network');
    expect(await checker.refreshHeader()).toEqual({ status: 'transient' });
    expect(checker.alarmReason).toBe('record-fork');
  });

  it('latches a 403 as access', async () => {
    const { checker } = setup({ failGet: new CouchError('forbidden', 403) });
    expect(await checker.run()).toMatchObject({ status: 'alarm', reason: 'access' });
    expect(checker.alarmReason).toBe('access');
  });

  it('latches a 401 as revoked after one request, without a retry', async () => {
    const { checker, getDocCalls } = setup({ failGet: new CouchError('auth', 401) });
    expect(await checker.run()).toMatchObject({ status: 'alarm', reason: 'revoked' });
    expect(checker.alarmReason).toBe('revoked');
    expect(checker.alarmed).toBe(true);
    expect(getDocCalls).toHaveLength(1);
  });

  it('latches a 401 header refresh as revoked', async () => {
    const { checker } = setup({ failGet: new CouchError('auth', 401) });
    expect(await checker.refreshHeader()).toMatchObject({ status: 'alarm', reason: 'revoked' });
    expect(checker.alarmReason).toBe('revoked');
  });

  it('latches unexpected non-transient part fetch failures', async () => {
    const { checker } = setup({ ...await makeV2(), failParts: new CouchError('not-found') });
    expect(await checker.run()).toMatchObject({ status: 'alarm', reason: 'unexpected' });
  });

  it.each(['getDoc', 'docsByIds'] as const)('returns transient for network errors from %s through run()', async (source) => {
    const docs = await makeV2();
    const setupDocs = source === 'getDoc'
      ? { ...docs, failGet: new CouchError('network'), sleep: async () => {} }
      : { ...docs, failParts: new CouchError('network'), sleep: async () => {} };
    const { checker } = setup(setupDocs);
    expect(await checker.run()).toEqual({ status: 'transient' });
    expect(checker.alarmReason).toBe('unchecked');
  });

  it('treats a transient localRecords CouchError as transient', async () => {
    const { checker } = setup({ ...await makeV2(), localError: new CouchError('network'), sleep: async () => {} });
    expect(await checker.run()).toEqual({ status: 'transient' });
  });

  it('maps other localRecords errors to unexpected', async () => {
    const { checker } = setup({ ...await makeV2(), localError: new Error('local read failed') });
    await expectAlarm(await checker.run(), 'unexpected');
  });

  it('blocks changes while alarmed and clears after a passing check', async () => {
    const { checker, docs: backing } = setup({});
    await checker.run();
    expect(checker.alarmReason).toBe('missing-root');
    expect(() => checker.assertMayChange()).toThrowError('integrity alarm');
    const docs = await makeV2();
    Object.assign(backing, docs);
    expect((await checker.run()).status).toBe('ok');
    expect(checker.alarmed).toBe(false);
    expect(checker.alarmReason).toBeNull();
    expect(() => checker.assertMayChange()).not.toThrow();
  });

  it('accepts a valid v2 header, checkpoint, part, and coverage; saves once', async () => {
    const docs = await makeV2();
    const { checker, saved } = setup(docs);
    const result = await checker.run();
    expect(result.status).toBe('ok');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.checkpoint?.v).toBe(2);
  });

  it('calls onVerified after parts verify and before coverage', async () => {
    const docs = await makeV2();
    const events: string[] = [];
    const { checker } = setup({ ...docs, events, onVerified: async (verified) => {
      expect(verified.listed.has(entry.fid)).toBe(true);
      events.push('verified');
    } });
    expect((await checker.run()).status).toBe('ok');
    expect(events).toEqual(['verified', 'coverage']);
  });

  it('lets a per-run onVerified hook replace the constructor hook before coverage', async () => {
    const docs = await makeV2();
    const events: string[] = [];
    const { checker } = setup({ ...docs, events, onVerified: async () => { events.push('constructor-hook'); } });
    expect((await checker.run({ onVerified: async () => { events.push('run-hook'); } })).status).toBe('ok');
    expect(events).toEqual(['run-hook', 'coverage']);
  });

  it('does not call onVerified for legacy checkpoints or failed parts', async () => {
    let calls = 0;
    const legacy = setup({ header: await signHeader(authority.privateKey, headerBody), checkpoint: await signLegacy(), onVerified: async () => { calls++; } });
    expect((await legacy.checker.run()).status).toBe('ok');
    const failed = setup({ ...await makeV2(), failParts: new CouchError('not-found'), onVerified: async () => { calls++; } });
    await expectAlarm(await failed.checker.run(), 'unexpected');
    expect(calls).toBe(0);
  });

  it('maps onVerified exceptions to unexpected without saving trust state', async () => {
    const { checker, saved } = setup({ ...await makeV2() });
    await expectAlarm(await checker.run({ onVerified: async () => { throw new Error('handler failed'); } }), 'unexpected');
    expect(saved).toEqual([]);
  });

  it('reads checkpoint before header and accepts a header published during the read', async () => {
    const docs = await makeV2({ header: { ...headerBody, gen: 2 }, headerGen: 2 });
    const calls: string[] = [];
    const { checker } = setup({
      ...docs,
      getDocHook: async (id) => {
        calls.push(id);
        if (id === 'vault:checkpoint') return docs.checkpoint!;
        return calls.includes('vault:checkpoint') ? docs.header! : await signHeader(authority.privateKey, headerBody);
      },
    });
    expect((await checker.run()).status).toBe('ok');
    expect(calls).toEqual(['vault:checkpoint', 'vault:header']);
  });

  it('verifies the header before the checkpoint', async () => {
    const docs = await makeV2();
    const badCheckpoint = { ...docs.checkpoint, gen: 2 };
    const badHeader = { ...docs.header, gen: 2 };
    const calls: string[] = [];
    const { checker } = setup({
      header: badHeader,
      checkpoint: badCheckpoint,
      getDocHook: async (id) => { calls.push(id); return id === 'vault:checkpoint' ? badCheckpoint : badHeader; },
    });
    await expectAlarm(await checker.run(), 'header-signature');
    // Two reads: the first alarm is re-read once (see trust-recheck.test.ts).
    expect(calls).toEqual(['vault:checkpoint', 'vault:header', 'vault:checkpoint', 'vault:header']);
  });

  it('trusts the first valid checkpoint when the store is empty', async () => {
    const docs = await makeV2();
    const { checker, state } = setup(docs);
    expect((await checker.run()).status).toBe('ok');
    expect(state.checkpoint?.gen).toBe(1);
  });

  it('alarms when the header is absent', async () => {
    const { checker } = setup({ checkpoint: (await makeV2()).checkpoint });
    await expectAlarm(await checker.run(), 'missing-root');
  });

  it('rejects a bad header signature', async () => {
    const docs = await makeV2();
    const { checker, saved } = setup({ ...docs, header: { ...docs.header, gen: 2 } });
    await expectAlarm(await checker.run(), 'header-signature');
    expect(saved).toHaveLength(0);
  });

  it('rejects header rollback and fork', async () => {
    const docs = await makeV2();
    const rollback = setup(docs);
    rollback.state.header = { gen: 2, digest: 'floor' };
    await expectAlarm(await rollback.checker.run(), 'header-rollback');
    const fork = setup(docs);
    fork.state.header = { gen: 1, digest: 'different' };
    await expectAlarm(await fork.checker.run(), 'header-fork');
  });

  it('rejects a missing checkpoint', async () => {
    const docs = await makeV2();
    const { checker } = setup({ header: docs.header });
    await expectAlarm(await checker.run(), 'missing-root');
  });

  it('rejects a bad checkpoint signature', async () => {
    const docs = await makeV2();
    const { checker, saved } = setup({ ...docs, checkpoint: { ...docs.checkpoint, gen: 2 } });
    await expectAlarm(await checker.run(), 'checkpoint-signature');
    expect(saved).toHaveLength(0);
  });

  it('rejects a checkpoint newer than its verified header without saving', async () => {
    const docs = await makeV2({ headerGen: 2 });
    const { checker, saved } = setup(docs);
    await expectAlarm(await checker.run(), 'header-rollback');
    expect(saved).toHaveLength(0);
  });

  it('checks headerGen on legacy checkpoints too', async () => {
    const docs = await makeV2();
    const { checker, saved } = setup({ header: docs.header, checkpoint: await signLegacy(1, 2) });
    await expectAlarm(await checker.run(), 'header-rollback');
    expect(saved).toHaveLength(0);
  });

  it('rejects checkpoint rollback and fork', async () => {
    const docs = await makeV2();
    const rollback = setup(docs);
    rollback.state.checkpoint = { gen: 2, digest: 'floor', v: 2 };
    await expectAlarm(await rollback.checker.run(), 'checkpoint-rollback');
    const fork = setup(docs);
    fork.state.checkpoint = { gen: 1, digest: 'different', v: 2 };
    await expectAlarm(await fork.checker.run(), 'checkpoint-fork');
  });

  it('rejects v1 after an accepted v2 checkpoint', async () => {
    const docs = await makeV2();
    const { checker, state } = setup({ ...docs, checkpoint: await signLegacy(2) });
    state.checkpoint = { gen: 1, digest: 'v2', v: 2 };
    await expectAlarm(await checker.run(), 'checkpoint-rollback');
  });

  it('accepts first-read legacy v1 and stops after checkpoint verification', async () => {
    const docs = await makeV2();
    const { checker, saved, calls } = setup({ header: docs.header, checkpoint: await signLegacy() });
    const result = await checker.run();
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && result.verified).toEqual({ legacy: true });
    expect(calls).toHaveLength(0);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.checkpoint?.v).toBe(1);
  });

  it('rejects a part whose ciphertext was tampered with', async () => {
    const docs = await makeV2();
    const badPart = { ...docs.partDocs[0]!, ct: damageCiphertext(String(docs.partDocs[0]!.ct)) };
    const { checker, saved } = setup({ ...docs, parts: [badPart] });
    await expectAlarm(await checker.run(), 'part-invalid');
    expect(saved).toHaveLength(0);
  });

  it('re-fetches missing parts once, then alarms if still absent', async () => {
    const docs = await makeV2();
    const missingId = `cpp:${String(docs.partDocs[0]!._id).slice(4)}`;
    const { checker, calls } = setup({ ...docs, parts: [], absent: new Set([missingId]) });
    await expectAlarm(await checker.run(), 'part-missing');
    // Two reads, each fetching the part once and then re-fetching it once (part-missing is re-read).
    expect(calls).toEqual([[missingId], [missingId], [missingId], [missingId]]);
  });

  it('reports count mismatch', async () => {
    const docs = await makeV2({ count: 2 });
    const { checker, saved } = setup(docs);
    await expectAlarm(await checker.run(), 'count');
    expect(saved).toHaveLength(0);
  });

  it.each([
    ['lower generation', new Map([[entry.fid, { g: entry.g - 1, digest: entry.digest }]])],
    ['same generation with different digest', new Map([[entry.fid, { g: entry.g, digest: '22'.repeat(16) }]])],
    ['missing local record', new Map<string, LocalRecord | null>()],
    ['damaged local record', new Map([[entry.fid, null]])],
  ])('rejects coverage failure: %s', async (_label, localRecords) => {
    const docs = await makeV2();
    const { checker, saved } = setup({ ...docs, localRecords });
    await expectAlarm(await checker.run(), 'coverage');
    expect(saved).toHaveLength(0);
  });

  it('rejects a part encrypted under a retired key', async () => {
    const docs = await makeV2({ header: { ...headerBody, keys: [{ kid: 'v1', state: 'retired' }, { kid: 'v2', state: 'active' }] } });
    const { checker } = setup(docs);
    await expectAlarm(await checker.run(), 'part-invalid');
  });

  it('does not save when coverage fails and saves exactly once on success', async () => {
    const bad = await makeV2();
    const failed = setup({ ...bad, localRecords: new Map() });
    await failed.checker.run();
    expect(failed.saved).toHaveLength(0);
    const good = setup(bad);
    await good.checker.run();
    expect(good.saved).toHaveLength(1);
  });

  it('fetches new part ids and prunes replaced ids from cache after success', async () => {
    const first = await makeV2();
    const secondEntry: PartEntry = { fid: b32(Uint8Array.from([3, 1, ...Array(14).fill(0)])), g: 1, digest: '44'.repeat(16) };
    const extra = await sealPart(keys, 3, [secondEntry]);
    const cpBody: CheckpointBody = { ...first.checkpointBody, gen: 2, count: 1, parts: [...first.checkpointBody.parts] };
    cpBody.parts[3] = extra.id;
    const checkpoint = await signCheckpoint(authority.privateKey, cpBody);
    const mutable = { ...first, checkpoint: first.checkpoint, partDocs: [...first.partDocs], localRecords: new Map([[entry.fid, local.get(entry.fid)!]]) };
    const { checker, calls } = setup(mutable);
    expect((await checker.run()).status).toBe('ok');
    mutable.checkpoint = checkpoint;
    mutable.partDocs = [extra.doc];
    mutable.localRecords = new Map([[secondEntry.fid, { g: 1, digest: secondEntry.digest }]]);
    expect((await checker.run()).status).toBe('ok');
    expect(calls.at(-1)).toEqual([`cpp:${extra.id}`]);
    const restored = await signCheckpoint(authority.privateKey, { ...first.checkpointBody, gen: 3 });
    mutable.checkpoint = restored;
    mutable.partDocs = [...first.partDocs];
    mutable.localRecords = new Map([[entry.fid, local.get(entry.fid)!]]);
    expect((await checker.run()).status).toBe('ok');
    expect(calls.at(-1)).toEqual([`cpp:${String(first.partDocs[0]!._id).slice(4)}`]);
  });
});

describe('alarm detail', () => {
  const warnings: Array<[string, Record<string, unknown>]> = [];
  const log = { warn: (ev: string, fields: Record<string, unknown>) => { warnings.push([ev, fields]); }, span: () => undefined } as unknown as Logger;

  it('names the thrown error and its first frames, without paths', async () => {
    const { checker } = setup({ ...await makeV2(), log, onVerified: async () => { throw new TypeError('boom at x'); } });
    const result = await checker.run();
    expect(result).toMatchObject({ status: 'alarm', reason: 'unexpected' });
    const detail = (result as { detail?: string }).detail ?? '';
    expect(detail.startsWith('TypeError: boom at x | ')).toBe(true);
    expect(detail).toMatch(/ \| \S+@\S+\.(ts|js):\d+:\d+/);
    expect(detail).not.toMatch(/[\\/]/);
    expect(detail.split(' | ').length).toBeLessThanOrEqual(4);
    expect(checker.alarmDetail).toBe(detail);
    expect(warnings).toContainEqual(['trust.alarm', expect.objectContaining({ reason: 'unexpected', detail })]);
  });

  it('includes the code and message of a FormatError', async () => {
    const { checker } = setup({ ...await makeV2(), onVerified: async () => { throw new FormatError('integrity', 'entry count differs'); } });
    const result = await checker.run();
    expect(result).toMatchObject({ status: 'alarm', reason: 'unexpected' });
    expect((result as { detail?: string }).detail).toMatch(/FormatError\(integrity\): .*entry count differs/);
  });

  it('keeps tokens and long hex runs out of the detail', async () => {
    const hex = 'ab'.repeat(24);
    const { checker } = setup({ ...await makeV2(), onVerified: async () => { throw new TypeError(`token=s3cret ${hex}`); } });
    const detail = (await checker.run() as { detail?: string }).detail ?? '';
    expect(detail).toContain('TypeError');
    expect(detail).not.toContain('s3cret');
    expect(detail).not.toContain(hex);
  });
});
