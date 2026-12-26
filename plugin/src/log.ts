import type { App } from 'obsidian';

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;
export interface LogIO {
  append(path: string, text: string): Promise<void>;
  size(path: string): Promise<number | null>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdirp(dir: string): Promise<void>;
}
export interface LoggerOptions {
  io: LogIO; dir: string; now?: () => number; level?: Level; maxBytes?: number;
  /** Total files kept, the current file included: slatio-sync.log plus .1 .. .(keep-1). Default 5. */
  keep?: number; flushMs?: number; mkId?: () => string; header?: LogFields;
}
export interface Logger {
  log(level: Level, ev: string, fields?: LogFields): void;
  debug(ev: string, fields?: LogFields): void;
  info(ev: string, fields?: LogFields): void;
  warn(ev: string, fields?: LogFields): void;
  error(ev: string, fields?: LogFields): void;
  child(baseFields: LogFields): Logger;
  span(ev: string, fields?: LogFields): { end(fields?: LogFields): void; fail(error: unknown, fields?: LogFields): void };
  flush(): Promise<void>;
  close(): Promise<void>;
  setLevel(level: Level): void;
  getStats(): { dropped: number; bufferedLines: number; bufferedBytes: number };
}

const levels: Level[] = ['debug', 'info', 'warn', 'error'];
const FLUSH_TIMEOUT_MS = 10_000;
const MAX_INPUT = 2000; // cut before redaction so the regexes never scan more
const MAX_OUT = 300;
const secretKey = /pass(word)?|passwd|pwd|pw|secret|token|authorization|auth|bearer|cookie|credential|private|apikey|api_key|jwk|^d$|key(s)?$|proof|bundle|ciphertext|ct$|dpk|spk|seal/i;
const authHeader = /(authorization["']?\s*[:=]\s*)(?:"[^"\r\n]*"|[^\r\n]+)/gi;
const freeSecret = /(password|passwd|pwd|secret|token|key|auth)(\s*[=:]\s*)\S+/gi;
const bareT = /(^|[^A-Za-z0-9_])t=\S+/g;
const base64Run = /[A-Za-z0-9+/_-]{40,}={0,2}/g;
const hexRun = /[0-9a-f]{32,}/gi;

// Userinfo becomes [redacted]; query and fragment are both cut at the first ? or #.
function redactUrl(url: string): string {
  const cut = url.search(/[?#]/);
  const base = (cut < 0 ? url : url.slice(0, cut)).replace(/\/\/[^/@\s]*@/, '//[redacted]@');
  return cut < 0 ? base : `${base}?[redacted]`;
}
function redact(value: string): string {
  return value
    .replace(/obsidian:\/\/slatio-sync\?[^\s"'<>]*/gi, 'obsidian://slatio-sync?[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, redactUrl)
    .replace(authHeader, '$1[redacted]')
    .replace(freeSecret, '$1$2[redacted]')
    .replace(bareT, '$1t=[redacted]')
    .replace(base64Run, '[redacted]')
    .replace(hexRun, '[redacted]');
}
function safeString(value: string, limit = MAX_OUT): string {
  return redact(value.slice(0, MAX_INPUT)).slice(0, limit);
}
// ev and cid appear in every line: keep them to a small charset, and drop cids that look like tokens.
const safeEv = (ev: string) => String(ev).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64) || '_';
function safeCid(cid: string): string {
  const clean = String(cid).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64);
  return /[A-Za-z0-9]{32,}/.test(clean) ? '[redacted]' : clean;
}
function serializeError(error: Error): LogFields {
  const out: LogFields = { name: safeString(error.name, 200), message: safeString(error.message, 200) };
  const code = (error as Error & { code?: unknown }).code;
  const status = (error as Error & { status?: unknown }).status;
  if (typeof code === 'string' || typeof code === 'number') out.code = code;
  if (typeof status === 'string' || typeof status === 'number') out.status = status;
  return out;
}
function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return safeString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (typeof value !== 'object') return undefined;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[bytes ${value.byteLength}]`;
  if (value instanceof Error) return serializeError(value);
  if (depth >= 3) return '[depth limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      let json: unknown;
      try { json = toJSON.call(value); } catch { return '[unreadable]'; }
      return sanitizeValue(json, depth + 1, seen);
    }
    if (Array.isArray(value)) return value.slice(0, 20).map(v => sanitizeValue(v, depth + 1, seen));
    const out: LogFields = {};
    for (const key of Object.keys(value).slice(0, 100)) {
      if (secretKey.test(key)) { out[key] = '[redacted]'; continue; }
      try { out[key] = sanitizeValue((value as LogFields)[key], depth + 1, seen); }
      catch { out[key] = '[unreadable]'; }
    }
    return out;
  } finally { seen.delete(value); }
}
export function sanitize(fields: unknown, depth = 0): unknown {
  try { return sanitizeValue(fields, depth, new WeakSet<object>()); }
  catch { return '[unreadable]'; }
}

export function createLogger(options: LoggerOptions): Logger {
  const { io, dir } = options;
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const keep = Math.max(1, options.keep ?? 5);
  const flushMs = options.flushMs ?? 1000;
  let threshold = options.level ?? 'info';
  let queue: string[] = [];
  let queueBytes = 0;
  let dropped = 0; // total lines lost, reported by getStats
  let pending = 0; // lines lost since the last successful write, announced by one log.dropped line
  let closed = false;
  let running: Promise<void> | undefined; // the one flush in flight, if any
  const path = `${dir.replace(/\/$/, '')}/slatio-sync.log`;
  const bytesOf = (s: string) => new TextEncoder().encode(s).length;
  const guard = (fn: () => void) => { try { fn(); } catch { dropped++; } };
  const makeLine = (lvl: Level, ev: string, fields: LogFields = {}, cid?: string, dur?: number): string => {
    const safe = sanitize(fields);
    const record: LogFields = {
      ...(safe && typeof safe === 'object' && !Array.isArray(safe) ? safe as LogFields : {}),
      ts: new Date(now()).toISOString(), lvl, ev: safeEv(ev),
    };
    if (cid !== undefined) record.cid = safeCid(cid);
    if (dur !== undefined) record.dur = dur;
    return `${JSON.stringify(record)}\n`;
  };
  const enqueue = (line: string) => {
    queue.push(line); queueBytes += bytesOf(line);
    while (queue.length > 2000 || queueBytes > 512 * 1024) {
      const old = queue.shift(); if (old !== undefined) queueBytes -= bytesOf(old);
      dropped++; pending++;
    }
  };
  const write = async (text: string) => {
    await io.mkdirp(dir);
    const size = await io.size(path);
    if (size !== null && size + bytesOf(text) > maxBytes) {
      // Rotation keeps `keep` files in total: the current file plus .1 .. .(keep-1); the oldest is removed first.
      if (keep > 1 && await io.size(`${path}.${keep - 1}`) !== null) await io.remove(`${path}.${keep - 1}`);
      for (let i = keep - 1; i >= 1; i--) {
        const from = `${path}.${i}`, to = `${path}.${i + 1}`;
        if (await io.size(from) !== null) {
          await io.rename(from, to);
        }
      }
      if (await io.size(path) !== null) {
        if (keep <= 1) await io.remove(path); else await io.rename(path, `${path}.1`);
      }
      await io.append(path, makeLine('info', 'log.rotated', { version: options.header?.version, platform: options.header?.platform }));
    }
    await io.append(path, text);
  };
  // Takes the queue, writes it once. A write that outlives FLUSH_TIMEOUT_MS is abandoned and its lines counted.
  const writeBatch = async (): Promise<void> => {
    const lines = queue; queue = []; queueBytes = 0;
    const lost = pending;
    if (!lines.length && !lost) return;
    const text = lines.join('') + (lost ? makeLine('warn', 'log.dropped', { count: lost }) : '');
    let deadline: number | undefined;
    const timeout = new Promise<boolean>(resolve => { deadline = window.setTimeout(resolve, FLUSH_TIMEOUT_MS, false); });
    const attempt = (async () => {
      if (await io.size(path) === null) {
        await io.mkdirp(dir);
        await io.append(path, makeLine('info', 'log.start', options.header ?? {}));
      }
      await write(text);
      return true;
    })().catch(() => false);
    const ok = await Promise.race([attempt, timeout]);
    window.clearTimeout(deadline);
    if (ok) pending -= lost;
    else { dropped += lines.length; pending += lines.length; }
  };
  // Single-flight: a second call while a write is in progress gets the same promise.
  const flushNow = (): Promise<void> => {
    if (running) return running;
    const p: Promise<void> = writeBatch().catch(() => { dropped++; }).finally(() => { running = undefined; });
    running = p;
    return p;
  };
  const timer = window.setInterval(() => { void flushNow(); }, flushMs);
  const emit = (level: Level, ev: string, fields: LogFields | undefined, cid?: string, base?: LogFields) => {
    try {
      if (closed) { dropped++; return; }
      if (levels.indexOf(level) < levels.indexOf(threshold)) return;
      enqueue(makeLine(level, ev, { ...base, ...fields }, cid));
    } catch { dropped++; }
  };
  const makeSpan = (target: Logger, ev: string, fields: LogFields = {}) => {
    const start = now(); let ended = false;
    return {
      end(extra: LogFields = {}) { if (ended) return; ended = true; guard(() => target.info(ev, { ...fields, ...extra, dur: now() - start })); },
      fail(error: unknown, extra: LogFields = {}) { if (ended) return; ended = true; guard(() => target.error(ev, { ...fields, ...extra, error: sanitize(error), dur: now() - start })); },
    };
  };
  const spanOf = (target: Logger, ev: string, fields?: LogFields) => {
    try { return makeSpan(target, ev, fields); }
    catch { dropped++; return { end() {}, fail() {} }; }
  };
  const logger: Logger = {
    log: (level, ev, fields) => emit(level, ev, fields),
    debug: (ev, fields) => emit('debug', ev, fields),
    info: (ev, fields) => emit('info', ev, fields),
    warn: (ev, fields) => emit('warn', ev, fields),
    error: (ev, fields) => emit('error', ev, fields),
    child(baseFields) {
      try {
        const cid = typeof baseFields.cid === 'string' ? baseFields.cid : options.mkId?.();
        return makeScoped({ ...baseFields }, cid);
      } catch { dropped++; return logger; }
    },
    span: (ev, fields) => spanOf(logger, ev, fields),
    flush: flushNow,
    async close() {
      if (closed) { await running; return; }
      closed = true; // first, so lines logged while closing are rejected and counted
      window.clearInterval(timer);
      await running;
      await flushNow();
    },
    setLevel(level) { threshold = level; },
    getStats() { return { dropped, bufferedLines: queue.length, bufferedBytes: queueBytes }; },
  };
  function makeScoped(base: LogFields, cid?: string): Logger {
    const scope: Logger = {
      log: (level, ev, fields) => emit(level, ev, fields, cid, base),
      debug: (ev, fields) => emit('debug', ev, fields, cid, base),
      info: (ev, fields) => emit('info', ev, fields, cid, base),
      warn: (ev, fields) => emit('warn', ev, fields, cid, base),
      error: (ev, fields) => emit('error', ev, fields, cid, base),
      child(next) {
        try { return makeScoped({ ...base, ...next }, typeof next.cid === 'string' ? next.cid : cid); }
        catch { dropped++; return scope; }
      },
      span: (ev, fields) => spanOf(scope, ev, fields),
      flush: flushNow,
      close: () => logger.close(),
      setLevel: (level) => logger.setLevel(level),
      getStats: () => logger.getStats(),
    };
    return scope;
  }
  return logger;
}

export function obsidianLogIO(app: App): LogIO {
  const adapter = app.vault.adapter;
  return {
    async append(path, text) {
      if (await adapter.exists(path)) await adapter.append(path, text);
      else await adapter.write(path, text);
    },
    async size(path) { return (await adapter.stat(path))?.size ?? null; },
    async rename(from, to) { if (await adapter.exists(to)) await adapter.remove(to); await adapter.rename(from, to); },
    async remove(path) { if (await adapter.exists(path)) await adapter.remove(path); },
    async mkdirp(dir) { if (!await adapter.exists(dir)) await adapter.mkdir(dir); },
  };
}
