import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// scripts/log-summary.mjs is plain JS kept outside tsc; the types below mirror the fields this test reads.
// @ts-expect-error untyped .mjs import, typed through LogSummaryModule
import * as logSummaryModule from '../scripts/log-summary.mjs';

type LogRecord = { ts: string; lvl: string; ev: string; [key: string]: unknown };
type Stat = { count: number; avgMs: number; p95Ms: number; applied: number; uploaded: number; conflicts: number };
type Summary = {
  range: { from: string; to: string } | null;
  lines: { parsed: number; malformed: number; matched: number };
  versions: { version: string; count: number }[];
  levels: Record<string, number>;
  events: { ev: string; count: number }[];
  http: { route: string; count: number; okPct: number; p50Ms: number; p95Ms: number; maxMs: number; statuses: Record<string, number> }[];
  errors: { ev: string; message: string; count: number; lastTs: string }[];
  sync: { pull: Stat; push: Stat };
  trustAlarms: LogRecord[];
  pairing: LogRecord[];
  tail: LogRecord[];
  notices: { rotations: number; droppedLines: number };
};
type LogSummaryModule = {
  percentile(values: number[], p: number): number | null;
  parseSince(value: string, now?: number): number;
  parseLines(text: string): { records: LogRecord[]; malformed: number };
  summarize(records: LogRecord[], opts?: { malformed?: number; tail?: number; since?: number; ev?: string; files?: { name: string; bytes: number }[] }): Summary;
  formatSummary(s: Summary): string;
  main(argv: string[], now?: number): string;
};
const { formatSummary, main, parseLines, parseSince, percentile, summarize } = logSummaryModule as unknown as LogSummaryModule;

const T0 = Date.parse('2026-11-24T09:00:00.000Z');
const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
const L = (m: number, lvl: string, ev: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: at(m), lvl, ev, ...fields });

// Rotated file (older): minutes 0..10, then one malformed line.
const ROTATED = [
  L(0, 'info', 'log.start', { version: '0.9.0', platform: 'darwin' }),
  L(1, 'info', 'http.request', { method: 'GET', path: '/v1/records', status: 200, bytes: 120, ms: 10, ok: true }),
  L(2, 'info', 'http.request', { method: 'GET', path: '/v1/records', status: 200, bytes: 120, ms: 20, ok: true }),
  L(3, 'warn', 'http.request', { method: 'GET', path: '/v1/records', status: 500, bytes: 0, ms: 30, ok: false, error: { name: 'Error', message: 'boom' } }),
  L(4, 'info', 'http.request', { method: 'POST', path: '/v1/push', status: 200, bytes: 50, ms: 100, ok: true }),
  L(5, 'info', 'sync.pull', { dur: 40, applied: 3, uploaded: 0, conflicts: 0 }),
  L(6, 'warn', 'trust.fingerprint', { peer: 'peer-a' }),
  L(7, 'info', 'pair.start', { cid: 'c1', step: 'link' }),
  L(8, 'info', 'protocol.open', { proto: 'v2' }),
  L(9, 'error', 'pair.fail', { stage: 'handshake', error: { name: 'Error', message: 'bad proof' } }),
  L(10, 'warn', 'log.dropped', { count: 4 }),
  'this line is not json',
].join('\n') + '\n';

// Current file (newest): minutes 11..18.
const CURRENT = [
  L(11, 'info', 'log.rotated', { version: '0.9.0' }),
  L(12, 'info', 'sync.push', { dur: 60, uploaded: 5, conflicts: 1 }),
  L(13, 'info', 'sync.push', { dur: 80, uploaded: 2, conflicts: 0 }),
  L(14, 'info', 'http.request', { method: 'GET', path: '/v1/records', status: 200, bytes: 90, ms: 40, ok: true }),
  L(15, 'error', 'sync.pull', { dur: 50, error: 'disk full' }),
  L(16, 'info', 'log.start', { version: '0.9.1', platform: 'darwin' }),
  L(17, 'error', 'trust.alarm', { reason: 'key changed' }),
  L(18, 'info', 'pair.done', { cid: 'c1' }),
].join('\n') + '\n';

const ALL = parseLines(ROTATED + CURRENT);

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-summary-'));
  writeFileSync(join(dir, 'slatio-sync.log.1'), ROTATED);
  writeFileSync(join(dir, 'slatio-sync.log'), CURRENT);
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('parseLines', () => {
  it('keeps valid records and counts malformed ones, skipping blanks', () => {
    const p = parseLines('{"ts":"2026-01-01T00:00:00.000Z","lvl":"info","ev":"a"}\n\nnot json\n[]\n{"ts":"nope","ev":"a"}\n{"ts":"2026-01-01T00:00:00.000Z"}\n');
    expect(p.records).toHaveLength(1);
    expect(p.malformed).toBe(4);
  });

  it('parses the full fixture: 19 valid lines, 1 malformed', () => {
    expect(ALL.records).toHaveLength(19);
    expect(ALL.malformed).toBe(1);
  });
});

describe('percentile (nearest rank)', () => {
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  it('matches known values on 1..10', () => {
    expect(percentile(ten, 50)).toBe(5);
    expect(percentile(ten, 95)).toBe(10);
    expect(percentile(ten, 10)).toBe(1);
    expect(percentile(ten, 100)).toBe(10);
    expect(percentile(ten, 0)).toBe(1);
  });
  it('sorts its input and handles tiny and empty arrays', () => {
    expect(percentile([3, 1, 2], 50)).toBe(2);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('parseSince', () => {
  const now = Date.parse('2026-11-24T10:00:00.000Z');
  it('accepts relative units and ISO strings', () => {
    expect(parseSince('30m', now)).toBe(now - 30 * 60_000);
    expect(parseSince('2h', now)).toBe(now - 2 * 3_600_000);
    expect(parseSince('2026-11-24T09:30:00.000Z', now)).toBe(Date.parse('2026-11-24T09:30:00.000Z'));
  });
  it('rejects garbage', () => {
    expect(() => parseSince('soon', now)).toThrow(/bad --since/);
  });
});

describe('summarize', () => {
  const s = summarize(ALL.records, { malformed: ALL.malformed, tail: 20 });

  it('reports the time range and line counts', () => {
    expect(s.range).toEqual({ from: at(0), to: at(18) });
    expect(s.lines).toEqual({ parsed: 19, malformed: 1, matched: 19 });
  });

  it('lists versions from log.start lines in order seen', () => {
    expect(s.versions).toEqual([{ version: '0.9.0', count: 1 }, { version: '0.9.1', count: 1 }]);
  });

  it('counts levels and the top events', () => {
    expect(s.levels).toEqual({ info: 13, warn: 3, error: 3 });
    expect(s.events[0]).toEqual({ ev: 'http.request', count: 5 });
    expect(s.events.map(e => e.ev)).toContain('sync.push');
  });

  it('builds the HTTP table per method and path', () => {
    const get = s.http.find(h => h.route === 'GET /v1/records')!;
    expect(get.count).toBe(4);
    expect(get.okPct).toBe(75);
    expect(get.p50Ms).toBe(20);
    expect(get.p95Ms).toBe(40);
    expect(get.maxMs).toBe(40);
    expect(get.statuses).toEqual({ '200': 3, '500': 1 });
    const post = s.http.find(h => h.route === 'POST /v1/push')!;
    expect(post).toMatchObject({ count: 1, okPct: 100, p50Ms: 100, p95Ms: 100, maxMs: 100 });
  });

  it('groups errors by event and message, using error strings, objects and a fallback', () => {
    expect(s.errors).toHaveLength(4);
    expect(s.errors.find(e => e.ev === 'http.request')).toMatchObject({ message: 'boom', count: 1, lastTs: at(3) });
    expect(s.errors.find(e => e.ev === 'sync.pull')).toMatchObject({ message: 'disk full', lastTs: at(15) });
    expect(s.errors.find(e => e.ev === 'trust.alarm')).toMatchObject({ message: '(no message)' });
  });

  it('aggregates sync cycles', () => {
    expect(s.sync.pull).toEqual({ count: 2, avgMs: 45, p95Ms: 50, applied: 3, uploaded: 0, conflicts: 0 });
    expect(s.sync.push).toEqual({ count: 2, avgMs: 70, p95Ms: 80, applied: 0, uploaded: 7, conflicts: 1 });
  });

  it('finds trust alarms and the ordered pairing timeline', () => {
    expect(s.trustAlarms.map(a => a.ev)).toEqual(['trust.fingerprint', 'trust.alarm']);
    expect(s.pairing.map(p => p.ev)).toEqual(['pair.start', 'protocol.open', 'pair.fail', 'pair.done']);
    expect(s.pairing[0]).toEqual({ ts: at(7), lvl: 'info', ev: 'pair.start', details: { cid: 'c1', step: 'link' } });
  });

  it('keeps the last N warn/error lines and counts notices', () => {
    expect(s.tail.map(t => t.ev)).toEqual(['http.request', 'trust.fingerprint', 'pair.fail', 'log.dropped', 'sync.pull', 'trust.alarm']);
    expect(summarize(ALL.records, { tail: 2 }).tail.map(t => t.ev)).toEqual(['sync.pull', 'trust.alarm']);
    expect(s.notices).toEqual({ rotations: 1, droppedLines: 4 });
  });

  it('filters by --since (cutoff ms) and by --ev prefix, keeping malformed counts', () => {
    const since = summarize(ALL.records, { since: Date.parse(at(11)), malformed: 1 });
    expect(since.range).toEqual({ from: at(11), to: at(18) });
    expect(since.lines).toEqual({ parsed: 19, malformed: 1, matched: 8 });
    expect(since.notices.droppedLines).toBe(0);

    const sync = summarize(ALL.records, { ev: 'sync.' });
    expect(sync.lines.matched).toBe(4);
    expect(sync.events.every(e => e.ev.startsWith('sync.'))).toBe(true);
  });
});

describe('formatSummary and main', () => {
  it('plain text contains every section', () => {
    const text = formatSummary(summarize(ALL.records, { malformed: 1, files: [{ name: 'slatio-sync.log', bytes: 10 }] }));
    for (const head of [
      'range:', 'files (oldest first):', 'versions (log.start):', 'levels:', 'events (top 25):',
      'http (method path):', 'errors (ev + message):', 'sync cycles:', 'trust alarms (2):',
      'pairing timeline:', 'last 20 warn/error lines:', 'notices:',
    ]) expect(text).toContain(head);
  });

  it('reads rotated files oldest first and emits the JSON shape', () => {
    const out = JSON.parse(main([dir, '--json'], Date.parse(at(20))));
    expect(Object.keys(out).sort()).toEqual([
      'errors', 'events', 'files', 'http', 'levels', 'lines', 'notices', 'pairing', 'range',
      'sync', 'tail', 'tailLimit', 'trustAlarms', 'versions',
    ]);
    expect(out.files.map((f: { name: string }) => f.name)).toEqual(['slatio-sync.log.1', 'slatio-sync.log']);
    expect(out.lines.malformed).toBe(1);
  });

  it('applies relative --since and --ev through the CLI path', () => {
    const since = JSON.parse(main([dir, '--json', '--since', '8m'], Date.parse(at(20))));
    expect(since.lines.matched).toBe(7); // minutes 12..18
    const ev = JSON.parse(main([dir, '--json', '--ev', 'sync', '--tail', '0']));
    expect(ev.lines.matched).toBe(4);
    expect(ev.tail).toEqual([]);
  });

  it('reads a log.9 rotation', () => {
    const d9 = mkdtempSync(join(tmpdir(), 'log-summary-9-'));
    try {
      writeFileSync(join(d9, 'slatio-sync.log.9'), `${L(0, 'info', 'log.start', { version: '0.1.0' })}\n`);
      const out = JSON.parse(main([d9, '--json']));
      expect(out.files.map((f: { name: string }) => f.name)).toEqual(['slatio-sync.log.9']);
    } finally { rmSync(d9, { recursive: true, force: true }); }
  });

  it('defaults the log directory under SLATIO_TEST_VAULT when it is set', async () => {
    vi.stubEnv('SLATIO_TEST_VAULT', '/vaults/Other');
    vi.resetModules();
    try {
      // @ts-expect-error untyped .mjs import
      const fresh = await import('../scripts/log-summary.mjs');
      expect(fresh.DEFAULT_DIR).toBe('/vaults/Other/.obsidian/plugins/slatio-sync/logs');
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  it('computes the max over 200k records without spreading them into Math.max', () => {
    const many = Array.from({ length: 200_000 }, (_, i) => ({
      ts: at(0), lvl: 'info', ev: 'http.request', method: 'GET', path: '/v1/x', status: 200, ms: i, ok: true,
    }));
    expect(summarize(many).http[0]?.maxMs).toBe(199_999);
  });

  it('rejects bad arguments and missing files', () => {
    expect(() => main([dir, '--bogus'])).toThrow(/unknown flag/);
    expect(() => main([dir, '--since'])).toThrow(/needs a value/);
    expect(() => main([dir, '--tail', '-1'])).toThrow(/bad --tail/);
    expect(() => main([join(dir, 'nope')])).toThrow(/no slatio-sync.log files/);
  });
});
