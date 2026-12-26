import { describe, expect, it } from 'vitest';
import { applyDeviceName, renameBase, sanitizeDeviceName, settleRename, syncDeviceName, type NameState } from '../src/device-name.js';
import { clearPairing } from '../src/pair-glue.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../src/settings.js';

const LINK = { pairingHost: 'slatio.example', vaultId: 'vault-id', deviceId: 'device-id', login: 'dev-login', password: 'fake-pass-123' };
const BASIC = 'Basic ' + btoa('dev-login:fake-pass-123');
const URL_NAME = 'https://slatio.example/sync/device/vault-id/device-id/name';
const TOO_LONG = 'Name is too long: 64 characters at most.';

type Reply = { status: number; json?: unknown } | 'offline';
/** Fake transport: replies in order per method (the last reply repeats); records every request. */
function fakeTransport(replies: { PUT?: Reply[]; GET?: Reply[] }) {
  const requests: Array<{ method: string; url: string; headers?: Record<string, string>; body?: string }> = [];
  const queue = { PUT: [...(replies.PUT ?? [])], GET: [...(replies.GET ?? [])] };
  return {
    requests,
    transport: {
      async request(req: { url: string; method: 'GET' | 'POST' | 'PUT'; headers?: Record<string, string>; body?: string }) {
        requests.push(req);
        const list = queue[req.method as 'PUT' | 'GET'] ?? [];
        const reply = list.length > 1 ? list.shift()! : (list[0] ?? { status: 500 });
        if (reply === 'offline') throw new Error('no network');
        return { status: reply.status, json: reply.json ?? null, text: '' };
      },
    },
  };
}
const state = (over: Partial<NameState> = {}): NameState => ({ deviceName: 'Old name', nameAt: 100, ...over });
const puts = (fake: ReturnType<typeof fakeTransport>) => fake.requests.filter(r => r.method === 'PUT');
const gets = (fake: ReturnType<typeof fakeTransport>) => fake.requests.filter(r => r.method === 'GET');

// Strip expectations come from Slatio's stripLabel (src/sync/pairing/sessions.ts), run on the same inputs.
// The server refuses a rename longer than 64 code points after stripping; it does not cut.
describe('sanitizeDeviceName matches Slatio stripLabel', () => {
  it.each([
    ['tab becomes no space', 'Mac\tbook', 'Macbook'],
    ['bidi override removed', 'Kate‮evil', 'Kateevil'],
    ['zero-width space removed', 'Mac​book', 'Macbook'],
    ['no-break space collapses to a space', 'Desk Mac', 'Desk Mac'],
    ['runs of spaces collapse and trim', '  Desk     Mac  ', 'Desk Mac'],
    ['braille blank U+2800 removed', 'Desk⠀Mac', 'DeskMac'],
    ['combining grapheme joiner U+034F removed', 'Desk͏Mac', 'DeskMac'],
    ['line separator U+2028 removed', 'Desk Mac', 'DeskMac'],
    ['64 characters kept', 'a'.repeat(64), 'a'.repeat(64)],
    ['65 characters kept by strip (refused later)', 'a'.repeat(65), 'a'.repeat(65)],
    ['63 characters then a trailing space trims to 63', 'a'.repeat(63) + ' ', 'a'.repeat(63)],
    ['63 characters, space, b is 65 (refused later)', 'a'.repeat(63) + ' b', 'a'.repeat(63) + ' b'],
    ['70 emoji are 70 code points (refused later)', '😀'.repeat(70), '😀'.repeat(70)],
    ['only invisible characters gives empty', ' ​\n ', ''],
  ])('%s', (_label, input, expected) => {
    expect(sanitizeDeviceName(input)).toBe(expected);
  });
});

describe('applyDeviceName', () => {
  it('refuses an empty name and stores nothing', () => {
    const result = applyDeviceName(state(), ' ​ ', 5_000);
    expect(result).toEqual({ ok: false, notice: 'Enter a device name before you apply it.' });
  });

  it.each([
    ['65 characters', 'a'.repeat(65)],
    ['63 characters, space, b', 'a'.repeat(63) + ' b'],
    ['70 emoji', '😀'.repeat(70)],
  ])('refuses a name over 64 code points (%s) with a visible message and stores nothing', (_label, draft) => {
    expect(applyDeviceName(state(), draft, 5_000)).toEqual({ ok: false, notice: TOO_LONG });
  });

  it('keeps a 64-character name and accepts 63 characters plus a trailing space as 63', () => {
    expect(applyDeviceName(state(), 'a'.repeat(64), 5_000)).toMatchObject({ ok: true, state: { pendingRename: { name: 'a'.repeat(64), at: 5_000 } } });
    expect(applyDeviceName(state(), 'a'.repeat(63) + ' ', 5_000)).toMatchObject({ ok: true, state: { pendingRename: { name: 'a'.repeat(63), at: 5_000 } } });
  });

  it('stores a pending rename stamped with the apply time and leaves the agreed name alone', () => {
    const result = applyDeviceName(state(), '  Desk  Mac ', 5_000);
    expect(result).toMatchObject({ ok: true, state: { deviceName: 'Old name', nameAt: 100, pendingRename: { name: 'Desk Mac', at: 5_000 } } });
  });
});

describe('syncDeviceName', () => {
  it('sends an online Apply once and records the agreed nameAt', async () => {
    const fake = fakeTransport({ PUT: [{ status: 204 }], GET: [{ status: 200, json: { name: 'Desk Mac', nameAt: 5_000 } }] });
    const next = await syncDeviceName(state({ pendingRename: { name: 'Desk Mac', at: 5_000 } }), LINK, fake.transport);
    expect(next).toEqual({ deviceName: 'Desk Mac', nameAt: 5_000 });
    expect(puts(fake)).toHaveLength(1);
    expect(puts(fake)[0]).toMatchObject({ url: URL_NAME, headers: { Authorization: BASIC } });
    expect(JSON.parse(puts(fake)[0]!.body!)).toEqual({ name: 'Desk Mac', at: 5_000 });
  });

  it('keeps an offline Apply pending, then sends it once on the next cycle', async () => {
    const fake = fakeTransport({ PUT: ['offline', { status: 204 }], GET: [{ status: 200, json: { name: 'Desk Mac', nameAt: 5_000 } }] });
    const first = await syncDeviceName(state({ pendingRename: { name: 'Desk Mac', at: 5_000 } }), LINK, fake.transport);
    expect(first.pendingRename).toEqual({ name: 'Desk Mac', at: 5_000 });
    expect(gets(fake)).toHaveLength(0);
    const second = await syncDeviceName(first, LINK, fake.transport);
    expect(second).toEqual({ deviceName: 'Desk Mac', nameAt: 5_000 });
    expect(puts(fake)).toHaveLength(2);
  });

  it('never sends a pending name over 64 code points and drops it', async () => {
    const fake = fakeTransport({ PUT: [{ status: 204 }] });
    const next = await syncDeviceName(state({ pendingRename: { name: 'a'.repeat(65), at: 5_000 } }), LINK, fake.transport);
    expect(puts(fake)).toHaveLength(0);
    expect(next).toEqual({ deviceName: 'Old name', nameAt: 100 });
  });

  it('adopts the Slatio name on 409 stale_rename and clears the pending rename', async () => {
    const fake = fakeTransport({ PUT: [{ status: 409, json: { error: 'stale_rename', name: 'Slatio name', nameAt: 9_000 } }] });
    const next = await syncDeviceName(state({ pendingRename: { name: 'Desk Mac', at: 5_000 } }), LINK, fake.transport);
    expect(next).toEqual({ deviceName: 'Slatio name', nameAt: 9_000 });
  });

  it('does not adopt a server name over 64 code points', async () => {
    const fake = fakeTransport({ GET: [{ status: 200, json: { name: 'a'.repeat(65), nameAt: 9_000 } }] });
    expect(await syncDeviceName(state(), LINK, fake.transport)).toEqual(state());
  });

  it('adopts a newer Slatio nameAt on pull when nothing is pending', async () => {
    const fake = fakeTransport({ GET: [{ status: 200, json: { name: 'Renamed in Slatio', nameAt: 9_000 } }] });
    expect(await syncDeviceName(state(), LINK, fake.transport)).toEqual({ deviceName: 'Renamed in Slatio', nameAt: 9_000 });
  });

  it('does not overwrite a pending local rename with an older Slatio value', async () => {
    const fake = fakeTransport({ PUT: [{ status: 503 }], GET: [{ status: 200, json: { name: 'Older', nameAt: 50 } }] });
    const pending = state({ deviceName: 'Desk Mac', pendingRename: { name: 'Desk Mac', at: 5_000 } });
    expect(await syncDeviceName(pending, LINK, fake.transport)).toBe(pending);
    expect(gets(fake)).toHaveLength(0);
  });

  it('sends only the latest of two offline renames', async () => {
    const fake = fakeTransport({ PUT: [{ status: 204 }], GET: [{ status: 200, json: { name: 'B', nameAt: 2_000 } }] });
    const a = applyDeviceName(state(), 'A', 1_000);
    const b = applyDeviceName(a.ok ? a.state : state(), 'B', 2_000);
    expect(b.ok).toBe(true);
    await syncDeviceName(b.ok ? b.state : state(), LINK, fake.transport);
    expect(puts(fake)).toHaveLength(1);
    expect(JSON.parse(puts(fake)[0]!.body!)).toEqual({ name: 'B', at: 2_000 });
  });

  it('404 keeps the agreed name, drops the pending rename and stops', async () => {
    const fake = fakeTransport({ PUT: [{ status: 404, json: { error: 'pair_unavailable' } }] });
    const next = await syncDeviceName(state({ pendingRename: { name: 'Desk Mac', at: 5_000 } }), LINK, fake.transport);
    expect(next).toEqual({ deviceName: 'Old name', nameAt: 100 });
    expect(fake.requests).toHaveLength(1);
  });

  it('400 keeps the agreed name and drops the refused pending rename', async () => {
    const fake = fakeTransport({ PUT: [{ status: 400, json: { error: 'bad_request' } }] });
    expect(await syncDeviceName(state({ pendingRename: { name: 'Desk Mac', at: 5_000 } }), LINK, fake.transport)).toEqual({ deviceName: 'Old name', nameAt: 100 });
  });

  it.each([401, 429])('%i keeps the pending rename and sends at most once per sync cycle', async status => {
    const fake = fakeTransport({ PUT: [{ status }] });
    const pending = state({ pendingRename: { name: 'Desk Mac', at: 5_000 } });
    const first = await syncDeviceName(pending, LINK, fake.transport);
    expect(first).toBe(pending);
    expect(gets(fake)).toHaveLength(0);
    expect(puts(fake)).toHaveLength(1);
    // One more cycle sends once more; no loop inside one cycle.
    await syncDeviceName(first, LINK, fake.transport);
    expect(puts(fake)).toHaveLength(2);
  });

  it('never logs the password, the name, or the request body', async () => {
    const lines: string[] = [];
    const fake = fakeTransport({ PUT: [{ status: 401 }, { status: 429 }, { status: 400 }], GET: [{ status: 200, json: { name: 'Server Name', nameAt: 9_000 } }] });
    const log = (event: string, fields: { status: number }) => lines.push(JSON.stringify([event, fields]));
    const pending = state({ pendingRename: { name: 'Desk Mac', at: 5_000 } });
    await syncDeviceName(pending, LINK, fake.transport, log);
    await syncDeviceName(pending, LINK, fake.transport, log);
    await syncDeviceName(pending, LINK, fake.transport, log);
    await syncDeviceName(state(), LINK, fake.transport, log);
    const logged = lines.join('\n');
    expect(logged).toContain('rename.put');
    expect(logged).not.toContain('fake-pass-123');
    expect(logged).not.toContain('Desk Mac');
    expect(logged).not.toContain('Server Name');
  });
});

describe('settleRename (merge after a send)', () => {
  it('applies the send result when no Apply came in during the send', () => {
    const sent = { name: 'Desk Mac', at: 5_000 };
    expect(settleRename(state({ pendingRename: sent }), sent, { deviceName: 'Desk Mac', nameAt: 5_000 })).toEqual({ deviceName: 'Desk Mac', nameAt: 5_000, pendingRename: undefined });
  });

  it('keeps a newer Apply made during the send', () => {
    const sent = { name: 'Desk Mac', at: 5_000 };
    const newer = { name: 'Laptop', at: 6_000 };
    const current = state({ pendingRename: newer });
    expect(settleRename(current, sent, { deviceName: 'Desk Mac', nameAt: 5_000 })).toEqual({ deviceName: 'Desk Mac', nameAt: 5_000, pendingRename: newer });
  });

  it('adopts a name fetched while nothing was pending, even when an Apply came in meanwhile', () => {
    const newer = { name: 'Laptop', at: 6_000 };
    const current = state({ pendingRename: newer });
    expect(settleRename(current, undefined, { deviceName: 'Renamed in Slatio', nameAt: 9_000 })).toEqual({ deviceName: 'Renamed in Slatio', nameAt: 9_000, pendingRename: newer });
  });
});

describe('renameBase (HTTPS only)', () => {
  it('uses https for a Slatio host and http only for loopback', () => {
    expect(renameBase('slatio.example')).toBe('https://slatio.example');
    expect(renameBase('127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(renameBase('localhost:9000')).toBe('http://localhost:9000');
    expect(renameBase('slatio.example/slatio')).toBe('https://slatio.example/slatio');
  });

  it('refuses a value that is not a plain host and path, and sends nothing', async () => {
    expect(renameBase('http://slatio.example')).toBeNull();
    for (const bad of ['slatio.example/path?x=1', 'slatio.example/path#x', 'user@slatio.example/path', 'slatio.example/a/../b', 'slatio.example\\path', '']) expect(renameBase(bad), bad).toBeNull();
    const fake = fakeTransport({});
    const pending = state({ pendingRename: { name: 'X', at: 1 } });
    expect(await syncDeviceName(pending, { ...LINK, pairingHost: 'slatio.example/path?x=1' }, fake.transport)).toBe(pending);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('device-local rename fields', () => {
  it('keeps a valid nameAt and pendingRename and drops malformed ones', () => {
    expect(sanitizeSettings({ nameAt: 42, pendingRename: { name: 'Desk', at: 7 } })).toMatchObject({ nameAt: 42, pendingRename: { name: 'Desk', at: 7 } });
    const bad = sanitizeSettings({ nameAt: -1, pendingRename: { name: '', at: 7 } });
    expect(bad.nameAt).toBe(0);
    expect(bad).not.toHaveProperty('pendingRename');
    expect(DEFAULT_SETTINGS.nameAt).toBe(0);
  });

  it('clearPairing clears nameAt and pendingRename with the connection fields', () => {
    let saved: any = null;
    clearPairing({
      secrets: { clear: () => undefined },
      settings: { ...DEFAULT_SETTINGS, vaultId: 'v', couchUrl: 'https://c', nameAt: 9, pendingRename: { name: 'X', at: 1 }, deviceName: 'X' },
      save: s => { saved = s; },
    });
    expect(saved).toMatchObject({ vaultId: '', couchUrl: '', deviceName: '', nameAt: 0 });
    expect(saved.pendingRename).toBeUndefined();
  });
});
