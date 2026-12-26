import { afterEach, describe, expect, it, vi } from 'vitest';
import { CouchClient } from '../src/couch.js';
import type { Transport } from '../src/transport.js';
import { FakeCouch } from '../test-support/fake-couch.js';

const db = 'vault db';
const clientFor = (transport: Transport) => new CouchClient({ transport, baseUrl: 'https://example.test', db, username: 'user', password: 'secret' });
const auth = { Authorization: 'Basic dXNlcjpzZWNyZXQ=' };
const request = (fake: FakeCouch, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => fake.request({
  url: `https://example.test/${encodeURIComponent(db)}${path}`,
  method,
  headers: auth,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

afterEach(() => vi.useRealTimers());

describe('FakeCouch', () => {
  it('creates, updates, and rejects stale revisions; encodes colon ids and returns 404', async () => {
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    expect(await client.getDoc('f:abc')).toBeNull();
    const first = await client.putDoc({ _id: 'f:abc', value: 1 });
    expect(first.rev).toMatch(/^1-[0-9a-f]+$/);
    expect(fake.calls[0]?.path).toBe('/vault%20db/f%3Aabc');
    const stored = await client.getDoc('f:abc');
    expect(stored).toMatchObject({ _id: 'f:abc', _rev: first.rev, value: 1 });
    const second = await client.putDoc({ ...stored!, value: 2 });
    expect(second.rev).toMatch(/^2-[0-9a-f]+$/);
    await expect(client.putDoc({ _id: 'f:abc', _rev: first.rev, value: 3 })).rejects.toMatchObject({ kind: 'conflict' });
    const missing = await request(fake, 'GET', '/missing');
    expect(missing).toMatchObject({ status: 404, json: { error: 'not_found' } });
  });

  it('returns real missing-row shapes and handles client chunks of 120 ids', async () => {
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    const ids = Array.from({ length: 119 }, (_, index) => `doc:${index}`);
    for (const id of ids) await client.putDoc({ _id: id, value: id });
    const direct = await request(fake, 'POST', '/_all_docs?include_docs=true', { keys: ['doc:0', 'absent', 'doc:1'] });
    expect(direct.json).toMatchObject({ rows: [
      { id: 'doc:0', key: 'doc:0', doc: { _id: 'doc:0' } },
      { key: 'absent', error: 'not_found' },
      { id: 'doc:1', key: 'doc:1', doc: { _id: 'doc:1' } },
    ] });
    expect((direct.json as { rows: unknown[] }).rows[1]).not.toHaveProperty('id');
    expect((direct.json as { rows: unknown[] }).rows[1]).not.toHaveProperty('doc');
    const result = await client.docsByIds([...ids, 'missing:doc']);
    expect(result).toHaveLength(120);
    expect(result[0]).toMatchObject({ _id: 'doc:0' });
    expect(result[119]).toBeNull();
    expect(fake.calls.filter(call => call.path.includes('_all_docs'))).toHaveLength(3);
    const chunks = fake.calls.filter(call => call.path.includes('_all_docs')).slice(1).map(call => call.path);
    expect(chunks).toHaveLength(2);
  });

  it('serves ordered latest changes, opaque cursors, limits, and now', async () => {
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    const a1 = await client.putDoc({ _id: 'a', value: 1 });
    await client.putDoc({ _id: 'b', value: 2 });
    await client.putDoc({ _id: 'a', _rev: a1.rev, value: 3 });
    const first = await client.changes({ since: 0, timeoutMs: 0 });
    expect(first.results.map(row => (row as { id: string }).id)).toEqual(['b', 'a']);
    expect(first.results[1]).toMatchObject({ seq: 3, changes: [{ rev: expect.stringMatching(/^2-/) }], doc: { value: 3 } });
    expect(first.last_seq).toBe('3-fake');
    const limited = await client.changes({ since: 0, timeoutMs: 0, limit: 1 });
    expect(limited.results).toHaveLength(1);
    expect(limited.last_seq).toBe('2-fake');
    const after = await client.changes({ since: '2-fake', timeoutMs: 0 });
    expect(after.results).toMatchObject([{ id: 'a', seq: 3, doc: { _id: 'a', value: 3 } }]);
    const now = await client.changes({ since: 'now', timeoutMs: 0 });
    expect(now.results).toEqual([]);
    expect(fake.calls.some(call => call.path.includes('include_docs=true'))).toBe(true);
  });

  it('waits until timeout for empty longpoll results and wakes when a document arrives', async () => {
    vi.useFakeTimers();
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    const emptyPending = client.changes({ since: 0, timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await emptyPending).toEqual({ results: [], last_seq: '0-fake' });

    const pending = client.changes({ since: 0, timeoutMs: 500 });
    await Promise.resolve();
    await client.putDoc({ _id: 'wake', value: true });
    await expect(pending).resolves.toMatchObject({ results: [{ id: 'wake', doc: { value: true } }], last_seq: '1-fake' });
  });

  it('requires Basic auth and forbids writes in read-only mode', async () => {
    const fake = new FakeCouch(db);
    const unauth = await fake.request({ url: `https://example.test/${encodeURIComponent(db)}/x`, method: 'GET' });
    expect(unauth).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
    fake.readOnly = true;
    const denied = await request(fake, 'PUT', '/x', { _id: 'x' });
    expect(denied).toMatchObject({ status: 403, json: { error: 'forbidden' } });
    expect(fake.snapshot()).toEqual({});
  });

  it('injects network, 500, hung, and lost-response faults', async () => {
    vi.useFakeTimers();
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    fake.faults.failNext(1, 'network');
    await expect(client.getDoc('net')).rejects.toMatchObject({ kind: 'network' });
    fake.faults.failNext(1, '500');
    await expect(client.getDoc('server')).rejects.toMatchObject({ kind: 'server', status: 500 });

    fake.faults.failNext(1, 'timeout', req => req.method === 'PUT');
    const hung = client.putDoc({ _id: 'hung', value: 1 });
    await Promise.resolve();
    fake.releaseHung();
    await expect(hung).resolves.toHaveProperty('rev');

    fake.faults.dropResponseNext(1, req => req.method === 'PUT');
    await expect(client.putDoc({ _id: 'lost', value: 2 })).rejects.toMatchObject({ kind: 'network' });
    expect(fake.snapshot()).toHaveProperty('lost');
  });

  it('supports latency and hiding then revealing a document', async () => {
    vi.useFakeTimers();
    const fake = new FakeCouch(db);
    const client = clientFor(fake);
    await client.putDoc({ _id: 'hidden', value: 1 });
    const old = await client.getDoc('hidden');
    const updated = await client.putDoc({ ...old!, value: 2 });
    expect(updated.rev).toMatch(/^2-/);
    fake.replayOld('hidden', old!);
    expect(await client.getDoc('hidden')).toMatchObject({ value: 1, _rev: old!._rev });
    fake.withhold('hidden');
    expect(await client.getDoc('hidden')).toBeNull();
    expect(await client.docsByIds(['hidden'])).toEqual([null]);
    const hiddenChanges = client.changes({ since: 0, timeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect((await hiddenChanges).results).toEqual([]);
    fake.reveal('hidden');
    expect(await client.getDoc('hidden')).toMatchObject({ value: 1 });
    fake.setLatency(20);
    const pending = client.getDoc('hidden');
    await vi.advanceTimersByTimeAsync(20);
    await expect(pending).resolves.toMatchObject({ _id: 'hidden' });
  });
});
