import { contentHash } from '../../packages/sync-format/src/records.js';
import { caseKey } from '../src/vault-io.js';
import type { PullResult } from '../src/pull.js';
import type { Device } from './devices.js';
import type { FakeCouch } from './fake-couch.js';
import type { SimSlatio } from './sim-slatio.js';

export type InvariantFailure = { seed: number; round: number; device: string; pullStatus: string; invariant: string; detail: string };

export function invariantsEnabled(): boolean {
  return (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.INVARIANTS === '1';
}

const short = (fid: string) => fid.slice(0, 6);

/** Read-only consistency checks over persisted stores, the simulated vault, and fake Couch. */
export async function checkInvariants(device: Device, fake: FakeCouch, _slatio: SimSlatio): Promise<string[]> {
  const text = await device.files.read('sync-state.json');
  const state = text ? JSON.parse(text) as { files?: Record<string, { path: string; rev: string; g: number; kid: string; syncedHash: string }> } : {};
  const rowsText = await device.files.read('records.json');
  const rows = rowsText ? JSON.parse(rowsText) as Array<{ fid: string; g: number; path: string; d?: boolean }> : [];
  const records = new Map(rows.map(row => [row.fid, row]));
  const pull = device.pullResults.at(-1) as PullResult | undefined;
  const held = new Set(pull?.retry ?? []);
  const failures: string[] = [];
  const files = state.files ?? {};
  const paths = new Map<string, string>();

  for (const [fid, entry] of Object.entries(files)) {
    const key = caseKey(entry.path);
    const previous = paths.get(key);
    if (previous) failures.push(`I2 NO LOCAL DUPLICATE PATHS: ${short(previous)} and ${short(fid)} share ${entry.path}`);
    else paths.set(key, fid);

    const exists = device.io.list().includes(entry.path);
    if (!exists && !held.has(fid)) failures.push(`I3 STATE MATCHES DISK: ${short(fid)} path ${entry.path} missing (not held/retry)`);

    const accepted = records.get(fid);
    if (accepted && accepted.g > entry.g && exists && pull?.status === 'ok' && !held.has(fid)) {
      const keys = device.keySets.get(entry.kid);
      if (keys && entry.syncedHash && await contentHash(keys, await device.io.read(entry.path)) === entry.syncedHash) {
        failures.push(`I1 REVISION FRESHNESS: ${short(fid)} clean at g=${entry.g}, accepted g=${accepted.g}, pull=ok`);
      }
    }
  }

  for (const record of rows) {
    if (record.d || files[record.fid]) continue;
    if (!device.io.list().includes(record.path) && !held.has(record.fid)) {
      failures.push(`I4 NO LOST TRACK: ${short(record.fid)} live path ${record.path} has no local file and is not held`);
    }
  }

  for (const fid of [...device.conflictFids]) {
    if (held.has(fid)) { device.conflictFids.delete(fid); continue; }
    const currentRev = fake.snapshot()[`f:${fid}`]?._rev;
    const stateRev = files[fid]?.rev;
    if (currentRev && stateRev !== currentRev) failures.push(`I5 STALE REV AFTER 409: ${short(fid)} state rev=${stateRev ?? 'missing'}, db rev=${currentRev}`);
    device.conflictFids.delete(fid);
  }
  return failures;
}
