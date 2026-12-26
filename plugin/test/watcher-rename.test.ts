import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeQueue, type QueuedChange } from '../src/watcher.js';

// The global process, typed here because the test tsconfig has no Node types (only the one member used).
declare const process: { cpuUsage(previous?: { user: number; system: number }): { user: number; system: number } };

afterEach(() => vi.useRealTimers());

function harness(handler?: (change: QueuedChange, call: number) => Promise<{ status: string }>) {
  vi.useFakeTimers();
  const calls: QueuedChange[] = [];
  const queue = new ChangeQueue({
    handler: async (change: QueuedChange) => {
      calls.push(change);
      return handler ? handler(change, calls.length) : { status: 'pushed' };
    },
  });
  return { queue, calls };
}

describe('pending rename with a new file at its source', () => {
  it('queues the create at the old name as its own upsert after the rename', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(500);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'upsert', path: 'a.md' }]);
  });

  it('keeps one upsert for a second modify at the old name', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'upsert', path: 'a.md' }]);
  });

  it('drops the upsert when the new file at the old name is deleted before dispatch', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }]);
  });

  it('keeps the first rename and dispatches it before a second rename from the same old name', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'rename', from: 'a.md', to: 'c.md' }]);
  });
});

describe('rename chains before dispatch', () => {
  it('merges a->b then b->c into one rename a->c', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(500);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'c.md' }]);
  });

  it('dispatches nothing that deletes the file when a->b then b->a', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(500);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.filter(change => change.kind === 'delete' || change.kind === 'rename')).toEqual([]);
  });

  it('uploads an edit made between a->b and b->a', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'modify', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'upsert', path: 'a.md' }]);
  });

  it('keeps a create pending on the source before a rename: the rename alone is dispatched', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }]);
  });

  it('keeps a delete pending on the source before a rename: no delete is dispatched', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }]);
  });

  it('does not merge into a rename that was already dispatched', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(1600);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'rename', from: 'b.md', to: 'c.md' }]);
  });

  it('merges a chain into a rename that is waiting for a retry', async () => {
    const { queue, calls } = harness(async (_change, call) => ({ status: call === 1 ? 'transient' : 'pushed' }));
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(1600);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'rename', from: 'a.md', to: 'c.md' }]);
  });
});

describe('queue cost with many pending changes', () => {
  // CPU time of this process, best of 3 runs (wall time includes waits from other test files). Measured CPU: 28 ms at 2000,
  // 120 ms at 5000, 1851 ms at 20000 (before drain stopped sorting per send). The 1000 ms bound only catches gross regressions; it is not a linear-time guarantee.
  // The pre-linear queue measured 3300 ms at 2000, so this bound still fails it.
  const cpuMs = (start: { user: number; system: number }) => { const { user, system } = process.cpuUsage(start); return (user + system) / 1000; };
  it.each([2000, 5000])('accepts and flushes %i pending upserts within 1000 ms of CPU, best of 3', async count => {
    const runs: number[] = [];
    for (let run = 0; run < 3; run++) {
      let now = 0;
      const timers = { set: () => 0 as never, clear: () => undefined, now: () => now };
      const queue = new ChangeQueue({ handler: async () => ({ status: 'pushed' }), timers });
      const started = process.cpuUsage();
      for (let i = 0; i < count; i++) queue.notify({ kind: 'modify', path: `many/${i}.md` });
      await queue.flush();
      now = 1_000_000;
      await queue.flush();
      runs.push(cpuMs(started));
      expect(queue.pendingCount()).toBe(0);
    }
    const ms = Math.min(...runs);
    console.log(`timing ${count} pending upserts: best ${ms.toFixed(0)} ms CPU of ${runs.map(r => r.toFixed(0)).join(', ')}`);
    expect(ms).toBeLessThan(1000);
  }, 120_000);
});

describe('drain order and cost', () => {
  it('sends a mixed set in queue order: retries, renames before their source, changes added during the drain', async () => {
    let now = 0;
    const timers = { set: () => 0 as never, clear: () => undefined, now: () => now };
    const calls: string[] = [];
    let failed = false;
    const queue: ChangeQueue = new ChangeQueue({ timers, handler: async change => {
      calls.push(change.kind === 'rename' ? `rename ${change.from} ${change.to}` : `${change.kind} ${change.path}`);
      if (calls.length === 1) { queue.notify({ kind: 'modify', path: 'late.md' }); queue.notify({ kind: 'modify', path: 'c.md' }); }
      if (change.kind === 'upsert' && change.path === 'b.md' && !failed) { failed = true; return { status: 'transient' }; }
      return { status: 'pushed' };
    } });
    queue.notify({ kind: 'modify', path: 'a.md' });
    queue.notify({ kind: 'modify', path: 'b.md' });
    queue.notify({ kind: 'delete', path: 'gone.md' });
    queue.notify({ kind: 'rename', from: 'r.md', to: 's.md' });
    queue.notify({ kind: 'create', path: 'r.md' });
    queue.notify({ kind: 'rename', from: 'x.md', to: 'y.md' });
    queue.notify({ kind: 'rename', from: 'y.md', to: 'x.md' }); // a cycle: settled as a group
    queue.notify({ kind: 'modify', path: 'c.md' });
    queue.notify({ kind: 'modify', path: 'a.md' }); // merged into the first item, keeps its place
    await queue.flush();
    for (now of [4000, 8000, 20_000]) await queue.flush();
    expect(calls).toMatchInlineSnapshot(`
      [
        "upsert a.md",
        "upsert b.md",
        "delete gone.md",
        "rename r.md s.md",
        "upsert r.md",
        "upsert x.md",
        "upsert c.md",
        "upsert late.md",
        "upsert b.md",
      ]
    `);
    expect(queue.pendingCount()).toBe(0);
  });

  it.each(['pushed', 'transient'])('drains 20000 items answered %s without sorting or copying the whole queue per send', async status => {
    let now = 0;
    const timers = { set: () => 0 as never, clear: () => undefined, now: () => now };
    let sends = 0;
    const queue = new ChangeQueue({ timers, handler: async () => { sends++; return { status: sends > 19_000 ? status : 'pushed' }; } });
    for (let i = 0; i < 20_000; i++) queue.notify({ kind: i % 2 ? 'delete' : 'modify', path: `many/${i}.md` });
    await queue.flush();
    const sort = vi.spyOn(Array.prototype, 'sort');
    const walk = vi.spyOn((queue as unknown as { pending: Map<number, unknown> }).pending, 'values');
    now = 4000;
    await queue.flush();
    const counts = [sort.mock.calls.length, walk.mock.calls.length];
    sort.mockRestore();
    expect(sends).toBe(20_000);
    expect(counts).toEqual([0, 0]);
  }, 120_000);
});
