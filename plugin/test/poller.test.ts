import { afterEach, describe, expect, it, vi } from 'vitest';
import { CouchError } from '../src/couch.js';
import { createChangePoller, type WaitResult, type WakeOutcome } from '../src/poller.js';
import type { Device } from '../test-support/devices.js';
import { makeDevice, queue, settle, world } from '../test-support/devices.js';
import { FakeCouch } from '../test-support/fake-couch.js';
import { SimSlatio } from '../test-support/sim-slatio.js';
import type { Transport } from '../src/transport.js';
import type { Logger } from '../src/log.js';

const changed = (seq: number): WaitResult => ({ seq, changed: true });
const quiet = (seq: number): WaitResult => ({ seq, changed: false });

afterEach(() => { vi.useRealTimers(); });

describe('change poller', () => {
  it('wakes on a change and resumes from the advanced cursor', async () => {
    vi.useFakeTimers();
    const cursors: unknown[] = [];
    let wakes = 0;
    const poller = createChangePoller({
      wait: async cursor => { cursors.push(cursor); return cursors.length === 1 ? changed(5) : quiet(7); },
      wake: async () => { wakes++; return 'ok'; },
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    expect(wakes).toBe(1);
    expect(cursors).toEqual([undefined, 5]);
  });

  it('does not wake when nothing changed', async () => {
    vi.useFakeTimers();
    let wakes = 0;
    const poller = createChangePoller({ wait: async () => quiet(1), wake: async () => { wakes++; return 'ok'; } });
    poller.start();
    await vi.advanceTimersByTimeAsync(3000);
    poller.stop();
    expect(wakes).toBe(0);
  });

  it('backs off 1, 2, 4 s on failures, then resets to 1 s after a success', async () => {
    vi.useFakeTimers();
    const started: number[] = [];
    const t0 = Date.now();
    const poller = createChangePoller({
      wait: async () => { started.push(Date.now() - t0); if (started.length <= 3) throw new CouchError('network'); return quiet(1); },
      wake: async () => 'ok',
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(8000);
    poller.stop();
    expect(started).toEqual([0, 1000, 3000, 7000, 8000]);
  });

  it('caps the backoff at 60 s', async () => {
    vi.useFakeTimers();
    const started: number[] = [];
    const t0 = Date.now();
    const poller = createChangePoller({
      wait: async () => { started.push(Date.now() - t0); throw new CouchError('server', 500); },
      wake: async () => 'ok',
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(130_000);
    poller.stop();
    const gaps = started.slice(1).map((at, index) => at - started[index]!);
    expect(gaps.slice(-2)).toEqual([32_000, 60_000]);
  });

  it('keeps the cursor and backs off when wake fails', async () => {
    vi.useFakeTimers();
    const cursors: unknown[] = [];
    const poller = createChangePoller({
      wait: async cursor => { cursors.push(cursor); return changed(5); },
      wake: async (): Promise<WakeOutcome> => 'failed',
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    expect(cursors).toEqual([undefined, undefined]);
  });

  it('stop() ignores a late wait result', async () => {
    vi.useFakeTimers();
    let resolveWait!: (result: WaitResult) => void;
    let wakes = 0;
    const poller = createChangePoller({
      wait: () => new Promise<WaitResult>(resolve => { resolveWait = resolve; }),
      wake: async () => { wakes++; return 'ok'; },
    });
    poller.start();
    poller.stop();
    resolveWait(changed(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(wakes).toBe(0);
  });

  it('a start after stop ignores the old wait and starts with no cursor', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(result: WaitResult) => void> = [];
    const cursors: unknown[] = [];
    let wakes = 0;
    const poller = createChangePoller({
      wait: cursor => { cursors.push(cursor); return new Promise<WaitResult>(resolve => { resolvers.push(resolve); }); },
      wake: async () => { wakes++; return 'ok'; },
    });
    poller.start();
    poller.stop();
    poller.start();
    resolvers[0]!(changed(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(wakes).toBe(0);
    expect(cursors).toEqual([undefined, undefined]);
    poller.stop();
  });

  it('stop() clears a pending backoff timer', async () => {
    vi.useFakeTimers();
    const poller = createChangePoller({ wait: async () => { throw new CouchError('network'); }, wake: async () => 'ok' });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    poller.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a second start while running keeps one loop', async () => {
    vi.useFakeTimers();
    let waits = 0;
    const poller = createChangePoller({ wait: async () => { waits++; return quiet(1); }, wake: async () => 'ok' });
    poller.start();
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    expect(waits).toBe(2);
  });

  it('an auth error calls wake once and ends the loop on stop', async () => {
    vi.useFakeTimers();
    let waits = 0;
    let wakes = 0;
    const poller = createChangePoller({
      wait: async () => { waits++; throw new CouchError('auth', 401); },
      wake: async () => { wakes++; return 'stop'; },
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wakes).toBe(1);
    expect(waits).toBe(1);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(waits).toBe(2);
    poller.stop();
  });

  it('a change that wakes at once each time is paced to one wake per second', async () => {
    vi.useFakeTimers();
    let wakes = 0;
    let seq = 0;
    const poller = createChangePoller({ wait: async () => changed(++seq), wake: async () => { wakes++; return 'ok'; } });
    poller.start();
    await vi.advanceTimersByTimeAsync(5000);
    poller.stop();
    expect(wakes).toBe(6);
  });

  it('a quiet wait that returns at once with the same seq backs off', async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const t0 = Date.now();
    const poller = createChangePoller({ wait: async () => { starts.push(Date.now() - t0); return quiet(5); }, wake: async () => 'ok' });
    poller.start();
    await vi.advanceTimersByTimeAsync(8000);
    poller.stop();
    expect(starts).toEqual([0, 1000, 2000, 4000, 8000]);
  });

  it('a changed wait that returns at once with the same seq backs off after wake', async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    let wakes = 0;
    const t0 = Date.now();
    const poller = createChangePoller({
      wait: async () => { starts.push(Date.now() - t0); return changed(5); },
      wake: async () => { wakes++; return 'ok'; },
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(8000);
    poller.stop();
    expect(starts).toEqual([0, 1000, 2000, 4000, 8000]);
    expect(wakes).toBe(starts.length);
  });
});

async function pullOutcome(device: Device): Promise<WakeOutcome> {
  const result = await device.runtime.pull();
  return result.status === 'alarm' ? 'stop' : result.status === 'transient' ? 'failed' : 'ok';
}

describe('waitForChange', () => {
  it('wakes for file records only, not for other documents', async () => {
    const { fake, b } = await world('wait');
    const head = async (): Promise<string | number> => {
      const response = await fake.request({ url: `https://couch.test/${fake.dbName}/_changes?since=now`, method: 'GET', headers: { Authorization: 'Basic dXNlcjpzZWNyZXQ=' } });
      return (response.json as { last_seq: string | number }).last_seq;
    };
    const put = (id: string) => fake.request({ url: `https://couch.test/${fake.dbName}/${encodeURIComponent(id)}`, method: 'PUT', headers: { Authorization: 'Basic dXNlcjpzZWNyZXQ=' }, body: JSON.stringify({ _id: id }) });
    const since = await head();
    await put('st:device-1');
    expect(await b.runtime.waitForChange(since)).toMatchObject({ changed: false });
    await put('f:fake-file');
    expect(await b.runtime.waitForChange(since)).toMatchObject({ changed: true });
  });
});

describe('long-poll transport', () => {
  it('the long-poll goes through waitTransport and the pull does not', async () => {
    const fake = new FakeCouch('test-wt');
    const slatio = new SimSlatio(fake, {});
    await slatio.init();
    await slatio.checkpoint();
    const waitUrls: string[] = [];
    const waitTransport: Transport = { request: req => { waitUrls.push(req.url); return fake.request(req); } };
    const device = await makeDevice('W', fake, slatio, undefined, undefined, { waitTransport });
    await device.runtime.pull();
    expect(waitUrls).toEqual([]);
    await device.runtime.waitForChange(0);
    expect(waitUrls).toHaveLength(1);
    expect(waitUrls[0]).toContain('feed=longpoll');
  });

  it('a failed wait logs one warn with the error kind only', async () => {
    const fake = new FakeCouch('test-wt2');
    const slatio = new SimSlatio(fake, {});
    await slatio.init();
    await slatio.checkpoint();
    const warns: Array<{ ev: string; fields: unknown }> = [];
    const log = {
      debug() {}, info() {}, error() {}, setLevel() {},
      warn: (ev: string, fields?: unknown) => { warns.push({ ev, fields }); },
      child() { return log; },
      span() { return { end() {}, fail() {} }; },
    } as unknown as Logger;
    const waitTransport: Transport = { request: async () => { throw new Error('socket closed https://secret.example'); } };
    const device = await makeDevice('W', fake, slatio, undefined, undefined, { waitTransport, log });
    await expect(device.runtime.waitForChange(0)).rejects.toMatchObject({ kind: 'network' });
    expect(warns).toEqual([{ ev: 'wait.failed', fields: { kind: 'network' } }]);
  });
});

describe('receive without the 30 s interval', () => {
  it('device B has a note from device A within 5 s, using only the long-poll', async () => {
    const { slatio, a, b } = await world('poll');
    const path = 'notes/fast.md';
    const poller = createChangePoller({ wait: since => b.runtime.waitForChange(since), wake: () => pullOutcome(b) });
    poller.start();
    a.io.setText(path, 'fast\n');
    queue(a, { kind: 'upsert', path });
    const started = Date.now();
    await settle([a], slatio);
    while (b.io.text(path) !== 'fast\n' && Date.now() - started < 5000) await new Promise(resolve => setTimeout(resolve, 10));
    const elapsed = Date.now() - started;
    poller.stop();
    expect(b.io.text(path)).toBe('fast\n');
    expect(elapsed).toBeLessThan(5000);
  });
});
