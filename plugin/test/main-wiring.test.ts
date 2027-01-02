import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryFileStore } from '../src/file-store.js';
import { FileView, Platform, TFolder } from 'obsidian';
import SlatioSyncPlugin from '../src/main.js';
import { guardedSave } from '../src/device-session.js';
import { ChangeQueue } from '../src/watcher.js';

// Interval and timeout calls go through the globals, so fake timers reach them.
globalThis.window = {
  setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
  clearInterval: (id: number) => clearInterval(id),
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: number) => clearTimeout(id),
} as unknown as Window & typeof globalThis;
const fakeDocument = { hidden: false };
globalThis.document = fakeDocument as unknown as Document;
Object.assign(globalThis, { activeDocument: globalThis.document });

const pullResult = (status: string, extra: Record<string, unknown> = {}) => ({
  status, written: 0, trashed: 0, pendingDeletes: [], localChanged: [], moved: [], skippedLarge: 0, retry: [], damaged: [], collisions: [], ...extra,
});
const scanResult = (status: 'ok' | 'skipped', reason?: string) => ({
  status, ...(reason ? { reason } : {}), changes: [], brake: false, canSend: false, notices: [], counts: {}, stamps: new Map(),
  held: { deleted: [], added: [], edited: [], moved: [], hashes: new Map() },
});

// Loose on purpose: each test replaces the pieces it drives with its own fakes.
function makeRuntime(): any {
  return {
    ready: () => ({ ok: true }),
    pull: vi.fn(async () => pullResult('ok')),
    stop: vi.fn(),
    drain: vi.fn(async () => {}),
    trustStatus: () => ({ alarmed: false, reason: null, detail: null }),
    scanLocal: vi.fn(async () => scanResult('ok')),
    restoreHeld: vi.fn(),
    restoreFailure: () => null,
    giveUp: vi.fn(),
    activeKid: () => null,
  };
}

function makePlugin(runtime = makeRuntime()) {
  const app = { secretStorage: {}, vault: { getName: () => 'Test vault', configDir: '.obsidian', adapter: {} }, workspace: {} };
  const plugin = new SlatioSyncPlugin(app as never, { id: 'test', dir: 'plugins/test', version: '0.0.0' } as never) as any;
  plugin.runtime = runtime;
  plugin.poller = { starts: 0, stops: 0, start() { this.starts++; }, stop() { this.stops++; } };
  plugin.queue = { notify() {}, retryNow() {}, dispose: () => [], pendingCount: () => 0, stuckCount: () => 0 };
  plugin.startupScanDone = true;
  plugin.stateFiles = () => memoryFileStore();
  plugin.saveSettings = async () => ({ paired: false });
  plugin.publish = () => {};
  plugin.keepCopies = async () => {};
  plugin.showResultNotice = () => {};
  return plugin;
}

beforeEach(() => { fakeDocument.hidden = false; });
afterEach(() => { vi.useRealTimers(); });

describe('main.ts poller and interval wiring', () => {
  it('shows unlisted own writes in Messages and throttles the path-free toast cause', () => {
    const plugin = makePlugin();
    plugin.toast = vi.fn();
    plugin.afterPull(pullResult('ok', { unlistedOwnWrites: ['fid-only'] }));
    expect(plugin.status.get().messages).toEqual([expect.objectContaining({
      id: 'own-write-unlisted', type: 'local', title: 'Slatio Sync saw a change it did not make.',
      sub: 'Open Sync status.', dismissible: false,
    })]);
    expect(plugin.toast).toHaveBeenCalledWith('own-write-unlisted', 'Slatio Sync saw a change it did not make. Open Sync status.', { label: 'Open Sync status', kind: 'open-panel' });
    plugin.afterPull(pullResult('ok'));
    expect(plugin.status.get().messages).toEqual([]);
  });

  it('startInterval starts the poller when the runtime is ready', () => {
    const plugin = makePlugin();
    plugin.startInterval();
    expect(plugin.poller.starts).toBe(1);
    expect(plugin.intervalId).toBeDefined();
    plugin.stopOnAlarm();
  });

  it('startInterval does not start the poller when the runtime is not ready', () => {
    const runtime = makeRuntime();
    runtime.ready = () => ({ ok: false, missing: ['password'] } as never);
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    expect(plugin.poller.starts).toBe(0);
    plugin.stopOnAlarm();
  });

  it('the 30 s interval skips while a pull is in flight', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime();
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    plugin.pullStartedAt = Date.now();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runtime.pull).not.toHaveBeenCalled();
    plugin.pullStartedAt = null;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runtime.pull).toHaveBeenCalledTimes(1);
    plugin.stopOnAlarm();
  });

  it('stopOnAlarm stops the poller and clears the interval', () => {
    const plugin = makePlugin();
    plugin.startInterval();
    plugin.stopOnAlarm();
    expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
    expect(plugin.intervalId).toBeUndefined();
  });

  it('a pull that reports an alarm stops the poller through afterPull', async () => {
    const runtime = makeRuntime();
    runtime.pull = vi.fn(async () => pullResult('alarm'));
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    await plugin.runPull();
    expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
    expect(plugin.intervalId).toBeUndefined();
  });

  it('unpairing stops the poller', async () => {
    const plugin = makePlugin();
    plugin.startInterval();
    await plugin.pairingChanged(false);
    expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
    expect(plugin.intervalId).toBeUndefined();
  });

  it('re-pairing stops the poller before the new session starts', async () => {
    const plugin = makePlugin();
    plugin.startInterval();
    plugin.stateReady = false;
    await plugin.pairingChanged(true);
    expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
    expect(plugin.intervalId).toBeUndefined();
  });

  it('onunload stops the poller', async () => {
    const plugin = makePlugin();
    plugin.startInterval();
    plugin.onunload();
    expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
  });

  it('a scan that fails its trust check stops the loops', async () => {
    for (const reason of ['header-alarm', 'trust']) {
        const runtime = makeRuntime();
      runtime.scanLocal = vi.fn(async () => scanResult('skipped', reason));
      const plugin = makePlugin(runtime);
        plugin.startInterval();
      await plugin.runScan(false);
      expect(plugin.poller.stops).toBeGreaterThanOrEqual(1);
      expect(plugin.intervalId).toBeUndefined();
    }
  });

  it('a restore aborted by a trust reason stops the loops', async () => {
    const runtime = makeRuntime();
    runtime.restoreHeld = vi.fn(async () => ({ status: 'aborted', reason: 'scan-trust' }));
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    const stopOnAlarm = vi.spyOn(plugin, 'stopOnAlarm');
    await plugin.restoreBrake({ source: 'scan', canSend: true, deleted: 0, edited: 0, added: 0, paths: { deleted: [], edited: [], added: [] }, hashes: {} });
    expect(stopOnAlarm).toHaveBeenCalled();
    expect(plugin.intervalId).toBeUndefined();
  });

  it('a re-pair during an in-flight pull neither alarms nor toasts the new session', async () => {
    let resolvePull!: (value: unknown) => void;
    const runtime = makeRuntime();
    runtime.pull = vi.fn(() => new Promise(resolve => { resolvePull = resolve; }));
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    const stopOnAlarm = vi.spyOn(plugin, 'stopOnAlarm');
    const showResultNotice = vi.spyOn(plugin, 'showResultNotice');
    const pending = plugin.runPull();
    plugin.runtime = makeRuntime();
    resolvePull(pullResult('alarm'));
    expect(await pending).toBeNull();
    expect(stopOnAlarm).not.toHaveBeenCalled();
    expect(showResultNotice).not.toHaveBeenCalled();
    plugin.stopOnAlarm();
  });

  it('a re-pair during an in-flight pull that fails does not toast the new session', async () => {
    let rejectPull!: (error: unknown) => void;
    const runtime = makeRuntime();
    runtime.pull = vi.fn(() => new Promise((_, reject) => { rejectPull = reject; }));
    const plugin = makePlugin(runtime);
    const notify = vi.spyOn(plugin, 'notify');
    const pending = plugin.runPull();
    plugin.runtime = makeRuntime();
    rejectPull(new Error('boom'));
    expect(await pending).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('runtime replacement and unload', () => {
  function paired(runtime = makeRuntime()) {
    const plugin = makePlugin(runtime);
    plugin.session = { ...plugin.session, paired: true };
    plugin.stopped = false;
    plugin.saveSettings = async () => ({ paired: true });
    plugin.startSync = vi.fn();
    return plugin;
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));

  it('the new runtime starts only after the old one finished its work, and only once', async () => {
    let drained!: () => void;
    const runtime = makeRuntime();
    runtime.drain = vi.fn(() => new Promise<void>(resolve => { drained = resolve; }));
    const plugin = paired(runtime);
    const first = plugin.pairingChanged(true);
    await tick();
    // A second change while the first one waits: the old runtime is no longer on the plugin, and is still waited for.
    const second = plugin.pairingChanged(true);
    await tick();
    expect(runtime.stop).toHaveBeenCalled();
    expect(plugin.startSync).not.toHaveBeenCalled();
    drained();
    await Promise.all([first, second]);
    expect(plugin.startSync).toHaveBeenCalledTimes(1);
  });

  it('removing the pairing while a restart waits leaves sync stopped', async () => {
    let drained!: () => void;
    const runtime = makeRuntime();
    runtime.drain = vi.fn(() => new Promise<void>(resolve => { drained = resolve; }));
    const plugin = paired(runtime);
    const restart = plugin.pairingChanged(true);
    await tick();
    await plugin.pairingChanged(false);
    drained();
    await restart;
    expect(plugin.startSync).not.toHaveBeenCalled();
    expect(plugin.stopped).toBe(true);
  });

  it('a save that ends after unload does not start sync again', async () => {
    const plugin = paired();
    let write!: () => void;
    const save = guardedSave(plugin, () => new Promise<{ paired: boolean }>(resolve => { write = () => resolve({ paired: true }); }));
    await plugin.shutDown();
    write();
    await save;
    expect(plugin.stopped).toBe(true);
    await plugin.pairingChanged(true);
    expect(plugin.startSync).not.toHaveBeenCalled();
    expect(plugin.stopped).toBe(true);
  });
});

describe('wakePull mapping', () => {
  it.each([
    ['alarm', 'stop'],
    ['transient', 'failed'],
    ['ok', 'ok'],
    ['brake', 'ok'],
    ['retry', 'ok'],
  ] as const)('a %s pull maps to %s', async (status, expected) => {
    const runtime = makeRuntime();
    runtime.pull = vi.fn(async () => pullResult(status, status === 'brake' ? { brakeItems: [] } : {}));
    const plugin = makePlugin(runtime);
    expect(await plugin.wakePull()).toBe(expected);
    expect(runtime.pull).toHaveBeenCalledWith(undefined);
  });

  it('a pull that cannot run (not ready) maps to failed', async () => {
    const runtime = makeRuntime();
    runtime.ready = () => ({ ok: false, missing: ['password'] } as never);
    expect(await makePlugin(runtime).wakePull()).toBe('failed');
  });

  it('a pull that throws maps to failed', async () => {
    const runtime = makeRuntime();
    runtime.pull = vi.fn(async () => { throw new Error('boom'); });
    expect(await makePlugin(runtime).wakePull()).toBe('failed');
  });

  it('a stopped plugin maps to stop', async () => {
    const plugin = makePlugin();
    plugin.stopped = true;
    expect(await plugin.wakePull()).toBe('stop');
  });
});

describe('mobile visibility', () => {
  it('hidden stops the poller and pulls nothing', () => {
    const runtime = makeRuntime();
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    fakeDocument.hidden = true;
    plugin.onVisibilityChange();
    expect(plugin.poller.stops).toBe(1);
    expect(runtime.pull).not.toHaveBeenCalled();
    plugin.stopOnAlarm();
  });

  it('visible pulls once and restarts the poller', async () => {
    const runtime = makeRuntime();
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    fakeDocument.hidden = true;
    plugin.onVisibilityChange();
    fakeDocument.hidden = false;
    plugin.onVisibilityChange();
    expect(plugin.poller.starts).toBe(2);
    await vi.waitFor(() => expect(runtime.pull).toHaveBeenCalledTimes(1));
    plugin.stopOnAlarm();
  });

  it('visible after an alarm does nothing', () => {
    const runtime = makeRuntime();
    const plugin = makePlugin(runtime);
    plugin.startInterval();
    plugin.stopOnAlarm();
    const starts = plugin.poller.starts;
    fakeDocument.hidden = false;
    plugin.onVisibilityChange();
    expect(runtime.pull).not.toHaveBeenCalled();
    expect(plugin.poller.starts).toBe(starts);
  });
});

// Audit F-09: the startup scan ran only after a pull with status ok, and a skipped scan was never retried,
// so offline edits stayed unsent for the session while any record was held.
describe('startup scan after the first pull', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  it('runs after a pull that holds a record (status retry)', async () => {
    const runtime = makeRuntime();
    runtime.pull = vi.fn(async () => pullResult('retry', { retry: ['held-fid'] }));
    const plugin = makePlugin(runtime);
    plugin.startupScanDone = false;
    await plugin.runPull();
    await flush();
    expect(runtime.scanLocal).toHaveBeenCalledTimes(1);
  });

  it('runs again after the next pull when the scan was skipped, and then not again', async () => {
    const runtime = makeRuntime();
    runtime.scanLocal = vi.fn()
      .mockResolvedValueOnce(scanResult('skipped', 'header-transient'))
      .mockResolvedValue(scanResult('ok'));
    const plugin = makePlugin(runtime);
    plugin.startupScanDone = false;
    for (let pull = 0; pull < 3; pull++) { await plugin.runPull(); await flush(); }
    expect(runtime.scanLocal).toHaveBeenCalledTimes(2);
  });
});

// Audit F-08: every pull a push ran called retryNow, so two pushes held by conflicts released each other with no backoff.
describe('retryNow after a pull', () => {
  it('a pull a push ran releases waiting changes only when it applied something', () => {
    const plugin = makePlugin();
    plugin.queue.retryNow = vi.fn();
    plugin.afterPull(pullResult('retry', { retry: ['held-fid'] }), undefined, true);
    expect(plugin.queue.retryNow).toHaveBeenCalledTimes(0);
    plugin.afterPull(pullResult('ok', { written: 1 }), undefined, true);
    expect(plugin.queue.retryNow).toHaveBeenCalledTimes(1);
    plugin.afterPull(pullResult('retry', { retry: ['held-fid'] }));
    expect(plugin.queue.retryNow).toHaveBeenCalledTimes(2);
  });
});

describe('two pushes held by conflicts', () => {
  it('do not release each other through the pull each push runs', async () => {
    const plugin = makePlugin();
    let pulls = 0;
    const queue = new ChangeQueue({ handler: async () => {
      // As runtime.push: a minted name pulls first (onPulled), then the record is held by another.
      // A regression loops without yielding to timers: stop it so the test fails instead of hanging.
      if (++pulls > 20) return { status: 'refused', reason: 'test-bound', detail: 'loop' };
      plugin.afterPull(pullResult('retry', { retry: ['held-fid'] }), undefined, true);
      return { status: 'conflict', reason: 'path-held' };
    } });
    plugin.queue = queue;
    queue.notify({ kind: 'create', path: 'y1.md' }, { force: true });
    queue.notify({ kind: 'create', path: 'y2.md' }, { force: true });
    await new Promise(resolve => setTimeout(resolve, 2500));
    queue.dispose();
    expect(pulls).toBe(2);
  }, 10_000);
});

// Audit F-13: a notice can name a note, and the log lives in the vault folder.
describe('ui.notice logging', () => {
  it('logs the notice text only at debug level', () => {
    const plugin = makePlugin();
    plugin.log = { info: vi.fn(), debug: vi.fn() };
    plugin.notify('Two notes differed only in letter case. One is now "PRIVATE.md".');
    expect(plugin.log.info).toHaveBeenCalledWith('ui.notice', {});
    expect(plugin.log.debug).toHaveBeenCalledWith('ui.notice.text', { text: 'Two notes differed only in letter case. One is now "PRIVATE.md".' });
  });
});

describe('phone header button', () => {
  function el() {
    const node = {
      attrs: {} as Record<string, string>, text: [] as string[], removed: false,
      setAttr(name: string, value: string) { node.attrs[name] = value; }, addClass() {}, empty() { node.text = []; }, setText() {},
      addEventListener() {}, remove() { node.removed = true; }, createSpan: () => ({ addClass() {}, setText: (t: string) => node.text.push(t) }),
    };
    return node;
  }
  function phone(mobile: boolean) {
    const added: Array<ReturnType<typeof el>> = [];
    const view = () => Object.assign(Object.create(FileView.prototype), { addAction: () => { const node = el(); added.push(node); return node; } });
    const leaves = [{ view: view() }, { view: {} }];
    const events: Record<string, () => void> = {};
    const cleanups: Array<() => void> = [];
    const plugin = makePlugin();
    plugin.app.workspace = { iterateRootLeaves: (fn: (leaf: unknown) => void) => leaves.forEach(fn), on: (name: string, fn: () => void) => { events[name] = fn; return {}; } };
    plugin.register = (fn: () => void) => cleanups.push(fn);
    plugin.addRibbonIcon = () => el();
    plugin.addStatusBarItem = () => el();
    Platform.isMobile = mobile;
    try { plugin.mountStatus(); } finally { Platform.isMobile = false; }
    return { plugin, added, leaves, events, cleanups, view };
  }

  it('adds one button per file view, redraws it, and drops it when the view closes or the plugin unloads', () => {
    const p = phone(true);
    p.events['layout-change']!();
    p.events['active-leaf-change']!();
    expect(p.added).toHaveLength(1);
    expect(p.added[0]!.attrs.role).toBe('button');
    p.plugin.status.set({ paired: true, ready: true, transient: true });
    expect(p.added[0]!.text).toEqual(['Offline']);
    p.leaves[0] = { view: p.view() };
    p.events['layout-change']!();
    expect(p.added.map(node => node.removed)).toEqual([true, false]);
    for (const cleanup of p.cleanups) cleanup();
    expect(p.added[1]!.removed).toBe(true);
  });

  it('adds nothing on desktop', () => {
    const p = phone(false);
    expect(p.added).toEqual([]);
    expect(p.events).toEqual({});
  });
});

describe('unlisted files and other devices wiring', () => {
  const withVault = () => {
    const plugin = makePlugin();
    const list = vi.fn(async () => ({ files: ['new.md'], folders: [] }));
    plugin.app.vault.getAllLoadedFiles = () => [Object.assign(new TFolder(), { path: '/' })];
    plugin.app.vault.adapter = { list, exists: async () => true };
    plugin.log = { info: vi.fn(), warn: vi.fn() };
    return { plugin, list };
  };

  it('stores unlisted paths, logs the count only, and runs one check at a time', async () => {
    vi.useFakeTimers();
    const { plugin, list } = withVault();
    const first = plugin.checkUnlisted();
    const second = plugin.checkUnlisted();
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([first, second]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(plugin.status.get().unlisted).toEqual(['new.md']);
    expect(plugin.log.info).toHaveBeenCalledWith('unlisted.found', { count: 1 });
  });

  it('a check that started before a re-pair does not report into the new pairing', async () => {
    vi.useFakeTimers();
    const { plugin } = withVault();
    const stale = plugin.checkUnlisted();
    plugin.runtime = makeRuntime(); // re-paired: a new runtime replaces the one the check started with
    await vi.advanceTimersByTimeAsync(3_000);
    await stale;
    expect(plugin.status.get().unlisted).toEqual([]);
  });

  it('a manual rescan waits for the check before the scan', async () => {
    vi.useFakeTimers();
    const { plugin, list } = withVault();
    plugin.notify = vi.fn();
    const run = plugin.runScan(true);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(plugin.runtime.scanLocal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(list).toHaveBeenCalled();
    expect(plugin.runtime.scanLocal).toHaveBeenCalled();
  });

  it('checks every 10 minutes from the interval, not on a hidden phone', async () => {
    vi.useFakeTimers();
    const { plugin, list } = withVault();
    plugin.startInterval();
    plugin.unlistedAt = Date.now();
    await vi.advanceTimersByTimeAsync(570_000);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(list).toHaveBeenCalledTimes(1);
    Platform.isMobile = true; fakeDocument.hidden = true;
    await vi.advanceTimersByTimeAsync(600_000);
    Platform.isMobile = false;
    expect(list).toHaveBeenCalledTimes(1);
    plugin.stopOnAlarm();
  });

  it('asks the channel to read peers when the pull had changes', () => {
    const plugin = makePlugin();
    const cycle = vi.fn(async () => {});
    plugin.statusChannel = { cycle, observe() {}, stop() {} };
    plugin.afterPull(pullResult('ok', { changes: 2 }));
    plugin.afterPull(pullResult('ok', { changes: 0 }));
    expect(cycle.mock.calls).toEqual([[{ changes: true }], [{ changes: false }]]);
  });

  it('two devices do not echo: what this device writes ignores the other devices', () => {
    const plugin = makePlugin();
    plugin.status.set({ paired: true, ready: true, othersPending: 9 });
    expect(plugin.status.get().state).toBe('syncing');
    expect(plugin.channelInput()).toMatchObject({ state: 'synced', othersPending: 0, pendingCount: 0 });
  });
});
