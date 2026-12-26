import { afterEach, describe, expect, it, vi } from 'vitest';
import { CouchClient, CouchError, isTransient, withRetry } from '../src/couch.js';
import { withTimeout } from '../src/transport.js';
import type { Transport } from '../src/transport.js';

class FakeTransport implements Transport {
  requests: Parameters<Transport['request']>[0][] = [];
  handler: Transport['request'] = async () => ({ status: 200, json: {}, text: '{}' });
  async request(req: Parameters<Transport['request']>[0]) {
    this.requests.push(req);
    return this.handler(req);
  }
}

const clientFor = (transport: FakeTransport) => new CouchClient({ transport, baseUrl: 'https://example.test/', db: 'vault db', username: 'user', password: 'sëcret' });

afterEach(() => vi.useRealTimers());

describe('CouchClient', () => {
  it('encodes document and database ids, sends auth and JSON', async () => {
    const transport = new FakeTransport();
    const client = clientFor(transport);
    transport.handler = async () => ({ status: 201, json: { rev: '2-a' }, text: '' });
    await client.putDoc({ _id: 'f:abc', value: 1 });
    expect(transport.requests[0]).toMatchObject({ method: 'PUT', url: 'https://example.test/vault%20db/f%3Aabc', body: '{"_id":"f:abc","value":1}' });
    expect(transport.requests[0]?.headers?.Authorization).toBe(`Basic ${btoa(new TextEncoder().encode('user:sëcret').reduce((s, b) => s + String.fromCharCode(b), ''))}`);
    expect(transport.requests[0]?.headers?.Authorization).not.toContain('sëcret');
  });

  it('returns null for a missing doc and maps conflicts', async () => {
    const transport = new FakeTransport(); const client = clientFor(transport);
    transport.handler = async () => ({ status: 404, json: { error: 'not_found' }, text: '' });
    expect(await client.getDoc('vault:header')).toBeNull();
    transport.handler = async () => ({ status: 409, json: {}, text: '' });
    await expect(client.putDoc({ _id: 'vault:header' })).rejects.toMatchObject({ kind: 'conflict' });
  });

  it('maps status, network, and malformed responses without exposing the password', async () => {
    const transport = new FakeTransport(); const client = clientFor(transport);
    for (const [status, kind] of [[401, 'auth'], [403, 'forbidden'], [503, 'server']] as const) {
      transport.handler = async () => ({ status, json: {}, text: '' });
      const error = await client.getDoc('x').then(() => { throw new Error('expected failure'); }, e => e as Error);
      expect(error).toMatchObject({ kind }); expect(error.message).not.toContain('sëcret');
    }
    transport.handler = async () => { throw new Error('password sëcret'); };
    const network = await client.getDoc('x').then(() => { throw new Error('expected failure'); }, e => e as Error);
    expect(network).toMatchObject({ kind: 'network' }); expect(network.message).not.toContain('sëcret');
    transport.handler = async () => ({ status: 200, json: undefined, text: 'not json' });
    const malformed = await client.getDoc('x').then(() => { throw new Error('expected failure'); }, e => e as Error);
    expect(malformed).toBeInstanceOf(CouchError); expect(malformed.message).not.toContain('sëcret');
  });

  it('chunks all-docs requests at 100 and fills missing rows with null', async () => {
    const transport = new FakeTransport(); const client = clientFor(transport); const ids = Array.from({ length: 205 }, (_, i) => `f:${i}`);
    transport.handler = async req => {
      const keys = JSON.parse(req.body ?? '{}').keys as string[];
      return { status: 200, json: { rows: keys.map((key, i) => i === 1 ? { key, error: 'not_found' } : { id: key, key, doc: { _id: key } }) }, text: '' };
    };
    const docs = await client.docsByIds(ids);
    expect(transport.requests.map(r => JSON.parse(r.body ?? '{}').keys.length)).toEqual([100, 100, 5]);
    expect(docs).toHaveLength(205); expect(docs[1]).toBeNull(); expect(docs[0]).toEqual({ _id: 'f:0' });
  });

  it('encodes changes cursor and query values', async () => {
    const transport = new FakeTransport(); const client = clientFor(transport);
    transport.handler = async () => ({ status: 200, json: { results: [], last_seq: 'opaque/next' }, text: '' });
    await client.changes({ since: 'opaque/seq +', timeoutMs: 1234, limit: 9 });
    expect(transport.requests[0]?.url).toBe('https://example.test/vault%20db/_changes?feed=longpoll&since=opaque%2Fseq+%2B&timeout=1234&include_docs=true&limit=9');
    expect(transport.requests[0]?.timeoutMs).toBe(11234);
  });

  it('gives changes a 35 second client timeout by default', async () => {
    const transport = new FakeTransport(); const client = clientFor(transport);
    transport.handler = async () => ({ status: 200, json: { results: [], last_seq: 1 }, text: '' });
    await client.changes({ since: 0 });
    expect(transport.requests[0]?.timeoutMs).toBe(35000);
  });

  it('maps a timed out transport request to a network error', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.handler = () => new Promise(() => {});
    const client = new CouchClient({ transport: withTimeout(transport, 10), baseUrl: 'https://example.test/', db: 'vault db', username: 'user', password: 'sëcret' });
    const pending = client.getDoc('x');
    const rejection = expect(pending).rejects.toMatchObject({ kind: 'network' });
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
  });
});

describe('withRetry', () => {
  it('retries transient failures up to three attempts with backoff', async () => {
    let calls = 0; const delays: number[] = [];
    const result = await withRetry(async () => { if (++calls < 3) throw new CouchError('server', 500); return 'ok'; }, { baseMs: 10, sleep: async ms => { delays.push(ms); } });
    expect(result).toBe('ok'); expect(calls).toBe(3); expect(delays).toEqual([10, 20]);
    expect(isTransient(new CouchError('network'))).toBe(true);
  });
  it('does not retry conflict or auth failures', async () => {
    for (const kind of ['conflict', 'auth'] as const) {
      let calls = 0;
      await expect(withRetry(async () => { calls++; throw new CouchError(kind); }, { sleep: async () => {} })).rejects.toMatchObject({ kind });
      expect(calls).toBe(1);
    }
  });
});
