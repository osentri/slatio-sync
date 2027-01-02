import type { Transport } from './transport.js';

export class CouchError extends Error {
  constructor(public readonly kind: 'auth' | 'forbidden' | 'conflict' | 'not-found' | 'server' | 'network' | 'bad-response', public readonly status?: number) {
    super(kind === 'server' ? 'CouchDB server error' : kind === 'network' ? 'CouchDB network error' : `CouchDB ${kind} error`);
    this.name = 'CouchError';
  }
  get retryable(): boolean { return isTransient(this); }
}

export function isTransient(err: unknown): boolean {
  return err instanceof CouchError && (err.kind === 'server' || err.kind === 'network');
}

export async function withRetry<T>(fn: () => Promise<T>, options: { tries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const tries = options.tries ?? 3;
  const sleep = options.sleep ?? (ms => new Promise(resolve => window.setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      if (!isTransient(error) || attempt + 1 >= tries) throw error;
      await sleep((options.baseMs ?? 100) * 2 ** attempt);
    }
  }
}

type CouchDoc = { _id: string; [key: string]: unknown };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function basicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

export class CouchClient {
  private readonly root: string;
  private readonly headers: Record<string, string>;

  constructor(private readonly options: { transport: Transport; baseUrl: string; db: string; username: string; password: string }) {
    this.root = `${options.baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(options.db)}`;
    this.headers = { Authorization: basicAuth(options.username, options.password), Accept: 'application/json', 'Content-Type': 'application/json' };
  }

  private async request<T>(url: string, method: 'GET' | 'POST' | 'PUT', body?: string, timeoutMs?: number): Promise<T> {
    let response;
    try { response = await this.options.transport.request({ url, method, headers: this.headers, ...(body === undefined ? {} : { body }), ...(timeoutMs === undefined ? {} : { timeoutMs }) }); }
    catch { throw new CouchError('network'); }
    const { status, json } = response;
    if (status < 200 || status >= 300) {
      const kind = status === 401 ? 'auth' : status === 403 ? 'forbidden' : status === 404 ? 'not-found' : status === 409 ? 'conflict' : status >= 500 ? 'server' : 'bad-response';
      throw new CouchError(kind, status);
    }
    if (isObject(json) && json.error === 'not_found') throw new CouchError('not-found', status);
    return json as T;
  }

  async getDoc<T extends CouchDoc = CouchDoc>(id: string): Promise<T | null> {
    try {
      const value = await this.request<unknown>(`${this.root}/${encodeURIComponent(id)}`, 'GET');
      if (!isObject(value) || value._id !== id) throw new CouchError('bad-response');
      return value as T;
    } catch (error) { if (error instanceof CouchError && error.kind === 'not-found') return null; throw error; }
  }

  async putDoc(doc: CouchDoc): Promise<{ rev: string }> {
    if (!doc || typeof doc._id !== 'string') throw new CouchError('bad-response');
    const value = await this.request<unknown>(`${this.root}/${encodeURIComponent(doc._id)}`, 'PUT', JSON.stringify(doc));
    if (!isObject(value) || typeof value.rev !== 'string') throw new CouchError('bad-response');
    return { rev: value.rev };
  }

  /** batch: keys per request. Chunk reads use a small one so each request finishes within the transport timeout on a slow link. */
  async docsByIds<T extends CouchDoc = CouchDoc>(ids: string[], batch = 100): Promise<Array<T | null>> {
    const found = new Map<string, T>();
    for (let offset = 0; offset < ids.length; offset += batch) {
      const keys = ids.slice(offset, offset + batch);
      const value = await this.request<unknown>(`${this.root}/_all_docs?include_docs=true`, 'POST', JSON.stringify({ keys }));
      if (!isObject(value) || !Array.isArray(value.rows)) throw new CouchError('bad-response');
      for (const row of value.rows as unknown[]) {
        // Missing keys come back as { key, error: 'not_found' } with no id, so key on doc._id.
        if (!isObject(row)) throw new CouchError('bad-response');
        if (isObject(row.doc) && typeof row.doc._id === 'string') found.set(row.doc._id, row.doc as T);
        else if (row.error !== undefined && row.error !== 'not_found') throw new CouchError('bad-response');
      }
    }
    return ids.map(id => found.get(id) ?? null);
  }

  /** The live documents whose id starts with `prefix`. */
  async docsByPrefix<T extends CouchDoc = CouchDoc>(prefix: string): Promise<T[]> {
    const query = new URLSearchParams({ include_docs: 'true', startkey: JSON.stringify(prefix), endkey: JSON.stringify(`${prefix}\ufff0`) });
    const value = await this.request<unknown>(`${this.root}/_all_docs?${query}`, 'GET');
    if (!isObject(value) || !Array.isArray(value.rows)) throw new CouchError('bad-response');
    return (value.rows as unknown[]).map(row => {
      if (!isObject(row) || !isObject(row.doc) || typeof row.doc._id !== 'string' || !row.doc._id.startsWith(prefix)) throw new CouchError('bad-response');
      return row.doc as T;
    });
  }

  /** The ids among these that name a live document. Asks for keys only, so no document body comes back. */
  async existingIds(ids: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const value = await this.request<unknown>(`${this.root}/_all_docs`, 'POST', JSON.stringify({ keys: ids.slice(offset, offset + 100) }));
      if (!isObject(value) || !Array.isArray(value.rows)) throw new CouchError('bad-response');
      for (const row of value.rows as unknown[]) {
        if (!isObject(row)) throw new CouchError('bad-response');
        if (row.error !== undefined) { if (row.error !== 'not_found') throw new CouchError('bad-response'); continue; }
        if (typeof row.id === 'string' && !(isObject(row.value) && row.value.deleted === true)) found.add(row.id);
      }
    }
    return found;
  }

  /** The ids the server answers not_found for: never stored, or purged. A deleted stub is not one of them. */
  async missingIds(ids: string[]): Promise<Set<string>> {
    const missing = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const keys = ids.slice(offset, offset + 100);
      const value = await this.request<unknown>(`${this.root}/_all_docs`, 'POST', JSON.stringify({ keys }));
      if (!isObject(value) || !Array.isArray(value.rows)) throw new CouchError('bad-response');
      for (const row of value.rows as unknown[]) {
        if (!isObject(row)) throw new CouchError('bad-response');
        if (row.error === 'not_found' && typeof row.key === 'string' && keys.includes(row.key)) missing.add(row.key);
      }
    }
    return missing;
  }

  async changes(options: { since: string | number; timeoutMs?: number; limit?: number; includeDocs?: boolean }): Promise<{ results: unknown[]; last_seq: string | number }> {
    const serverTimeout = options.timeoutMs ?? 25000;
    const query = new URLSearchParams({ feed: 'longpoll', since: String(options.since), timeout: String(serverTimeout), include_docs: String(options.includeDocs ?? true) });
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const value = await this.request<unknown>(`${this.root}/_changes?${query}`, 'GET', undefined, serverTimeout + 10000);
    if (!isObject(value) || !Array.isArray(value.results) || (typeof value.last_seq !== 'string' && typeof value.last_seq !== 'number')) throw new CouchError('bad-response');
    return { results: value.results, last_seq: value.last_seq };
  }
}
