import { describe, expect, it, vi } from 'vitest';
import { createLogger, sanitize, type LogIO } from '../src/log.js';

function memoryIO(fail = false) {
  const files = new Map<string, string>();
  const io: LogIO = {
    async append(path, text) { if (fail) throw new Error('disk failure'); files.set(path, (files.get(path) ?? '') + text); },
    async size(path) { return files.has(path) ? new TextEncoder().encode(files.get(path)!).length : null; },
    async rename(from, to) { const v = files.get(from); if (v === undefined) throw new Error('missing'); files.set(to, v); files.delete(from); },
    async remove(path) { files.delete(path); },
    async mkdirp() {},
  };
  return { io, files };
}
const records = (content: string) => content.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

describe('logger', () => {
  it('writes JSONL with timestamp, filters levels, supports child cid and span duration', async () => {
    const { io, files } = memoryIO(); let now = 1000;
    const log = createLogger({ io, dir: 'logs', now: () => now, level: 'info', flushMs: 100000, header: { version: '1' }, mkId: () => 'cid1' });
    log.debug('ignored'); const child = log.child({ cid: 'trace', area: 'sync' }); child.info('http.request', { url: 'https://x.test/path?t=secret' });
    now += 12; const span = child.span('sync.push'); now += 9; span.end({ ok: true });
    await log.flush(); await log.close();
    const rows = records(files.get('logs/slatio-sync.log')!);
    expect(rows[0]).toMatchObject({ ev: 'log.start', version: '1' });
    expect(rows[1]).toMatchObject({ ev: 'http.request', cid: 'trace', area: 'sync', url: 'https://x.test/path?[redacted]' });
    expect(rows[2]).toMatchObject({ ev: 'sync.push', dur: 9, cid: 'trace' });
    expect(rows[2]?.ts).toBe(new Date(1021).toISOString());
  });

  it('flushes on timer and rotates, retaining newest files', async () => {
    vi.useFakeTimers();
    try {
      const { io, files } = memoryIO();
      const log = createLogger({ io, dir: 'd', maxBytes: 170, keep: 3, flushMs: 100, now: () => 0 });
      log.info('a', { message: 'x'.repeat(80) }); await vi.advanceTimersByTimeAsync(100);
      log.info('b', { message: 'y'.repeat(80) }); await vi.advanceTimersByTimeAsync(100);
      log.info('c', { message: 'z'.repeat(80) }); await vi.advanceTimersByTimeAsync(100);
      log.info('d', { message: 'w'.repeat(80) }); await vi.advanceTimersByTimeAsync(100);
      await log.close();
      expect(files.has('d/slatio-sync.log.2')).toBe(true);
      expect(files.has('d/slatio-sync.log.4')).toBe(false);
      expect(records(files.get('d/slatio-sync.log')!)[0]?.ev).toBe('log.rotated');
      expect(records(files.get('d/slatio-sync.log.1')!)[0]?.ev).toBe('log.rotated');
    } finally { vi.useRealTimers(); }
  });

  it('swallows IO failure and counts dropped lines', async () => {
    const { io } = memoryIO(true); const log = createLogger({ io, dir: 'd', flushMs: 100000 });
    log.info('event'); await log.flush();
    expect(log.getStats().dropped).toBeGreaterThan(0);
    await expect(log.close()).resolves.toBeUndefined();
  });

  it('sanitizes sensitive fields and values, bytes, nesting, long text, and errors', () => {
    const input = {
      password: 'p', token: 't', authorization: 'Bearer x', note: `token=${'A'.repeat(43)}`,
      url: 'https://example.test/path?t=abc', link: 'obsidian://slatio-sync?token=abc',
      bytes: new Uint8Array([1, 2, 3]), deep: { a: { b: { c: 'hidden' } } }, sampleText: 'q '.repeat(175),
      err: Object.assign(new Error('bad ' + 'B'.repeat(43)), { code: 'E1', status: 401 }),
    };
    const output = sanitize(input) as Record<string, unknown>;
    expect(output.password).toBe('[redacted]'); expect(output.token).toBe('[redacted]');
    expect(output.authorization).toBe('[redacted]'); expect(output.note).toBe('token=[redacted]');
    expect(output.url).toBe('https://example.test/path?[redacted]');
    expect(output.link).toBe('obsidian://slatio-sync?[redacted]'); expect(output.bytes).toBe('[bytes 3]');
    expect(JSON.stringify(output)).not.toContain('hidden'); expect((output.sampleText as string).length).toBe(300);
    expect(output.err).toMatchObject({ name: 'Error', message: 'bad [redacted]', code: 'E1', status: 401 });
  });

  it('removes token-like runs from generated message strings', () => {
    for (let n = 0; n < 200; n++) {
      const run = Array.from({ length: 43 + (n % 10) }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_- '[Math.floor(Math.random() * 65)] ?? 'A').join('');
      const result = JSON.stringify(sanitize({ message: `before ${run} after` }));
      expect(result).not.toMatch(/[A-Za-z0-9_-]{43,}/);
    }
  });
});

describe('logger hardening', () => {
  it('sanitizer survives cycles, deep arrays, throwing getters and toJSON', () => {
    const cyc: Record<string, unknown> = { a: 1 }; cyc.self = cyc;
    const getter = { ok: 1, get bad(): number { throw new Error('nope'); } };
    const toJ = { toJSON() { throw new Error('nope'); } };
    expect(sanitize(cyc)).toMatchObject({ a: 1, self: '[circular]' });
    expect(sanitize(getter)).toEqual({ ok: 1, bad: '[unreadable]' });
    expect(sanitize(toJ)).toBe('[unreadable]');
    expect(JSON.stringify(sanitize([[[[['deep']]]]]))).toContain('[depth limit]');
  });

  it('never throws from a logging call and counts the failure', () => {
    const { io } = memoryIO();
    const log = createLogger({ io, dir: 'd', flushMs: 100000, now: () => { throw new Error('clock'); } });
    expect(() => {
      log.info('x'); log.span('y').end(); log.span('y').fail(new Error('z'));
      log.child(null as never).info('w');
    }).not.toThrow();
    expect(log.getStats().dropped).toBeGreaterThan(0);
  });

  it('sanitizes a 120k-repeat URL-like string in under 200 ms', () => {
    const t0 = Date.now();
    sanitize('http://a'.repeat(120000));
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('redacts the widened key list', () => {
    const out = sanitize({
      pwd: 'a', passwd: 'b', jwk: { d: 'c' }, credential: 'e', private: 'f',
      apikey: 'g', api_key: 'h', bearer: 'i', d: 'j', proof: 'k',
    }) as Record<string, unknown>;
    expect(Object.values(out)).toEqual(Array(10).fill('[redacted]'));
  });

  it('redacts free-text secrets, URL userinfo and fragments, bare t= params and JSON Authorization', () => {
    expect(sanitize('password: hunter2 and auth=abc')).toBe('password: [redacted] and auth=[redacted]');
    expect(sanitize('https://user:pw@host.test/x')).toBe('https://[redacted]@host.test/x');
    expect(sanitize('https://a.test/p#frag')).toBe('https://a.test/p?[redacted]');
    expect(sanitize('x t=abc123 y')).toBe('x t=[redacted] y');
    expect(sanitize('{"Authorization":"Bearer abc"}')).not.toContain('abc');
  });

  it('redacts 40+ base64-alphabet runs and 32+ hex runs', () => {
    expect(sanitize('a abcdefghijklmnopqrstuvwxyz0123456789ABCD+/ b')).toBe('a [redacted] b');
    expect(sanitize('id deadbeefdeadbeefdeadbeefdeadbeef x')).toBe('id [redacted] x');
  });

  it('counts typed arrays, DataView and ArrayBuffer as bytes', () => {
    expect(sanitize({ a: new Int32Array(4), b: new ArrayBuffer(8), c: new DataView(new ArrayBuffer(4)) }))
      .toEqual({ a: '[bytes 16]', b: '[bytes 8]', c: '[bytes 4]' });
  });

  it('limits ev and cid to a safe charset and redacts token-like cids', async () => {
    const { io, files } = memoryIO();
    const log = createLogger({ io, dir: 'd', flushMs: 100000 });
    log.info('a b/c"d', {}); log.info('q'.repeat(100));
    log.child({ cid: 'A'.repeat(40) }).info('x.y');
    log.child({ cid: 'a-b.'.repeat(30) }).info('z');
    await log.close();
    const rows = records(files.get('d/slatio-sync.log')!);
    expect(rows.some(r => r.ev === 'a_b_c_d')).toBe(true);
    expect(rows.some(r => r.ev === 'q'.repeat(64))).toBe(true);
    expect(rows.find(r => r.ev === 'x.y')?.cid).toBe('[redacted]');
    expect(rows.find(r => r.ev === 'z')?.cid).toHaveLength(64);
  });

  it('rejects lines logged during close and counts them', async () => {
    const { io, files } = memoryIO();
    const log = createLogger({ io, dir: 'd', flushMs: 100000 });
    const closing = log.close();
    log.info('late');
    await closing;
    expect(log.getStats().dropped).toBe(1);
    expect(files.get('d/slatio-sync.log') ?? '').not.toContain('late');
  });

  it('announces lines lost to IO failure in one log.dropped line on the next good write', async () => {
    let failing = true;
    const files = new Map<string, string>();
    const io: LogIO = {
      async append(path, text) { if (failing) throw new Error('disk'); files.set(path, (files.get(path) ?? '') + text); },
      async size(path) { return files.has(path) ? files.get(path)!.length : null; },
      async rename() {}, async remove() {}, async mkdirp() {},
    };
    const log = createLogger({ io, dir: 'd', flushMs: 100000 });
    log.info('lost'); await log.flush();
    failing = false;
    log.info('kept'); await log.flush();
    const rows = records(files.get('d/slatio-sync.log')!);
    expect(rows.filter(r => r.ev === 'log.dropped')).toEqual([expect.objectContaining({ count: 1 })]);
    expect(rows.map(r => r.ev)).toContain('kept');
    expect(rows.map(r => r.ev)).not.toContain('lost');
  });

  it('single-flights flush and abandons a write that hangs for more than 10 s', async () => {
    vi.useFakeTimers();
    try {
      const io: LogIO = {
        async append() { await new Promise(() => {}); },
        async size() { return null; }, async rename() {}, async remove() {}, async mkdirp() {},
      };
      const log = createLogger({ io, dir: 'd', flushMs: 100000 });
      log.info('a');
      const first = log.flush();
      log.info('b');
      expect(log.flush()).toBe(first);
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
      expect(log.getStats().dropped).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});
