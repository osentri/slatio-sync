import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeQueue, pendingEvents, type QueuedChange } from '../src/watcher.js';

afterEach(() => vi.useRealTimers());

describe('ChangeQueue', () => {
  it('debounces repeated modifications', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(700);
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ kind: 'upsert', path: 'a.md' });
  });

  it('sends the delete after create then delete, and coalesces delete followed by create', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async (change: QueuedChange) => ({ change }));
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'create', path: 'a.md' }); queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3500);
    expect(handler.mock.calls.map(([change]) => change)).toEqual([{ kind: 'delete', path: 'a.md' }]);
    queue.notify({ kind: 'delete', path: 'b.md' }); queue.notify({ kind: 'create', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledWith({ kind: 'upsert', path: 'b.md' });
  });

  it('drops only matching content echoes and queues a real edit within one second', async () => {
    vi.useFakeTimers();
    let hash = 'our-write';
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler, hashOf: () => hash });
    queue.expectWrite('a.md', 'our-write');
    queue.notify({ kind: 'modify', path: 'a.md' });
    await queue.flush();
    expect(handler).not.toHaveBeenCalled();
    queue.expectWrite('a.md', 'our-write');
    hash = 'user-edit';
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('forces a matching expected write into the queue when requested', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler, hashOf: () => 'merged' });
    queue.expectWrite('a.md', 'merged');
    queue.notify({ kind: 'modify', path: 'a.md' });
    await queue.flush();
    expect(handler).not.toHaveBeenCalled();
    queue.expectWrite('a.md', 'merged');
    queue.notify({ kind: 'modify', path: 'a.md' }, { force: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('queues a revert after a mismatching edit clears the expected hash', async () => {
    vi.useFakeTimers();
    let hash = 'edit-y';
    const hashOf = vi.fn(() => hash);
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler, hashOf });
    queue.expectWrite('a.md', 'edit-x');
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1000);
    hash = 'edit-x';
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(500);
    expect(handler).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(hashOf).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('expires expected hashes after 60 seconds', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler, hashOf: () => 'our-write' });
    queue.expectWrite('a.md', 'our-write');
    await vi.advanceTimersByTimeAsync(60_001);
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('retries transient results after backoff and waits for a pull after conflict', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockResolvedValueOnce({ status: 'transient' }).mockResolvedValueOnce({ status: 'conflict' }).mockResolvedValue({ status: 'pushed' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(handler).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(handler).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(handler).toHaveBeenCalledTimes(2);
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('takes only due items and disposes timers and later notifications', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await queue.flush();
    expect(handler).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(1);
    queue.notify({ kind: 'modify', path: 'b.md' });
    queue.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    queue.notify({ kind: 'modify', path: 'c.md' });
    await queue.flush();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ignores unsafe vault paths', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => ({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: '.obsidian/app.json' });
    queue.notify({ kind: 'modify', path: '../outside' });
    await queue.flush();
    expect(handler).not.toHaveBeenCalled();
  });

  it('continues after handler errors and runs handlers serially', async () => {
    vi.useFakeTimers();
    let active = 0;
    let maximum = 0;
    const onResult = vi.fn();
    const handler = vi.fn(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active--;
      if (handler.mock.calls.length === 1) throw new Error('failure');
      return { status: 'pushed' };
    });
    const queue = new ChangeQueue({ handler, onResult });
    queue.notify({ kind: 'modify', path: 'a.md' });
    queue.notify({ kind: 'modify', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(maximum).toBe(1);
    expect(onResult).toHaveBeenNthCalledWith(1, undefined, expect.any(Error));
  });

  it('retries thrown handlers as transient failures', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ status: 'pushed' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(5000);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('keeps alarmed items stuck until retryNow', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockResolvedValueOnce({ status: 'alarm' }).mockResolvedValue({ status: 'pushed' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(queue.stuckCount()).toBe(1);
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('does not retry a delete after a newer create arrives during the attempt', async () => {
    vi.useFakeTimers();
    let finish!: (result: { status: string }) => void;
    const handler = vi.fn((change: QueuedChange) => change.kind === 'delete'
      ? new Promise<{ status: string }>(resolve => { finish = resolve; })
      : Promise.resolve({ status: 'pushed' }));
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    queue.notify({ kind: 'create', path: 'a.md' });
    await Promise.resolve();
    finish({ status: 'transient' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler.mock.calls.map(([change]) => change.kind)).toEqual(['delete', 'upsert']);
  });

  it('pairs delete and create only when hashes and sizes match', async () => {
    vi.useFakeTimers();
    const sizes: Record<string, number> = { 'old.md': 1, 'new.md': 2, 'empty-a': 0, 'empty-b': 3 };
    const handler = vi.fn(async (change: QueuedChange) => ({ change }));
    const queue = new ChangeQueue({ handler, hashOf: () => 'same', sizeOf: path => sizes[path] });
    queue.notify({ kind: 'delete', path: 'old.md' }); await queue.flush();
    queue.notify({ kind: 'create', path: 'new.md' }); await vi.advanceTimersByTimeAsync(1500);
    expect(handler).not.toHaveBeenCalledWith({ kind: 'rename', from: 'old.md', to: 'new.md' });
    queue.notify({ kind: 'delete', path: 'empty-a' }); await queue.flush();
    queue.notify({ kind: 'create', path: 'empty-b' }); await vi.advanceTimersByTimeAsync(1500);
    expect(handler).not.toHaveBeenCalledWith({ kind: 'rename', from: 'empty-a', to: 'empty-b' });
  });

  it('pairs deleted paths using last known sync fingerprints', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async (change: QueuedChange) => ({ change }));
    const queue = new ChangeQueue({
      handler,
      hashOf: () => 'same',
      sizeOf: path => path === 'new.md' ? 4 : undefined,
      lastKnown: path => path === 'old.md' ? { hash: 'same', size: 4 } : undefined,
    });
    queue.notify({ kind: 'delete', path: 'old.md' });
    await queue.flush();
    queue.notify({ kind: 'create', path: 'new.md' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(handler).toHaveBeenCalledWith({ kind: 'rename', from: 'old.md', to: 'new.md' });
  });

  it('does not read an over-limit file while hashing an event', async () => {
    vi.useFakeTimers();
    const io = { read: vi.fn(async (_path: string) => new Uint8Array([1])) };
    const queue = new ChangeQueue({
      handler: async () => ({ status: 'pushed' }),
      sizeOf: () => 51,
      maxHashSize: 50,
      hashOf: async path => { await io.read(path); return 'hash'; },
    });
    queue.notify({ kind: 'create', path: 'large.bin' });
    await queue.flush();
    expect(io.read).not.toHaveBeenCalled();
  });

  it('keeps refused and exhausted retries in the stuck count and replaces them on a later event', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockResolvedValue({ status: 'transient' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(i === 0 ? 1500 : Math.min(5000 * 2 ** (i - 1), 300_000));
    expect(queue.stuckCount()).toBe(1);
    queue.notify({ kind: 'modify', path: 'a.md' });
    await queue.flush();
    expect(queue.stuckCount()).toBe(0);
  });

  it('treats a skipped delete as final: no stuck entry and no retry', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockResolvedValue({ status: 'skipped', reason: 'still-exists', fid: 'f' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(queue.stuckCount()).toBe(0);
  });

  it('rearms exhausted transient work when retryNow is called', async () => {
    vi.useFakeTimers();
    const handler = vi.fn().mockResolvedValue({ status: 'transient' });
    const queue = new ChangeQueue({ handler });
    queue.notify({ kind: 'modify', path: 'a.md' });
    for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(i === 0 ? 1500 : Math.min(5000 * 2 ** (i - 1), 300_000));
    expect(handler).toHaveBeenCalledTimes(8);
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(9);
  });

  it('returns pending paths on dispose and restores them as current file events', async () => {
    vi.useFakeTimers();
    const queue = new ChangeQueue({ handler: async () => ({ status: 'pushed' }) });
    queue.notify({ kind: 'modify', path: 'a.md' });
    queue.notify({ kind: 'delete', path: 'gone.md' });
    await queue.flush();
    expect(queue.dispose()).toEqual(['a.md', 'gone.md']);
    expect(pendingEvents(['a.md', 'gone.md'], path => path === 'a.md')).toEqual([
      { kind: 'modify', path: 'a.md' }, { kind: 'delete', path: 'gone.md' },
    ]);
  });
  it('logs the reason and detail of a refused or transient result', async () => {
    vi.useFakeTimers();
    const warnings: Array<[string, Record<string, unknown>]> = [];
    const log = { debug() {}, error() {}, info() {}, warn: (event: string, fields: Record<string, unknown>) => { warnings.push([event, fields]); } };
    const refused = new ChangeQueue({ handler: async () => ({ status: 'refused' as const, reason: 'error', detail: 'TypeError: boom at x' }), log: log as never });
    refused.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(warnings).toContainEqual(['queue.stuck', expect.objectContaining({ reason: 'error', detail: 'TypeError: boom at x' })]);
    const transient = new ChangeQueue({ handler: async () => ({ status: 'transient' as const, reason: 'couch-transient', detail: 'CouchError: server' }), log: log as never });
    transient.notify({ kind: 'modify', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(warnings).toContainEqual(['queue.retry', expect.objectContaining({ reason: 'couch-transient', detail: 'CouchError: server' })]);
  });
});

describe('pendingEvents with NFD names', () => {
  it('reports an NFD pending path once, under its NFC name', () => {
    const nfc = 'café.md';
    expect(pendingEvents(['café.md', nfc], path => path === nfc)).toEqual([{ kind: 'modify', path: nfc }]);
  });
});
