#!/usr/bin/env node
// Summarize slatio-sync JSONL logs (current file plus rotations). Node builtins only.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// SLATIO_TEST_VAULT names the vault folder; without it the logs of the vault in the current directory are read.
export const DEFAULT_DIR = `${process.env.SLATIO_TEST_VAULT || '.'}/.obsidian/plugins/slatio-sync/logs`;
const BASE = 'slatio-sync.log';
// shortcut: scans .1..9 rotations, not just the .1..4 the default keep=5 writes; harmless, upgrade never needed
const MAX_ROTATIONS = 9;
const UNIT_MS = { m: 60e3, h: 3600e3, d: 86400e3 };

const isNum = v => typeof v === 'number' && Number.isFinite(v);
// A loop, not Math.max(...spread): spreading 100k+ values overflows the call stack.
function maxOf(values) { let m = -Infinity; for (const v of values) if (v > m) m = v; return m; }
const round1 = v => Math.round(v * 10) / 10;
const isErr = r => r.lvl === 'error' || r.error !== undefined || r.errorMessage !== undefined;
const isWarnErr = r => r.lvl === 'warn' || r.lvl === 'error';
const isOk = r => (typeof r.ok === 'boolean' ? r.ok : isNum(r.status) && r.status < 400);
const details = r => { const { ts, lvl, ev, ...rest } = r; return rest; };
const entry = r => ({ ts: r.ts, lvl: r.lvl, ev: r.ev, details: details(r) });
function errorMessage(r) {
  if (typeof r.errorMessage === 'string') return r.errorMessage;
  if (typeof r.error === 'string') return r.error;
  if (r.error && typeof r.error.message === 'string') return r.error.message;
  return '(no message)';
}

// Nearest-rank percentile: rank = ceil(p/100 * n), 1-based.
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

// "30m", "2h", "3d" relative to now, or any Date.parse-able ISO string. Returns epoch ms.
export function parseSince(value, now = Date.now()) {
  const m = /^(\d+)([mhd])$/.exec(value);
  if (m) return now - Number(m[1]) * UNIT_MS[m[2]];
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`bad --since value: ${value}`);
  return t;
}

// Ignores blank lines; counts anything that is not a JSON object with a valid ts and string ev.
export function parseLines(text) {
  const records = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { malformed++; continue; }
    const ok = rec && typeof rec === 'object' && !Array.isArray(rec)
      && typeof rec.ev === 'string' && typeof rec.ts === 'string' && !Number.isNaN(Date.parse(rec.ts));
    if (ok) records.push(rec); else malformed++;
  }
  return { records, malformed };
}

export function summarize(records, opts = {}) {
  const { since, ev, tail = 20, malformed = 0, files = [] } = opts;
  const rows = records
    .filter(r => (since === undefined || Date.parse(r.ts) >= since) && (!ev || r.ev.startsWith(ev)))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const counts = (list, keyOf) => {
    const m = new Map();
    for (const x of list) { const k = keyOf(x); m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
  };

  const levels = Object.fromEntries(counts(rows, r => String(r.lvl)));
  const events = [...counts(rows, r => r.ev)]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 25)
    .map(([name, count]) => ({ ev: name, count }));
  const versions = [...counts(rows.filter(r => r.ev === 'log.start'), r => String(r.version ?? '(unknown)'))]
    .map(([version, count]) => ({ version, count }));

  const routes = new Map();
  for (const r of rows.filter(r => r.ev === 'http.request')) {
    const key = `${r.method ?? '?'} ${r.path ?? '?'}`;
    if (!routes.has(key)) routes.set(key, []);
    routes.get(key).push(r);
  }
  const http = [...routes].map(([route, rs]) => {
    const ms = rs.map(r => r.ms).filter(isNum);
    const statuses = Object.fromEntries(counts(rs, r => String(r.status)));
    return {
      route, count: rs.length,
      okPct: round1((100 * rs.filter(isOk).length) / rs.length),
      p50Ms: percentile(ms, 50), p95Ms: percentile(ms, 95),
      maxMs: ms.length ? maxOf(ms) : null, statuses,
    };
  }).sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));

  const groups = new Map();
  for (const r of rows.filter(isErr)) {
    const message = errorMessage(r);
    const key = `${r.ev}\u0000${message}`;
    const g = groups.get(key) ?? { ev: r.ev, message, count: 0, lastTs: r.ts };
    g.count++; g.lastTs = r.ts; // rows are time-sorted, so the last one wins
    groups.set(key, g);
  }
  const errors = [...groups.values()].sort((a, b) => b.count - a.count || a.ev.localeCompare(b.ev));

  const syncStat = name => {
    const rs = rows.filter(r => r.ev === name);
    const durs = rs.map(r => r.dur).filter(isNum);
    const total = field => rs.reduce((t, r) => t + (isNum(r[field]) ? r[field] : 0), 0);
    return {
      count: rs.length,
      avgMs: durs.length ? round1(durs.reduce((a, b) => a + b, 0) / durs.length) : null,
      p95Ms: percentile(durs, 95),
      applied: total('applied'), uploaded: total('uploaded'), conflicts: total('conflicts'),
    };
  };
  const sync = { pull: syncStat('sync.pull'), push: syncStat('sync.push') };

  const trustAlarms = rows
    .filter(r => /alarm/i.test(r.ev) || (/trust/i.test(r.ev) && isWarnErr(r)))
    .map(entry);
  const pairing = rows.filter(r => /^(pair\.|protocol\.open)/.test(r.ev)).map(entry);
  const warnErr = rows.filter(isWarnErr);
  const tailLines = tail > 0 ? warnErr.slice(-tail).map(entry) : [];

  const notices = {
    rotations: rows.filter(r => r.ev === 'log.rotated').length,
    droppedLines: rows.filter(r => r.ev === 'log.dropped').reduce((t, r) => t + (isNum(r.count) ? r.count : 0), 0),
  };

  return {
    range: rows.length ? { from: rows[0].ts, to: rows[rows.length - 1].ts } : { from: null, to: null },
    files,
    lines: { parsed: records.length, malformed, matched: rows.length },
    versions, levels, events, http, errors, sync, trustAlarms, pairing,
    tailLimit: tail, tail: tailLines, notices,
  };
}

const humanBytes = b => (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`);
const fmt = (v, digits = 0) => (isNum(v) ? v.toFixed(digits) : '-');
function table(head, rows) {
  if (!rows.length) return [];
  const all = [head, ...rows.map(r => r.map(String))];
  const widths = head.map((_, i) => maxOf(all.map(r => r[i].length)));
  return all.map(r => `  ${r.map((c, i) => c.padEnd(widths[i])).join('  ')}`.trimEnd());
}
const body = lines => (lines.length ? lines : ['  none']);
const lineOf = e => {
  const d = JSON.stringify(e.details);
  return `  ${e.ts}  ${String(e.lvl).padEnd(5)}  ${e.ev}${d === '{}' ? '' : `  ${d.slice(0, 160)}`}`;
};

export function formatSummary(s) {
  const out = ['slatio-sync log summary'];
  const section = (title, lines) => out.push('', title, ...lines);
  const range = s.range.from ? `${s.range.from} .. ${s.range.to}` : 'none';
  section('range:', [
    `  ${range}`,
    `  ${s.lines.matched} lines matched of ${s.lines.parsed} parsed; ${s.lines.malformed} malformed ignored`,
  ]);
  section('files (oldest first):', body(s.files.map(f => `  ${f.name}  ${humanBytes(f.bytes)}`)));
  section('versions (log.start):', body(s.versions.map(v => `  ${v.version}  x${v.count}`)));
  const levelText = Object.entries(s.levels).map(([k, v]) => `${k}=${v}`).join('  ');
  section('levels:', [`  ${levelText || 'none'}`]);
  section('events (top 25):', body(table(['ev', 'count'], s.events.map(e => [e.ev, e.count]))));
  section('http (method path):', body(table(
    ['route', 'count', 'ok%', 'p50ms', 'p95ms', 'maxms', 'statuses'],
    s.http.map(h => [
      h.route, h.count, fmt(h.okPct, 1), fmt(h.p50Ms), fmt(h.p95Ms), fmt(h.maxMs),
      Object.entries(h.statuses).map(([k, v]) => `${k}:${v}`).join(' '),
    ]),
  )));
  section('errors (ev + message):', body(table(
    ['ev', 'message', 'count', 'last'],
    s.errors.map(e => [e.ev, e.message, e.count, e.lastTs]),
  )));
  section('sync cycles:', ['pull', 'push'].map(k => {
    const c = s.sync[k];
    const ms = v => (isNum(v) ? `${v.toFixed(1)}ms` : '-');
    return `  sync.${k}  count=${c.count}  avg=${ms(c.avgMs)}  p95=${ms(c.p95Ms)}`
      + `  applied=${c.applied}  uploaded=${c.uploaded}  conflicts=${c.conflicts}`;
  }));
  section(`trust alarms (${s.trustAlarms.length}):`, body(s.trustAlarms.map(lineOf)));
  section('pairing timeline:', body(s.pairing.map(lineOf)));
  section(`last ${s.tailLimit} warn/error lines:`, body(s.tail.map(lineOf)));
  section('notices:', [`  rotations=${s.notices.rotations}  dropped lines=${s.notices.droppedLines}`]);
  return `${out.join('\n')}\n`;
}

// Oldest rotation first, current file last.
export function resolveFiles(target) {
  const abs = resolve(target);
  const isDir = existsSync(abs) && statSync(abs).isDirectory();
  const main = isDir ? join(abs, BASE) : abs.replace(/\.\d+$/, '');
  const rotated = [];
  for (let i = MAX_ROTATIONS; i >= 1; i--) rotated.push(`${main}.${i}`);
  return [...rotated, main].filter(p => existsSync(p) && statSync(p).isFile());
}

// Runs the CLI logic and returns the text to print. Throws on bad arguments or no files.
export function main(argv, now = Date.now()) {
  const o = { target: DEFAULT_DIR, since: undefined, ev: undefined, tail: 20, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--json') o.json = true;
    else if (a === '--since') o.since = parseSince(next(), now);
    else if (a === '--ev') o.ev = next();
    else if (a === '--tail') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0) throw new Error(`bad --tail value: ${argv[i]}`);
      o.tail = n;
    } else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else o.target = a;
  }
  const paths = resolveFiles(o.target);
  if (!paths.length) throw new Error(`no ${BASE} files at ${resolve(o.target)}`);
  const records = [];
  let malformed = 0;
  const files = paths.map(p => {
    const parsed = parseLines(readFileSync(p, 'utf8'));
    for (const r of parsed.records) records.push(r);
    malformed += parsed.malformed;
    return { name: basename(p), bytes: statSync(p).size };
  });
  const summary = summarize(records, { since: o.since, ev: o.ev, tail: o.tail, malformed, files });
  return o.json ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`log-summary: ${err.message}\n`);
    process.exitCode = 2;
  }
}
