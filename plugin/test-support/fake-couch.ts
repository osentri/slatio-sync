import type { Transport } from '../src/transport.js';

type TimerApi = { set: typeof setTimeout; clear: typeof clearTimeout };
type Request = Parameters<Transport['request']>[0];
type Response = Awaited<ReturnType<Transport['request']>>;
type Doc = Record<string, unknown> & { _id: string; _rev: string };
type Change = { seq: number; id: string; rev: string };
type FaultKind = 'network' | '500' | 'timeout';
type Fault = { count: number; kind: FaultKind; filter?: (req: Request) => boolean };
type Drop = { count: number; filter?: (req: Request) => boolean };

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const json = (value: unknown): Response => ({ status: 200, json: value, text: JSON.stringify(value) });
const errorResponse = (status: number, error: string): Response => ({ status, json: { error }, text: JSON.stringify({ error }) });

/** In-memory, single-database CouchDB-shaped transport for acceptance tests. */
export class FakeCouch implements Transport {
  readonly calls: Array<{ method: Request['method']; path: string }> = [];
  readonly faults = {
    failNext: (count: number, kind: FaultKind, filter?: (req: Request) => boolean) => this.failNext(count, kind, filter),
    dropResponseNext: (count: number, filter?: (req: Request) => boolean) => this.dropResponseNext(count, filter),
  };
  readOnly = false;
  /** Writes a device may not make (403), as the server's guard during an epoch change. The authority is exempt. */
  guard?: ((id: string, doc: Record<string, unknown>) => boolean) | undefined;

  private readonly docs = new Map<string, Doc>();
  private readonly changesLog: Change[] = [];
  private readonly hidden = new Set<string>();
  private readonly failures: Fault[] = [];
  private readonly drops: Drop[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly hungRequests: Array<() => void> = [];
  private latencyMs = 0;
  private readonly timers: TimerApi;

  constructor(readonly dbName: string, options: { timers?: TimerApi } = {}) {
    this.timers = options.timers ?? { set: setTimeout, clear: clearTimeout };
  }

  failNext(count: number, kind: FaultKind, filter?: (req: Request) => boolean): void {
    this.failures.push({ count, kind, ...(filter ? { filter } : {}) });
  }

  dropResponseNext(count: number, filter?: (req: Request) => boolean): void {
    this.drops.push({ count, ...(filter ? { filter } : {}) });
  }

  setLatency(ms: number): void { this.latencyMs = Math.max(0, ms); }

  snapshot(): Record<string, Doc> {
    return Object.fromEntries([...this.docs].map(([id, doc]) => [id, clone(doc)]));
  }

  /** CouchDB _purge: the document and its history are gone. */
  purge(id: string): void { this.docs.delete(id); }

  withhold(id: string): void { this.hidden.add(id); }
  reveal(id: string): void { this.hidden.delete(id); }

  replayOld(id: string, doc: Record<string, unknown>): void {
    this.docs.set(id, { ...clone(doc), _id: id, _rev: String(doc._rev ?? this.docs.get(id)?._rev ?? '1-replay') });
  }

  request(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.calls.push({ method: req.method, path: `${url.pathname}${url.search}` });
    const faultIndex = this.findMatching(this.failures, req);
    if (faultIndex >= 0) {
      const fault = this.consume(this.failures, faultIndex);
      if (fault.kind === 'network') return Promise.reject(new Error('socket error'));
      if (fault.kind === '500') return Promise.resolve(errorResponse(500, 'internal_server_error'));
      return new Promise<Response>(resolve => this.hungRequests.push(() => { void this.runRequest(req).then(resolve); }));
    }

    const run = () => this.runRequest(req);
    if (!this.latencyMs) return run();
    return new Promise<Response>((resolve, reject) => {
      this.timers.set(() => { void run().then(resolve, reject); }, this.latencyMs);
    });
  }

  releaseHung(): void {
    for (const release of this.hungRequests.splice(0)) release();
  }

  private runRequest(req: Request): Promise<Response> {
    return this.execute(req).then(response => {
      const dropIndex = this.findMatching(this.drops, req);
      if (dropIndex >= 0) {
        this.consume(this.drops, dropIndex);
        throw new Error('socket closed before response');
      }
      return response;
    });
  }

  private async execute(req: Request): Promise<Response> {
    if (!req.headers?.Authorization?.startsWith('Basic ')) return errorResponse(401, 'unauthorized');
    if (this.readOnly && req.method === 'PUT') return errorResponse(403, 'forbidden');

    const url = new URL(req.url);
    const segments = url.pathname.split('/').filter(Boolean);
    let decodedDb: string;
    try { decodedDb = decodeURIComponent(segments[0] ?? ''); } catch { return errorResponse(400, 'bad_request'); }
    if (decodedDb !== this.dbName) return errorResponse(404, 'not_found');
    if (segments[1] === '_all_docs' && req.method === 'POST') return this.allDocs(req);
    if (segments[1] === '_all_docs' && req.method === 'GET') {
      const start = JSON.parse(url.searchParams.get('startkey') ?? '""') as string;
      const end = JSON.parse(url.searchParams.get('endkey') ?? '"\\uffff"') as string;
      const rows = [...this.docs].filter(([id]) => id >= start && id <= end && !this.hidden.has(id))
        .map(([id, doc]) => ({ id, key: id, value: { rev: doc._rev }, ...(url.searchParams.get('include_docs') === 'true' ? { doc: clone(doc) } : {}) }));
      return json({ total_rows: this.docs.size, offset: 0, rows });
    }
    if (segments[1] === '_changes' && req.method === 'GET') return this.getChanges(url);
    if (segments.length !== 2) return errorResponse(404, 'not_found');
    let id: string;
    try { id = decodeURIComponent(segments[1]!); } catch { return errorResponse(400, 'bad_request'); }
    if (req.method === 'GET') {
      const doc = this.docs.get(id);
      return !doc || this.hidden.has(id) ? errorResponse(404, 'not_found') : json(clone(doc));
    }
    if (req.method === 'PUT') {
      if (this.guard && req.headers.Authorization !== `Basic ${btoa('slatio:simulated')}` && this.guard(id, JSON.parse(req.body ?? '{}') as Record<string, unknown>)) return errorResponse(403, 'forbidden');
      return this.put(id, req.body);
    }
    return errorResponse(405, 'method_not_allowed');
  }

  private put(id: string, body: string | undefined): Response {
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(body ?? '');
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return errorResponse(400, 'bad_request');
      input = parsed as Record<string, unknown>;
    } catch { return errorResponse(400, 'bad_request'); }
    if (input._id !== id) return errorResponse(400, 'bad_request');
    const previous = this.docs.get(id);
    if (previous ? input._rev !== previous._rev : input._rev !== undefined) return errorResponse(409, 'conflict');
    const seq = this.changesLog.length + 1;
    const content = { ...input };
    delete content._rev;
    const rev = `${previous ? Number(previous._rev.split('-')[0]) + 1 : 1}-${hash(JSON.stringify(content) + String(previous?._rev ?? ''))}`;
    const doc = { ...content, _id: id, _rev: rev } as Doc;
    this.docs.set(id, doc);
    this.changesLog.push({ seq, id, rev });
    for (const wake of [...this.waiters]) { this.waiters.delete(wake); wake(); }
    return { status: 201, json: { ok: true, id, rev }, text: JSON.stringify({ ok: true, id, rev }) };
  }

  private allDocs(req: Request): Response {
    let keys: unknown;
    try { keys = (JSON.parse(req.body ?? '{}') as { keys?: unknown }).keys; } catch { return errorResponse(400, 'bad_request'); }
    if (!Array.isArray(keys)) return errorResponse(400, 'bad_request');
    // As CouchDB: bodies only with include_docs=true.
    const withDocs = new URL(req.url).searchParams.get('include_docs') === 'true';
    const rows = keys.map((key: unknown) => {
      if (typeof key !== 'string') return { key, error: 'not_found' };
      const doc = this.docs.get(key);
      return !doc || this.hidden.has(key) ? { key, error: 'not_found' } : { id: key, key, value: { rev: doc._rev }, ...(withDocs ? { doc: clone(doc) } : {}) };
    });
    return json({ total_rows: this.docs.size, offset: 0, rows });
  }

  private async getChanges(url: URL): Promise<Response> {
    const sinceParam = url.searchParams.get('since') ?? '0';
    const since = sinceParam === 'now' ? this.head() : cursor(sinceParam);
    const limitParam = Number(url.searchParams.get('limit'));
    const limit = url.searchParams.has('limit') && Number.isFinite(limitParam) && limitParam > 0 ? Math.floor(limitParam) : Infinity;
    const results = () => this.visibleChanges(since, limit);
    let rows = results();
    if (rows.length === 0 && url.searchParams.get('feed') === 'longpoll') {
      const timeout = Math.max(0, Number(url.searchParams.get('timeout')) || 0);
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.timers.clear(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const wake = () => { if (results().length) finish(); };
        const timer = this.timers.set(finish, timeout);
        this.waiters.add(wake);
      });
      rows = results();
    }
    const lastSeq = rows.length ? rows[rows.length - 1]!.seq : since;
    return json({ results: rows, last_seq: `${lastSeq}-fake` });
  }

  private visibleChanges(since: number, limit: number): Array<{ seq: number; id: string; changes: Array<{ rev: string }>; doc: Doc }> {
    const latest = new Map<string, Change>();
    for (const change of this.changesLog) if (change.seq > since && !this.hidden.has(change.id)) latest.set(change.id, change);
    return [...latest.values()].sort((a, b) => a.seq - b.seq).slice(0, limit).flatMap(change => {
      const doc = this.docs.get(change.id);
      return doc ? [{ seq: change.seq, id: change.id, changes: [{ rev: change.rev }], doc: clone(doc) }] : [];
    });
  }

  private head(): number { return this.changesLog.at(-1)?.seq ?? 0; }
  private findMatching<T extends { count: number; filter?: (req: Request) => boolean }>(queue: T[], req: Request): number {
    return queue.findIndex(item => item.count > 0 && (!item.filter || item.filter(req)));
  }
  private consume<T extends { count: number }>(queue: T[], index: number): T {
    const item = queue[index]!;
    item.count--;
    if (item.count === 0) queue.splice(index, 1);
    return item;
  }
}

function cursor(value: string): number {
  if (value === '0' || value === '') return 0;
  const match = /^(\d+)(?:-fake)?$/.exec(value);
  return match ? Number(match[1]) : 0;
}

function hash(value: string): string {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) result = Math.imul(result ^ value.charCodeAt(index), 0x01000193);
  return (result >>> 0).toString(16);
}
