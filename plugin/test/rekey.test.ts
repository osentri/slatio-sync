import { describe, expect, it } from 'vitest';
import { b32, fromB32 } from '../../packages/sync-format/src/encoding.js';
import { exportPublicRaw, generateDeviceKey, newVaultKey } from '../../packages/sync-format/src/keys.js';
import { wrapForDevice } from '../../packages/sync-format/src/keywrap.js';
import { signCheckpoint } from '../../packages/sync-format/src/signed.js';
import { adoptKeys } from '../src/adopt.js';
import { makeDevice, type Device } from '../test-support/devices.js';
import { FakeCouch } from '../test-support/fake-couch.js';
import { SimSlatio } from '../test-support/sim-slatio.js';
import { seededBytes } from '../test-support/seeded.js';
import './window-global.js';

const deviceId = b32(seededBytes(0x7e, 16));
const paths = Array.from({ length: 30 }, (_, i) => `notes/n${i}.md`);
const enc = (text: string) => new TextEncoder().encode(text);

async function setup(files = paths) {
  const fake = new FakeCouch('vault');
  const slatio = new SimSlatio(fake);
  await slatio.init();
  for (const path of files) await slatio.agentWrite(path, `text of ${path}\n`);
  await slatio.checkpoint();
  const pair = await generateDeviceKey();
  const secrets = new Map<string, string>();
  const device = await makeDevice('A', fake, slatio, undefined, undefined, { deviceKey: pair.privateKey, deviceId, secrets });
  expect((await device.runtime.pull()).written).toBe(files.length);
  const recipient = { deviceId, publicRaw: await exportPublicRaw(pair.publicKey) };
  return { fake, slatio, device, recipient, secrets };
}
const kidOf = async (device: Device, path: string) => {
  const state = JSON.parse((await device.files.read('sync-state.json'))!) as { files: Record<string, { path: string; kid: string }> };
  return Object.values(state.files).find(file => file.path === path)?.kid;
};
const puts = (fake: FakeCouch, from: number) => fake.calls.slice(from).filter(call => call.method === 'PUT');

describe('key change after a device removal', { timeout: 30_000 }, () => {
  it('a refused write stays pending, then succeeds under the new key once a checkpoint proves it', async () => {
    const { slatio, device, recipient, secrets } = await setup(paths.slice(0, 2));
    await slatio.prepareRemoval([recipient]);
    await device.io.write(paths[0]!, enc('edited\n'), Date.now());
    const change = { kind: 'upsert', path: paths[0]! } as const;
    expect(await device.runtime.push(change)).toMatchObject({ status: 'transient', reason: 'write-forbidden' });
    await slatio.commitRemoval();
    // Header is new, the checkpoint still has old parts only: the key is not proven, so nothing is sent.
    expect((await device.runtime.push(change)).status).toBe('transient');
    expect(secrets.size).toBe(0);
    await slatio.checkpoint();
    expect((await device.runtime.push(change)).status).toBe('pushed');
    expect(await kidOf(device, paths[0]!)).toBe('v2');
    expect(await slatio.currentText(paths[0]!)).toBe('edited\n');
    expect(Object.keys(JSON.parse(secrets.get('vaultKeys')!) as object)).toEqual(['v1', 'v2']);
  });

  it('the remaining device adopts the key, reads new data, and the rewrite does not trip the brake', async () => {
    const { slatio, device, recipient } = await setup();
    await slatio.prepareRemoval([recipient]);
    await slatio.commitRemoval();
    await slatio.finishRemoval();
    await slatio.agentWrite('notes/new.md', 'written after removal\n');
    await slatio.checkpoint();
    expect(await device.runtime.pull()).toMatchObject({ status: 'ok', merged: [], conflicts: [], retry: [] });
    expect(device.io.text('notes/new.md')).toBe('written after removal\n');
    expect(device.io.text(paths[0]!)).toBe(`text of ${paths[0]}\n`);
    expect(await kidOf(device, paths[0]!)).toBe('v2');
    expect(device.io.trashList).toEqual([]);
    expect((await device.runtime.scanLocal()).changes).toEqual([]);
  });

  it('a device that was offline through retirement keeps unsent edits and sends them', async () => {
    const { slatio, device, recipient } = await setup([...paths, 'img/a.bin']);
    const edited = [...paths.slice(0, 25), 'img/a.bin'];
    for (const path of edited) await device.io.write(path, enc(`offline ${path}\n`), Date.now());
    await slatio.prepareRemoval([recipient]);
    await slatio.commitRemoval();
    await slatio.finishRemoval();
    const pulled = await device.runtime.pull();
    expect(pulled).toMatchObject({ status: 'ok', conflicts: [], retry: [] });
    expect(pulled.merged?.sort()).toEqual([...edited].sort());
    for (const path of edited) {
      expect((await device.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
      expect(await slatio.currentText(path)).toBe(`offline ${path}\n`);
    }
    expect((await device.runtime.pull()).status).toBe('ok');
    expect(device.io.trashList).toEqual([]);
  });

  it('rejects a planted key wrap: alarm, nothing uploaded, nothing stored', async () => {
    const { fake, slatio, device, recipient, secrets } = await setup(paths.slice(0, 2));
    await slatio.prepareRemoval([recipient]);
    await slatio.commitRemoval();
    await slatio.checkpoint();
    const planted = await wrapForDevice(fromB32(slatio.vid), 'v2', newVaultKey(), deviceId, recipient.publicRaw);
    fake.replayOld(String(planted._id), planted as Record<string, unknown>);
    await device.io.write(paths[0]!, enc('edited\n'), Date.now());
    const from = fake.calls.length;
    expect((await device.runtime.push({ kind: 'upsert', path: paths[0]! })).status).toBe('alarm');
    expect((await device.runtime.pull()).status).toBe('alarm');
    expect(device.runtime.trustStatus().reason).toBe('part-invalid');
    expect(puts(fake, from)).toEqual([]);
    expect(secrets.size).toBe(0);
    expect(device.io.text(paths[0]!)).toBe('edited\n');
  });

  it('asks to pair again when there is no key wrap for this device', async () => {
    const { fake, slatio, device } = await setup(paths.slice(0, 2));
    await slatio.prepareRemoval([]);
    await slatio.commitRemoval();
    await slatio.finishRemoval();
    await device.io.write(paths[0]!, enc('edited\n'), Date.now());
    const from = fake.calls.length;
    expect((await device.runtime.pull()).status).toBe('alarm');
    expect(device.runtime.trustStatus().reason).toBe('needs-pairing');
    expect((await device.runtime.push({ kind: 'upsert', path: paths[0]! })).status).toBe('alarm');
    expect(puts(fake, from)).toEqual([]);
    expect(device.io.text(paths[0]!)).toBe('edited\n');
    expect(device.io.trashList).toEqual([]);
  });

  it('still alarms on an older header after a key change', async () => {
    const { fake, slatio, device, recipient } = await setup(paths.slice(0, 2));
    const old = fake.snapshot()['vault:header']!;
    await slatio.prepareRemoval([recipient]);
    await slatio.commitRemoval();
    await slatio.checkpoint();
    expect((await device.runtime.pull()).status).toBe('ok');
    fake.replayOld('vault:header', { ...old, _rev: '99-replay' });
    expect((await device.runtime.pull()).status).toBe('alarm');
    expect(device.runtime.trustStatus().reason).toBe('header-rollback');
  });

  it('does not take a key from an empty checkpoint signed before the switch', async () => {
    const { fake, slatio, device, recipient, secrets } = await setup([]);
    const stale = fake.snapshot()['vault:checkpoint']!;
    await slatio.prepareRemoval([recipient]);
    await slatio.commitRemoval();
    fake.replayOld('vault:checkpoint', stale);
    const planted = await wrapForDevice(fromB32(slatio.vid), 'v2', newVaultKey(), deviceId, recipient.publicRaw);
    fake.replayOld(String(planted._id), planted as Record<string, unknown>);
    await device.io.write('notes/a.md', enc('secret\n'), Date.now());
    const from = fake.calls.length;
    expect((await device.runtime.push({ kind: 'upsert', path: 'notes/a.md' })).status).not.toBe('pushed');
    expect(puts(fake, from)).toEqual([]);
    expect(secrets.size).toBe(0);
  });

  it('accepts a current checkpoint without parts only while this device holds no records', async () => {
    const authority = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const vid = b32(seededBytes(0x11, 16));
    const pair = await generateDeviceKey();
    const wrap = await wrapForDevice(fromB32(vid), 'v2', newVaultKey(), deviceId, await exportPublicRaw(pair.publicKey));
    const checkpoint = await signCheckpoint(authority.privateKey, { vid, gen: 3, headerGen: 2, at: 1, count: 0, parts: Array(256).fill('') });
    const run = (hasRecords: boolean) => adoptKeys({
      client: { getDoc: async (id: string) => (id === 'vault:checkpoint' ? checkpoint : wrap) as never, docsByIds: async () => [] },
      vid, authorityPublic: authority.publicKey, deviceId, deviceKey: async () => pair.privateKey,
      has: () => false, hasRecords: () => hasRecords, keysFor: () => { throw new Error('none'); }, add: async () => {},
    }, { gen: 2, keys: [{ kid: 'v2', state: 'active' }] } as never);
    expect(await run(true)).toBe('pending');
    expect(await run(false)).toBe('ok');
  });
});
