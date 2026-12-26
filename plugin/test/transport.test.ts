import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransportTimeoutError, withTimeout } from '../src/transport.js';
import type { Transport } from '../src/transport.js';

const result = { status: 200, json: { ok: true }, text: '{"ok":true}' };

afterEach(() => vi.useRealTimers());

describe('withTimeout', () => {
  it('returns an early response and clears its timer', async () => {
    vi.useFakeTimers();
    const transport: Transport = { request: async () => result };
    await expect(withTimeout(transport, 100).request({ url: 'https://example.test', method: 'GET' })).resolves.toEqual(result);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects when the request does not settle before the timeout', async () => {
    vi.useFakeTimers();
    const transport: Transport = { request: () => new Promise(() => {}) };
    const pending = withTimeout(transport, 25).request({ url: 'https://secret.test/path', method: 'GET' });
    const rejection = expect(pending).rejects.toBeInstanceOf(TransportTimeoutError);
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });

  it('ignores a late inner result after timeout', async () => {
    vi.useFakeTimers();
    let resolve!: (value: typeof result) => void;
    const transport: Transport = { request: () => new Promise(resolveInner => { resolve = resolveInner; }) };
    const pending = withTimeout(transport, 10).request({ url: 'https://example.test', method: 'GET' });
    const rejection = expect(pending).rejects.toMatchObject({ name: 'TransportTimeoutError', message: 'request timed out' });
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
    resolve(result);
    await Promise.resolve();
  });

  it('does not include the URL in the timeout error', async () => {
    vi.useFakeTimers();
    const url = 'https://private.example/secret';
    const transport: Transport = { request: () => new Promise(() => {}) };
    const pending = withTimeout(transport, 5).request({ url, method: 'GET' });
    const errorPromise: Promise<Error> = pending.then(() => { throw new Error('expected timeout'); }, error => error as Error);
    await vi.advanceTimersByTimeAsync(5);
    const error = await errorPromise;
    expect(error.message).toBe('request timed out');
    expect(error.message).not.toContain(url);
  });

  it('uses a per-request timeout override', async () => {
    vi.useFakeTimers();
    const transport: Transport = { request: () => new Promise(() => {}) };
    const pending = withTimeout(transport, 100).request({ url: 'https://example.test', method: 'GET', timeoutMs: 7 });
    const rejection = expect(pending).rejects.toBeInstanceOf(TransportTimeoutError);
    await vi.advanceTimersByTimeAsync(7);
    await rejection;
  });
});

describe('withTimeout default timers', () => {
  // Obsidian's browser timers throw when called with another object as this; Node ignores this, so only this check catches it.
  it('works with the global timers when they reject a foreign this (Obsidian)', async () => {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const strict = function <T extends (...args: never[]) => unknown>(real: T) {
      return function (this: unknown, ...args: Parameters<T>) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        return (real as (...a: Parameters<T>) => unknown)(...args);
      };
    };
    globalThis.setTimeout = strict(realSet) as unknown as typeof setTimeout;
    globalThis.clearTimeout = strict(realClear) as unknown as typeof clearTimeout;
    try {
      const ok: Transport = { request: async () => result };
      await expect(withTimeout(ok, 50).request({ url: 'https://example.test', method: 'GET' })).resolves.toEqual(result);
      const hang: Transport = { request: () => new Promise(() => {}) };
      await expect(withTimeout(hang, 50).request({ url: 'https://example.test', method: 'GET' })).rejects.toBeInstanceOf(TransportTimeoutError);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });
});
