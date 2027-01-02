import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b32, exportPublicRaw, generateAuthorityKey, newVaultId, newVaultKey } from '../../packages/sync-format/src/index.js';
import { openStatus, parseNotices, sealNotices, sealStatus, signMarker, type MarkerBody, type Notice } from '../../packages/sync-format/src/status.js';
import { FakeCouch } from '../test-support/fake-couch.js';
import { CouchClient } from '../src/couch.js';
import { memoryFileStore } from '../src/file-store.js';
import { CODE_WORDING, messageRow, type MessageRow } from '../src/notices.js';
import { CHANNEL_FILE, clearStatusChannel, createStatusChannel, statusFor, type ChannelInput } from '../src/status-channel.js';
import { emptyStatus } from '../src/status.js';

const DB = 'vault';
const DEV = b32(Uint8Array.from([9, ...Array(15).fill(1)]));
const VID = newVaultId();
const KEY = newVaultKey();
const KID = 'v1';
const NOTICE_ID = b32(Uint8Array.from({ length: 16 }, (_, i) => i + 1));
const NOW = Date.UTC(2026, 10, 26, 12);
const MIN = 60_000;
const update = (version = '0.6.0', expiresAt = '2027-06-01T00:00:00.000Z') => ({
  id: NOTICE_ID, type: 'update_available', params: { version }, createdAt: '2026-11-25T00:00:00.000Z', expiresAt,
});
const snap = (patch: Partial<ChannelInput> = {}): ChannelInput => ({ ...emptyStatus(), state: 'synced', paired: true, ready: true, skippedLarge: 0, ...patch });

type Opts = {
  marker?: 'valid' | 'none' | 'forged';
  minWriteSeconds?: number;
  open?: Parameters<typeof createStatusChannel>[0]['openNotices'];
  codeWording?: typeof CODE_WORDING;
};

async function fixture(opts: Opts = {}) {
  const auth = await generateAuthorityKey();
  const rogue = await generateAuthorityKey();
  const couch = new FakeCouch(DB);
  const client = new CouchClient({ transport: couch, baseUrl: 'https://couch.test', db: DB, username: 'device', password: 'pw' });
  const body: MarkerBody = { managed: true, minWriteSeconds: opts.minWriteSeconds ?? 300, latestPlugin: '0.5.0', minPlugin: '0.4.0', issuedAt: '2026-11-26T00:00:00.000Z' };
  if (opts.marker !== 'none') couch.replayOld('sm:slatio', await signMarker(opts.marker === 'forged' ? rogue.privateKey : auth.privateKey, body));
  // An injected opener is only reached when a notice document exists; its bytes are never read.
  if (opts.open) couch.replayOld(`sn:${DEV}`, { _id: `sn:${DEV}`, t: 'sn', v: 1, kid: KID, n: 'x', ct: 'x', sig: 'x' });
  const files = memoryFileStore();
  const world = {
    couch, client, files, auth, rogue, raw: new Uint8Array(await exportPublicRaw(auth.publicKey)), now: NOW, input: snap(),
    messages: [] as MessageRow[][], shown: [] as MessageRow[], opts,
    channel: undefined as unknown as ReturnType<typeof createStatusChannel>,
  };
  world.channel = channelOn(world);
  return world;
}

type World = Awaited<ReturnType<typeof fixture>>;

/** A channel over the same device store and couch: a second call models an app restart. */
function channelOn(world: World, patch: Partial<Parameters<typeof createStatusChannel>[0]> = {}) {
  return createStatusChannel({
    couch: world.client, deviceId: DEV, vid: VID, authorityPublic: world.raw, vaultKey: () => KEY, activeKid: () => KID,
    plugin: '0.5.0', platform: 'desktop', read: () => world.input, files: world.files, now: () => world.now,
    onMessages: rows => world.messages.push(rows), onShow: row => world.shown.push(row),
    ...(world.opts.open ? { openNotices: world.opts.open } : {}), codeWording: world.opts.codeWording ?? CODE_WORDING, ...patch,
  });
}

/** Moves the clock and lets the channel's timers run. */
async function tick(world: World, ms: number): Promise<void> {
  world.now += ms;
  await vi.advanceTimersByTimeAsync(ms);
  // The channel chains several awaits after a timer: let them all run before the test looks.
  const immediate = (globalThis as unknown as { setImmediate(fn: () => void): void }).setImmediate;
  for (let i = 0; i < 20; i++) await new Promise<void>(resolve => immediate(resolve));
}

/** Yields to the event loop until the condition holds: sealing runs async crypto, so a fixed yield count can end too early under load. */
async function until(cond: () => boolean): Promise<void> {
  const immediate = (globalThis as unknown as { setImmediate(fn: () => void): void }).setImmediate;
  for (let i = 0; i < 100_000 && !cond(); i++) await new Promise<void>(resolve => immediate(resolve));
}

const statusDoc = (world: World) => world.couch.snapshot()[`st:${DEV}`];
const seqOf = async (world: World) => (await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq;
const statusPuts = (world: World) => world.couch.calls.filter(c => c.method === 'PUT' && c.path.startsWith(`/${DB}/st%3A`)).length;

describe('status channel: marker and signatures', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes nothing and shows nothing without a marker (manual vault)', async () => {
    const world = await fixture({ marker: 'none', open: undefined });
    world.couch.replayOld(`sn:${DEV}`, await sealNotices(world.auth.privateKey, KEY, VID, KID, `sn:${DEV}`, { v: 1, messages: [update()] }));
    world.channel!.observe();
    await tick(world, 5_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(0);
    expect(world.messages).toEqual([]);
  });

  it('writes nothing when the marker signature does not verify', async () => {
    const world = await fixture({ marker: 'forged' });
    world.channel!.observe();
    await tick(world, 5_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(0);
    expect(statusDoc(world)).toBeUndefined();
  });

  it('ignores a notice whose signature does not verify', async () => {
    const world = await fixture();
    world.couch.replayOld(`sn:${DEV}`, await sealNotices(world.rogue.privateKey, KEY, VID, KID, `sn:${DEV}`, { v: 1, messages: [update()] }));
    await world.channel!.cycle();
    expect(world.messages.at(-1)).toEqual([]);
  });

  it('ignores an expired notice', async () => {
    const world = await fixture();
    world.couch.replayOld(`sn:${DEV}`, await sealNotices(world.auth.privateKey, KEY, VID, KID, `sn:${DEV}`, { v: 1, messages: [update('0.6.0', '2026-11-01T00:00:00.000Z')] }));
    await world.channel!.cycle();
    expect(world.messages.at(-1)).toEqual([]);
  });

  it('drops a notice of an unknown type without an error', () => {
    const list = parseNotices({ v: 1, messages: [{ id: NOTICE_ID, type: 'mystery', params: {}, createdAt: '2026-11-25T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' }] });
    expect(list).toEqual([]);
  });
});

describe('status channel: cadence', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes a state change once, after the 5 s debounce', async () => {
    const world = await fixture();
    world.channel!.observe();
    await tick(world, 4_900);
    expect(statusPuts(world)).toBe(0);
    await tick(world, 100);
    await until(() => statusPuts(world) === 1);
    expect(statusPuts(world)).toBe(1);
    expect(statusDoc(world)?.t).toBe('st');
  });

  it('an idle device writes once and then nothing', async () => {
    const world = await fixture();
    world.channel!.observe();
    await tick(world, 5_000);
    for (let i = 0; i < 120; i++) { await tick(world, 30_000); await world.channel!.cycle(); }
    expect(statusPuts(world)).toBe(1);
  });

  it('a cycle write waits for minWriteSeconds, and never less than 300 s', async () => {
    const world = await fixture({ minWriteSeconds: 60 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 1);
    expect(statusPuts(world)).toBe(1);
    world.input = snap({ state: 'waiting', transient: true });
    await tick(world, 10_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1 + 0);
    await tick(world, 200_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 100_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);
  });

  it('a state change is not held back by the cycle gap', async () => {
    const world = await fixture();
    world.channel!.observe();
    await tick(world, 5_000);
    world.input = snap({ state: 'attention', brake: { source: 'scan', deleted: 2, edited: 0, added: 0, paths: { deleted: [], edited: [], added: [] } } });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect(statusPuts(world)).toBe(2);
  });

  it('caps cycle writes at 300 a day, and state changes still write', async () => {
    const world = await fixture();
    for (let i = 0; i < 300; i++) {
      world.input = snap({ state: i % 2 ? 'synced' : 'attention', ...(i % 2 ? {} : { brake: { source: 'scan', deleted: 1, edited: 0, added: 0, paths: { deleted: ['x'], edited: [], added: [] } } }) });
      world.channel!.observe();
      await tick(world, 5_000);
      await until(() => statusPuts(world) === i + 1);
    }
    const before = statusPuts(world);
    expect(before).toBeGreaterThanOrEqual(300);
    world.input = snap({ state: 'waiting', pendingCount: 9 });
    await tick(world, 400_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(before);
    world.input = snap({ state: 'stopped', stoppedReason: 'x', restoreReason: 'a file could not be moved to .trash' });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) > before);
    expect(statusPuts(world)).toBe(before + 1);
  }, 30_000); // 300 signed writes: 169 ms alone, 1.3-3.4 s with 36 runs in parallel (CPU time, not a hang)
});

describe('status channel: failures never change sync', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('a 409 re-reads the document and writes once more', async () => {
    const world = await fixture();
    // Another writer creates the document between our read and our PUT: the PUT gets a 409.
    let raced = false;
    world.couch.faults.failNext(1, '500', req => {
      if (req.method === 'PUT' && req.url.includes('/st%3A') && !raced) { raced = true; world.couch.replayOld(`st:${DEV}`, { _id: `st:${DEV}`, t: 'st', v: 1, kid: KID, n: 'x', ct: 'x' }); }
      return false;
    });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect(statusPuts(world)).toBe(2);
    const status = await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY);
    expect(status.seq).toBe(1);
  });

  it('a 500 is dropped and the next cycle sends fresh state', async () => {
    const world = await fixture();
    world.couch.faults.failNext(1, '500', req => req.method === 'PUT' && req.url.includes('/st%3A'));
    world.channel!.observe();
    await tick(world, 5_000);
    expect(statusDoc(world)).toBeUndefined();
    await tick(world, 300_000);
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    await world.channel!.cycle();
    expect(statusDoc(world)).toBeDefined();
  });

  it('a hung write gives up after 5 s', async () => {
    const world = await fixture();
    world.couch.faults.failNext(1, 'timeout', req => req.method === 'PUT' && req.url.includes('/st%3A'));
    world.channel!.observe();
    await tick(world, 10_000);
    await until(() => statusPuts(world) === 1);
    expect(statusPuts(world)).toBe(1);
    expect(statusDoc(world)).toBeUndefined();
    world.couch.releaseHung();
  });

  it('after five failures there is one attempt an hour', async () => {
    const world = await fixture();
    world.couch.faults.failNext(5, '500', req => req.method === 'PUT' && req.url.includes('/st%3A'));
    for (let i = 0; i < 5; i++) {
      world.input = snap({ state: i % 2 ? 'synced' : 'attention' });
      world.channel!.observe();
      await tick(world, 5_000);
    }
    await until(() => statusPuts(world) === 5);
    expect(statusPuts(world)).toBe(5);
    world.input = snap({ state: 'waiting' });
    world.channel!.observe();
    await tick(world, 5_000);
    expect(statusPuts(world)).toBe(5);
    await tick(world, 3_600_000);
    world.input = snap({ state: 'stopped', stoppedReason: 'x' });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 6);
    expect(statusPuts(world)).toBe(6);
    expect(statusDoc(world)).toBeDefined();
  });
});

describe('status channel: the device document', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('holds only the fixed fields, with no paths, and seq rises by one per write', async () => {
    const world = await fixture();
    world.input = snap({ state: 'attention', brake: { source: 'pull', deleted: 1, edited: 1, paths: { deleted: ['private/a.md'], edited: ['b.md'], added: [] }, keys: ['k'] } });
    world.channel!.observe();
    await tick(world, 5_000);
    world.input = snap({ state: 'synced' });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    const status = await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY);
    expect(Object.keys(status).sort()).toEqual(['ack', 'at', 'brakeFiles', 'checkpointGen', 'client', 'conflicts', 'dev', 'lastPullAt', 'lastPushAt', 'log', 'pending', 'platform', 'plugin', 'reason', 'seq', 'skippedLarge', 'state', 'v']);
    expect(status.seq).toBe(2);
    expect(status.dev).toBe(DEV);
    expect(status.client).toBe('obsidian-plugin');
    expect(JSON.stringify(status)).not.toMatch(/\.md|private|\//);
    expect(status.log.map(entry => entry.state)).toEqual(['attn', 'ok']);
  });

  it('keeps the newest 20 state changes in the log ring', async () => {
    const world = await fixture();
    for (let i = 0; i < 25; i++) {
      world.input = snap({ state: i % 2 ? 'synced' : 'waiting' });
      world.channel!.observe();
      await tick(world, 5_000);
    }
    await until(() => statusPuts(world) === 25);
    const status = await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY);
    expect(status.log).toHaveLength(20);
  });
});

describe('status channel: notices', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows an update with plugin wording, then acknowledges it', async () => {
    const world = await fixture();
    world.couch.replayOld(`sn:${DEV}`, await sealNotices(world.auth.privateKey, KEY, VID, KID, `sn:${DEV}`, { v: 1, messages: [update()] }));
    await world.channel!.cycle();
    expect(world.messages.at(-1)).toEqual([{ id: NOTICE_ID, type: 'update_available', title: 'Slatio Sync 0.6.0 is available', sub: 'Update the plugin the way you installed it.', needsYou: false }]);
    const before = statusPuts(world);
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) > before);
    const status = await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY);
    expect(status.ack).toEqual([NOTICE_ID]);
  });

  it('a dismissed message stays dismissed after a restart', async () => {
    const world = await fixture();
    world.couch.replayOld(`sn:${DEV}`, await sealNotices(world.auth.privateKey, KEY, VID, KID, `sn:${DEV}`, { v: 1, messages: [update()] }));
    await world.channel!.cycle();
    await world.channel!.dismiss(NOTICE_ID);
    expect(world.messages.at(-1)).toEqual([]);
    world.now += 15 * MIN;
    const restarted = channelOn(world);
    await restarted.cycle();
    expect(world.messages.at(-1)).toEqual([]);
    expect(world.shown).toHaveLength(0);
  });

  it('shows an action_needed row only for a code in the wording table', async () => {
    const notice: Notice = { id: NOTICE_ID, type: 'action_needed', params: { code: 'renew' }, createdAt: '2026-11-25T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' };
    const open = async () => [notice];
    const without = await fixture({ open });
    await without.channel!.cycle();
    expect(without.messages.at(-1)).toEqual([]);
    const withCode = await fixture({ open, codeWording: { action_needed: { renew: { title: 'Renew your plan', sub: 'Open Slatio to renew.' } }, security: {} } });
    await withCode.channel!.cycle();
    expect(withCode.messages.at(-1)).toEqual([{ id: NOTICE_ID, type: 'action_needed', title: 'Renew your plan', sub: 'Open Slatio to renew.', needsYou: true }]);
  });

  it('a security notice toasts once across reads', async () => {
    const notice: Notice = { id: NOTICE_ID, type: 'security', params: { code: 'rotate' }, createdAt: '2026-11-25T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' };
    const world = await fixture({ open: async () => [notice], codeWording: { action_needed: {}, security: { rotate: { title: 'Rotate your device key', sub: 'Pair this device again.' } } } });
    await world.channel!.cycle();
    await tick(world, 16 * MIN);
    await world.channel!.cycle();
    expect(world.shown).toHaveLength(1);
    expect(world.messages.at(-1)?.[0]?.title).toBe('Rotate your device key');
  });

  it('a bad notice document does not stop the status write', async () => {
    const world = await fixture();
    world.couch.replayOld(`sn:all`, { _id: 'sn:all', t: 'sn', v: 1, kid: KID, n: 'AAAA', ct: 'AAAA', sig: 'AAAA' });
    world.input = snap({ state: 'waiting', pendingCount: 2 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 1);
    expect(statusPuts(world)).toBe(1);
  });
});

describe("status channel: seq from the device's own status document", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  const sealed = async (seq: number, key = KEY) => sealStatus(key, VID, KID, {
    v: 1, dev: DEV, client: 'obsidian-plugin', seq, plugin: '0.5.0', platform: 'desktop', at: '2026-11-26T11:00:00.000Z', state: 'ok', reason: null,
    lastPullAt: null, lastPushAt: null, checkpointGen: 0, pending: 0, conflicts: 0, brakeFiles: 0, skippedLarge: 0, ack: [], log: [],
  });
  // A conflict costs two PUTs (the rejected one, then the retry above the stored seq): wait for the last one, not the first.
  const writeOnce = async (world: World, puts = 1) => { world.channel!.observe(); await tick(world, 5_000); await until(() => statusPuts(world) === puts); };

  it('after a reinstall, continues from the seq in its own status document', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(412));
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(413);
  });

  it('a counter behind its stored document writes above the stored seq', async () => {
    const world = await fixture();
    await world.files.write(CHANNEL_FILE, '{"seq":2}');
    world.channel = channelOn(world);
    world.couch.replayOld(`st:${DEV}`, await sealed(412));
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(413);
  });

  it('a planted seq near the 32-bit limit is ignored: a fresh install writes 1, never a value near the limit', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(2147483646));
    await writeOnce(world);
    expect(await seqOf(world)).toBe(1);
  });

  it('a stored seq at the adoption ceiling is not adopted', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(1_000_000_000));
    await writeOnce(world);
    expect(await seqOf(world)).toBe(1);
  });

  it('a stored seq exactly 10000 above local is adopted, and later writes keep rising', async () => {
    const world = await fixture();
    await world.files.write(CHANNEL_FILE, '{"seq":2}');
    world.channel = channelOn(world);
    world.couch.replayOld(`st:${DEV}`, await sealed(10002));
    await writeOnce(world);
    expect(await seqOf(world)).toBe(10003);
    world.input = snap({ state: 'attention' });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect(await seqOf(world)).toBe(10004);
  });

  it('a conflict with an ignored higher stored seq writes local plus one (recovery)', async () => {
    const world = await fixture();
    await world.files.write(CHANNEL_FILE, '{"seq":2}');
    world.channel = channelOn(world);
    const raced = await sealed(20000);
    let done = false;
    world.couch.faults.failNext(1, '500', req => {
      if (req.method === 'PUT' && req.url.includes('/st%3A') && !done) { done = true; world.couch.replayOld(`st:${DEV}`, { ...raced }); }
      return false;
    });
    await writeOnce(world, 2);
    expect(await seqOf(world)).toBe(3);
  });

  it('a stored seq far above a local seq is ignored; local stays authoritative', async () => {
    const world = await fixture();
    await world.files.write(CHANNEL_FILE, '{"seq":2}');
    world.channel = channelOn(world);
    world.couch.replayOld(`st:${DEV}`, await sealed(20000));
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(3);
  });

  it('a fresh install adopts a large valid stored seq', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(5000));
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(5001);
  });

  it('a conflict continues above a higher stored seq, re-read and re-sealed', async () => {
    const world = await fixture();
    const raced = await sealed(500);
    let done = false;
    // Another writer stores seq 500 between our read and our PUT.
    world.couch.faults.failNext(1, '500', req => {
      if (req.method === 'PUT' && req.url.includes('/st%3A') && !done) { done = true; world.couch.replayOld(`st:${DEV}`, { ...raced }); }
      return false;
    });
    await writeOnce(world, 2);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(501);
  });

  it('a failed read backs off like a failed write: no read each cycle for an hour', async () => {
    const world = await fixture();
    const reads = () => world.couch.calls.filter(c => c.method === 'GET' && c.path.startsWith(`/${DB}/st%3A`)).length;
    world.couch.faults.failNext(5, '500', req => req.method === 'GET' && req.url.includes('/st%3A'));
    for (let i = 0; i < 5; i++) await world.channel!.cycle();
    expect(reads()).toBe(5);
    await world.channel!.cycle();
    expect(reads()).toBe(5);
    await tick(world, 3_600_000);
    await world.channel!.cycle();
    expect(reads()).toBe(6);
    expect(statusPuts(world)).toBe(1);
  });

  it('a stop during the read means no PUT', async () => {
    const world = await fixture();
    world.couch.faults.failNext(1, '500', req => {
      if (req.method === 'GET' && req.url.includes('/st%3A')) world.channel!.stop();
      return false;
    });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(0);
  });

  it('starts at 1 when there is no status document', async () => {
    const world = await fixture();
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(1);
  });

  it('ignores a status document it cannot decrypt and starts at 1', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(412, newVaultKey()));
    await writeOnce(world);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(1);
  });

  it('a failed read writes nothing, then retries on the next cycle', async () => {
    const world = await fixture();
    world.couch.replayOld(`st:${DEV}`, await sealed(412));
    world.couch.faults.failNext(1, '500', req => req.method === 'GET' && req.url.includes('/st%3A'));
    world.channel!.observe();
    await tick(world, 5_000);
    expect(statusPuts(world)).toBe(0);
    await world.channel!.cycle();
    await until(() => statusPuts(world) === 1);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).seq).toBe(413);
  });
});

describe('status channel: mapping and clearing', () => {
  it('maps our states to the contract states and reasons', () => {
    expect(statusFor(snap({ state: 'synced' }))).toEqual({ state: 'ok', reason: null });
    expect(statusFor(snap({ state: 'syncing' }))).toEqual({ state: 'work', reason: null });
    expect(statusFor(snap({ state: 'waiting', transient: true }))).toEqual({ state: 'wait', reason: 'offline' });
    expect(statusFor(snap({ state: 'attention', kept: [{ path: 'a.md', copyPath: 'a (conflict).md', at: 1 }] }))).toEqual({ state: 'attn', reason: 'conflicts' });
    expect(statusFor(snap({ state: 'attention', brake: { source: 'pull', deleted: 1, edited: 0, paths: { deleted: [], edited: [], added: [] } } }))).toEqual({ state: 'attn', reason: 'brake' });
    expect(statusFor(snap({ state: 'stopped', trustReason: 'header-alarm' }))).toEqual({ state: 'stop', reason: 'integrity' });
    expect(statusFor(snap({ state: 'stopped', storageOk: false }))).toEqual({ state: 'stop', reason: 'storage' });
    expect(statusFor(snap({ state: 'stopped', restoreReason: 'x' }))).toEqual({ state: 'stop', reason: 'needs_repair' });
    expect(statusFor(snap({ state: 'off' }))).toBeNull();
  });

  it('renders the update and maintenance wording', () => {
    expect(messageRow({ id: NOTICE_ID, type: 'update_available', params: { version: '0.6.0' }, createdAt: '', expiresAt: '' }, CODE_WORDING)).toEqual({ id: NOTICE_ID, type: 'update_available', title: 'Slatio Sync 0.6.0 is available', sub: 'Update the plugin the way you installed it.', needsYou: false });
    const from = '2026-12-01T02:00:00.000Z';
    const until = '2026-12-01T04:00:00.000Z';
    const row = messageRow({ id: NOTICE_ID, type: 'maintenance', params: { from, until }, createdAt: '', expiresAt: '' }, CODE_WORDING);
    expect(row).toEqual({ id: NOTICE_ID, type: 'maintenance', title: 'Slatio maintenance', sub: `From ${new Date(from).toLocaleString()} to ${new Date(until).toLocaleString()}.`, needsYou: false });
  });

  it('clears the channel state on unpair', async () => {
    const files = memoryFileStore();
    await files.write(CHANNEL_FILE, '{"seq":4}');
    await clearStatusChannel(files);
    expect(await files.read(CHANNEL_FILE)).toBeNull();
  });
});

/** The stored document without CouchDB's `_rev`, for openStatus. */
function withoutRev(doc: Record<string, unknown>): Record<string, unknown> {
  const { _rev: _ignored, ...rest } = doc;
  return rest;
}

describe('status channel: bounds, stop and marker backoff', () => {
  const ROTATE = { action_needed: {}, security: { rotate: { title: 'Rotate your device key', sub: 'Pair this device again.' } } };
  const idOf = (i: number) => b32(Uint8Array.from({ length: 16 }, (_, j) => (i + j) & 255));
  const security = (i: number, expiresAt = '2027-06-01T00:00:00.000Z'): Notice => ({
    id: idOf(i), type: 'security', params: { code: 'rotate' }, createdAt: '2026-11-25T00:00:00.000Z', expiresAt,
  });
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the newest 30 acks, so a status with 50 shown notices still writes', async () => {
    const notices = Array.from({ length: 50 }, (_, i) => ({ id: idOf(i + 100), type: 'update_available', params: { version: '0.6.0' }, createdAt: '2026-11-25T00:00:00.000Z', expiresAt: '2027-06-01T00:00:00.000Z' }) as Notice);
    let page = 0;
    const world = await fixture({ open: async () => notices.slice(10 * page, 10 * ++page) });
    for (let i = 0; i < 5; i++) { await world.channel!.cycle(); await tick(world, 16 * MIN); }
    expect(JSON.parse(world.files.files.get(CHANNEL_FILE)!).shown).toHaveLength(50);
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    await world.channel!.cycle();
    const status = await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY);
    expect(status.ack).toEqual(notices.slice(20).map(n => n.id));
  });

  it('a write already under way when the channel stops does not reach the server', async () => {
    const world = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let hold = false;
    let entered = false;
    // Hold only the state write's own file save (seq 1): the observe task also saves, with seq 0.
    const files = { ...world.files, write: async (name: string, text: string) => { if (hold && text.includes('"seq":1,')) { hold = false; entered = true; await held; } return world.files.write(name, text); } };
    const channel = channelOn(world, { files });
    world.input = snap({ state: 'waiting', pendingCount: 2 });
    channel.observe();
    await tick(world, 0);
    hold = true;
    await tick(world, 5_000);
    await until(() => entered);
    expect(statusPuts(world)).toBe(0);
    channel.stop();
    release();
    await channel.cycle(); // queued behind the held write: resolves once the chain has drained
    expect(statusPuts(world)).toBe(0);
  });

  it('a notice read that finishes after the channel stops does not show or toast', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const world = await fixture({ open: async () => { await held; return [security(0)]; }, codeWording: ROTATE });
    const pending = world.channel!.cycle();
    await tick(world, 0);
    world.channel!.stop();
    release();
    await pending;
    expect(world.messages).toEqual([]);
    expect(world.shown).toHaveLength(0);
  });

  it('a failed marker read backs off an hour like a success, and keeps the last verdict', async () => {
    const world = await fixture();
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    await world.channel!.cycle();
    const gets = () => world.couch.calls.filter(c => c.method === 'GET' && c.path.includes('sm%3A')).length;
    const before = gets();
    const puts = statusPuts(world);
    world.couch.faults.failNext(1, '500', req => req.method === 'GET' && req.url.includes('sm%3A'));
    await tick(world, 61 * MIN);
    await world.channel!.cycle();
    await tick(world, 16 * MIN);
    await world.channel!.cycle();
    expect(gets() - before).toBe(1);
    expect(statusPuts(world) - puts).toBe(2);
  });

  it('a notice replayed while still live never shows again, even after 50 other notices', async () => {
    const first = security(0);
    const notices = [first, ...Array.from({ length: 60 }, (_, i) => security(i + 1))];
    let page = 0;
    const world = await fixture({ open: async () => (page === 6 ? [first] : notices.slice(10 * page, 10 * ++page)), codeWording: ROTATE });
    for (let i = 0; i < 7; i++) { await world.channel!.cycle(); await tick(world, 16 * MIN); }
    expect(world.shown.filter(row => row.id === first.id)).toHaveLength(1);
  });

  it('an expired notice leaves the remembered list', async () => {
    const soon = security(0, '2026-12-01T00:00:00.000Z');
    const world = await fixture({ open: async (_doc, _vid, _key, _pub, at) => (at !== undefined && at < Date.parse(soon.expiresAt) ? [soon] : []), codeWording: ROTATE });
    await world.channel!.cycle();
    expect(JSON.parse(world.files.files.get(CHANNEL_FILE)!).shown).toHaveLength(1);
    await tick(world, 6 * 24 * 60 * MIN);
    await world.channel!.cycle();
    expect(JSON.parse(world.files.files.get(CHANNEL_FILE)!).shown).toEqual([]);
  });
});

describe('status channel: other devices and fresh count', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const peerId = (n: number) => b32(Uint8Array.from([n, ...Array(15).fill(2)]));
  async function peer(world: World, n: number, pending: number, ageMs = 0) {
    const doc = await sealStatus(KEY, VID, KID, {
      v: 1, dev: peerId(n), client: 'obsidian-plugin', plugin: '0.3.0', platform: 'ios', at: new Date(world.now - ageMs).toISOString(), state: 'work', reason: null,
      lastPullAt: null, lastPushAt: null, checkpointGen: 0, pending, conflicts: 0, brakeFiles: 0, skippedLarge: 0, ack: [], log: [], seq: 1,
    });
    world.couch.replayOld(`st:${peerId(n)}`, { ...doc });
  }
  const listReads = (world: World) => world.couch.calls.filter(c => c.method === 'GET' && c.path.startsWith(`/${DB}/_all_docs`)).length;
  async function watching() {
    const world = await fixture();
    const seen: number[] = [];
    const warn = vi.fn();
    world.channel = channelOn(world, { onPeers: n => seen.push(n), log: { warn } });
    return { world, seen, warn };
  }

  it('sums the other devices, skips its own, a skewed clock and a bad document', async () => {
    const { world, seen, warn } = await watching();
    await peer(world, 1, 3);
    await peer(world, 2, 4, 9 * MIN);
    await peer(world, 3, 100, 11 * MIN);
    await peer(world, 4, 100, -11 * MIN);
    world.couch.replayOld(`st:${peerId(5)}`, { t: 'st', v: 1, kid: KID, n: 'x', ct: 'x' });
    // Our own document, written by an earlier session with files waiting.
    const own = await sealStatus(KEY, VID, KID, { v: 1, dev: DEV, client: 'obsidian-plugin', plugin: '0.3.0', platform: 'desktop', at: new Date(world.now).toISOString(), state: 'wait', reason: null, lastPullAt: null, lastPushAt: null, checkpointGen: 0, pending: 50, conflicts: 0, brakeFiles: 0, skippedLarge: 0, ack: [], log: [], seq: 1 });
    world.couch.replayOld(`st:${DEV}`, { ...own });
    await world.channel!.cycle();
    expect(seen).toEqual([7]);
    expect(warn).toHaveBeenCalledWith('status.peer.ignored', expect.any(Object));
  });

  it('reads on the first cycle, on changes, while a sum is open, or after 5 minutes, never within 5 s', async () => {
    const { world, seen } = await watching();
    await world.channel!.cycle();
    expect(listReads(world)).toBe(1);
    await tick(world, 60_000);
    await world.channel!.cycle();
    expect(listReads(world)).toBe(1);
    await world.channel!.cycle({ changes: true });
    expect(listReads(world)).toBe(2);
    await peer(world, 1, 2);
    await tick(world, 4_000);
    await world.channel!.cycle({ changes: true });
    expect(listReads(world)).toBe(2);
    await tick(world, 1_000);
    await world.channel!.cycle();
    expect(listReads(world)).toBe(3);
    await tick(world, 5_000);
    await world.channel!.cycle();
    expect(listReads(world)).toBe(4);
    expect(seen).toEqual([2]);
    await peer(world, 1, 0);
    await tick(world, 5_000);
    await world.channel!.cycle();
    expect(seen).toEqual([2, 0]);
    await tick(world, 5 * MIN);
    await world.channel!.cycle();
    expect(listReads(world)).toBe(6);
  });

  it('a failed read keeps the sum for 10 minutes, then drops it, and never blocks the write', async () => {
    const { world, seen } = await watching();
    await peer(world, 1, 2);
    await world.channel!.cycle();
    world.couch.faults.failNext(100, '500', req => req.url.includes('_all_docs'));
    world.input = snap({ pendingCount: 1, state: 'waiting' });
    await tick(world, 9 * MIN);
    await world.channel!.cycle();
    expect(seen).toEqual([2]);
    expect(statusPuts(world)).toBe(2);
    await tick(world, 2 * MIN);
    await world.channel!.cycle();
    expect(seen).toEqual([2, 0]);
    // The peer sum is not ours to write, so unchanged content keeps the 300 s gap (no 30 s write).
    expect(statusPuts(world)).toBe(2);
    await tick(world, 3 * MIN);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(3);
  });

  it('writes every 30 s while files wait, every 300 s otherwise and from 200 writes a day', async () => {
    const world = await fixture();
    world.input = snap({ state: 'waiting', pendingCount: 5 });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 29_000);
    world.input = snap({ state: 'waiting', pendingCount: 4 });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 1_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);

    // Without waiting files the 300 s gap holds.
    world.input = snap({ state: 'attention', pendingCount: 0, transient: true });
    await tick(world, 30_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);
    world.channel!.stop();

    const capped = JSON.parse(world.files.files.get(CHANNEL_FILE)!);
    world.files.files.set(CHANNEL_FILE, JSON.stringify({ ...capped, today: 200 }));
    world.channel = channelOn(world);
    world.input = snap({ state: 'waiting', pendingCount: 3 });
    await tick(world, 60_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);
    await tick(world, 4 * MIN);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(3);
  });

  it('the count going from 1 to 0 writes the final ok about 5 s later', async () => {
    const world = await fixture();
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 1);
    world.input = snap({ state: 'synced', pendingCount: 0 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect((await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY))).toMatchObject({ state: 'ok', pending: 0 });
  });
});

describe('status channel: pending writes and flips', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('a stuck file with unchanged content writes at 0 s and 300 s, not at 30 s', async () => {
    const world = await fixture();
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 30_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 270_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);
  });

  it('a changing count writes at 30 s, not at 10 s', async () => {
    const world = await fixture();
    world.input = snap({ state: 'waiting', pendingCount: 1 });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 10_000);
    world.input = snap({ state: 'waiting', pendingCount: 2 });
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(1);
    await tick(world, 20_000);
    await world.channel!.cycle();
    expect(statusPuts(world)).toBe(2);
  });

  it('flapping work and wait with files waiting: first report at 5 s, no second write before 35 s, then ok within 5 s', async () => {
    const world = await fixture();
    const flip = (i: number) => snap({ state: i % 2 ? 'syncing' : 'waiting', pendingCount: 3 });
    world.input = flip(0);
    world.channel!.observe();
    for (let i = 1; i <= 16; i++) { world.input = flip(i); world.channel!.observe(); await tick(world, 300); }
    expect(statusPuts(world)).toBe(0); // now 4.8 s
    world.input = flip(17); world.channel!.observe(); await tick(world, 300); // now 5.1 s
    await until(() => statusPuts(world) === 1);
    expect(statusPuts(world)).toBe(1);
    for (let i = 18; i <= 116; i++) { world.input = flip(i); world.channel!.observe(); await tick(world, 300); }
    expect(statusPuts(world)).toBe(1); // now 34.8 s
    world.input = snap({ state: 'synced', pendingCount: 0 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect(await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).toMatchObject({ state: 'ok', pending: 0 });
  });

  it('ok, work, ok: each change is written and the final ok is written', async () => {
    const world = await fixture();
    world.input = snap({ state: 'synced', pendingCount: 0 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 1);
    world.input = snap({ state: 'syncing', pendingCount: 2 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 2);
    expect(await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).toMatchObject({ state: 'work' });
    world.input = snap({ state: 'synced', pendingCount: 0 });
    world.channel!.observe();
    await tick(world, 5_000);
    await until(() => statusPuts(world) === 3);
    expect(await openStatus(withoutRev(statusDoc(world)!), VID, () => KEY)).toMatchObject({ state: 'ok' });
  });
});
