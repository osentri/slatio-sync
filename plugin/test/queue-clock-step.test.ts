import { describe, expect, it } from 'vitest';
import { ChangeQueue } from '../src/watcher.js';

describe('change queue timer that fires before its due time', () => {
  // Audit F-10: drain skipped the not-yet-due item and set no new timer, so the change waited for an unrelated event.
  it('re-arms the timer and sends the change once the clock reaches dueAt', async () => {
    let now = 1000;
    const timers: Array<{ fn: () => void; delay: number }> = [];
    const sent: unknown[] = [];
    const queue = new ChangeQueue({
      handler: async change => { sent.push(change); return { status: 'pushed' }; },
      timers: { set: (fn: () => void, delay: number) => { timers.push({ fn, delay }); return timers.length as unknown as ReturnType<typeof setTimeout>; }, clear: () => undefined, now: () => now },
    });
    queue.notify({ kind: 'modify', path: 'n.md' });
    await queue.flush();
    expect(timers.map(timer => timer.delay)).toEqual([1500]);
    now += 1499;
    timers[0]!.fn();
    await queue.flush();
    expect(sent).toEqual([]);
    expect(timers.map(timer => timer.delay)).toEqual([1500, 1]);
    now += 1;
    timers[1]!.fn();
    await queue.flush();
    expect(sent).toEqual([{ kind: 'upsert', path: 'n.md' }]);
    expect(queue.pendingCount()).toBe(0);
  });
});
