import { describe, expect, it, vi } from 'vitest';
import { b32, deriveKeySet, newVaultId, newVaultKey } from '../../packages/sync-format/src/index.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import { contentHash } from '../../packages/sync-format/src/records.js';
import { createRuntime } from '../src/runtime.js';
import { PullEngine, type PullResult } from '../src/pull.js';
import { sanitizeSyncState, type SyncState } from '../src/sync-state.js';
import { obsidianVaultIO } from '../src/obsidian-io.js';
import { scanLocalVault } from '../src/startup-scan.js';
import { ChangeQueue, pendingEvents } from '../src/watcher.js';
import type { Device } from '../test-support/devices.js';
import { allFileRecords, queue, settle, world } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import { memoryVault } from '../test-support/memory-vault.js';
import type { SimSlatio } from '../test-support/sim-slatio.js';
import { mulberry32, seededBytes } from '../test-support/seeded.js';

const unreachable: PullResult = { status: 'transient', written: 0, skippedLarge: 0, trashed: 0, pendingDeletes: [], localChanged: [], retry: [], damaged: [], collisions: [] };

const RESTART_DEVICE_ID = b32(seededBytes(0x5245, 16));
const DEFAULT_LIMIT = 200 * 1024 * 1024;
const LARGE = 50 * 1024 * 1024;
const noSleep = async (_ms: number) => undefined;

// A new runtime over the same files and vault adapter, as after a plugin restart.
async function restart(device: Device, fake: FakeCouch, slatio: SimSlatio, maxFileBytes = DEFAULT_LIMIT, scanSleep = noSleep): Promise<Device> {
  const custody = await slatio.custody();
  let clock = 1_900_000_000_000;
  const runtime = createRuntime({
    settings: { couchUrl: 'https://couch.test', dbName: fake.dbName, username: 'device', vaultId: slatio.vid, deviceName: device.name, deviceId: '', ovid: '' },
    secrets: {
      get(key) {
        if (key === 'password') return 'simulated-password';
        if (key === 'vaultKeys') return custody.vaultKeys;
        if (key === 'authorityPublic') return custody.authorityPublic;
        return null;
      },
    },
    files: device.files,
    io: device.io,
    transport: fake,
    now: () => ++clock,
    deviceId: RESTART_DEVICE_ID,
    maxFileBytes,
    onChanged: () => undefined,
    scanSleep,
  });
  return { ...device, runtime };
}

// Pull, scan, then push what the scan queued. settle() is not used: it rescans every device itself.
async function reconcile(device: Device, fake: FakeCouch, slatio: SimSlatio, maxFileBytes?: number, scanSleep?: typeof noSleep) {
  const restarted = await restart(device, fake, slatio, maxFileBytes, scanSleep);
  expect((await restarted.runtime.pull()).status).toBe('ok');
  const scan = await restarted.runtime.scanLocal();
  const results = [];
  for (const change of scan.changes) results.push(await restarted.runtime.push(change));
  return { device: restarted, scan, results };
}

async function pullDevice(device: Device): Promise<void> {
  expect((await device.runtime.pull()).status).toBe('ok');
}

async function liveRecords(fake: FakeCouch, slatio: SimSlatio) {
  return allFileRecords(fake, slatio);
}

describe('startup scan', () => {
  it('a) pushes an untracked note after a restart and the second device receives it', async () => {
    const { fake, slatio, a, b } = await world('scan-a');
    a.io.setText('notes/offline.md', 'written while off\n');
    const { device, scan, results } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/offline.md' }]);
    expect(results.map(result => result.status)).toEqual(['pushed']);
    await pullDevice(b);
    expect(b.io.text('notes/offline.md')).toBe('written while off\n');
    expect(device.io.text('notes/offline.md')).toBe('written while off\n');
  });

  it('b) pushes a tracked note edited while the plugin was off', async () => {
    const { fake, slatio, a, b } = await world('scan-b');
    a.io.setText('notes/edit.md', 'v1\n');
    queue(a, { kind: 'upsert', path: 'notes/edit.md' });
    await settle([a, b], slatio);
    a.io.setText('notes/edit.md', 'v2 edited offline\n');
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/edit.md' }]);
    expect(results.map(result => result.status)).toEqual(['pushed']);
    await pullDevice(b);
    expect(b.io.text('notes/edit.md')).toBe('v2 edited offline\n');
  });

  it('c) deletes remotely a note deleted offline and the second device trashes it', async () => {
    const { fake, slatio, a, b } = await world('scan-c');
    // A second note keeps the local list non-empty; an empty list is the unmounted-folder case and never deletes.
    a.io.setText('notes/keep.md', 'stays\n');
    a.io.setText('notes/gone.md', 'bye\n');
    queue(a, { kind: 'upsert', path: 'notes/gone.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    expect(b.io.text('notes/gone.md')).toBe('bye\n');
    a.io.remove('notes/gone.md');
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'delete', path: 'notes/gone.md' }]);
    expect(results.map(result => result.status)).toEqual(['pushed']);
    expect((await liveRecords(fake, slatio)).map(record => record.p)).not.toContain('notes/gone.md');
    await pullDevice(b);
    expect(b.io.text('notes/gone.md')).toBeUndefined();
    expect(b.io.trashList.map(file => file.path)).toContain('notes/gone.md');
  });

  it('d) keeps the file id for an offline rename and the second device sees a rename', async () => {
    const { fake, slatio, a, b } = await world('scan-d');
    a.io.setText('notes/old.md', 'same body\n');
    queue(a, { kind: 'upsert', path: 'notes/old.md' });
    await settle([a, b], slatio);
    const fid = (await liveRecords(fake, slatio)).find(record => record.p === 'notes/old.md')!.fid;
    a.io.remove('notes/old.md');
    a.io.setText('notes/new.md', 'same body\n');
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'rename', from: 'notes/old.md', to: 'notes/new.md' }]);
    expect(results.map(result => result.status)).toEqual(['pushed']);
    const records = await liveRecords(fake, slatio);
    expect(records.filter(record => record.fid === fid).map(record => record.p)).toEqual(['notes/new.md']);
    expect(records.filter(record => record.p === 'notes/old.md')).toEqual([]);
    await pullDevice(b);
    expect(b.io.text('notes/new.md')).toBe('same body\n');
    expect(b.io.text('notes/old.md')).toBeUndefined();
  });

  it('e) queues no deletes when 30 of 40 tracked notes are missing, and when the local list is empty', async () => {
    const { fake, slatio, a, b } = await world('scan-e');
    const paths = Array.from({ length: 40 }, (_, i) => `notes/brake-${i}.md`);
    for (const path of paths) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a, b], slatio);
    for (const path of paths.slice(0, 30)) a.io.remove(path);
    const braked = await reconcile(a, fake, slatio);
    expect(braked.scan.brake).toBe(true);
    expect(braked.scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
    expect(braked.scan.counts.missing).toBe(30);
    expect((await liveRecords(fake, slatio)).length).toBe(40);

    const { fake: fake2, slatio: slatio2, a: c, b: d } = await world('scan-e2');
    const tenPaths = Array.from({ length: 10 }, (_, i) => `notes/empty-${i}.md`);
    for (const path of tenPaths) { c.io.setText(path, `${path}\n`); queue(c, { kind: 'upsert', path }); }
    await settle([c, d], slatio2);
    for (const path of tenPaths) c.io.remove(path);
    const empty = await reconcile(c, fake2, slatio2);
    expect(empty.scan.brake).toBe(true);
    expect(empty.scan.changes).toEqual([]);
    expect((await liveRecords(fake2, slatio2)).length).toBe(10);
  });

  it('f) reports the held paths for a delete brake and for a mass-edit brake, and queues the same changes as before', async () => {
    const { fake, slatio, a } = await world('scan-f');
    const paths = Array.from({ length: 40 }, (_, i) => `notes/held-${i}.md`);
    for (const path of paths) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a], slatio);
    for (const path of paths.slice(0, 30)) a.io.remove(path);
    const deleted = await reconcile(a, fake, slatio);
    expect(deleted.scan.brake).toBe(true);
    expect(deleted.scan.changes).toEqual([]);
    expect([...deleted.scan.held.deleted].sort()).toEqual(paths.slice(0, 30).sort());
    expect(deleted.scan.held.added).toEqual([]);
    expect(deleted.scan.held.edited).toEqual([]);

    const { fake: fake2, slatio: slatio2, a: c } = await world('scan-f2');
    const edits = Array.from({ length: 40 }, (_, i) => `notes/edit-${i}.md`);
    for (const path of edits) { c.io.setText(path, `${path}\n`); queue(c, { kind: 'upsert', path }); }
    await settle([c], slatio2);
    for (const path of edits.slice(0, 30)) c.io.setText(path, `${path} changed\n`);
    const edited = await reconcile(c, fake2, slatio2);
    expect(edited.scan.brake).toBe(true);
    expect(edited.scan.changes).toEqual([]);
    expect([...edited.scan.held.edited].sort()).toEqual(edits.slice(0, 30).sort());
    expect(edited.scan.held.deleted).toEqual([]);
    expect(edited.scan.held.added).toEqual([]);
  });

  it('g) reports no held paths when nothing is braked', async () => {
    const { fake, slatio, a } = await world('scan-g');
    for (const path of ['notes/one.md', 'notes/keep.md']) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a], slatio);
    a.io.remove('notes/one.md');
    const scan = await reconcile(a, fake, slatio);
    expect(scan.scan.brake).toBe(false);
    expect(scan.scan.held).toEqual({ deleted: [], added: [], edited: [], moved: [], hashes: new Map() });
  });

  it('f) skips refused paths and files over the size limit, counting them, and queues nothing for them', async () => {
    const { fake, slatio, a } = await world('scan-f');
    a.io.setText('.obsidian/app.json', '{}');
    a.io.setText('notes/../escape.md', 'x');
    a.io.setText('notes/big.md', 'x'.repeat(100));
    const { scan, results } = await reconcile(a, fake, slatio, 50);
    expect(scan.changes).toEqual([]);
    expect(results).toEqual([]);
    expect(scan.counts.skippedRefused).toBe(2);
    expect(scan.counts.skippedLarge).toBe(1);
  });

  it('g) a second scan after the pushes queues nothing', async () => {
    const { fake, slatio, a } = await world('scan-g');
    a.io.setText('notes/idem.md', 'once\n');
    const first = await reconcile(a, fake, slatio);
    expect(first.scan.changes).toHaveLength(1);
    const again = await reconcile(a, fake, slatio);
    expect(again.scan.changes).toEqual([]);
    expect(again.scan.counts.untracked).toBe(0);
    expect(again.scan.counts.modified).toBe(0);
    expect(again.scan.counts.missing).toBe(0);
  });

  it('h) a case-only difference between local and tracked paths is a rename, not untracked plus missing', async () => {
    const { fake, slatio, a, b } = await world('scan-h');
    a.io.setText('notes/Case.md', 'case body\n');
    queue(a, { kind: 'upsert', path: 'notes/Case.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/Case.md');
    a.io.setText('notes/case.md', 'case body\n');
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'rename', from: 'notes/Case.md', to: 'notes/case.md' }]);
    expect(scan.counts.untracked).toBe(0);
    expect(scan.counts.missing).toBe(0);
  });

  it('i) a tracked file with the synced content and a different mtime queues nothing', async () => {
    const { fake, slatio, a, b } = await world('scan-i');
    a.io.setText('notes/mtime.md', 'same\n');
    queue(a, { kind: 'upsert', path: 'notes/mtime.md' });
    await settle([a, b], slatio);
    a.io.setText('notes/mtime.md', 'same\n', 1_000);
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([]);
  });

  it('j) converges across 200 seeded offline edit, create, delete and rename mixes', async () => {
    const seeds = 200;
    let brakeSeeds = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const rng = mulberry32(seed * 7_919 + 17);
      const { fake, slatio, a, b } = await world(`scan-j${seed}`, { seed });
      const base = Array.from({ length: 24 }, (_, i) => `notes/base-${i}.md`);
      for (const path of base) { a.io.setText(path, `base ${path}\n`); queue(a, { kind: 'upsert', path }); }
      await settle([a, b], slatio);
      const pool = [...base];
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j]!, pool[i]!]; }
      const survivors: string[] = [];
      const deleted: string[] = [];
      const gone: string[] = [];
      const ops = 1 + Math.floor(rng() * 8);
      for (let k = 0; k < ops; k++) {
        const path = pool[k]!;
        const roll = rng();
        if (roll < 0.25) { a.io.remove(path); deleted.push(path); gone.push(path); }
        else if (roll < 0.5) { const text = `base ${path}\nedit ${seed}-${k}\n`; a.io.setText(path, text); survivors.push(text); }
        else if (roll < 0.75) { const to = `notes/moved-${seed}-${k}.md`; const text = `base ${path}\n`; a.io.remove(path); a.io.setText(to, text); survivors.push(text); gone.push(path); }
        else { const to = `notes/new-${seed}-${k}.md`; const text = `created ${seed}-${k}\n`; a.io.setText(to, text); survivors.push(text); }
      }
      // Up to 12 more offline deletes: with more than 10 tracked files gone, the cap must queue no deletes or renames.
      const mass = Math.floor(rng() * 13);
      for (let m = 0; m < mass; m++) { const path = pool[ops + m]!; a.io.remove(path); deleted.push(path); gone.push(path); }
      // Index lag: pool[23] is never touched above, so it stays on disk while hidden from the listing.
      const hidden = rng() < 0.5;
      if (hidden) a.io.hiddenFromIndex.add(pool[23]!);
      const braked = gone.length > 10;
      const { device, scan, results } = await reconcile(a, fake, slatio);
      a.io.hiddenFromIndex.clear();
      expect(scan.brake, `seed ${seed}`).toBe(braked);
      expect(results.every(result => result.status === 'pushed'), `seed ${seed}`).toBe(true);
      if (braked) {
        brakeSeeds++;
        expect(scan.counts.deletesQueued, `seed ${seed}`).toBe(0);
        await pullDevice(b);
        for (const path of gone) expect(b.io.text(path), `seed ${seed} ${path}`).toBeDefined();
        continue;
      }
      expect(scan.counts.deletesQueued, `seed ${seed}`).toBe(deleted.length);
      await pullDevice(b);
      await pullDevice(device);
      expect(b.io.list(), `seed ${seed}`).toEqual(device.io.list());
      for (const path of device.io.list()) expect(b.io.text(path), `seed ${seed} ${path}`).toBe(device.io.text(path));
      const finalTexts = device.io.list().map(path => device.io.text(path));
      for (const text of survivors) expect(finalTexts, `seed ${seed}`).toContain(text);
      for (const path of deleted) expect(device.io.list(), `seed ${seed}`).not.toContain(path);
    }
    expect(brakeSeeds).toBeGreaterThan(0);
  }, 900_000);

  it('k) an index-lagging file (listed absent, still on disk) is not deleted', async () => {
    const { fake, slatio, a, b } = await world('scan-k');
    a.io.setText('notes/lag.md', 'lagging\n');
    a.io.setText('notes/keep.md', 'stays\n');
    queue(a, { kind: 'upsert', path: 'notes/lag.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    a.io.hiddenFromIndex.add('notes/lag.md');
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([]);
    expect(scan.counts.missing).toBe(0);
    a.io.hiddenFromIndex.clear();
    expect(a.io.text('notes/lag.md')).toBe('lagging\n');
  });

  it('l) an iCloud placeholder next to a missing tracked file blocks its delete', async () => {
    const { fake, slatio, a, b } = await world('scan-l');
    a.io.setText('notes/cloud.md', 'in icloud\n');
    a.io.setText('notes/keep.md', 'stays\n');
    queue(a, { kind: 'upsert', path: 'notes/cloud.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/cloud.md');
    a.io.setText('notes/.cloud.md.icloud', 'placeholder');
    a.io.hiddenFromIndex.add('notes/.cloud.md.icloud');
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
  });

  it('m) a listing that changes between two listings queues no deletes', async () => {
    const { fake, slatio, a, b } = await world('scan-m');
    a.io.setText('notes/u.md', 'u\n');
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/u.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/u.md');
    // The sleep between the two listings adds a file, so the second listing is one entry longer.
    const { scan } = await reconcile(a, fake, slatio, undefined, async () => { a.io.setText('notes/appeared.md', 'new\n'); });
    expect(scan.counts.unstable).toBe(true);
    expect(scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
    expect(scan.changes).toContainEqual({ kind: 'upsert', path: 'notes/appeared.md' });
  });

  it('n) queues no deletes and shows the notice when 11 tracked files are missing', async () => {
    const { fake, slatio, a, b } = await world('scan-n');
    const paths = Array.from({ length: 11 }, (_, i) => `notes/cap-${i}.md`);
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    for (const path of paths) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a, b], slatio);
    for (const path of paths) a.io.remove(path);
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.brake).toBe(true);
    expect(scan.changes.filter(change => change.kind === 'delete')).toEqual([]);
    expect(scan.notices).toEqual(['11 synced files are missing from this vault. Nothing was deleted and 0 moved files were held. Check the vault folder, then review it in the Slatio panel.']);
    expect((await liveRecords(fake, slatio)).length).toBe(12);
  });

  it('o) queues exactly 10 deletes when 10 tracked files are missing', async () => {
    const { fake, slatio, a, b } = await world('scan-o');
    const paths = Array.from({ length: 10 }, (_, i) => `notes/ten-${i}.md`);
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    for (const path of paths) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a, b], slatio);
    for (const path of paths) a.io.remove(path);
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.brake).toBe(false);
    expect(scan.changes.filter(change => change.kind === 'delete')).toHaveLength(10);
    expect(results.every(result => result.status === 'pushed')).toBe(true);
    expect(scan.notices).toEqual([]);
  });

  it('p) a tracked note emptied while the plugin was closed is queued and reaches the second device', async () => {
    const { fake, slatio, a, b } = await world('scan-p');
    a.io.setText('notes/zero.md', 'content\n');
    queue(a, { kind: 'upsert', path: 'notes/zero.md' });
    await settle([a, b], slatio);
    a.io.setText('notes/zero.md', '');
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/zero.md' }]);
    expect(results.every(result => result.status === 'pushed')).toBe(true);
    await settle([a, b], slatio);
    expect(b.io.text('notes/zero.md')).toBe('');
  });

  it('q) a mass edit queues nothing, and a manual rescan does not lift the brake', async () => {
    const { fake, slatio, a, b } = await world('scan-q');
    const paths = Array.from({ length: 40 }, (_, i) => `notes/mass-${i}.md`);
    for (const path of paths) { a.io.setText(path, `${path}\n`); queue(a, { kind: 'upsert', path }); }
    await settle([a, b], slatio);
    for (const path of paths.slice(0, 25)) a.io.setText(path, `${path} edited\n`);
    const { device, scan } = await reconcile(a, fake, slatio);
    expect(scan.brake).toBe(true);
    expect(scan.changes).toEqual([]);
    expect(scan.notices).toEqual(['25 notes differ from the last sync. Nothing was uploaded. Review it in the Slatio panel.']);
    const manual = await device.runtime.scanLocal();
    expect(manual.brake).toBe(true);
    expect(manual.changes).toEqual([]);
    expect(manual.held).toEqual(scan.held);
  });

  it('r) skips a tombstoned path that reappears untracked instead of recreating it', async () => {
    const { fake, slatio, a, b } = await world('scan-r');
    a.io.setText('notes/t.md', 'tomb\n');
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/t.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    b.io.remove('notes/t.md');
    queue(b, { kind: 'delete', path: 'notes/t.md' });
    await settle([a, b], slatio);
    expect(a.io.text('notes/t.md')).toBeUndefined();
    a.io.setText('notes/t.md', 'tomb again\n');
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([]);
    expect(scan.counts.skippedTombstoned).toBe(1);
    expect(scan.notices).toEqual(['1 local files match notes deleted on another device. They were not uploaded.']);
  });

  it('s) an orphaned old path (trash failed after a rename) is not pushed as a new note', async () => {
    const { fake, slatio, a, b } = await world('scan-s');
    a.io.setText('notes/A.md', 'orphan body\n');
    queue(a, { kind: 'upsert', path: 'notes/A.md' });
    await settle([a, b], slatio);
    // Renamed offline on b; the scan on b pairs it as a rename.
    b.io.rename?.('notes/A.md', 'notes/B.md');
    const renamed = await reconcile(b, fake, slatio);
    expect(renamed.scan.changes).toEqual([{ kind: 'rename', from: 'notes/A.md', to: 'notes/B.md' }]);
    // On a, the pull writes B but the trash of A fails, leaving A as an orphan.
    const trash = a.io.trash.bind(a.io);
    a.io.trash = async (path: string) => { if (path === 'notes/A.md') throw new Error('trash failed'); return trash(path); };
    await a.runtime.pull();
    a.io.trash = trash;
    expect(a.io.text('notes/A.md')).toBe('orphan body\n');
    const scan = await a.runtime.scanLocal();
    expect(scan.changes).toEqual([]);
    expect(a.io.text('notes/B.md')).toBe('orphan body\n');
  });

  it('t) pairs an NFD local name with the NFC tracked name as the same file', async () => {
    const { fake, slatio, a, b } = await world('scan-t');
    a.io.setText('notes/caf\u00e9.md', 'coffee\n');
    queue(a, { kind: 'upsert', path: 'notes/caf\u00e9.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/caf\u00e9.md');
    a.io.setText('notes/cafe\u0301.md', 'coffee\n');
    const { scan } = await reconcile(a, fake, slatio);
    expect(scan.changes).toEqual([]);
    expect(scan.counts.missing).toBe(0);
    expect(scan.counts.untracked).toBe(0);
  });

  it('u) a tracked file that cannot be read is skipped without aborting the scan', async () => {
    const { fake, slatio, a, b } = await world('scan-u');
    a.io.setText('notes/bad.md', 'bad\n');
    a.io.setText('notes/fine.md', 'fine\n');
    queue(a, { kind: 'upsert', path: 'notes/bad.md' });
    queue(a, { kind: 'upsert', path: 'notes/fine.md' });
    await settle([a, b], slatio);
    a.io.setText('notes/fine.md', 'fine edited\n');
    // The unreadable file changed, so it is hashed and the read fails; an unchanged file is not read at all (fast path).
    a.io.setText('notes/bad.md', 'bad edited\n');
    a.io.unreadable.add('notes/bad.md');
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.status).toBe('ok');
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/fine.md' }]);
    expect(scan.counts.unreadable).toBe(1);
    expect(results.map(result => result.status)).toEqual(['pushed']);
  });

  it('v) hashes at most 4 files at once and never two files over 50 MB at once', async () => {
    const { fake, slatio, a, b } = await world('scan-v');
    // A missing tracked file makes the scan hash the untracked files for rename pairing.
    a.io.setText('notes/gone.md', 'gone\n');
    queue(a, { kind: 'upsert', path: 'notes/gone.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/gone.md');
    for (let i = 0; i < 9; i++) a.io.setText(`notes/small-${i}.md`, `small ${i}\n`);
    await a.io.write('notes/big-1.md', new Uint8Array(LARGE + 1), 0);
    await a.io.write('notes/big-2.md', new Uint8Array(LARGE + 1), 0);
    const device = await restart(a, fake, slatio);
    a.io.maxReadsInFlight = 0;
    a.io.maxLargeReadsInFlight = 0;
    const scan = await device.runtime.scanLocal();
    expect(scan.changes).toHaveLength(12);
    expect(a.io.maxReadsInFlight).toBeLessThanOrEqual(4);
    expect(a.io.maxLargeReadsInFlight).toBe(1);
  }, 60_000);

  it('w) does not pair a rename when the tracked entry was written under another kid', async () => {
    const keys = await deriveKeySet(seededBytes(0x4b, 32), seededBytes(0x56, 16), 'v2');
    const io = memoryVault();
    const body = new TextEncoder().encode('same body\n');
    await io.write('notes/new.md', body, 0);
    const hash = await contentHash(keys, body);
    const fid = b32(seededBytes(0x77, 16));
    const entry = (kid: string) => ({ seq: 0, files: { [fid]: { path: 'notes/old.md', rev: '1-x', g: 1, kid, syncedHash: hash } } });
    const rotated = await scanLocalVault({ io, list: () => io.listFiles(), state: entry('v1'), keys, kid: 'v2', maxFileBytes: DEFAULT_LIMIT, sleep: noSleep });
    expect(rotated.changes.filter(change => change.kind === 'rename')).toEqual([]);
    expect(rotated.changes).toEqual(expect.arrayContaining([{ kind: 'delete', path: 'notes/old.md' }, { kind: 'upsert', path: 'notes/new.md' }]));
    const same = await scanLocalVault({ io, list: () => io.listFiles(), state: entry('v2'), keys, kid: 'v2', maxFileBytes: DEFAULT_LIMIT, sleep: noSleep });
    expect(same.changes).toEqual([{ kind: 'rename', from: 'notes/old.md', to: 'notes/new.md' }]);
  });

  // Moves 'count' tracked notes to moved/ with the same bytes, then returns their paths.
  async function moveNotes(device: Device, prefix: string, count: number): Promise<string[]> {
    const paths = Array.from({ length: count }, (_, i) => `notes/${prefix}-${i}.md`);
    device.io.setText('notes/keep.md', 'keep\n');
    queue(device, { kind: 'upsert', path: 'notes/keep.md' });
    for (const path of paths) { device.io.setText(path, `${path}\n`); queue(device, { kind: 'upsert', path }); }
    return paths;
  }

  it('x) holds 11 moved notes: no deletes, no uploads of the moved copies, and a counts-only notice', async () => {
    const { fake, slatio, a, b } = await world('scan-x');
    const paths = await moveNotes(a, 'mv', 11);
    await settle([a, b], slatio);
    for (const path of paths) { a.io.remove(path); a.io.setText(path.replace('notes/', 'moved/'), `${path}\n`); }
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.brake).toBe(true);
    expect(scan.counts.heldRenameCandidates).toBe(11);
    expect(scan.changes).toEqual([]);
    expect(results).toEqual([]);
    expect(scan.notices).toEqual(['11 synced files are missing from this vault. Nothing was deleted and 11 moved files were held. Check the vault folder, then review it in the Slatio panel.']);
    expect((await liveRecords(fake, slatio)).length).toBe(12);
  });

  it('y) renames 10 moved notes under the cap and creates no duplicates', async () => {
    const { fake, slatio, a, b } = await world('scan-y');
    const paths = await moveNotes(a, 'mv', 10);
    await settle([a, b], slatio);
    for (const path of paths) { a.io.remove(path); a.io.setText(path.replace('notes/', 'moved/'), `${path}\n`); }
    const { scan, results } = await reconcile(a, fake, slatio);
    expect(scan.brake).toBe(false);
    expect(scan.changes.filter(change => change.kind === 'rename')).toHaveLength(10);
    expect(scan.changes.filter(change => change.kind !== 'rename')).toEqual([]);
    expect(scan.counts.heldRenameCandidates).toBe(0);
    expect(results.every(result => result.status === 'pushed')).toBe(true);
    expect((await liveRecords(fake, slatio)).length).toBe(11);
  });

  it('z) an unstable listing holds a moved note instead of uploading it as new', async () => {
    const { fake, slatio, a, b } = await world('scan-z');
    a.io.setText('notes/u.md', 'u\n');
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/u.md' });
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/u.md');
    a.io.setText('moved/u.md', 'u\n');
    const { scan } = await reconcile(a, fake, slatio, undefined, async () => { a.io.setText('notes/appeared.md', 'new\n'); });
    expect(scan.counts.unstable).toBe(true);
    expect(scan.changes.filter(change => change.kind === 'delete' || change.kind === 'rename')).toEqual([]);
    expect(scan.changes).not.toContainEqual({ kind: 'upsert', path: 'moved/u.md' });
    expect(scan.counts.heldRenameCandidates).toBe(1);
    expect(scan.changes).toContainEqual({ kind: 'upsert', path: 'notes/appeared.md' });
  });

  it('fc) skips the scan with a counts-only notice when tracked files exist but the record store is missing', async () => {
    const { fake, slatio, a, b } = await world('scan-fc');
    a.io.setText('notes/keep.md', 'keep\n');
    queue(a, { kind: 'upsert', path: 'notes/keep.md' });
    await settle([a, b], slatio);
    a.io.setText('notes/new.md', 'new\n');
    await a.files.remove('records.json');
    const restarted = await restart(a, fake, slatio);
    // The scan first tries to rebuild the records with a pull; this one cannot.
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockResolvedValue(unreachable);
    const scan = await restarted.runtime.scanLocal();
    pull.mockRestore();
    expect(scan.status).toBe('skipped');
    expect(scan.changes).toEqual([]);
    expect(scan.notices).toEqual(['Local sync records are missing. The startup scan was skipped.']);
  });

  it('fe) a synced note renamed only in letter case while closed is sent as a rename, with no notice', async () => {
    const { fake, slatio, a, b } = await world('scan-fe');
    a.io.setText('notes/a.md', 'case\n');
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    a.io.remove('notes/a.md');
    a.io.setText('notes/A.md', 'case\n');
    const restarted = await restart(a, fake, slatio);
    const scan = await restarted.runtime.scanLocal();
    expect(scan.changes).toEqual([{ kind: 'rename', from: 'notes/a.md', to: 'notes/A.md' }]);
    expect(scan.notices).toEqual([]);
  });

  it('fd) skips the scan when one of three tracked files has no record, though the others do', async () => {
    const { fake, slatio, a, b } = await world('scan-fd');
    for (const name of ['one', 'two', 'three']) {
      a.io.setText(`notes/${name}.md`, `${name}\n`);
      queue(a, { kind: 'upsert', path: `notes/${name}.md` });
    }
    await settle([a, b], slatio);
    const records = JSON.parse((await a.files.read('records.json'))!) as Array<{ fid: string }>;
    expect(records).toHaveLength(3);
    await a.files.write('records.json', JSON.stringify(records.slice(1)));
    const restarted = await restart(a, fake, slatio);
    // The scan first tries to rebuild the records with a pull; this one cannot.
    const pull = vi.spyOn(PullEngine.prototype, 'pull').mockResolvedValue(unreachable);
    const scan = await restarted.runtime.scanLocal();
    pull.mockRestore();
    expect(scan.status).toBe('skipped');
    expect(scan.changes).toEqual([]);
    expect(scan.notices).toEqual(['Local sync records are missing. The startup scan was skipped.']);
  });

  it('ac) a case-only create whose old spelling is still tracked is sent as a rename and not stuck; a restart converges on the new spelling', async () => {
    const { fake, slatio, a, b } = await world('scan-ac');
    a.io.setText('notes/a.md', 'case\n');
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    // The delete runs while an iCloud placeholder still stands in for the note, so no tombstone is written.
    a.io.remove('notes/a.md');
    a.io.setText('notes/.a.md.icloud', 'placeholder');
    a.io.hiddenFromIndex.add('notes/.a.md.icloud');
    let now = 10_000;
    const results: Array<{ status: string }> = [];
    const watch = new ChangeQueue({
      handler: change => a.runtime.push(change),
      timers: { set: fn => setTimeout(fn, 1_000_000) as unknown as number, clear: timer => clearTimeout(timer as never), now: () => now },
      onResult: result => { if (result) results.push(result); },
    });
    for (const event of pendingEvents(['notes/a.md'], () => false)) watch.notify(event);
    // The first flush accepts the delete; it is due 1.5 s later and runs while the placeholder still stands in.
    await watch.flush();
    now = 17_600;
    await watch.flush();
    expect(results.map(result => result.status)).toEqual(['skipped']);
    a.io.remove('notes/.a.md.icloud');
    a.io.hiddenFromIndex.delete('notes/.a.md.icloud');
    a.io.setText('notes/A.md', 'case\n');
    now = 20_000;
    watch.notify({ kind: 'create', path: 'notes/A.md' });
    await watch.flush();
    now = 22_000;
    await watch.flush();
    expect(results.map(result => result.status)).toEqual(['skipped', 'pushed']);
    expect(watch.stuckCount()).toBe(0);
    watch.dispose();
    expect(a.io.text('notes/A.md')).toBe('case\n');
    const restarted = await restart(a, fake, slatio);
    await settle([restarted, b], slatio);
    // The record already carries the new spelling, so the replayed delete of the old one sends nothing.
    expect(b.io.text('notes/A.md')).toBe('case\n');
    expect(b.io.list()).not.toContain('notes/a.md');
    expect((await liveRecords(fake, slatio)).filter(record => !record.d).map(record => record.p)).toEqual(['notes/A.md']);
  });
});

describe('startup scan fast path', () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  // A fake vault that counts content reads and reports mtime and size through stat.
  function fakeVault(files: Record<string, { text: string; mtime: number }>) {
    const reads: string[] = [];
    const io = {
      async read(path: string) { reads.push(path); return enc(files[path]!.text); },
      async size(path: string) { return files[path] ? enc(files[path]!.text).length : null; },
      async exists(path: string) { return path in files; },
      async stat(path: string) { const file = files[path]; return file ? { mtime: file.mtime, ctime: file.mtime, size: enc(file.text).length } : null; },
    };
    return { io, reads, list: async () => Object.keys(files) };
  }
  const scanWith = (vault: ReturnType<typeof fakeVault>, state: SyncState, keys: KeySet) =>
    scanLocalVault({ io: vault.io, list: vault.list, state, keys, kid: 'v2', maxFileBytes: DEFAULT_LIMIT, sleep: noSleep });
  // Stamps as the scan returns them, applied the way the runtime saves them.
  function applyStamps(state: SyncState, stamps: Map<string, { mtime: number; size: number }>): SyncState {
    const next = structuredClone(state);
    for (const [fid, stamp] of stamps) next.files[fid] = { ...next.files[fid]!, ...stamp };
    return next;
  }
  async function trackedState(synced: Array<{ path: string; text: string; mtime: number; kid?: string }>, keys: KeySet): Promise<SyncState> {
    const state: SyncState = { seq: 0, files: {} };
    for (const [i, item] of synced.entries()) {
      state.files[b32(seededBytes(0x6600 + i, 16))] = { path: item.path, rev: 'rev', g: 1, kid: item.kid ?? 'v2', syncedHash: await contentHash(keys, enc(item.text)) };
    }
    return state;
  }

  it('a) 300 unchanged tracked files are not read on the second scan', async () => {
    const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v2');
    const files: Record<string, { text: string; mtime: number }> = {};
    for (let i = 0; i < 300; i++) files[`notes/n-${i}.md`] = { text: `note ${i}\n`, mtime: 1_700_000_000_000 + i };
    const synced = Object.entries(files).map(([path, file]) => ({ path, ...file }));
    const first = fakeVault(files);
    const firstScan = await scanWith(first, await trackedState(synced, keys), keys);
    expect(firstScan.changes).toEqual([]);
    expect(first.reads).toHaveLength(300);
    expect(firstScan.stamps.size).toBe(300);
    const second = fakeVault(files);
    const secondScan = await scanWith(second, applyStamps(await trackedState(synced, keys), firstScan.stamps), keys);
    expect(second.reads).toEqual([]);
    expect(secondScan.changes).toEqual([]);
    expect(secondScan.counts.fastPath).toBe(300);
  });

  it('b) a file whose size changed but whose mtime did not is hashed again and queued', async () => {
    const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v2');
    const files = { 'notes/a.md': { text: 'note\n', mtime: 1_700_000_000_000 } };
    const state = applyStamps(await trackedState([{ path: 'notes/a.md', ...files['notes/a.md'] }], keys), new Map([[b32(seededBytes(0x6600, 16)), { mtime: 1_700_000_000_000, size: 5 }]]));
    files['notes/a.md'] = { text: 'note, longer now\n', mtime: 1_700_000_000_000 };
    const vault = fakeVault(files);
    const scan = await scanWith(vault, state, keys);
    expect(vault.reads).toEqual(['notes/a.md']);
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/a.md' }]);
  });

  it('c) a state file without mtime and size loads and falls back to hashing', async () => {
    const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v2');
    const fid = b32(seededBytes(0x6600, 16));
    const oldFormat = { seq: 0, files: { [fid]: { path: 'notes/a.md', rev: 'rev', g: 1, kid: 'v2', syncedHash: await contentHash(keys, enc('note\n')) } } };
    const loaded = sanitizeSyncState(oldFormat);
    expect(loaded.files[fid]).toEqual(oldFormat.files[fid]);
    const vault = fakeVault({ 'notes/a.md': { text: 'note\n', mtime: 1 } });
    const scan = await scanWith(vault, loaded, keys);
    expect(vault.reads).toEqual(['notes/a.md']);
    expect(scan.changes).toEqual([]);
    expect(scan.stamps.get(fid)).toEqual({ mtime: 1, size: 5 });
    expect(sanitizeSyncState({ seq: 0, files: { [fid]: { ...oldFormat.files[fid], mtime: 1, size: 5 } } }).files[fid]).toMatchObject({ mtime: 1, size: 5 });
  });

  it('d) the scan result is the same with and without the fast path on the existing scenarios', async () => {
    const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v2');
    const files: Record<string, { text: string; mtime: number }> = {
      'notes/same.md': { text: 'same\n', mtime: 2_000 },
      'notes/edit.md': { text: 'edited\n', mtime: 2_000 },
      'notes/empty.md': { text: '', mtime: 2_000 },
      'notes/kid.md': { text: 'rotate\n', mtime: 2_000 },
      'notes/new.md': { text: 'new\n', mtime: 2_000 },
    };
    // Each stamp is what the sync recorded: the mtime and size of the text that was synced, not of the file now.
    const synced = [
      { path: 'notes/same.md', text: 'same\n', mtime: 2_000 },
      { path: 'notes/edit.md', text: 'before\n', mtime: 1_000 },
      { path: 'notes/empty.md', text: 'was\n', mtime: 1_000 },
      { path: 'notes/kid.md', text: 'rotate\n', mtime: 2_000, kid: 'v1' },
      { path: 'notes/gone.md', text: 'gone\n', mtime: 1_000 },
    ];
    const plain = await trackedState(synced, keys);
    const stamped = structuredClone(plain);
    for (const [i, item] of synced.entries()) stamped.files[b32(seededBytes(0x6600 + i, 16))] = { ...stamped.files[b32(seededBytes(0x6600 + i, 16))]!, mtime: item.mtime, size: enc(item.text).length };
    const slow = await scanWith(fakeVault(files), plain, keys);
    const fast = await scanWith(fakeVault(files), stamped, keys);
    expect(fast.changes).toEqual(slow.changes);
    expect(fast.notices).toEqual(slow.notices);
    expect(fast.brake).toBe(slow.brake);
    expect({ ...fast.counts, ms: 0, fastPath: 0 }).toEqual({ ...slow.counts, ms: 0, fastPath: 0 });
    expect(fast.counts.fastPath).toBe(1);
  });
});

describe('fast path guards and stamps after pulls', () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  function vault(files: Record<string, { text: string; mtime: number }>) {
    const reads: string[] = [];
    const io = {
      async read(path: string) { reads.push(path); return enc(files[path]!.text); },
      async size(path: string) { return files[path] ? enc(files[path]!.text).length : null; },
      async exists(path: string) { return path in files; },
      async stat(path: string) { const file = files[path]; return file ? { mtime: file.mtime, ctime: file.mtime, size: enc(file.text).length } : null; },
    };
    return { io, reads, list: async () => Object.keys(files) };
  }

  it('e) a stamped file with no stat or an iCloud placeholder is counted as unreadable, never fast-skipped', async () => {
    const keys = await deriveKeySet(newVaultKey(), newVaultId(), 'v2');
    const files = { 'notes/a.md': { text: 'note a\n', mtime: 1_000 }, 'notes/b.md': { text: 'note b\n', mtime: 2_000 } };
    const fidA = b32(seededBytes(0x7700, 16));
    const fidB = b32(seededBytes(0x7701, 16));
    const state: SyncState = { seq: 0, files: {
      [fidA]: { path: 'notes/a.md', rev: 'r', g: 1, kid: 'v2', syncedHash: await contentHash(keys, enc('note a\n')), mtime: 1_000, size: 7 },
      [fidB]: { path: 'notes/b.md', rev: 'r', g: 1, kid: 'v2', syncedHash: await contentHash(keys, enc('note b\n')), mtime: 2_000, size: 7 },
    } };
    const v = vault(files);
    const noStat = { ...v.io, stat: async (path: string) => (path === 'notes/a.md' ? null : v.io.stat(path)), exists: async (path: string) => path === 'notes/.b.md.icloud' || v.io.exists(path) };
    const scan = await scanLocalVault({ io: noStat, list: v.list, state, keys, kid: 'v2', maxFileBytes: DEFAULT_LIMIT, sleep: noSleep });
    expect(scan.counts.fastPath).toBe(0);
    expect(scan.counts.unreadable).toBe(2);
    expect(scan.changes).toEqual([]);
    expect(v.reads).toEqual([]);
  });

  it('p2) a pull that writes a file and then fails drops its stamp, so the next scan reads the file', async () => {
    const { fake, slatio, a, b } = await world('scan-p2');
    a.io.setText('notes/a.md', 'note B\n', 1000);
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    b.io.setText('notes/a.md', 'note A\n', 2000);
    await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    // The pull writes the remote bytes with the old mtime and size (same length) and then throws.
    const write = a.io.write.bind(a.io);
    a.io.write = async (path, bytes, _mtimeMs) => { await write(path, bytes, 1000); throw new Error('boom after write'); };
    // The throw holds that record (audit F-04: a local I/O error is not an integrity alarm); after a restart the next scan runs.
    expect((await a.runtime.pull()).status).toBe('retry');
    a.io.write = write;
    const reads: string[] = [];
    const read = a.io.read.bind(a.io);
    a.io.read = async path => { reads.push(path); return read(path); };
    const restarted = await restart(a, fake, slatio);
    await restarted.runtime.scanLocal();
    expect(reads).toContain('notes/a.md');
  });
});

describe('pull persists stamp drops before it writes', () => {
  it('p3) a failed save before the write leaves the local file untouched', async () => {
    const { slatio, a, b } = await world('scan-p3');
    a.io.setText('notes/a.md', 'note B\n', 1000);
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    b.io.setText('notes/a.md', 'note A\n', 2000);
    await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    const writeFile = a.files.write.bind(a.files);
    a.files.write = async (name, text) => { if (name === 'sync-state.json') throw new Error('disk full'); return writeFile(name, text); };
    expect((await a.runtime.pull()).status).toBe('alarm');
    expect(a.io.text('notes/a.md')).toBe('note B\n');
  });

  it('p4) a pull that writes and then dies leaves the stamp dropped on disk, so the next scan reads the file', async () => {
    const { fake, slatio, a, b } = await world('scan-p4');
    a.io.setText('notes/a.md', 'note B\n', 1000);
    queue(a, { kind: 'upsert', path: 'notes/a.md' });
    await settle([a, b], slatio);
    b.io.setText('notes/a.md', 'note A\n', 2000);
    await b.runtime.push({ kind: 'upsert', path: 'notes/a.md' });
    // The first state save (before the write) succeeds; the save after the failed write does not.
    const writeFile = a.files.write.bind(a.files);
    let stateSaves = 0;
    a.files.write = async (name, text) => {
      if (name === 'sync-state.json' && ++stateSaves > 1) throw new Error('disk full');
      return writeFile(name, text);
    };
    const write = a.io.write.bind(a.io);
    a.io.write = async (path, bytes, _mtimeMs) => { await write(path, bytes, 1000); throw new Error('process died after write'); };
    expect((await a.runtime.pull()).status).toBe('alarm');
    a.io.write = write;
    a.files.write = writeFile;
    const persisted = JSON.parse(a.files.files.get('sync-state.json')!);
    const entry = Object.values(persisted.files as Record<string, { path: string; mtime?: number }>).find(item => item.path === 'notes/a.md')!;
    expect(entry).not.toHaveProperty('mtime');
    const reads: string[] = [];
    const read = a.io.read.bind(a.io);
    a.io.read = async path => { reads.push(path); return read(path); };
    const restarted = await restart(a, fake, slatio);
    await restarted.runtime.scanLocal();
    expect(reads).toContain('notes/a.md');
  });
});


// The approval Send changes sends: exactly the paths the dialog drew from a braked scan.
const approvalOf = (held: { deleted: string[]; edited: string[]; added: string[]; hashes: Map<string, string> }) => ({ deleted: new Set(held.deleted), edited: hashed(held.edited, held.hashes), added: hashed(held.added, held.hashes) });
const hashed = (paths: string[], hashes: ReadonlyMap<string, string>) => new Map(paths.flatMap(path => hashes.has(path) ? [[path, hashes.get(path)!] as const] : []));
const notePaths = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `notes/${prefix}-${i}.md`);

describe('brake approval (Send changes)', () => {
  async function settled(name: string, prefix: string, n: number) {
    const w = await world(name);
    const paths = notePaths(prefix, n);
    for (const path of paths) { w.a.io.setText(path, `${path}\n`); queue(w.a, { kind: 'upsert', path }); }
    await settle([w.a, w.b], w.slatio);
    return { ...w, paths };
  }
  // Twelve tracked notes gone (a delete brake), one of them moved to moved/, plus an edit and a new note that are queued anyway.
  async function deleteBrakeVault(name: string) {
    const w = await settled(name, 'ap', 40);
    for (const path of w.paths.slice(0, 12)) w.a.io.remove(path);
    w.a.io.setText('moved/ap-0.md', `${w.paths[0]}\n`);
    w.a.io.setText(w.paths[20]!, 'edited\n');
    w.a.io.setText('notes/fresh.md', 'fresh\n');
    return w;
  }
  async function braked(device: Device, fake: FakeCouch, slatio: SimSlatio, scanSleep?: typeof noSleep) {
    const restarted = await restart(device, fake, slatio, undefined, scanSleep);
    expect((await restarted.runtime.pull()).status).toBe('ok');
    return { device: restarted, first: await restarted.runtime.scanLocal() };
  }

  it('approved exact set lifts a delete brake: held deletes and the moved file become a rename, the rest queues as before', async () => {
    const { fake, slatio, a, paths } = await deleteBrakeVault('ap-exact');
    const { device, first } = await braked(a, fake, slatio);
    expect(first.brake).toBe(true);
    expect(first.changes).toEqual([{ kind: 'upsert', path: paths[20] }, { kind: 'upsert', path: 'notes/fresh.md' }]);
    expect([...first.held.deleted].sort()).toEqual(paths.slice(0, 12).sort());
    expect(first.held.added).toEqual(['moved/ap-0.md']);

    const lifted = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(lifted.brake).toBe(false);
    expect(lifted.held).toEqual({ deleted: [], added: [], edited: [], moved: [], hashes: new Map() });
    expect(lifted.changes).toContainEqual({ kind: 'rename', from: paths[0], to: 'moved/ap-0.md' });
    expect(lifted.changes.flatMap(change => change.kind === 'delete' ? [change.path] : []).sort()).toEqual(paths.slice(1, 12).sort());
    expect(lifted.changes).toContainEqual({ kind: 'upsert', path: paths[20] });
    expect(lifted.changes).toContainEqual({ kind: 'upsert', path: 'notes/fresh.md' });
    expect(lifted.changes).toHaveLength(1 + 11 + 2);
  });

  it('one extra held delete lifts nothing and returns the same changes and held lists', async () => {
    const { fake, slatio, a, paths } = await deleteBrakeVault('ap-extra');
    const { device, first } = await braked(a, fake, slatio);
    const approved = approvalOf({ ...first.held, deleted: first.held.deleted.filter(path => path !== paths[1]) });
    const extra = await device.runtime.scanLocal({ approved });
    expect(extra.brake).toBe(true);
    expect(extra.canSend).toBe(true);
    expect(extra.changes).toEqual(first.changes);
    expect(extra.held).toEqual(first.held);
  });

  it('one extra held edit lifts nothing in a mass-edit brake', async () => {
    const { fake, slatio, a, paths } = await settled('ed-extra', 'ed', 40);
    for (const path of paths.slice(0, 25)) a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(a, fake, slatio);
    expect(first.brake).toBe(true);
    const approved = approvalOf({ ...first.held, edited: first.held.edited.filter(path => path !== paths[3]) });
    const extra = await device.runtime.scanLocal({ approved });
    expect(extra.brake).toBe(true);
    expect(extra.changes).toEqual([]);
    expect(extra.held).toEqual(first.held);
  });

  it('an approved mass edit queues exactly the approved edits', async () => {
    const { fake, slatio, a, paths } = await settled('ed-ok', 'eo', 40);
    for (const path of paths.slice(0, 25)) a.io.setText(path, `${path} edited\n`);
    const { device, first } = await braked(a, fake, slatio);
    const lifted = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(lifted.brake).toBe(false);
    expect(lifted.changes).toHaveLength(25);
    expect(lifted.changes.every(change => change.kind === 'upsert')).toBe(true);
    expect(lifted.changes.flatMap(change => change.kind === 'upsert' ? [change.path] : []).sort()).toEqual(paths.slice(0, 25).sort());
  });

  it('an empty vault is never lifted, even with every held path approved', async () => {
    const { fake, slatio, a, paths } = await settled('em', 'em', 40);
    for (const path of paths) a.io.remove(path);
    const { device, first } = await braked(a, fake, slatio);
    expect(first.brake).toBe(true);
    expect(first.canSend).toBe(false);
    const again = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(again.brake).toBe(true);
    expect(again.canSend).toBe(false);
    expect(again.changes).toEqual([]);
    expect(again.held).toEqual(first.held);
  });

  it('an unstable listing is never lifted, even with every held path approved', async () => {
    const { fake, slatio, a, paths } = await settled('us', 'us', 40);
    for (const path of paths.slice(0, 25)) a.io.setText(path, `${path} edited\n`);
    a.io.remove(paths[39]!);
    // Each listing gap adds a note, so the second listing of every scan is longer than the first.
    let gaps = 0;
    const sleep = async (_ms: number) => { gaps += 1; a.io.setText(`notes/appeared-${gaps}.md`, 'new\n'); return undefined; };
    const { device, first } = await braked(a, fake, slatio, sleep);
    expect(first.counts.unstable).toBe(true);
    expect(first.canSend).toBe(false);
    const approved = approvalOf({ ...first.held, added: [...first.held.added, 'notes/appeared-2.md'] });
    const again = await device.runtime.scanLocal({ approved });
    expect(again.counts.unstable).toBe(true);
    expect(again.brake).toBe(true);
    expect(again.canSend).toBe(false);
    expect(again.changes).toEqual([]);
  });

  it('an iCloud placeholder next to a missing note is not deleted, even when approved', async () => {
    const { fake, slatio, a, paths } = await settled('ic', 'ic', 40);
    for (const path of paths.slice(0, 12)) a.io.remove(path);
    a.io.setText('notes/.ic-0.md.icloud', 'placeholder\n');
    const { device, first } = await braked(a, fake, slatio);
    expect(first.held.deleted).not.toContain(paths[0]);
    const lifted = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(lifted.brake).toBe(false);
    expect(lifted.changes.filter(change => change.kind === 'delete')).toHaveLength(11);
    expect(lifted.changes.some(change => change.kind === 'delete' && change.path === paths[0])).toBe(false);
  });

  it('an emptied note is uploaded, not held, when the delete brake is also tripped and approved', async () => {
    const { fake, slatio, a, paths } = await settled('he', 'he', 40);
    for (const path of paths.slice(0, 12)) a.io.remove(path);
    a.io.setText(paths[20]!, '');
    const { device, first } = await braked(a, fake, slatio);
    const lifted = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(lifted.brake).toBe(false);
    expect(lifted.changes.filter(change => change.kind === 'delete')).toHaveLength(12);
    expect(lifted.changes).toContainEqual({ kind: 'upsert', path: paths[20] });
  });

  it('without approval the brake and changes are the same as before, and an empty approval changes nothing', async () => {
    const { fake, slatio, a, paths } = await deleteBrakeVault('ap-plain');
    const { device, first } = await braked(a, fake, slatio);
    expect(first.changes).toEqual([{ kind: 'upsert', path: paths[20] }, { kind: 'upsert', path: 'notes/fresh.md' }]);
    expect(first.held).toEqual({ deleted: expect.any(Array), added: ['moved/ap-0.md'], edited: [], moved: ['moved/ap-0.md'], hashes: expect.any(Map) });
    expect(first.notices).toEqual(['12 synced files are missing from this vault. Nothing was deleted and 1 moved file was held. Check the vault folder, then review it in the Slatio panel.']);
    const explicit = await device.runtime.scanLocal({});
    expect([explicit.brake, explicit.changes, explicit.held, explicit.notices]).toEqual([first.brake, first.changes, first.held, first.notices]);
  });

  it('end to end: approved deletes become tombstones on the server, and without approval none are written', async () => {
    const { fake, slatio, a, paths } = await settled('e2e', 'e2e', 40);
    const liveBefore = (await allFileRecords(fake, slatio)).length;
    for (const path of paths.slice(0, 12)) a.io.remove(path);
    const { device, first } = await braked(a, fake, slatio);
    expect(first.brake).toBe(true);
    expect(first.changes).toEqual([]);
    expect((await allFileRecords(fake, slatio)).length).toBe(liveBefore);

    const lifted = await device.runtime.scanLocal({ approved: approvalOf(first.held) });
    expect(lifted.brake).toBe(false);
    for (const change of lifted.changes) await device.runtime.push(change);
    const live = (await allFileRecords(fake, slatio)).map(record => record.p);
    expect(live.length).toBe(liveBefore - 12);
    for (const path of paths.slice(0, 12)) expect(live).not.toContain(path);
  });
});

describe('startup scan over an NFD file already synced under its NFC name', () => {
  it('sees neither a missing nor an untracked file', async () => {
    const keys = await deriveKeySet(seededBytes(0x4b, 32), seededBytes(0x56, 16), 'v2');
    const nfc = 'notes/café.md';
    const nfd = 'notes/café.md';
    const body = new TextEncoder().encode('nfd body\n');
    // APFS-like: the adapter treats the two spellings as one file.
    const sameFile = (path: string) => path.normalize('NFC') === nfc;
    const app = {
      vault: {
        getFiles: () => [{ path: nfd }],
        getAbstractFileByPath: (path: string) => (path === nfd ? { path: nfd } : null),
        adapter: {
          readBinary: async (path: string) => { if (!sameFile(path)) throw new Error(`ENOENT ${path}`); return body.slice().buffer; },
          stat: async (path: string) => (sameFile(path) ? { mtime: 1, ctime: 1, size: body.length } : null),
          exists: async (path: string) => sameFile(path),
        },
      },
    } as never;
    const io = obsidianVaultIO(app);
    const hash = await contentHash(keys, body);
    const fid = b32(seededBytes(0x78, 16));
    const state = { seq: 0, files: { [fid]: { path: nfc, rev: '1-x', g: 1, kid: 'v2', syncedHash: hash } } };
    const scan = await scanLocalVault({ io, list: () => io.listFiles!(), state, keys, kid: 'v2', maxFileBytes: DEFAULT_LIMIT, sleep: noSleep });
    expect(scan.counts.missing).toBe(0);
    expect(scan.counts.untracked).toBe(0);
    expect(scan.changes).toEqual([]);
  });
});
