// Pairing proofs: a stateful fake Slatio (docs/PAIRING.md 4, 8, 9) driven through the real pair client and the real
// pair UI, with the real logger. Every failure case must leave nothing stored and send no ack.
import { describe, expect, it, vi } from 'vitest';
import { authProof, b32, b64u, buildPairLink, exportPublicRaw, formatCode, fromB64u, generateAuthorityKey, generateDeviceKey, newOvid, newVaultId, newVaultKey, pairCommit, pairContext, pairSecrets, parsePairLink, sealBundle, verifyProof, type PairBundle } from '../../packages/sync-format/src/index.js';
import { pairWithSlatio, type PairClientDeps } from '../src/pair-client.js';
import { startPairing } from '../src/pair-ui.js';
import { createLogger } from '../src/log.js';
import { createSecrets } from '../src/secrets.js';
import type { obsidianApi } from '../src/obsidian-api.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';
import { LocalStorageFake } from '../test-support/obsidian-adapter.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';

const ORIGIN = 'https://slatio.test';
const TEN_MIN = 10 * 60_000;
const T0 = Date.UTC(2026, 10, 27, 9, 0, 0);
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const secret = () => b64u(rand(32));
const digits = (code: string) => code.replace(/\s/g, '');
const wrongCode = (code: string) => String((Number(digits(code)) + 1) % 1_000_000).padStart(6, '0');

type Req = { url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string };
type Res = { status: number; json: any };
const ok200 = (json: unknown): Res => ({ status: 200, json });

type Session = {
  t: string; token: Uint8Array; sid: Uint8Array; sidB64: string; exp: number; vaultKey: Uint8Array;
  state: 'open' | 'committed' | 'claimed' | 'allowed' | 'acked' | 'cancelled';
  claims: number; acks: number; reveals?: number;
  polls: string[];
  /** Every proof, ciphertext and key-derived value that crossed the wire for this session. */
  wire: string[];
  /** Protocol 2: the claim's commitment and metadata, and Slatio's ephemeral key made after the commitment arrived. */
  c?: Uint8Array; info?: { name: string; platform: string; lpk?: string; ovid?: string; ovname?: string }; eph?: CryptoKeyPair;
  dpk?: Uint8Array; spk?: Uint8Array; kSeal?: Uint8Array; kAuth?: Uint8Array; code?: string;
  n?: string | undefined; ct?: string | undefined; forced?: { n: string; ct: string };
};

/** Stateful fake of the Slatio pairing endpoints, pairing protocol 2 (claim with a commitment, then reveal). The clock is injected; `now` decides expiry. */
async function fakeServer(options: { now: () => number; password: string }) {
  const authorityPublic = b64u(await exportPublicRaw((await generateAuthorityKey()).publicKey));
  const vid = b32(newVaultId()), ovid = newOvid(), deviceId = b32(rand(16));
  const sessions = new Map<string, Session>(), bySid = new Map<string, Session>();
  const refuse = (status: number, error: string): Res => ({ status, json: { error } });
  const ok = (json: unknown): Res => ({ status: 200, json });
  const session = (link: string) => sessions.get(parsePairLink(link).t);

  async function ensureSealed(s: Session) {
    if (s.state !== 'allowed' || s.ct || !s.kSeal || !s.dpk || !s.spk) return;
    const bundle: PairBundle = { v: 2, vid, ovid, vaultName: 'Test vault', authorityPublic, keys: { v1: b64u(s.vaultKey) }, activeKid: 'v1', couch: { url: 'https://couch.test', db: 'vault-db', user: 'device-user', password: options.password }, deviceId, floor: { headerGen: 3, checkpointGen: 2, checkpointDigest: b64u(rand(32)), checkpointV: 1 } };
    const sealed = await sealBundle(s.kSeal, pairContext(s.sid, s.dpk, s.spk, s.c!), bundle);
    s.n = sealed.n; s.ct = sealed.ct; s.wire.push(sealed.ct);
  }

  async function proofOk(s: Session, header: string): Promise<boolean> {
    if (!header.startsWith('Pair ') || !s.kAuth) return false;
    try { return verifyProof(await authProof(s.kAuth, 'result', s.sid), fromB64u(header.slice(5))); } catch { return false; }
  }

  const canonical = (text: unknown, bytes: number) => { try { return typeof text === 'string' && fromB64u(text).length === bytes && b64u(fromB64u(text)) === text; } catch { return false; } };

  async function claim(body: any): Promise<Res> {
    // Only protocol 2; a malformed claim does not consume the session.
    if (body?.pv !== 2 || 'dpk' in body || 'nd' in body || !canonical(body.c, 32) || typeof body.name !== 'string' || typeof body.platform !== 'string') return refuse(400, 'bad_request');
    const s = sessions.get(String(body?.t));
    if (!s || s.state !== 'open' || options.now() >= s.exp) return refuse(404, 'pair_unavailable');
    s.state = 'committed'; s.claims++; // set before any await: two parallel claims cannot both win
    s.c = fromB64u(body.c); s.wire.push(body.c);
    s.info = { name: body.name, platform: body.platform, ...(body.lpk === undefined ? {} : { lpk: body.lpk }), ...(body.ovid === undefined ? {} : { ovid: body.ovid }), ...(body.ovname === undefined ? {} : { ovname: body.ovname }) };
    s.eph = await generateDeviceKey(); // made after the commitment arrived
    s.spk = await exportPublicRaw(s.eph.publicKey);
    return ok({ pv: 2, sid: s.sidB64, spk: b64u(s.spk), exp: new Date(s.exp).toISOString() });
  }

  async function reveal(body: any): Promise<Res> {
    const s = bySid.get(String(body?.sid));
    if (!s || s.state !== 'committed' || options.now() >= s.exp || body?.t !== s.t || !canonical(body.dpk, 65) || !canonical(body.nd, 32)) return refuse(404, 'pair_unavailable');
    s.state = 'claimed'; s.reveals = (s.reveals ?? 0) + 1; // set before any await: one reveal wins
    s.wire.push(body.nd);
    const dpk = fromB64u(body.dpk);
    try {
      if (!verifyProof(await pairCommit({ token: s.token, dpk, nd: fromB64u(body.nd), ...s.info! }), s.c!)) throw new Error('commitment');
      const keys = await pairSecrets({ ownPrivate: s.eph!.privateKey, otherPublicRaw: dpk, token: s.token, sid: s.sid, dpk, spk: s.spk!, commit: s.c! });
      Object.assign(s, { dpk, kSeal: keys.kSeal, kAuth: keys.kAuth, code: keys.code, eph: undefined });
      return { status: 204, json: null };
    } catch { Object.assign(s, { state: 'cancelled', eph: undefined }); return refuse(404, 'pair_unavailable'); }
  }

  async function result(url: URL, header: string): Promise<Res> {
    const s = bySid.get(url.searchParams.get('sid') ?? '');
    if (!s) return refuse(404, 'pair_unavailable');
    s.wire.push(header);
    if (s.state === 'open' || s.state === 'acked' || !(await proofOk(s, header))) { s.polls.push('404'); return refuse(404, 'pair_unavailable'); }
    if (options.now() >= s.exp) { s.n = undefined; s.ct = undefined; s.polls.push('expired'); return ok({ state: 'expired' }); }
    if (s.state === 'claimed') { s.polls.push('pending'); return ok({ state: 'pending' }); }
    await ensureSealed(s);
    s.polls.push('allowed');
    return ok({ state: 'allowed', ...(s.forced ?? { n: s.n, ct: s.ct }) });
  }

  async function ack(body: any): Promise<Res> {
    const s = bySid.get(String(body?.sid));
    if (!s || s.state !== 'allowed' || !s.kAuth) return refuse(404, 'pair_unavailable');
    s.wire.push(String(body.proof));
    if (!verifyProof(await authProof(s.kAuth, 'ack', s.sid), fromB64u(body.proof))) return refuse(403, 'denied');
    Object.assign(s, { state: 'acked', n: undefined, ct: undefined });
    s.acks++;
    return ok({});
  }

  return {
    async createLink(ttlMs = TEN_MIN): Promise<string> {
      const token = rand(32), sid = rand(16), t = b64u(token);
      const s: Session = { t, token, sid, sidB64: b64u(sid), exp: options.now() + ttlMs, vaultKey: newVaultKey(), state: 'open', claims: 0, acks: 0, polls: [], wire: [] };
      sessions.set(t, s); bySid.set(s.sidB64, s);
      return buildPairLink(ORIGIN, token);
    },
    async handle(req: Req): Promise<Res> {
      const url = new URL(req.url), body = req.body ? JSON.parse(req.body) : {};
      if (req.method === 'POST' && url.pathname === '/sync/pair/claim') return claim(body);
      if (req.method === 'POST' && url.pathname === '/sync/pair/reveal') return reveal(body);
      if (req.method === 'GET' && url.pathname === '/sync/pair/result') return result(url, req.headers?.Authorization ?? '');
      if (req.method === 'POST' && url.pathname === '/sync/pair/ack') return ack(body);
      return refuse(404, 'not_found');
    },
    /** Owner's Allow. Sync: a wrong code answers code_mismatch and leaves the session claimed. */
    allow(link: string, typed: string): Res {
      const s = session(link);
      if (!s) return refuse(404, 'not_found');
      if (s.state !== 'claimed') return refuse(409, 'not_claimable');
      if (options.now() >= s.exp) return refuse(410, 'expired');
      if (digits(typed) !== s.code) return refuse(409, 'code_mismatch');
      s.state = 'allowed';
      return ok({});
    },
    /** Test-only: the code the server computed. Models an owner UI that already has it (the bypass case). */
    codeOf: (link: string) => session(link)?.code ?? '',
    /** Test-only: serves a fixed sealed bundle as this session's result (a replayed ciphertext). */
    force(link: string, n: string, ct: string) { const s = session(link); if (s) s.forced = { n, ct }; },
    async peek(link: string) { const s = session(link); if (s) await ensureSealed(s); return { state: s?.state, dpk: s?.dpk, n: s?.n, ct: s?.ct }; },
    session,
    /** Every secret-bearing value this server handed out or received for the link, for the log scan. */
    secrets(link: string): string[] {
      const s = session(link);
      if (!s) return [];
      const values: Array<string | undefined> = [link, s.t, options.password, b64u(s.token), s.code, s.code && formatCode(s.code), s.dpk && b64u(s.dpk), s.spk && b64u(s.spk), s.kSeal && b64u(s.kSeal), s.kAuth && b64u(s.kAuth), b64u(s.vaultKey), ...s.wire];
      return values.filter((v): v is string => Boolean(v));
    },
  };
}
type FakeServer = Awaited<ReturnType<typeof fakeServer>>;

function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}
type Clock = ReturnType<typeof clock>;

type Rec = { stored: Array<[string, string]>; settings: unknown[]; remembered: unknown[]; rolledBack: string[] };
function recorder(): { rec: Rec; store: PairClientDeps['store'] } {
  const rec: Rec = { stored: [], settings: [], remembered: [], rolledBack: [] };
  const store = {
    setSecret: (name: string, value: string) => { rec.stored.push([name, value]); return { ok: true }; },
    rollbackSecret: (name: string) => { rec.rolledBack.push(name); },
    saveSettings: (s: unknown) => { rec.settings.push(s); },
    seedRemembered: (floor: unknown) => { rec.remembered.push(floor); },
    restoreRemembered: () => {},
  };
  return { rec, store: store as unknown as PairClientDeps['store'] };
}

/** A device running the pair client against the fake, with the fake clock and no real waiting. */
function device(server: FakeServer, link: string, clk: Clock, onCode?: (code: string) => void, over: Partial<PairClientDeps> = {}) {
  const { rec, store } = recorder(), shown: string[] = [];
  const deps: PairClientDeps = {
    link, deviceName: 'Test device', platform: 'macos', http: req => server.handle(req), confirmHost: async () => true,
    showCode: code => { shown.push(code); onCode?.(code); }, alreadyPaired: () => false, obsidianVaultName: () => 'Test vault',
    store, now: clk.now, sleep: async ms => clk.advance(ms), ...over,
  };
  return { deps, rec, shown };
}

function expectNothingStored(rec: Rec) {
  expect(rec.stored).toEqual([]);
  expect(rec.settings).toEqual([]);
  expect(rec.remembered).toEqual([]);
  expect(rec.rolledBack).toEqual([]);
}

/** Raw claim and reveal as an attacker who holds the leaked link: the attacker's own keys, the server's session. */
async function attackerClaim(server: FakeServer, link: string) {
  const key = await generateDeviceKey(), dpk = await exportPublicRaw(key.publicKey), t = parsePairLink(link).t, token = fromB64u(t), nd = rand(32);
  const info = { name: 'Attacker', platform: 'other' }, commit = await pairCommit({ token, dpk, nd, ...info });
  const claimed = await server.handle({ url: `${ORIGIN}/sync/pair/claim`, method: 'POST', body: JSON.stringify({ pv: 2, t, c: b64u(commit), ...info }) });
  expect(claimed.status).toBe(200);
  const sid = fromB64u(claimed.json.sid), spk = fromB64u(claimed.json.spk);
  const revealed = await server.handle({ url: `${ORIGIN}/sync/pair/reveal`, method: 'POST', body: JSON.stringify({ t, sid: claimed.json.sid, dpk: b64u(dpk), nd: b64u(nd) }) });
  expect(revealed.status).toBe(204);
  const keys = await pairSecrets({ ownPrivate: key.privateKey, otherPublicRaw: spk, token, sid, dpk, spk, commit });
  return { sid, keys, code: keys.code, exp: Date.parse(claimed.json.exp) };
}

/** Man in the middle: swaps the device's view of the server key, and relays the sealed result it holds. */
function mitm(server: FakeServer, link: string, spk: string) {
  return async (req: Req): Promise<Res> => {
    if (req.url.endsWith('/sync/pair/claim')) {
      const r = await server.handle(req);
      return r.status === 200 ? { status: 200, json: { ...r.json, spk } } : r;
    }
    if (req.url.includes('/sync/pair/result')) {
      const s = await server.peek(link);
      return s.ct ? { status: 200, json: { state: 'allowed', n: s.n, ct: s.ct } } : { status: 200, json: { state: 'pending' } };
    }
    return server.handle(req);
  };
}

describe('pairing proofs: expiry', () => {
  it('a link claimed at its 10-minute limit is unavailable and stores nothing', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    clk.advance(TEN_MIN);
    const d = device(server, link, clk);
    expect(await pairWithSlatio(d.deps)).toEqual({ ok: false, reason: 'unavailable' });
    expect(d.shown).toEqual([]);
    expectNothingStored(d.rec);
    expect(server.session(link)!.acks).toBe(0);
  });

  it('a claimed link that is not allowed before expiry ends as expired, and a late Allow is refused', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const d = device(server, link, clk);
    expect(await pairWithSlatio(d.deps)).toEqual({ ok: false, reason: 'expired' });
    expect(d.shown).toHaveLength(1);
    expect(server.session(link)!.polls.every(p => p === 'pending')).toBe(true);
    expect(server.allow(link, d.shown[0]!)).toEqual({ status: 410, json: { error: 'expired' } });
    expectNothingStored(d.rec);
    expect(server.session(link)!.acks).toBe(0);
  });
});

describe('pairing proofs: single use and replay', () => {
  it('one pairing claims the link once; a second device with the same link is unavailable', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const a = device(server, link, clk, code => { server.allow(link, code); });
    expect(await pairWithSlatio(a.deps)).toEqual({ ok: true, binding: 'assigned' });
    const b = device(server, link, clk);
    expect(await pairWithSlatio(b.deps)).toEqual({ ok: false, reason: 'unavailable' });
    expect(server.session(link)!.claims).toBe(1);
    expect(server.session(link)!.acks).toBe(1);
    expect(a.rec.stored).toHaveLength(3);
    expect(b.shown).toEqual([]);
    expectNothingStored(b.rec);
  });

  it('replaying the captured claim after a completed pairing is unavailable and stores nothing', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    let claimRequest: Req | undefined;
    const a = device(server, link, clk, code => { server.allow(link, code); }, {
      http: async req => { if (req.url.endsWith('/sync/pair/claim')) claimRequest = req; return server.handle(req); },
    });
    expect(await pairWithSlatio(a.deps)).toEqual({ ok: true, binding: 'assigned' });
    expect(await server.handle(claimRequest!)).toEqual({ status: 404, json: { error: 'pair_unavailable' } });
    expect(server.session(link)!.claims).toBe(1);
    const b = device(server, link, clk);
    expect(await pairWithSlatio(b.deps)).toEqual({ ok: false, reason: 'unavailable' });
    expectNothingStored(b.rec);
  });

  it('a sealed bundle captured from an earlier session is refused as bundle_invalid', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() });
    const linkA = await server.createLink(), captured: Array<{ n: string; ct: string }> = [];
    const a = device(server, linkA, clk, code => { server.allow(linkA, code); }, {
      http: async req => { const r = await server.handle(req); if (r.json?.state === 'allowed') captured.push({ n: r.json.n, ct: r.json.ct }); return r; },
    });
    expect(await pairWithSlatio(a.deps)).toEqual({ ok: true, binding: 'assigned' });
    const linkB = await server.createLink();
    server.force(linkB, captured[0]!.n, captured[0]!.ct);
    const b = device(server, linkB, clk, code => { server.allow(linkB, code); });
    expect(await pairWithSlatio(b.deps)).toEqual({ ok: false, reason: 'bundle_invalid' });
    expectNothingStored(b.rec);
    expect(server.session(linkB)!.acks).toBe(0);
  });

  it('a result proof from one session is rejected in another, and each session sends its own', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() });
    const pairWith = async (link: string, rewrite?: string) => {
      const sent: string[] = [];
      const d = device(server, link, clk, code => { server.allow(link, code); }, {
        http: async req => {
          const header = req.headers?.Authorization;
          if (header) sent.push(header);
          return server.handle(rewrite && header ? { ...req, headers: { Authorization: rewrite } } : req);
        },
      });
      return { outcome: await pairWithSlatio(d.deps), sent, rec: d.rec };
    };
    const linkA = await server.createLink(), a = await pairWith(linkA);
    const linkB = await server.createLink(), b = await pairWith(linkB);
    expect(a.outcome).toEqual({ ok: true, binding: 'assigned' });
    expect(b.outcome).toEqual({ ok: true, binding: 'assigned' });
    expect(a.sent.at(-1)).not.toBe(b.sent.at(-1));
    const linkC = await server.createLink(), c = await pairWith(linkC, a.sent.at(-1)!);
    expect(c.outcome).toEqual({ ok: false, reason: 'unavailable' });
    expect(server.session(linkC)!.polls).toContain('404');
    expect(server.session(linkC)!.polls).not.toContain('allowed');
    expectNothingStored(c.rec);
    expect(server.session(linkC)!.acks).toBe(0);
  });
});

describe('pairing proofs: wrong code and man in the middle', () => {
  it('a wrong code keeps the device pending until expiry and stores nothing', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    let refusal: { status: number; json: any } | undefined;
    const d = device(server, link, clk, code => { refusal = server.allow(link, wrongCode(code)); });
    expect(await pairWithSlatio(d.deps)).toEqual({ ok: false, reason: 'expired' });
    expect(refusal).toEqual({ status: 409, json: { error: 'code_mismatch' } });
    expect(server.session(link)!.polls.every(p => p === 'pending')).toBe(true);
    expectNothingStored(d.rec);
    expect(server.session(link)!.acks).toBe(0);
  });

  it('a man in the middle that swaps the device key gets a different code and the bundle does not open', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const attackerSpk = b64u(await exportPublicRaw((await generateDeviceKey()).publicKey));
    let typedCheck: { status: number; json: any } | undefined;
    const d = device(server, link, clk, deviceCode => {
      typedCheck = server.allow(link, deviceCode); // the owner types the code the device shows: the server refuses it
      server.allow(link, server.codeOf(link)); // a UI that bypasses the typed check still gets the server's code, not the device's
    }, { http: mitm(server, link, attackerSpk) });
    expect(await pairWithSlatio(d.deps)).toEqual({ ok: false, reason: 'bundle_invalid' });
    expect(typedCheck).toEqual({ status: 409, json: { error: 'code_mismatch' } });
    expect(d.shown).toHaveLength(1);
    expect(d.shown[0]!.replace(/\s/g, '')).not.toBe(server.codeOf(link));
    expectNothingStored(d.rec);
    expect(server.session(link)!.acks).toBe(0);
  });
});

/**
 * Finding G1: a party in the middle answers the device itself and searches session ids until the device's code
 * equals the code of its own claim at Slatio. The code is cut to `mod` values so the search is cheap.
 */
const PV1 = null;
const codeMod = (kCode: Uint8Array, mod: bigint) => { let v = 0n; for (const b of kCode) v = (v << 8n) | BigInt(b); return v % mod; };

/**
 * One man-in-the-middle run. It claims upstream first and learns that code, then picks the device's sid and spk with
 * everything it holds when it must answer: under protocol 1 the device key; under protocol 2 only the commitment,
 * so it can only search against a guessed device key. Returns whether the device's code equals Slatio's.
 */
async function grindRun(protocol: 1 | 2, mod: bigint, tries: number, server?: FakeServer): Promise<boolean> {
  const device = await generateDeviceKey(), dpk = await exportPublicRaw(device.publicKey), nd = rand(32), info = { name: 'Test device', platform: 'macos' };
  let token: Uint8Array, target: bigint;
  const m = await generateDeviceKey(), mpk = await exportPublicRaw(m.publicKey);
  if (protocol === 1) {
    // Protocol 1 at Slatio: the claim carries the claimer's key, and Slatio answers with its own key and sid.
    token = rand(32);
    const s = await generateDeviceKey(), spk = await exportPublicRaw(s.publicKey), sid = rand(16);
    target = codeMod((await pairSecrets({ ownPrivate: m.privateKey, otherPublicRaw: spk, token, sid, dpk: mpk, spk, commit: PV1 })).kCode, mod);
  } else {
    const link = await server!.createLink();
    token = fromB64u(parsePairLink(link).t);
    target = codeMod((await attackerClaim(server!, link)).keys.kCode, mod);
  }
  const commit = protocol === 2 ? await pairCommit({ token, dpk, nd, ...info }) : PV1;
  // The key the attacker hands the device, and the device key it computes with: the real one only under protocol 1.
  const m2 = await generateDeviceKey(), fakeSpk = await exportPublicRaw(m2.publicKey);
  const guess = protocol === 1 ? dpk : await exportPublicRaw((await generateDeviceKey()).publicKey);
  let sid = rand(16);
  for (let i = 0; i < tries; i++) {
    const k = await pairSecrets({ ownPrivate: m2.privateKey, otherPublicRaw: guess, token, sid, dpk: guess, spk: fakeSpk, commit });
    if (codeMod(k.kCode, mod) === target) break;
    sid = rand(16);
  }
  // Protocol 2: the device reveals dpk and nd only now, after sid and spk are fixed.
  const shown = await pairSecrets({ ownPrivate: device.privateKey, otherPublicRaw: fakeSpk, token, sid, dpk, spk: fakeSpk, commit });
  return codeMod(shown.kCode, mod) === target;
}

describe('pairing proofs: G1 code grinding', () => {
  const RUNS = 300, MOD = 100n, TRIES = 2_000;

  it(`protocol 1: the grinder matches every run (${RUNS} runs, code mod ${MOD}); protocol 2: it does no better than chance`, async () => {
    let pv1 = 0, pv2 = 0;
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() });
    for (let run = 0; run < RUNS; run++) {
      if (await grindRun(1, MOD, TRIES)) pv1++;
      if (await grindRun(2, MOD, TRIES, server)) pv2++;
    }
    console.log(`G1 grinder: protocol 1 matched ${pv1}/${RUNS}, protocol 2 matched ${pv2}/${RUNS} (chance ${RUNS / Number(MOD)})`);
    expect(pv1).toBe(RUNS); // proves the grinder works
    expect(pv2).toBeLessThan(20);
  }, 120_000);

  it('a full pairing through a grinding man in the middle: the typed device code is refused and nothing is stored', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const m2 = await generateDeviceKey(), fakeSpk = await exportPublicRaw(m2.publicKey), guess = await exportPublicRaw((await generateDeviceKey()).publicKey);
    let upstream: Awaited<ReturnType<typeof attackerClaim>> | undefined, revealed: any, typed: Res | undefined;
    const http = async (req: Req): Promise<Res> => {
      const body = req.body ? JSON.parse(req.body) : {};
      if (req.url.endsWith('/sync/pair/claim')) {
        expect(body).not.toHaveProperty('dpk');
        upstream = await attackerClaim(server, link); // the attacker's own claim and reveal at Slatio
        const token = fromB64u(body.t), commit = fromB64u(body.c);
        let sid = rand(16);
        for (let i = 0; i < 200; i++) {
          const k = await pairSecrets({ ownPrivate: m2.privateKey, otherPublicRaw: guess, token, sid, dpk: guess, spk: fakeSpk, commit });
          if (k.code === upstream.code) break;
          sid = rand(16);
        }
        return ok200({ pv: 2, sid: b64u(sid), spk: b64u(fakeSpk), exp: new Date(upstream.exp).toISOString() });
      }
      if (req.url.endsWith('/sync/pair/reveal')) { revealed = body; return { status: 204, json: null }; }
      if (req.url.includes('/sync/pair/result')) return ok200({ state: 'pending' });
      return server.handle(req);
    };
    const d = device(server, link, clk, code => { typed = server.allow(link, code); }, { http });
    expect(await pairWithSlatio(d.deps)).toEqual({ ok: false, reason: 'expired' });
    expect(revealed).toBeDefined();
    expect(d.shown).toHaveLength(1);
    expect(typed).toEqual({ status: 409, json: { error: 'code_mismatch' } });
    expect(server.session(link)!.state).toBe('claimed');
    expectNothingStored(d.rec);
    expect(server.session(link)!.acks).toBe(0);
  });
});

describe('pairing proofs: protocol 2 at the fake server', () => {
  it('claim then reveal once: a second or altered reveal is unavailable, and an old-style claim does not consume the link', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink(), t = parsePairLink(link).t;
    const key = await generateDeviceKey(), dpk = await exportPublicRaw(key.publicKey);
    const post = (path: string, body: unknown) => server.handle({ url: `${ORIGIN}/sync/pair/${path}`, method: 'POST', body: JSON.stringify(body) });
    expect(await post('claim', { t, dpk: b64u(dpk), name: 'Old', platform: 'other' })).toEqual({ status: 400, json: { error: 'bad_request' } });
    expect(server.session(link)!.state).toBe('open');
    const nd = rand(32), info = { name: 'Test device', platform: 'macos' }, c = await pairCommit({ token: fromB64u(t), dpk, nd, ...info });
    const claimed = await post('claim', { pv: 2, t, c: b64u(c), ...info });
    expect(claimed.status).toBe(200);
    expect(server.allow(link, '000000')).toEqual({ status: 409, json: { error: 'not_claimable' } });
    const reveal = { t, sid: claimed.json.sid, dpk: b64u(dpk), nd: b64u(nd) };
    expect((await post('reveal', reveal)).status).toBe(204);
    expect(await post('reveal', reveal)).toEqual({ status: 404, json: { error: 'pair_unavailable' } });
    expect(server.session(link)!.reveals).toBe(1);
    const link2 = await server.createLink(), t2 = parsePairLink(link2).t, c2 = await pairCommit({ token: fromB64u(t2), dpk, nd, ...info });
    const claimed2 = await post('claim', { pv: 2, t: t2, c: b64u(c2), ...info });
    expect(await post('reveal', { t: t2, sid: claimed2.json.sid, dpk: b64u(dpk), nd: b64u(rand(32)) })).toEqual({ status: 404, json: { error: 'pair_unavailable' } });
    expect(server.session(link2)!.state).toBe('cancelled');
  });
});

describe('pairing proofs: leaked link', () => {
  it('an attacker who claims a leaked link first leaves the real device unavailable with no code', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const attacker = await attackerClaim(server, link);
    const real = device(server, link, clk);
    expect(await pairWithSlatio(real.deps)).toEqual({ ok: false, reason: 'unavailable' });
    expect(real.shown).toEqual([]);
    // The open session is the attacker's: the code it shows is the one the server holds for that session.
    expect(attacker.code).toBe(server.codeOf(link));
    expectNothingStored(real.rec);
  });

  it('an attacker who claimed first never receives a bundle or ciphertext without an Allow', async () => {
    const clk = clock(), server = await fakeServer({ now: clk.now, password: secret() }), link = await server.createLink();
    const attacker = await attackerClaim(server, link), states: string[] = [];
    const poll = async () => {
      const auth = `Pair ${b64u(await authProof(attacker.keys.kAuth, 'result', attacker.sid))}`;
      const r = await server.handle({ url: `${ORIGIN}/sync/pair/result?sid=${encodeURIComponent(b64u(attacker.sid))}`, method: 'GET', headers: { Authorization: auth } });
      expect(r.json.ct).toBeUndefined();
      states.push(r.json.state);
    };
    while (clk.now() < attacker.exp) { await poll(); clk.advance(2_000); }
    await poll();
    expect(states).not.toContain('allowed');
    expect(states.at(-1)).toBe('expired');
    expect(server.session(link)!.acks).toBe(0);
  });
});

/** Runs startPairing once through the real UI path. Console, notices, log file and lastPairingError are captured. */
async function runUi(link: string, requestUrl: (req: any) => Promise<Res>, onCode?: (code: string) => void) {
  const files = new Map<string, string>();
  const io = {
    append: async (path: string, text: string) => { files.set(path, (files.get(path) ?? '') + text); },
    size: async (path: string) => files.get(path)?.length ?? null,
    rename: async (from: string, to: string) => { const v = files.get(from); if (v !== undefined) { files.set(to, v); files.delete(from); } },
    remove: async (path: string) => { files.delete(path); },
    mkdirp: async () => {},
  };
  const log = createLogger({ io, dir: 'logs', now: () => 1_000, level: 'debug' });
  const notices: string[] = [], dialogs: string[] = [];
  const consoleLines: Record<'log' | 'info' | 'warn' | 'error' | 'debug', string[]> = { log: [], info: [], warn: [], error: [], debug: [] };
  const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  };
  const spies = (Object.keys(consoleLines) as Array<keyof typeof consoleLines>).map(method => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
    consoleLines[method].push(args.map(text).join(' '));
  }));
  const secretStorage = new StrictSecretStorage(), localStorage = new LocalStorageFake(), idb = new FakeIndexedDb(), vaultFiles = new Map<string, string>();
  const plugin: any = {
    settings: { couchUrl: '', dbName: '', username: '', vaultId: '', deviceName: '', ovid: '' },
    session: { owned: false, paired: false, source: 'legacy', storedDeviceId: '', localMarker: '', claimed: false },
    replaceKeys: { armed: false, vaultId: '' }, folderVaultId: '',
    app: {
      appId: 'appa', secretStorage, loadLocalStorage: (key: string) => localStorage.loadLocalStorage(key), saveLocalStorage: (key: string, data: unknown) => localStorage.saveLocalStorage(key, data),
      vault: { getName: () => 'Test vault', getMarkdownFiles: () => [], adapter: { exists: async (p: string) => vaultFiles.has(p), read: async (p: string) => vaultFiles.get(p) ?? '', write: async (p: string, t: string) => { vaultFiles.set(p, t); } } },
    },
    unloading: new AbortController(), deviceDb: idb.asFactory(), manifest: { dir: 'plugins/test', id: 'test' }, loadData: async () => null,
    saveSettings: async () => ({ paired: true }), pairingChanged: async () => {}, notify: (message: string) => { notices.push(message); }, log,
  };
  plugin.secrets = createSecrets(secretStorage, () => plugin.settings.vaultId);
  // Obsidian's modal pieces: the Pair button fires at once, and the code modal hands its code to the owner.
  class Button { text = ''; constructor(_el: unknown) {} setButtonText(value: string) { this.text = value; return this; } setCta() { return this; } setDisabled() { return this; } onClick(callback: () => void) { if (this.text.startsWith('Pair')) callback(); return this; } }
  class Toggle { constructor(_el: unknown) {} setValue() { return this; } onChange() { return this; } }
  const leaf = (o?: { cls?: string; text?: string }): any => { if (o?.cls === 'slatio-code') onCode?.(o.text as string); if (typeof o?.text === 'string') dialogs.push(o.text); return fakeEl(); };
  const fakeEl = (): any => ({ createEl: (_tag: string, o?: any) => leaf(o), createDiv: (o?: any) => leaf(o), createSpan: (o?: any) => leaf(o), setText() {}, addClass() {}, setAttr() {} });
  class Modal {
    titleEl = { style: {} as Record<string, string>, setText: (value: string) => { dialogs.push(value); if (/^\d{3} \d{3}$/.test(value)) onCode?.(value); } };
    contentEl = fakeEl();
    constructor(_app: unknown) {}
    open() { (this as any).onOpen?.(); }
    close() { (this as any).onClose?.(); }
  }
  const ob = { ButtonComponent: Button, ToggleComponent: Toggle, Modal, setIcon: () => {}, Platform: { isMacOS: true, isIosApp: false }, requestUrl } as unknown as typeof obsidianApi;
  vi.stubGlobal('window', globalThis); // the pair sleep uses window.setTimeout
  let lastPairingError: string | undefined;
  try {
    await startPairing(plugin, link, ob);
    await log.flush();
    lastPairingError = plugin.lastPairingError;
  } finally {
    spies.forEach(spy => spy.mockRestore());
    vi.unstubAllGlobals();
    await log.close();
  }
  const sinks: Record<string, string[]> = {
    logfile: [...files.values()].join('').split('\n').filter(Boolean),
    'console.log': consoleLines.log, 'console.info': consoleLines.info, 'console.warn': consoleLines.warn,
    'console.error': consoleLines.error, 'console.debug': consoleLines.debug,
    notices, dialog: dialogs, lastPairingError: lastPairingError ? [lastPairingError] : [],
  };
  return { notices, shown: [...notices, ...dialogs], sinks };
}

const viaUi = (server: FakeServer) => async (req: Req): Promise<Res> => {
  const r = await server.handle(req);
  return { status: r.status, json: r.json };
};
const hitsIn = (lines: string[], secrets: string[]) => lines.reduce((n, line) => n + secrets.filter(s => line.includes(s)).length, 0);

describe('pairing proofs: log scan', () => {
  it('the scanner finds a planted secret, so the scan below is not vacuous', () => {
    const planted = secret();
    expect(hitsIn([`pair.error token=${planted}`], [planted])).toBe(1);
    expect(hitsIn(['nothing to see'], [planted])).toBe(0);
  });

  it('no secret reaches the log file, the console, notices or lastPairingError on success or any failure path', async () => {
    const totals = new Map<string, { lines: number; found: number }>(), offenders: string[] = [];
    // The Allow dialog shows this one-time pairing code on purpose, so the dialog sink is checked without it (and its spaced form).
    const scan = (run: string, sinks: Record<string, string[]>, secrets: string[], code = '') => {
      const spaced = code ? `${code.slice(0, 3)} ${code.slice(3)}` : '';
      for (const [sink, lines] of Object.entries(sinks)) {
        const pool = sink === 'dialog' ? secrets.filter(s => s !== code && s !== spaced) : secrets;
        const found = hitsIn(lines, pool), t = totals.get(sink) ?? { lines: 0, found: 0 };
        t.lines += lines.length; t.found += found; totals.set(sink, t);
        if (found > 0) offenders.push(`${run}/${sink}`);
      }
    };

    const s1 = await fakeServer({ now: Date.now, password: secret() }), l1 = await s1.createLink();
    const success = await runUi(l1, viaUi(s1), code => { s1.allow(l1, code); });
    expect(success.shown).toContain('Paired as Obsidian on macOS.');
    scan('success', success.sinks, s1.secrets(l1), s1.codeOf(l1));

    const replay = await runUi(l1, viaUi(s1));
    expect(replay.shown).toContain('This link is no longer valid. Create a new one in Slatio.');
    scan('replay-after-success', replay.sinks, s1.secrets(l1), s1.codeOf(l1));

    const s2 = await fakeServer({ now: Date.now, password: 'k7Pq2m' }), l2 = await s2.createLink();
    const shortPassword = await runUi(l2, viaUi(s2), code => { s2.allow(l2, code); });
    expect(shortPassword.shown).toContain('Paired as Obsidian on macOS.');
    scan('success-short-password', shortPassword.sinks, s2.secrets(l2), s2.codeOf(l2));

    const s3 = await fakeServer({ now: Date.now, password: secret() }), l3 = await s3.createLink(800);
    const wrong = await runUi(l3, viaUi(s3), code => { s3.allow(l3, wrongCode(code)); });
    expect(wrong.shown).toContain('The code expired before you confirmed it. Nothing was paired. Start again.');
    scan('wrong-code-expired', wrong.sinks, s3.secrets(l3), s3.codeOf(l3));

    const s4 = await fakeServer({ now: Date.now, password: secret() }), l4 = await s4.createLink(0);
    const expired = await runUi(l4, viaUi(s4));
    expect(expired.shown).toContain('This link is no longer valid. Create a new one in Slatio.');
    scan('expired-before-claim', expired.sinks, s4.secrets(l4), s4.codeOf(l4));

    const s5 = await fakeServer({ now: Date.now, password: secret() }), l5 = await s5.createLink();
    const attackerSpk = b64u(await exportPublicRaw((await generateDeviceKey()).publicKey));
    const swapped = await runUi(l5, mitm(s5, l5, attackerSpk), () => { s5.allow(l5, s5.codeOf(l5)); });
    expect(swapped.shown).toContain('Pairing failed. Nothing was saved.');
    scan('mitm-key-swap', swapped.sinks, [...s5.secrets(l5), attackerSpk]);

    const s6 = await fakeServer({ now: Date.now, password: secret() }), l6 = await s6.createLink();
    await attackerClaim(s6, l6);
    const leaked = await runUi(l6, viaUi(s6));
    expect(leaked.shown).toContain('This link is no longer valid. Create a new one in Slatio.');
    scan('leaked-link', leaked.sinks, s6.secrets(l6), s6.codeOf(l6));

    const s7 = await fakeServer({ now: Date.now, password: secret() }), l7 = await s7.createLink();
    const thrown = await runUi(l7, async () => { throw new Error(`socket closed while ${l7} t=${parsePairLink(l7).t}`); });
    expect(thrown.shown.some(message => message.startsWith('Could not reach Slatio.'))).toBe(true);
    scan('http-layer-throws', thrown.sinks, s7.secrets(l7), s7.codeOf(l7));

    for (const [sink, t] of totals) console.log(`LOGSCAN sink=${sink} lines=${t.lines} secretsFound=${t.found}`);
    expect(totals.get('logfile')?.lines ?? 0).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
