import { buildCheckpointParts, entryDigest, openPart, type PreviousCheckpoint } from '../../packages/sync-format/src/checkpoint.js';
import { openChunk, sealFileChunks } from '../../packages/sync-format/src/chunks.js';
import { wrapForDevice } from '../../packages/sync-format/src/keywrap.js';
import { b32, b64u, fromB32 } from '../../packages/sync-format/src/encoding.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { deriveKeySet, exportPublicRaw, generateAuthorityKey, newVaultId, newVaultKey, type KeySet } from '../../packages/sync-format/src/keys.js';
import { contentHash, openFileRecord, sealFileRecord, type FileRecord } from '../../packages/sync-format/src/records.js';
import { activeKid, signCheckpoint, signHeader, type CheckpointBody, type HeaderBody } from '../../packages/sync-format/src/signed.js';
import { FakeCouch } from './fake-couch.js';
import { seededBytes, seededFid } from './seeded.js';

type StoredDoc = Doc & { _id: string; _rev: string };

/** A minimal Slatio authority that writes signed vault state into FakeCouch. */
export class SimSlatio {
  readonly vid: string;
  readonly vaultKey: Uint8Array;
  authority!: CryptoKeyPair;
  authorityPublic!: Uint8Array;
  private readonly vaultKeys = new Map<string, Uint8Array>();
  private readonly keySets = new Map<string, KeySet>();
  private header!: HeaderBody;
  private checkpointGen = 0;
  private clock: number;
  private readonly nextFid: () => string;
  private readonly deterministic: boolean;

  constructor(readonly fake: FakeCouch, options: { seed?: number } = {}) {
    this.deterministic = options.seed !== undefined;
    this.vid = options.seed === undefined ? b32(newVaultId()) : b32(seededBytes(options.seed ^ 0x51a710, 16));
    this.vaultKey = options.seed === undefined ? newVaultKey() : seededBytes(options.seed ^ 0x4b4559, 32);
    this.clock = options.seed === undefined ? Date.now() : 1_800_000_000_000;
    this.nextFid = options.seed === undefined ? () => b32(newVaultId()) : seededFid(options.seed ^ 0x51a711);
  }

  /** Initializes signed generation 1 and an empty v2 checkpoint. */
  async init(): Promise<string> {
    this.authority = await generateAuthorityKey();
    this.authorityPublic = await exportPublicRaw(this.authority.publicKey);
    this.vaultKeys.set('v1', this.vaultKey);
    this.keySets.set('v1', await deriveKeySet(this.vaultKey, fromB32(this.vid), 'v1'));
    this.header = this.makeHeader(1, [{ kid: 'v1', state: 'active' }]);
    await this.put(await signHeader(this.authority.privateKey, this.header));
    const empty: CheckpointBody = { vid: this.vid, gen: 1, headerGen: 1, at: this.tick(), count: 0, parts: Array<string>(256).fill('') };
    await this.put(await signCheckpoint(this.authority.privateKey, empty));
    this.checkpointGen = 1;
    return this.vid;
  }

  async checkpoint(allowDrop: ReadonlySet<string> = new Set()): Promise<void> {
    const docs = this.fake.snapshot();
    const records: Array<{ doc: Doc; fid: string; record: FileRecord }> = [];
    for (const doc of Object.values(docs)) {
      if (!doc._id.startsWith('f:')) continue;
      const opened = await openFileRecord(doc, kid => this.keySets.get(kid)!);
      records.push({ doc, ...opened });
    }
    const entries = await Promise.all(records.map(async ({ doc, fid, record }) => ({
      fid,
      g: record.g,
      digest: await entryDigest(doc),
    })));

    const checkpointDoc = docs['vault:checkpoint'];
    const previous = await this.readPrevious(checkpointDoc);
    const built = await buildCheckpointParts(this.keySets.get(activeKid(this.header))!, entries, previous, allowDrop);
    for (const part of built.newParts) await this.put(part);
    const body: CheckpointBody = {
      vid: this.vid,
      gen: ++this.checkpointGen,
      headerGen: this.header.gen,
      at: this.tick(),
      count: built.count,
      parts: built.parts,
    };
    await this.put(await signCheckpoint(this.authority.privateKey, body), checkpointDoc);
  }

  async rotateKey(): Promise<void> {
    const priorKid = activeKid(this.header);
    const nextKid = `v${Number(priorKid.slice(1)) + 1}`;
    const nextKey = newVaultKey();
    this.vaultKeys.set(nextKid, nextKey);
    this.keySets.set(nextKid, await deriveKeySet(nextKey, fromB32(this.vid), nextKid));
    this.header = this.makeHeader(this.header.gen + 1, [
      ...this.header.keys.map(key => ({ ...key, state: key.state === 'retired' ? 'retired' as const : 'retiring' as const })),
      { kid: nextKid, state: 'active' },
    ]);
    const docs = this.fake.snapshot();
    await this.put(await signHeader(this.authority.privateKey, this.header), docs['vault:header']);
  }

  /** Device removal, step 1 and 2: wraps of the next key for the remaining devices, then the guard. Header unchanged. */
  async prepareRemoval(devices: Array<{ deviceId: string; publicRaw: Uint8Array }>): Promise<void> {
    const priorKid = activeKid(this.header);
    const nextKid = `v${Number(priorKid.slice(1)) + 1}`;
    const nextKey = newVaultKey();
    this.vaultKeys.set(nextKid, nextKey);
    this.keySets.set(nextKid, await deriveKeySet(nextKey, fromB32(this.vid), nextKid));
    for (const device of devices) await this.put(await wrapForDevice(fromB32(this.vid), nextKid, nextKey, device.deviceId, device.publicRaw));
    this.fake.guard = (id, doc) => /^[fc]:/.test(id) && doc.kid === priorKid;
  }

  /** Step 3: the signed header with the prepared key active. */
  async commitRemoval(): Promise<void> {
    const nextKid = [...this.vaultKeys.keys()].at(-1)!;
    this.header = this.makeHeader(this.header.gen + 1, [
      ...this.header.keys.map(key => ({ ...key, state: key.state === 'retired' ? 'retired' as const : 'retiring' as const })),
      { kid: nextKid, state: 'active' },
    ]);
    await this.put(await signHeader(this.authority.privateKey, this.header), this.fake.snapshot()['vault:header']);
  }

  /** Steps 4 to 6: checkpoint, rewrite every record under the active key at g + 1, retire the old key. */
  async finishRemoval(): Promise<void> {
    await this.checkpoint();
    const kid = activeKid(this.header);
    const keys = this.keySets.get(kid)!;
    for (const doc of Object.values(this.fake.snapshot())) {
      if (!doc._id.startsWith('f:') || doc.kid === kid) continue;
      const { fid, record } = await openFileRecord(doc, id => this.keySets.get(id)!);
      const chunks = this.fake.snapshot();
      const parts = await Promise.all(record.ch.map(id => openChunk(chunks[`c:${id}`]!, key => this.keySets.get(key)!)));
      const bytes = new Uint8Array(parts.flatMap(part => [...part]));
      const sealed = await sealFileChunks(keys, bytes, { compress: record.k === 'text' });
      for (const chunk of sealed.chunks) if (!this.fake.snapshot()[String(chunk.doc._id)]) await this.put(chunk.doc);
      await this.put(await sealFileRecord(keys, fid, { ...record, g: record.g + 1, h: await contentHash(keys, bytes), ch: sealed.ch }), doc);
    }
    await this.checkpoint();
    this.header = { ...this.header, gen: this.header.gen + 1, at: this.tick(), keys: this.header.keys.map(key => key.kid === kid ? key : { ...key, state: 'retired' }) };
    await this.put(await signHeader(this.authority.privateKey, this.header), this.fake.snapshot()['vault:header']);
    await this.checkpoint();
    for (const doc of Object.values(this.fake.snapshot())) {
      if (/^(c|kw):/.test(doc._id) && doc.kid !== kid) this.fake.purge(doc._id);
    }
  }

  async agentWrite(path: string, text: string): Promise<void> {
    const prior = await this.findRecord(path);
    const kid = activeKid(this.header);
    const keys = this.keySets.get(kid)!;
    const fid = prior?.fid ?? this.nextFid();
    const bytes = new TextEncoder().encode(text);
    const { ch, chunks } = await sealFileChunks(keys, bytes, { compress: /\.(md|txt|json|canvas|base)$/i.test(path) });
    const now = this.tick();
    const record: FileRecord = {
      g: prior ? prior.record.g + 1 : 1,
      p: path,
      k: /\.(md|txt|json|canvas|base)$/i.test(path) ? 'text' : 'binary',
      s: bytes.length,
      mt: now,
      ctm: prior?.record.ctm ?? now,
      h: await contentHash(keys, bytes),
      ch,
      d: false,
      dv: 'slatio',
      at: now,
    };
    for (const chunk of chunks) {
      if (!this.fake.snapshot()[String(chunk.doc._id)]) await this.put(chunk.doc);
    }
    const sealed = await sealFileRecord(keys, fid, record);
    await this.put(sealed, prior?.doc);
  }

  /** Reads the current live authority version of a path, or null if absent/deleted. */
  async currentText(path: string): Promise<string | null> {
    const docs = this.fake.snapshot();
    for (const doc of Object.values(docs)) {
      if (!doc._id.startsWith('f:')) continue;
      const opened = await openFileRecord(doc, kid => this.keySets.get(kid)!);
      if (opened.record.p !== path || opened.record.d) continue;
      const keys = this.keySets.get(String(doc.kid))!;
      const chunks = await Promise.all(opened.record.ch.map(async id => {
        const chunk = docs[`c:${id}`];
        if (!chunk) throw new Error(`missing chunk ${id}`);
        return openChunk(chunk, () => keys);
      }));
      return new TextDecoder().decode(new Uint8Array(chunks.flatMap(chunk => [...chunk])));
    }
    return null;
  }

  async agentDelete(path: string): Promise<void> {
    const prior = await this.findRecord(path);
    if (!prior || prior.record.d) return;
    const kid = activeKid(this.header);
    const keys = this.keySets.get(kid)!;
    const now = this.tick();
    const record: FileRecord = {
      g: prior.record.g + 1,
      p: path,
      k: prior.record.k,
      s: 0,
      mt: now,
      ctm: prior.record.ctm,
      h: await contentHash(keys, new Uint8Array()),
      ch: [],
      d: true,
      dv: 'slatio',
      at: now,
    };
    await this.put(await sealFileRecord(keys, prior.fid, record), prior.doc);
  }

  /** FORMAT.md section 10: delete, header with the cut-off, checkpoint without the entries, purge. */
  async purge(...paths: string[]): Promise<void> {
    const ids: string[] = [];
    for (const path of paths) {
      const prior = await this.findRecord(path);
      if (!prior || prior.record.d) throw new Error(`no live record ${path}`);
      await this.agentDelete(path);
      ids.push(`f:${prior.fid}`);
    }
    await this.setCutOff(this.tick());
    for (const id of ids) this.fake.purge(id);
    await this.checkpoint(new Set(ids.map(id => id.slice(2))));
  }

  async setCutOff(tombstonesBefore: number): Promise<void> {
    this.header = { ...this.header, gen: this.header.gen + 1, at: this.tick(), gc: { tombstonesBefore } };
    await this.put(await signHeader(this.authority.privateKey, this.header), this.fake.snapshot()['vault:header']);
  }

  async custody(): Promise<{ vid: string; vaultKeys: string; authorityPublic: string }> {
    return {
      vid: this.vid,
      vaultKeys: JSON.stringify(Object.fromEntries([...this.vaultKeys].map(([kid, key]) => [kid, b64u(key)]))),
      authorityPublic: b64u(this.authorityPublic),
    };
  }

  private makeHeader(gen: number, keys: HeaderBody['keys']): HeaderBody {
    return { vid: this.vid, gen, at: this.tick(), keys, chunking: 'fastcdc-sls1', gc: { tombstonesBefore: 0 } };
  }

  private tick(): number {
    this.clock = this.deterministic ? this.clock + 1 : Math.max(Date.now(), this.clock + 1);
    return this.clock;
  }

  /** The live record at a path, else its newest deleted one: the server writes a deleted path's record again with g + 1. */
  private async findRecord(path: string): Promise<{ fid: string; record: FileRecord; doc: StoredDoc } | undefined> {
    let deleted: { fid: string; record: FileRecord; doc: StoredDoc } | undefined;
    for (const doc of Object.values(this.fake.snapshot())) {
      if (!doc._id.startsWith('f:')) continue;
      const opened = await openFileRecord(doc, kid => this.keySets.get(kid)!);
      if (opened.record.p !== path) continue;
      if (!opened.record.d) return { ...opened, doc };
      if (!deleted || opened.record.mt >= deleted.record.mt) deleted = { ...opened, doc };
    }
    return deleted;
  }

  private async readPrevious(doc?: StoredDoc): Promise<PreviousCheckpoint | undefined> {
    if (!doc || doc.v !== 2 || !Array.isArray(doc.parts)) return undefined;
    const parts = doc.parts as string[];
    const docs = this.fake.snapshot();
    const buckets = new Map<number, { id: string; entries: Awaited<ReturnType<typeof openPart>> }>();
    let kid: string | undefined;
    for (let bucket = 0; bucket < parts.length; bucket++) {
      const id = parts[bucket]!;
      if (!id) continue;
      const part = docs[`cpp:${id}`];
      if (!part) throw new Error(`missing checkpoint part ${id}`);
      kid ??= String(part.kid);
      buckets.set(bucket, { id, entries: await openPart(part, bucket, keyId => this.keySets.get(keyId)!, this.header) });
    }
    return { parts, buckets, kid: kid ?? activeKid(this.header) };
  }

  private async put(doc: Doc, prior?: StoredDoc): Promise<StoredDoc> {
    const id = String(doc._id);
    const current = prior ?? this.fake.snapshot()[id];
    const body = { ...doc, ...(current ? { _rev: current._rev } : {}) };
    const response = await this.fake.request({
      url: `https://couch.test/${encodeURIComponent(this.fake.dbName)}/${encodeURIComponent(id)}`,
      method: 'PUT',
      headers: { Authorization: `Basic ${btoa('slatio:simulated')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`FakeCouch PUT ${id} failed (${response.status})`);
    const rev = (response.json as { rev?: unknown }).rev;
    if (typeof rev !== 'string') throw new Error(`FakeCouch PUT ${id} returned no revision`);
    return { ...body, _rev: rev } as StoredDoc;
  }
}
