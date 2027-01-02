// Takes over a new vault key after an epoch change (docs/FORMAT.md section 9): the device's key wrap, then proof.
import { verifyParts } from '../../packages/sync-format/src/checkpoint.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import { fromB32 } from '../../packages/sync-format/src/encoding.js';
import { deriveKeySet, type KeySet } from '../../packages/sync-format/src/keys.js';
import { deviceRecipient, keyWrapId, unwrapAsDevice } from '../../packages/sync-format/src/keywrap.js';
import { verifyCheckpoint, type HeaderBody, type SeenSigned } from '../../packages/sync-format/src/signed.js';
import type { CouchClient } from './couch.js';

/** ok: every key the header needs is held. pending: not provable yet, ask again. needs-pairing: this device cannot get the key. */
export type AdoptResult = 'ok' | 'pending' | 'needs-pairing';

export interface AdoptDeps {
  client: Pick<CouchClient, 'getDoc' | 'docsByIds'>;
  vid: string;
  authorityPublic: CryptoKey;
  deviceId: string;
  deviceKey: () => Promise<CryptoKey | null>;
  has: (kid: string) => boolean;
  /** True while this device holds synced, not deleted records. */
  hasRecords: () => boolean;
  keysFor: (kid: string) => KeySet;
  /** Persists the key, then makes it usable. Throws when it could not be stored. */
  add: (kid: string, vaultKey: Uint8Array, keys: KeySet) => Promise<void>;
}

export async function adoptKeys(deps: AdoptDeps, header: HeaderBody, previousCheckpoint?: SeenSigned): Promise<AdoptResult> {
  const unknown = header.keys.filter(key => key.state !== 'retired' && !deps.has(key.kid));
  if (!unknown.length) return 'ok';
  const privateKey = await deps.deviceKey();
  const found = new Map<string, { vaultKey: Uint8Array; keys: KeySet }>();
  const vid = fromB32(deps.vid);
  let unproven: string | undefined;
  for (const { kid, state } of unknown) {
    let vaultKey: Uint8Array | undefined;
    if (privateKey) {
      // A read refusal propagates as access loss; only a missing or unopenable wrap means "pair again".
      const doc = await deps.client.getDoc(keyWrapId(kid, deviceRecipient(deps.deviceId))) as Doc | null;
      try { if (doc) vaultKey = (await unwrapAsDevice(doc, vid, deps.deviceId, privateKey)).vaultKey; }
      catch { /* not for this device's key */ }
    }
    if (!vaultKey) {
      if (state === 'active') return 'needs-pairing';
      continue;
    }
    found.set(kid, { vaultKey, keys: await deriveKeySet(vaultKey, vid, kid) });
    // Only the active key is used to write, so only it needs proof. A retiring key reads records the checkpoint lists by digest.
    if (state === 'active') unproven = kid;
  }
  if (unproven !== undefined) {
    // The wrap is unsigned: a host could plant one. The key counts only once a part the signed checkpoint lists opens with it.
    const doc = await deps.client.getDoc('vault:checkpoint') as Doc | null;
    if (!doc) return 'pending';
    const verified = await verifyCheckpoint(doc, deps.vid, deps.authorityPublic, previousCheckpoint);
    // Only a checkpoint signed for this header counts: an older one, served again, says nothing about the new key.
    if (verified.legacy || verified.checkpoint.headerGen !== header.gen) return 'pending';
    const ids = verified.checkpoint.parts.filter(id => id !== '');
    if (!ids.length && deps.hasRecords()) return 'pending';
    if (ids.length) {
      const parts = (await deps.client.docsByIds(ids.map(id => `cpp:${id}`))).filter((part): part is NonNullable<typeof part> => part !== null) as Doc[];
      if (parts.length !== ids.length || !parts.some(part => part.kid === unproven)) return 'pending';
      // Throws on a wrong key: the part does not open.
      await verifyParts(verified.checkpoint, parts, kid => found.get(kid)?.keys ?? deps.keysFor(kid), header);
    }
  }
  for (const [kid, { vaultKey, keys }] of found) await deps.add(kid, vaultKey, keys);
  return 'ok';
}
