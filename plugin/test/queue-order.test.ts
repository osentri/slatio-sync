import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeQueue, pendingEvents, type QueuedChange } from '../src/watcher.js';

afterEach(() => vi.useRealTimers());

function harness() {
  vi.useFakeTimers();
  const calls: QueuedChange[] = [];
  const queue = new ChangeQueue({
    handler: async (change: QueuedChange) => {
      calls.push(change);
      return { status: 'pushed' };
    },
  });
  return { queue, calls };
}

// Order-independent comparison: the assertion is about what is sent, not the drain order.
const sent = (calls: QueuedChange[]) => calls.map(change => JSON.stringify(change)).sort();
const expectSent = (calls: QueuedChange[], expected: QueuedChange[]) => expect(sent(calls)).toEqual(sent(expected));

describe('delete of a pending rename target (bug a)', () => {
  it('rename a->b then delete b: sends only the delete of a, never the rename (b never held a file on the server)', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'delete', path: 'a.md' }]);
  });

  it('rename a->b, new file at a, then delete b: the new file at a is still uploaded, a is not deleted', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'a.md' }]);
  });

  it('rename a->b, new file at a, delete b, then delete a: the later delete of a is still sent', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    queue.notify({ kind: 'delete', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls.at(-1)).toEqual({ kind: 'delete', path: 'a.md' });
  });

  it('delete b, then rename a->b within the window: sends upsert b and delete a, no rename', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'b.md' }, { kind: 'delete', path: 'a.md' }]);
  });
});

describe('held rename: the old name is settled from its own item (bug a review)', () => {
  it('delete b, modify a, rename a->b: a is deleted, its stale modify is not sent', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'b.md' }, { kind: 'delete', path: 'a.md' }]);
  });

  it('rename x->a, new file at x, delete b, rename a->b, delete x: the new x is kept and x is deleted', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'x.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'create', path: 'x.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'delete', path: 'x.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'b.md' }, { kind: 'delete', path: 'x.md' }]);
  });
});

describe('pending renames across a reload (bug b)', () => {
  it('dispose returns a pending rename as one encoded entry', async () => {
    const { queue } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    expect(queue.dispose()).toEqual(['a.md\u0000b.md']);
  });

  it('dispose includes the item in flight', async () => {
    vi.useFakeTimers();
    let entries: string[] = [];
    const queue: ChangeQueue = new ChangeQueue({ handler: async () => { entries = queue.dispose(); return { status: 'pushed' }; } });
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(1600);
    expect(entries).toEqual(['a.md\u0000b.md']);
  });

  it('decodes a rename whose target exists into a rename event', () => {
    expect(pendingEvents(['a.md\u0000b.md'], p => p === 'b.md')).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }]);
  });

  it('adds a modify of the old name when it still exists', () => {
    expect(pendingEvents(['a.md\u0000b.md'], () => true)).toEqual([{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'modify', path: 'a.md' }]);
  });

  it('deletes both names when neither exists', () => {
    expect(pendingEvents(['a.md\u0000b.md'], () => false)).toEqual([{ kind: 'delete', path: 'a.md' }, { kind: 'delete', path: 'b.md' }]);
  });

  it('modifies the old name instead of deleting it when only the old name exists', () => {
    expect(pendingEvents(['a.md\u0000b.md'], p => p === 'a.md')).toEqual([{ kind: 'modify', path: 'a.md' }, { kind: 'delete', path: 'b.md' }]);
  });

  it('sends renames before other events for the same paths, each path once, NFC-normalized', () => {
    expect(pendingEvents(['a.md', 'x.md', 'a.md\u0000b.md', 'x.md'], () => true)).toEqual([
      { kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'modify', path: 'a.md' }, { kind: 'modify', path: 'x.md' },
    ]);
    expect(pendingEvents(['café.md\u0000x.md'], p => p === 'x.md')).toEqual([{ kind: 'rename', from: 'café.md', to: 'x.md' }]);
  });
});

// First send waits until release(), then answers `status`; later sends succeed.
async function failsWhileNewer(status: string, start: (q: ChangeQueue) => void, newer: (q: ChangeQueue) => void) {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: QueuedChange[] = [];
  const queue = new ChangeQueue({
    handler: async (change: QueuedChange) => {
      calls.push(change);
      if (calls.length === 1) { await gate; return { status }; }
      return { status: 'pushed' };
    },
  });
  start(queue);
  await vi.advanceTimersByTimeAsync(3100);
  newer(queue);
  await vi.advanceTimersByTimeAsync(300);
  release();
  await vi.advanceTimersByTimeAsync(1000);
  queue.retryNow();
  await vi.advanceTimersByTimeAsync(400_000);
  return { calls, stuck: queue.stuckCount(), pending: queue.pendingCount() };
}

describe.each(['transient', 'refused', 'conflict'])('a failed %s send with a newer change in the queue (bug c)', status => {
  const rename = (from: string, to: string) => (q: ChangeQueue) => q.notify({ kind: 'rename', from, to });

  it('a->b fails, then b->c: c gets the bytes and a is deleted', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, rename('a.md', 'b.md'), rename('b.md', 'c.md'));
    expectSent(calls, [{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'upsert', path: 'c.md' }, { kind: 'delete', path: 'a.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });

  it('a->b fails, then b->a: retries as an upsert of a', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, rename('a.md', 'b.md'), rename('b.md', 'a.md'));
    expectSent(calls, [{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'upsert', path: 'a.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });

  it('a->b fails, then delete b: the old name is deleted and the rename is not retried', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, rename('a.md', 'b.md'), q => q.notify({ kind: 'delete', path: 'b.md' }));
    expectSent(calls, [{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'delete', path: 'a.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });

  it('a->b fails, then a write to b: the write is sent as a modify of b, and a is deleted', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, rename('a.md', 'b.md'), q => q.notify({ kind: 'modify', path: 'b.md' }));
    expectSent(calls, [{ kind: 'rename', from: 'a.md', to: 'b.md' }, { kind: 'upsert', path: 'b.md' }, { kind: 'delete', path: 'a.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });

  it('an upsert of a fails, then a newer modify of a: the failed upsert is dropped', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, q => q.notify({ kind: 'modify', path: 'a.md' }), q => q.notify({ kind: 'modify', path: 'a.md' }));
    expectSent(calls, [{ kind: 'upsert', path: 'a.md' }, { kind: 'upsert', path: 'a.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });

  it('a delete of d fails, then a create of d: the failed delete is dropped', async () => {
    const { calls, stuck, pending } = await failsWhileNewer(status, q => q.notify({ kind: 'delete', path: 'd.md' }), q => q.notify({ kind: 'create', path: 'd.md' }));
    expectSent(calls, [{ kind: 'delete', path: 'd.md' }, { kind: 'upsert', path: 'd.md' }]);
    expect({ stuck, pending }).toEqual({ stuck: 0, pending: 0 });
  });
});

describe('rename cycles (bug d)', () => {
  it('swapping a and b through tmp sends a modify of each name, not a pair of renames', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'tmp.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'tmp.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'a.md' }, { kind: 'upsert', path: 'b.md' }, { kind: 'delete', path: 'tmp.md' }]);
  });

  it('a three-name rotation through a chain sends a modify of each remaining name', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'c.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(4000);
    // a is empty at the end (a->c moved its bytes to c): its old record is deleted, not left behind.
    expectSent(calls, [{ kind: 'upsert', path: 'b.md' }, { kind: 'upsert', path: 'c.md' }, { kind: 'delete', path: 'a.md' }]);
  });

  it('a->tmp, b->a, c->b, tmp->c (3 names, 300 ms apart): a modify of every name, none lost', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'tmp.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'c.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'tmp.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'a.md' }, { kind: 'upsert', path: 'b.md' }, { kind: 'upsert', path: 'c.md' }, { kind: 'delete', path: 'tmp.md' }]);
  });

  it('an edit of b inside a->tmp, b->a, c->b, tmp->c is still sent with the other names', async () => {
    const { queue, calls } = harness();
    queue.notify({ kind: 'rename', from: 'a.md', to: 'tmp.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'c.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'modify', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'tmp.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(4000);
    expectSent(calls, [{ kind: 'upsert', path: 'a.md' }, { kind: 'upsert', path: 'b.md' }, { kind: 'upsert', path: 'c.md' }, { kind: 'delete', path: 'tmp.md' }]);
  });

  it.each(['transient', 'refused'])('a->tmp fails (%s) while b->a and tmp->b are queued: a and b both get a modify', async status => {
    vi.useFakeTimers();
    const calls: QueuedChange[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const queue: ChangeQueue = new ChangeQueue({
      handler: async (change: QueuedChange) => {
        calls.push(change);
        if (first) { first = false; await gate; return { status }; }
        return { status: 'pushed' };
      },
    });
    queue.notify({ kind: 'rename', from: 'a.md', to: 'tmp.md' });
    await vi.advanceTimersByTimeAsync(1600); // a->tmp is in flight
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'tmp.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    release();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls[0]).toEqual({ kind: 'rename', from: 'a.md', to: 'tmp.md' });
    expectSent(calls.slice(1), [{ kind: 'upsert', path: 'a.md' }, { kind: 'upsert', path: 'b.md' }]);
  });
});

describe('send result after dispose (bug e)', () => {
  it('a send that rejects after dispose schedules nothing', async () => {
    vi.useFakeTimers();
    const queue: ChangeQueue = new ChangeQueue({ handler: async () => { queue.dispose(); throw new Error('boom'); } });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(queue.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Seeded PRNG (mulberry32): the same seed always gives the same vault history and answers.
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = ['a.md', 'b.md', 'c.md', 'd.md'];

/**
 * One device under a seeded history. Vault events come at random times; a send reads the vault and applies at once, then answers
 * after 0-3000 ms, so events arrive in flight. Flaky sends fail (transient, or applied with the answer lost) until the convergence phase
 * heals the network. A remote-only record holds its path until a pull moves it to a conflict name, which frees the path.
 * After every delete, no vault content may have lost its last server copy.
 */
async function fuzzSeed(seed: number, flaky: boolean): Promise<{ ok: boolean; trace: string[] }> {
  vi.useRealTimers();
  vi.useFakeTimers();
  const rng = prng(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(rng() * list.length)]!;
  const vault = new Map<string, string>([['a.md', 'init-a'], ['b.md', 'init-b'], ['c.md', 'init-c']]);
  const server = new Map<string, Rec>([['fid-a', { path: 'a.md', content: 'init-a' }], ['fid-b', { path: 'b.md', content: 'init-b' }], ['fid-c', { path: 'c.md', content: 'init-c' }]]);
  const known = new Set(server.keys());
  if (rng() < 0.5) server.set('remote-d', { path: 'd.md', content: 'remote-d' });
  let version = 0;
  const fresh = () => `v${++version}`;
  const holders = (path: string) => [...server].filter(([, record]) => record.path === path).map(([fid]) => fid);
  const trace: string[] = [];
  const violations: string[] = [];
  const pull = () => {
    for (const [fid, record] of [...server]) {
      if (known.has(fid)) continue;
      const path = record.path.replace('.md', ' (conflict, remote).md');
      known.add(fid); server.set(fid, { path, content: record.content }); vault.set(path, record.content);
      trace.push(`pull ${path}`);
    }
  };
  let healthy = false;
  const failing = () => flaky && !healthy;
  const queue: ChangeQueue = new ChangeQueue({
    handler: async (change: QueuedChange) => {
      const roll = failing() ? rng() : 1;
      const lost = failing() && roll > 0.9; // the server applied the change but the answer was lost
      const before = new Set([...server.values()].map(record => record.content));
      // A rename onto a missing file throws in push.ts (io.read), so the queue treats it as an unknown outcome.
      const applied = failing() && roll < 0.15 ? 'transient' : serveOne(change, vault, server, known);
      if (!('from' in change) && (change.kind === 'delete' || !vault.has(change.path))) {
        const contents = new Set([...server.values()].map(record => record.content));
        for (const [path, content] of vault) if (before.has(content) && !contents.has(content)) violations.push(`loss at ${path}`);
      }
      for (const path of NAMES) if (holders(path).length > 1) violations.push(path);
      await new Promise<void>(resolve => setTimeout(resolve, rng() * 3000));
      trace.push(`send ${JSON.stringify(change)} -> ${applied}${lost ? ' (answer lost)' : ''}`);
      if (lost) throw new Error('lost answer');
      const [status, reason] = applied.split(':');
      return { status, ...(reason ? { reason } : {}) };
    },
  });
  for (let step = 0; step < 30; step++) {
    await vi.advanceTimersByTimeAsync(Math.floor(rng() * 4001));
    if (rng() < 0.1) { trace.push(`${step} pull`); pull(); queue.retryNow(); }
    const files = NAMES.filter(name => vault.has(name));
    const free = NAMES.filter(name => !vault.has(name));
    const ops: string[] = [];
    if (free.length) ops.push('create');
    if (files.length) ops.push('modify', 'delete');
    if (files.length && free.length) ops.push('rename', 'rename', 'rename');
    if (files.length >= 2 && free.length) ops.push('rotate');
    if (!ops.length) continue;
    const op = pick(ops);
    if (op === 'create') {
      const path = pick(free);
      vault.set(path, fresh());
      queue.notify({ kind: 'create', path });
      trace.push(`${step} create ${path}`);
    } else if (op === 'modify') {
      const path = pick(files);
      vault.set(path, fresh());
      queue.notify({ kind: 'modify', path });
      trace.push(`${step} modify ${path}`);
    } else if (op === 'delete') {
      const path = pick(files);
      vault.delete(path);
      queue.notify({ kind: 'delete', path });
      trace.push(`${step} delete ${path}`);
    } else if (op === 'rotate') {
      // x0->tmp, x1->x0, ..., tmp->xk: each name's bytes move one step, events a few hundred ms apart.
      const pool = [...files];
      const chosen: string[] = [];
      for (let n = Math.min(files.length, rng() < 0.5 ? 2 : 3); n > 0; n--) chosen.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]!);
      const temp = pick(free);
      const moves: [string, string][] = [[chosen[0]!, temp], ...chosen.slice(1).map((x, i): [string, string] => [x, chosen[i]!]), [temp, chosen.at(-1)!]];
      for (const [from, to] of moves) {
        vault.set(to, vault.get(from)!);
        vault.delete(from);
        queue.notify({ kind: 'rename', from, to });
        trace.push(`${step} rotate ${from}->${to}`);
        await vi.advanceTimersByTimeAsync(Math.floor(rng() * 600));
      }
    } else {
      const from = pick(files);
      const to = pick(free);
      vault.set(to, vault.get(from)!);
      vault.delete(from);
      queue.notify({ kind: 'rename', from, to });
      trace.push(`${step} rename ${from}->${to}`);
    }
  }
  // Convergence: sends keep failing for the first five rounds, then the network heals; a stuck item is retried every five minutes of fake time.
  for (let i = 0; i < 60 && (i === 0 || queue.pendingCount() > 0); i++) {
    if (i === 5) healthy = true;
    pull();
    await vi.advanceTimersByTimeAsync(300_000);
    queue.retryNow();
  }
  const serverSet = [...server.values()].map(record => `${record.path}=${record.content}`).sort();
  const vaultSet = [...vault].map(([path, content]) => `${path}=${content}`).sort();
  const ok = violations.length === 0 && JSON.stringify(serverSet) === JSON.stringify(vaultSet) && queue.pendingCount() === 0;
  if (!ok) trace.push(`END vault ${vaultSet.join(' ')} | server ${serverSet.join(' ')} | pending ${queue.pendingCount()}${violations.length ? ` | ${[...new Set(violations)].join(', ')}` : ''}`);
  return { ok, trace };
}

describe('fuzz seeds that once lost bytes or left a stale record', () => {
  // FUZZ_SEEDS=1,2,3 runs other seeds. 537 and 688 lost the only server copy for a while; 615 left a stale record.
  const seeds = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.FUZZ_SEEDS?.split(',').map(Number) ?? [537, 615, 688];
  it('selected seeds', async () => {
    for (const seed of seeds) for (const flaky of [false, true]) {
      const result = await fuzzSeed(seed, flaky);
      expect(result.ok, `seed=${seed} flaky=${flaky}\n${result.trace.join('\n')}`).toBe(true);
    }
  }, 300_000);
});

describe('a failed delete that a newer create replaces', () => {
  it('still counts the record on the server: a later settlement sends the delete', async () => {
    vi.useFakeTimers();
    const calls: QueuedChange[] = [];
    let release = () => {};
    const queue = new ChangeQueue({ handler: async (change: QueuedChange) => {
      calls.push(change);
      if (calls.length > 1) return { status: 'pushed' };
      await new Promise<void>(resolve => { release = resolve; });
      return { status: 'transient' };
    } });
    queue.notify({ kind: 'delete', path: 'd.md' });
    await vi.advanceTimersByTimeAsync(3000);
    queue.notify({ kind: 'create', path: 'd.md' });
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    queue.notify({ kind: 'rename', from: 'b.md', to: 'a.md' });
    queue.notify({ kind: 'rename', from: 'd.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls.filter(change => change.kind === 'delete' && change.path === 'd.md')).toHaveLength(2);
  });
});

describe('a delete of a name whose group still has a file to land', () => {
  it('waits until that file lands, also for a delete the user makes after the send', async () => {
    vi.useFakeTimers();
    const calls: QueuedChange[] = [];
    let held = true;
    const queue = new ChangeQueue({ handler: async (change: QueuedChange) => {
      calls.push(change);
      return held && change.kind === 'upsert' && change.path === 'd.md' ? { status: 'conflict', reason: 'path-held' } : { status: 'pushed' };
    } });
    queue.notify({ kind: 'rename', from: 'd.md', to: 't.md' });
    queue.notify({ kind: 'rename', from: 'c.md', to: 'd.md' });
    queue.notify({ kind: 'rename', from: 't.md', to: 'c.md' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls).toContainEqual({ kind: 'upsert', path: 'c.md' });
    queue.notify({ kind: 'delete', path: 'c.md' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.some(change => change.kind === 'delete' && change.path === 'c.md')).toBe(false);
    held = false;
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.at(-1)).toEqual({ kind: 'delete', path: 'c.md' });
  });
});

describe('seeded fuzz: the server converges to the vault', () => {
  it.each([false, true])('300 seeds, flaky sends %s: server equals vault', async flaky => {
    const bad: number[] = [];
    let firstTrace: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      const result = await fuzzSeed(seed, flaky);
      if (!result.ok) { if (!bad.length) firstTrace = result.trace; bad.push(seed); }
    }
    console.log(`fuzz flaky=${flaky}: ${bad.length} mismatches of 300; seeds ${bad.slice(0, 20).join(',')}`);
    if (bad.length) console.log(`first mismatch trace (seed ${bad[0]}):\n${firstTrace.join('\n')}`);
    expect(bad).toEqual([]);
  }, 300_000);
});

// Server model of push.ts for one device. A record is known when this device has pulled it; an unknown record holds its path.
type Rec = { path: string; content: string };
let fidSeq = 0;
function serveOne(change: QueuedChange, vault: Map<string, string>, server: Map<string, Rec>, known: Set<string>): string {
  const holderOf = (path: string) => [...server].find(([, r]) => r.path === path)?.[0];
  const knownAt = (path: string) => [...known].find(fid => server.get(fid)?.path === path);
  const create = (path: string, content: string) => { const fid = `fid-n${++fidSeq}`; server.set(fid, { path, content }); known.add(fid); };
  if ('from' in change) {
    const fid = knownAt(change.from) ?? knownAt(change.to);
    const held = holderOf(change.to);
    if (fid !== undefined && held === fid && server.get(fid)!.content === vault.get(change.to)) return 'unchanged';
    if (held !== undefined && held !== fid) return 'conflict:path-held';
    const bytes = vault.get(change.to);
    if (bytes === undefined) throw new Error('missing');
    if (fid === undefined) create(change.to, bytes); else server.set(fid, { path: change.to, content: bytes });
    return 'pushed';
  }
  if (change.kind === 'upsert') {
    const bytes = vault.get(change.path);
    if (bytes === undefined) return serveOne({ kind: 'delete', path: change.path }, vault, server, known);
    const held = holderOf(change.path);
    if (held !== undefined && !known.has(held)) return 'conflict:path-held';
    if (held === undefined) { create(change.path, bytes); return 'pushed'; }
    if (server.get(held)!.content === bytes) return 'unchanged';
    server.set(held, { path: change.path, content: bytes });
    return 'pushed';
  }
  const fid = knownAt(change.path);
  if (fid === undefined) return 'unchanged';
  if (vault.has(change.path)) return 'skipped:still-exists';
  server.delete(fid); known.delete(fid);
  return 'pushed';
}

// One device with a vault and a server. plan[n] = 'gate' applies send n at once and answers after release(); 'transient' answers without applying.
function device(files: Record<string, string>, remote: Record<string, string> = {}) {
  vi.useFakeTimers();
  const vault = new Map(Object.entries(files));
  const server = new Map<string, Rec>();
  const known = new Set<string>();
  for (const [path, content] of Object.entries(files)) { server.set(`fid-${path}`, { path, content }); known.add(`fid-${path}`); }
  for (const [path, content] of Object.entries(remote)) server.set(`remote-${path}`, { path, content });
  const plan: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sends = 0;
  const queue: ChangeQueue = new ChangeQueue({
    handler: async (change: QueuedChange) => {
      const turn = sends++;
      if (plan[turn] === 'transient') return { status: 'transient' };
      const answer = serveOne(change, vault, server, known);
      if (plan[turn] === 'gate') await gate;
      const [status, reason] = answer.split(':');
      return { status, ...(reason ? { reason } : {}) };
    },
  });
  const mv = (from: string, to: string) => { vault.set(to, vault.get(from)!); vault.delete(from); queue.notify({ kind: 'rename', from, to }); };
  const settle = async () => { for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(300_000); queue.retryNow(); } };
  const snap = (records: Iterable<Rec>) => [...records].map(r => `${r.path}=${r.content}`).sort();
  const vaultSnap = () => snap([...vault].map(([path, content]) => ({ path, content })));
  return { queue, vault, server, plan, release: () => release(), mv, settle, snap, vaultSnap };
}

describe('finding 1: a rename whose target is re-created by a later chain loses no bytes', () => {
  it.each([[300, 'gate'], [300, 'none'], [1000, 'none'], [1400, 'none']])('a->b, then d->c, b->d, c->b, %i ms apart (plan %s): the server ends equal to the vault', async (gap, plan) => {
    const d = device({ 'a.md': 'A', 'd.md': 'D' });
    if (plan === 'gate') d.plan[0] = 'gate';
    d.mv('a.md', 'b.md'); await vi.advanceTimersByTimeAsync(gap);
    d.mv('d.md', 'c.md'); await vi.advanceTimersByTimeAsync(gap);
    d.mv('b.md', 'd.md'); await vi.advanceTimersByTimeAsync(gap);
    d.mv('c.md', 'b.md'); await vi.advanceTimersByTimeAsync(gap);
    d.release(); await d.settle();
    expect(d.snap(d.server.values())).toEqual(d.vaultSnap());
    expect(d.queue.pendingCount()).toBe(0);
  });
});

describe('finding 2: a delete that vacates a rename source waits for the rename target', () => {
  it('rename x->q onto a record this device has not pulled: the bytes of x stay on the server', async () => {
    const d = device({ 'x.md': 'X' }, { 'q.md': 'REMOTE' });
    d.mv('x.md', 'q.md'); await d.settle();
    expect([...d.server.values()].map(r => r.content)).toContain('X');
  });
});

describe('finding 3: no change waits behind a retry in backoff', () => {
  it('a->b fails in transient, then c->a: everything is applied within 5 s', async () => {
    const d = device({ 'a.md': 'A', 'c.md': 'C' });
    d.plan[0] = 'transient';
    d.mv('a.md', 'b.md'); await vi.advanceTimersByTimeAsync(1600); // the first send fails in transient: a->b waits 5 s
    d.mv('c.md', 'a.md'); await vi.advanceTimersByTimeAsync(3400);
    expect(d.snap(d.server.values())).toEqual(d.vaultSnap());
  });
});

describe('finding 1 (reviewer seed 885): the server ends equal to the vault', () => {
  it('fuzz seed 885, sends that always answer', async () => {
    const result = await fuzzSeed(885, false);
    expect(result.trace.filter(line => line.startsWith('END'))).toEqual([]);
  }, 60_000);
});

describe('grouped upsert that is skipped for size (data loss, step 2)', () => {
  // Answers per upsert path; anything not listed is pushed.
  function harnessWith(answers: Record<string, string>) {
    vi.useFakeTimers();
    const calls: QueuedChange[] = [];
    const queue = new ChangeQueue({
      handler: async (change: QueuedChange) => {
        calls.push(change);
        const status = change.kind === 'upsert' ? answers[change.path] ?? 'pushed' : 'pushed';
        if (status === 'skipped-large') return { status, bytes: 9_999_999 };
        return { status };
      },
    });
    return { queue, calls };
  }

  it('create b, then rename a->b with b over the size limit: the delete of a is not sent, the server keeps a', async () => {
    const { queue, calls } = harnessWith({ 'b.md': 'skipped-large' });
    queue.notify({ kind: 'create', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.some(change => change.kind === 'delete' && change.path === 'a.md')).toBe(false);
  });

  it('quit with create b, rename a->b, b over the size limit: after restore the delete of a is still not sent', async () => {
    const first = harnessWith({});
    first.queue.notify({ kind: 'create', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    first.queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    const entries = first.queue.dispose();
    const { queue, calls } = harnessWith({ 'b.md': 'skipped-large' });
    for (const event of pendingEvents(entries, path => path === 'b.md')) queue.notify(event);
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls).toEqual([{ kind: 'upsert', path: 'b.md' }]);
  });

  it('the same with a transient upsert: the delete of a waits through retries and is never dropped', async () => {
    vi.useFakeTimers();
    const calls: QueuedChange[] = [];
    const queue = new ChangeQueue({
      handler: async (change: QueuedChange) => {
        calls.push(change);
        if (change.kind === 'upsert' && change.path === 'b.md') return { status: 'transient' };
        return { status: 'pushed' };
      },
    });
    queue.notify({ kind: 'create', path: 'b.md' });
    await vi.advanceTimersByTimeAsync(300);
    queue.notify({ kind: 'rename', from: 'a.md', to: 'b.md' });
    await vi.advanceTimersByTimeAsync(2_000_000);
    expect(calls.some(change => change.kind === 'delete' && change.path === 'a.md')).toBe(false);
    expect(calls.filter(change => change.kind === 'upsert' && change.path === 'b.md').length).toBeGreaterThanOrEqual(8);
  }, 60_000);
});
