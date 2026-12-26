import { describe, expect, it } from 'vitest';
import { b32 } from '../../packages/sync-format/src/encoding.js';
import { openFileRecord, sealFileRecord } from '../../packages/sync-format/src/records.js';
import { queue, settle, world } from '../test-support/devices.js';

describe('chaos seed 1 diagnostic', () => {
  it('settles a locally changed collision loser whose remote revision advanced', async () => {
    const { fake, slatio, a, b } = await world('chaos-diag-concurrent-create', {
      seed: 1,
      instant: true,
      fids: { a: () => b32(new Uint8Array(16)), b: () => b32(new Uint8Array(16).fill(255)) },
    });
    const path = 'notes/e.md';
    a.io.setText(path, 'base\n');
    b.io.setText(path, 'base\n');
    queue(a, { kind: 'upsert', path });
    queue(b, { kind: 'upsert', path });

    expect((await a.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    // A's record is withheld from B's pull so B creates its own live record at the same path.
    const idA = `f:${b32(new Uint8Array(16))}`;
    fake.withhold(idA);
    expect((await b.runtime.push({ kind: 'upsert', path })).status).toBe('pushed');
    fake.reveal(idA);
    b.io.setText(path, 'base\nB local change\n');
    queue(b, { kind: 'upsert', path });

    const bState = JSON.parse((await b.files.read('sync-state.json'))!) as { files: Record<string, { path: string }> };
    const bFid = Object.entries(bState.files).find(([, entry]) => entry.path === path)![0];
    const current = fake.snapshot()[`f:${bFid}`]!;
    const { record } = await openFileRecord(current, kid => b.keySets.get(kid)!);
    const sealed = await sealFileRecord(b.keySets.get(String(current.kid))!, bFid, { ...record, g: record.g + 1, mt: record.mt + 1, at: record.at + 1 });
    const advanced = { ...sealed, _rev: current._rev };
    const put = await fake.request({
      url: `https://couch.test/${encodeURIComponent(fake.dbName)}/${encodeURIComponent(String(sealed._id))}`,
      method: 'PUT',
      headers: { Authorization: `Basic ${btoa('device:simulated-password')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(advanced),
    });
    expect(put.status).toBe(201);
    await slatio.checkpoint();
    const currentAfter = fake.snapshot()[`f:${bFid}`]!;
    const stateAfter = JSON.parse((await b.files.read('sync-state.json'))!) as { files: Record<string, { rev: string; g: number }> };
    const baseText = await b.files.read(`bases/${bFid}.txt`);
    expect((await openFileRecord(currentAfter, kid => b.keySets.get(kid)!)).record.g).toBe(2);
    expect(stateAfter.files[bFid]?.rev).not.toBe(currentAfter._rev);
    expect(stateAfter.files[bFid]?.g).toBe(1);
    expect(b.io.text(path)).not.toBe(baseText);

    await expect(settle([a, b], slatio, new Map(), 40)).resolves.toBeUndefined();
  });
});
