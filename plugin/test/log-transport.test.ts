import { describe, expect, it } from 'vitest';
import { createLogger, type LogIO, type Logger } from '../src/log.js';
import { loggingTransport } from '../src/log-transport.js';
import type { Transport } from '../src/transport.js';

function setup(inner: Transport) {
  const files = new Map<string, string>();
  const io: LogIO = { async append(path, text) { files.set(path, (files.get(path) ?? '') + text); }, async size(path) { return files.has(path) ? files.get(path)!.length : null; }, async rename(a, b) { files.set(b, files.get(a)!); files.delete(a); }, async remove(path) { files.delete(path); }, async mkdirp() {} };
  const log = createLogger({ io, dir: 'logs', flushMs: 100000 });
  return { wrapped: loggingTransport(inner, log), async rows() { await log.close(); return (files.get('logs/slatio-sync.log') ?? '').trim().split('\n').map(line => JSON.parse(line)); } };
}

describe('loggingTransport', () => {
  it('logs successful responses with path only and response size', async () => {
    const h = setup({ async request() { return { status: 200, json: {}, text: 'hello' }; } });
    await h.wrapped.request({ url: 'https://user:token@example.test/path?q=secret', method: 'GET' });
    expect(await h.rows()).toContainEqual(expect.objectContaining({ ev: 'http.request', method: 'GET', path: '/path', status: 200, bytes: 5, ok: true }));
    expect(JSON.stringify(await h.rows())).not.toContain('token');
  });
  it('logs 400 responses as unsuccessful', async () => {
    const h = setup({ async request() { return { status: 400, json: {}, text: 'bad' }; } });
    await h.wrapped.request({ url: 'https://example.test/x', method: 'POST' });
    expect(await h.rows()).toContainEqual(expect.objectContaining({ ev: 'http.request', status: 400, ok: false }));
  });
  it('logs sanitized exceptions and rethrows the same error', async () => {
    const error = new Error(`secret ${'A'.repeat(43)}`);
    const h = setup({ async request() { throw error; } });
    await expect(h.wrapped.request({ url: 'https://example.test/x?t=secret', method: 'GET' })).rejects.toBe(error);
    expect(JSON.stringify(await h.rows())).not.toContain('A'.repeat(43));
  });
  it('keeps the transport error when span.fail itself throws', async () => {
    const error = new Error('transport down');
    const brokenLog = { span: () => ({ end() {}, fail() { throw new Error('log broke'); } }) } as unknown as Logger;
    const wrapped = loggingTransport({ async request() { throw error; } }, brokenLog);
    await expect(wrapped.request({ url: 'https://example.test/x', method: 'GET' })).rejects.toBe(error);
  });
});
