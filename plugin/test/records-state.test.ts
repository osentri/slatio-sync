import { describe, expect, it } from 'vitest';
import { b32, b64u, fromB64u, deriveKeySet, newVaultId, newVaultKey, sealFileRecord } from '../../packages/sync-format/src/index.js';
import { checkCoverage, entryDigest, type VerifiedParts } from '../../packages/sync-format/src/checkpoint.js';
import { type Doc, aad, seal as sealEnvelope } from '../../packages/sync-format/src/envelope.js';
import { utf8 } from '../../packages/sync-format/src/encoding.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import type { HeaderBody } from '../../packages/sync-format/src/signed.js';
import type { FileRecord } from '../../packages/sync-format/src/records.js';
import { acceptRecord, RecordStore } from '../src/records-state.js';

const vid = newVaultId();
const kid = 'v1';
const keys = await deriveKeySet(newVaultKey(), vid, kid);
const fid = b32(Uint8Array.from([3, ...Array(15).fill(0)]));
const header = (state: 'active' | 'retiring' | 'retired' = 'active'): HeaderBody => ({
  vid: b32(vid), gen: 1, at: 1, keys: [{ kid, state }], chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 },
});
const keysFor = (keyId: string): KeySet => {
  if (keyId !== kid) throw new Error('unknown key');
  return keys;
};
const record = (g = 1, p = 'notes/a.md'): FileRecord => ({
  g, p, k: 'text', s: 0, mt: 1, ctm: 1, h: b64u(new Uint8Array(32)), ch: [], d: true, dv: 'slatio', at: 1,
});
const seal = (r: FileRecord) => sealFileRecord(keys, fid, r);
const damageCiphertext = (ct: string) => { const bytes = fromB64u(ct); bytes[Math.floor(bytes.length / 2)]! ^= 1; return b64u(bytes); };
const accept = (doc: Doc, store = new RecordStore(), keyHeader = header(), verified?: VerifiedParts) =>
  acceptRecord(doc, { header: keyHeader, keysFor, store, ...(verified ? { verified } : {}) });

function proof(g: number, digest: string): VerifiedParts {
  return {
    legacy: false,
    checkpoint: { vid: b32(vid), gen: 1, headerGen: 1, at: 1, count: 1, parts: [] },
    listed: new Map([[fid, { fid, g, digest }]]),
    buckets: new Map(),
  };
}

describe('RecordStore', () => {
  it('maps accepted entries to checkpoint coverage and serializes metadata only', async () => {
    const doc = await seal(record());
    const digest = await entryDigest(doc);
    const store = new RecordStore();
    expect((await accept(doc, store)).status).toBe('accepted');
    expect(store.get(fid)?.record.d).toBe(true);
    expect(store.localRecords().get(fid)).toEqual({ g: 1, digest });
    checkCoverage(new Map([[fid, { fid, g: 1, digest }]]), store.localRecords());

    const json = JSON.stringify(store.toJSON());
    expect(JSON.parse(json)[0]).toMatchObject({ d: true });
    expect(json).not.toContain(doc.ct as string);
    expect(json).not.toContain('content');
    expect(RecordStore.fromJSON(JSON.parse(json)).localRecords()).toEqual(store.localRecords());
    const legacy = JSON.parse(json).map(({ d: _, ...row }: { d: boolean }) => row);
    expect(RecordStore.fromJSON(legacy).get(fid)?.record.d).toBe(false);
  });
});

describe('acceptRecord', () => {
  it('accepts a new record, recognizes the same document, and replaces it with a higher generation', async () => {
    const store = new RecordStore();
    const first = await seal(record(1));
    expect(await accept(first, store)).toMatchObject({ status: 'accepted', fid, isNew: true });
    expect(await accept(first, store)).toMatchObject({ status: 'accepted', fid, isNew: false });
    const next = await seal(record(2));
    expect(await accept(next, store)).toMatchObject({ status: 'accepted', fid, isNew: true, record: { g: 2 } });
    expect(store.get(fid)?.record.g).toBe(2);
  });

  it('alarms on rollback and fork without changing the accepted record', async () => {
    const store = new RecordStore();
    const accepted = await seal(record(2));
    await accept(accepted, store);
    const before = store.get(fid);
    expect(await accept(await seal(record(1)), store)).toEqual({ status: 'alarm', reason: 'record-rollback' });
    expect(await accept(await seal(record(2, 'notes/other.md')), store)).toEqual({ status: 'alarm', reason: 'record-fork' });
    expect(store.get(fid)).toBe(before);
  });

  it('skips damaged ciphertext and known types under the wrong prefix without changing the store', async () => {
    const store = new RecordStore();
    const valid = await seal(record());
    const damaged = { ...valid, ct: damageCiphertext(valid.ct as string) };
    expect(await accept(damaged, store)).toEqual({ status: 'skipped', reason: 'damaged' });
    expect(await accept({ ...valid, _id: `x:${fid}` }, store)).toEqual({ status: 'skipped', reason: 'damaged' });
    expect(store.all()).toEqual([]);
  });

  it('skips unknown types, reserved ids, and higher record versions without touching accepted state', async () => {
    const store = new RecordStore();
    const valid = await seal(record());
    await accept(valid, store);
    for (const doc of [
      { _id: 'future:1', t: 'future', v: 1 },
      { _id: `cfg:${fid}`, t: 'f', v: 1 },
      { _id: `mem:${fid}`, t: 'f', v: 1 },
      { _id: `yl:${fid}`, t: 'f', v: 1 },
    ]) expect(await accept(doc, store)).toEqual({ status: 'skipped', reason: 'unknown-type' });
    expect(await accept({ ...valid, v: 2 }, store)).toEqual({ status: 'skipped', reason: 'higher-version' });
    expect(store.all()).toHaveLength(1);
  });

  it('requires retiring-key proof from a verified checkpoint or the already accepted exact ciphertext', async () => {
    const doc = await seal(record());
    const digest = await entryDigest(doc);
    expect(await accept(doc, new RecordStore(), header('retiring'))).toEqual({ status: 'skipped', reason: 'retiring-uncovered' });
    expect((await accept(doc, new RecordStore(), header('retiring'), proof(1, digest))).status).toBe('accepted');
    const store = new RecordStore();
    await accept(doc, store, header('active'));
    expect((await accept(doc, store, header('retiring'))).status).toBe('accepted');
  });

  it('treats retired and unknown key ids as damaged', async () => {
    const doc = await seal(record());
    expect(await accept(doc, new RecordStore(), header('retired'))).toEqual({ status: 'skipped', reason: 'damaged' });
    expect(await accept({ ...doc, kid: 'v2' }, new RecordStore(), { ...header(), keys: [{ kid: 'v2', state: 'active' }] })).toEqual({ status: 'skipped', reason: 'damaged' });
  });
});

describe('checkpoint coverage of newer record versions (FORMAT.md 8.1 step 6)', () => {
  // A record of a newer version: sealed under the vault key with its own v in the AAD, layout unknown to this client.
  const sealedAs = async (v: number): Promise<Doc> => {
    const id = `f:${fid}`;
    const { n, ct } = await sealEnvelope(keys.recKey, utf8('layout of a newer record version'), aad(id, 'f', v, kid));
    return { _id: id, t: 'f', v, kid, n, ct };
  };
  const listed = (g: number, digest: string) => proof(g, digest).listed;

  it('exempts a listed record of a newer version when the record is authentic', async () => {
    const store = new RecordStore();
    expect(await accept(await sealedAs(2), store)).toEqual({ status: 'skipped', reason: 'higher-version' });
    expect(() => checkCoverage(listed(4, 'a'.repeat(32)), store.localRecords())).not.toThrow();
  });

  it('keeps the exemption across a save and load, and when an older accepted copy is also held', async () => {
    const store = new RecordStore();
    await accept(await seal(record(1)), store);
    await accept(await sealedAs(2), store);
    const loaded = RecordStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(loaded.all()).toHaveLength(1);
    expect(() => checkCoverage(listed(5, 'b'.repeat(32)), loaded.localRecords())).not.toThrow();
  });

  it('still alarms when a listed newer-version record fails authentication', async () => {
    const store = new RecordStore();
    const doc = await sealedAs(2);
    await accept({ ...doc, ct: damageCiphertext(doc.ct as string) }, store);
    await accept({ ...doc, kid: 'v9' }, store);
    expect(() => checkCoverage(listed(4, 'a'.repeat(32)), store.localRecords())).toThrow(/missing or not accepted/);
  });

  it('drops the exemption when the current copy is replaced by a junk newer version', async () => {
    const store = new RecordStore();
    await accept(await sealedAs(2), store);
    const junk = await sealedAs(2);
    await accept({ ...junk, ct: damageCiphertext(junk.ct as string) }, store);
    expect(() => checkCoverage(listed(4, 'a'.repeat(32)), store.localRecords())).toThrow(/missing or not accepted/);
  });

  it('drops the exemption when the current copy is deleted', async () => {
    const store = new RecordStore();
    await accept(await sealedAs(2), store);
    expect(await accept({ _id: `f:${fid}`, _rev: '2-x', _deleted: true } as Doc, store)).toMatchObject({ status: 'skipped' });
    expect(() => checkCoverage(listed(4, 'a'.repeat(32)), store.localRecords())).toThrow(/missing or not accepted/);
  });

  it('drops the exemption when a same-generation copy with another digest replaces the newer copy', async () => {
    const store = new RecordStore();
    await accept(await seal(record(5)), store);
    await accept(await sealedAs(2), store);
    expect(store.localRecords().get(fid)).toStrictEqual({ newer: true });
    expect(await accept(await seal(record(5, 'notes/b.md')), store)).toEqual({ status: 'alarm', reason: 'record-fork' });
    expect(() => checkCoverage(listed(5, 'a'.repeat(32)), store.localRecords())).toThrow(/different digest/);
  });

  it('gives no exemption under a retiring or retired key, even for an authentic newer version', async () => {
    for (const state of ['retiring', 'retired'] as const) {
      const store = new RecordStore();
      await accept(await sealedAs(2), store, header(state));
      expect(() => checkCoverage(listed(4, 'a'.repeat(32)), store.localRecords()), state).toThrow(/missing or not accepted/);
    }
  });

  it('still alarms when a listed record is missing or damaged at a version this client reads', async () => {
    const store = new RecordStore();
    expect(() => checkCoverage(listed(1, 'a'.repeat(32)), store.localRecords())).toThrow(/missing or not accepted/);
    const valid = await seal(record(1));
    await accept({ ...valid, ct: damageCiphertext(valid.ct as string) }, store);
    expect(() => checkCoverage(listed(1, 'a'.repeat(32)), store.localRecords())).toThrow(/missing or not accepted/);
  });
});

describe('RecordStore extension fields', () => {
  it('keeps x across a save and load', () => {
    const store = new RecordStore();
    store.set({ fid: 'a'.repeat(26), record: { g: 2, p: 'notes/a.md', d: false, x: { ext: 'kept' } } as never, ctDigest: 'A'.repeat(43), digest: '0'.repeat(32) });
    expect(RecordStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON()))).get('a'.repeat(26))?.record).toMatchObject({ x: { ext: 'kept' } });
  });
});

describe('implausible generations (F136)', () => {
  const huge = 9007199254740991; // 2^53-1
  const listed = (g: number, digest = 'a'.repeat(32)) => proof(g, digest);

  it('accepts exactly knownG + 2^24 and refuses one above', async () => {
    const store = new RecordStore();
    await accept(await seal(record(5)), store);
    expect(await accept(await seal(record(16777222)), store)).toEqual({ status: 'skipped', reason: 'implausible' });
    expect(store.get(fid)?.record.g).toBe(5);
    expect(await accept(await seal(record(16777221)), store)).toMatchObject({ status: 'accepted', isNew: true });
  });

  it('lets an offline device accept an honest record the higher checkpoint lists', async () => {
    const store = new RecordStore();
    await accept(await seal(record(1)), store);
    const honest = await seal(record(40000000));
    expect(await accept(honest, store, header(), listed(40000000, await entryDigest(honest)))).toMatchObject({ status: 'accepted', isNew: true });
  });

  it('exempts it from coverage for a device behind the listed g and for a new device', async () => {
    const behind = new RecordStore();
    await accept(await seal(record(1)), behind);
    for (const store of [behind, new RecordStore()]) {
      expect(await accept(await seal(record(huge)), store, header(), listed(7))).toEqual({ status: 'skipped', reason: 'implausible' });
      expect(store.localRecords().get(fid)).toStrictEqual({ implausible: true });
      expect(() => checkCoverage(listed(7).listed, store.localRecords())).not.toThrow();
    }
    expect(behind.get(fid)?.record.g).toBe(1);
  });

  it('raises no coverage alarm when the listed version is gone from the database behind an implausible record', async () => {
    const store = new RecordStore();
    await accept(await seal(record(huge)), store, header(), listed(7, 'b'.repeat(32)));
    expect(() => checkCoverage(listed(7, 'b'.repeat(32)).listed, store.localRecords())).not.toThrow();
    expect(store.localRecords().get(fid)).toStrictEqual({ implausible: true });
    expect(store.get(fid)).toBeUndefined();
    expect(store.implausibleListedG(fid)).toBe(7);
  });

  it('keeps the marker across a restart and drops it when a plausible record arrives', async () => {
    const store = new RecordStore();
    await accept(await seal(record(1)), store);
    await accept(await seal(record(huge)), store, header(), listed(7));
    const loaded = RecordStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(loaded.localRecords().get(fid)).toStrictEqual({ implausible: true });
    expect(loaded.implausibleListedG(fid)).toBe(7);
    expect(await accept(await seal(record(2)), loaded)).toMatchObject({ status: 'accepted', isNew: true });
    expect(loaded.implausibleListedG(fid)).toBeUndefined();
    expect(loaded.localRecords().get(fid)).toMatchObject({ g: 2 });
  });

  it('reports implausible, not retiring-uncovered, and marks only under an active key', async () => {
    const store = new RecordStore();
    expect(await accept(await seal(record(huge)), store, header('retiring'))).toEqual({ status: 'skipped', reason: 'implausible' });
    expect(store.localRecords().size).toBe(0);
  });
});
