import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchBrake } from '../src/brake-dialog.js';
import { panelKey, type PanelNode } from '../src/sync-panel.js';
import { createStatusStore, deriveState, emptyStatus, keptChanged, type BrakeHold } from '../src/status.js';
import { ChangeQueue } from '../src/watcher.js';

afterEach(() => { vi.useRealTimers(); });

describe('keptChanged (keepCopies save gate)', () => {
  const a = { path: 'n.md', copyPath: 'n (conflict, A).md', at: 1 };
  const b = { path: 'm.md', copyPath: 'm (conflict, B).md', at: 2 };

  it('sees a swapped copy even when the count is the same', () => {
    expect(keptChanged([a], [b])).toBe(true);
  });

  it('is false when the same copies are listed', () => {
    expect(keptChanged([a], [{ ...a, at: 9 }])).toBe(false);
  });

  it('is true when the list empties', () => {
    expect(keptChanged([a], [])).toBe(true);
  });
});

describe('deriveState for a paired device with sync gated off', () => {
  it('is Stopped, not Waiting', () => {
    const data = { ...emptyStatus(), paired: true, ready: false, syncOff: true, now: 0 };
    expect(deriveState(data)).toBe('stopped');
    expect(deriveState({ ...data, syncOff: false })).toBe('waiting');
  });

  it('stays Off when unpaired', () => {
    expect(deriveState({ ...emptyStatus(), paired: false, syncOff: true, now: 0 })).toBe('off');
  });
});

describe('ChangeQueue onQueued', () => {
  it('fires with the pending count when a change is accepted and again when it is removed', async () => {
    vi.useFakeTimers();
    const seen: number[] = [];
    const handler = vi.fn(async () => undefined);
    const queue: ChangeQueue<undefined> = new ChangeQueue({ handler, onQueued: () => seen.push(queue.pendingCount()) });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen[0]).toBe(1);
    expect(seen.at(-1)).toBe(0);
  });
});

describe('observer failures stay out of the queue and the status store', () => {
  it('a throwing onQueued does not stop the queue from draining', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => undefined);
    const queue: ChangeQueue<undefined> = new ChangeQueue({ handler, onQueued: () => { throw new Error('ui'); } });
    queue.notify({ kind: 'modify', path: 'a.md' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(queue.pendingCount()).toBe(0);
  });

  it('a throwing status listener does not stop the others or throw to set()', () => {
    const store = createStatusStore(emptyStatus());
    const later = vi.fn();
    store.subscribe(() => { throw new Error('ui'); });
    store.subscribe(later);
    expect(() => store.set({ pendingCount: 2 })).not.toThrow();
    expect(later).toHaveBeenCalledTimes(1);
  });
});

describe('panelKey (sync panel redraw gate)', () => {
  it('changes only when the panel model changes', () => {
    const store = createStatusStore({ ...emptyStatus(), paired: true, vault: 'v', host: 'h', device: 'd' }, () => 0);
    const before = panelKey(store.get(), 0);
    expect(panelKey(store.get(), 0)).toBe(before);
    store.set({ pendingCount: 2 });
    expect(panelKey(store.get(), 0)).not.toBe(before);
  });
});

describe('watchBrake (large-change dialog follows the status)', () => {
  const scan = (edited: string[]): BrakeHold => ({ source: 'scan', deleted: 0, edited: edited.length, added: 0, paths: { deleted: [], edited, added: [] } });

  function fakeStatus(brake: BrakeHold | null) {
    let snapshot: { brake: BrakeHold | null } = { brake };
    const listeners = new Set<(s: { brake: BrakeHold | null }) => void>();
    return {
      listeners,
      get: () => snapshot,
      subscribe(listener: (s: { brake: BrakeHold | null }) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      set(next: BrakeHold | null) { snapshot = { brake: next }; for (const listener of listeners) listener(snapshot); },
    };
  }

  function fakeRoot() {
    const empty = vi.fn();
    const root: PanelNode = { createEl: () => root, createDiv: () => root, createSpan: () => root, addClass() {}, setAttr() {}, setText() {}, empty, addEventListener() {} };
    return { root, empty };
  }

  it('re-renders only on a model change, closes when the brake clears, and unsubscribes', () => {
    const status = fakeStatus(scan(['a.md']));
    const { root, empty } = fakeRoot();
    const onClose = vi.fn();
    const stop = watchBrake(status, root, onClose, () => undefined, () => undefined);
    expect(empty).toHaveBeenCalledTimes(1);
    status.set(scan(['a.md']));
    expect(empty).toHaveBeenCalledTimes(1);
    status.set(scan(['a.md', 'b.md']));
    expect(empty).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    status.set(null);
    expect(onClose).toHaveBeenCalledTimes(1);
    stop();
    expect(status.listeners.size).toBe(0);
  });
});
