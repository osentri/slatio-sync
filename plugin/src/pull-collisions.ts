import { bytesEqual } from '../../packages/sync-format/src/encoding.js';
import { contentHash, MAX_PATH_BYTES, openFileRecord } from '../../packages/sync-format/src/records.js';
import { conflictCopyName, type ConflictWriter } from './merge.js';
import { caseKey, guardPath, PathError, type VaultIO } from './vault-io.js';
import type { PullContext, PullCandidate, RemoteDoc } from './pull-context.js';

/** The path with a decoration before its extension, its name cut to fit the byte limits. */
function decoratedPath(path: string, generated: string, extra: string): string {
  const slash = generated.lastIndexOf('/');
  const folder = generated.slice(0, slash + 1);
  const filename = generated.slice(slash + 1);
  const original = path.slice(path.lastIndexOf('/') + 1);
  const originalDot = original.lastIndexOf('.');
  const extension = originalDot > 0 ? original.slice(originalDot) : '';
  const decoration = filename.slice(original.length - extension.length, filename.length - extension.length);
  const fixed = decoration + extra + extension;
  const maxStemBytes = Math.min(255, MAX_PATH_BYTES - new TextEncoder().encode(folder).length) - new TextEncoder().encode(fixed).length;
  if (maxStemBytes < 0) throw new PathError('too-long');
  let stem = original.slice(0, original.length - extension.length);
  while (new TextEncoder().encode(stem).length > maxStemBytes) stem = Array.from(stem).slice(0, -1).join('');
  return guardPath(`${folder}${stem}${fixed}`);
}

export function conflictCopyPath(path: string, writer: ConflictWriter, when: Date, number = 1): string {
  return decoratedPath(path, conflictCopyName(path, writer, when), number === 1 ? '' : ` ${number}`);
}

/** The first free conflict copy name, or an existing copy that already holds these bytes (a re-run after a partial pass adds none).
 * shortcut: reuse matches only a copy with the same minute stamp; a re-run in a later minute writes a second copy. Upgrade by matching the conflict name pattern over listFiles. */
export async function conflictCopyFor(io: Pick<VaultIO, 'exists' | 'read'>, path: string, writer: ConflictWriter, when: Date, bytes: Uint8Array, listed: Iterable<string> = []): Promise<{ path: string; reuse: boolean }> {
  // A re-run can happen in a later minute: any stamp of this note and writer with the same bytes is the copy.
  const unstamped = (value: string) => value.normalize('NFC').replace(/\d{4}-\d{2}-\d{2} \d{2}\.\d{2}\)( \d+)?(?=\.[^./]*$|$)/, ')');
  const wanted = unstamped(conflictCopyPath(path, writer, when));
  for (const other of listed) {
    if (!other.includes(' (conflict, ') || unstamped(other) !== wanted || !await io.exists(other)) continue;
    const found = await io.read(other).catch(() => null);
    if (found && bytesEqual(found, bytes)) return { path: other, reuse: true };
  }
  for (let number = 1; ; number++) {
    const copy = conflictCopyPath(path, writer, when, number);
    if (!await io.exists(copy)) return { path: copy, reuse: false };
    if (bytesEqual(await io.read(copy), bytes)) return { path: copy, reuse: true };
  }
}

/** Renames the second of two names that differ only in letter case. Never onto an existing or recorded name. */
export async function renameCaseConflict(io: VaultIO, path: string, device: string, taken: Iterable<string>): Promise<string> {
  const rename = io.renameAside?.bind(io) ?? io.rename?.bind(io);
  if (!rename) throw new Error('rename is not supported');
  const dot = path.lastIndexOf('.') > path.lastIndexOf('/') + 1 ? path.lastIndexOf('.') : path.length;
  const name = device.replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 32) || 'device';
  const generated = `${path.slice(0, dot)} (case conflict ${name})${path.slice(dot)}`;
  const used = new Set([...taken, ...await io.listFiles?.() ?? []].map(caseKey));
  let to = decoratedPath(path, generated, '');
  for (let suffix = 2; used.has(caseKey(to)) || await io.exists(to); suffix++) to = decoratedPath(path, generated, ` ${suffix}`);
  await rename(path, to);
  return to;
}

export function compareFids(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

export async function planCollisions(ctx: PullContext): Promise<{ safeCandidates: PullCandidate[]; resolvedLosers: Map<string, string>; collisions: string[][]; deferredPaths: Map<string, string> }> {
  const { deps, result, state, candidates, nextFiles, hold } = ctx;
  const { compareFids, conflictCopyPath, caseKey } = ctx.helpers;
    const live = () => {
      const candidateFids = new Set(candidates.map(item => item.fid));
      const tracked = Object.entries(nextFiles).filter(([fid]) => !candidateFids.has(fid) && deps.recordStore.get(fid)?.record.d !== true).map(([fid, file]) => ({ fid, path: file.path }));
      const all = [...tracked, ...candidates.filter(item => !item.record.d).map(item => ({ fid: item.fid, path: item.path }))];
      const byPath = new Map<string, typeof all>();
      for (const entry of all) byPath.set(caseKey(entry.path), [...(byPath.get(caseKey(entry.path)) ?? []), entry]);
      return { all, byPath };
    };
    let { all, byPath } = live();
    const knownLosers = [...byPath.values()].flatMap(group => group.length > 1 ? [...group].sort((a, b) => compareFids(a.fid, b.fid)).slice(1) : []);
    const missingLosers = knownLosers.filter(loser => !candidates.some(item => item.fid === loser.fid));
    if (missingLosers.length) {
      const docs = await deps.client.docsByIds<RemoteDoc>(missingLosers.map(item => `f:${item.fid}`));
      for (let index = 0; index < missingLosers.length; index++) {
        const loser = missingLosers[index]!;
        const doc = docs[index];
        try {
          if (!doc || doc._id !== `f:${loser.fid}`) throw new Error('missing collision record');
          const opened = await openFileRecord(doc, deps.keysFor);
          const base = state.files[loser.fid];
          candidates.push({ doc, fid: loser.fid, record: opened.record, path: loser.path, renameFrom: loser.path, ...(base ? { baseKeys: deps.keysFor(base.kid) } : {}), action: 'write', destructive: Boolean(base) });
        } catch { result.retry.push(loser.fid); result.heldReasons![loser.fid] = 'collision-record-unavailable'; }
      }
      ({ all, byPath } = live());
    }
    const collisions = [...byPath.values()].filter(group => group.length > 1).map(group => group.map(item => item.path));
    result.collisions.push(...collisions);
    const collisionGroups = new Map<string, typeof all>();
    for (const group of byPath.values()) if (group.length > 1) for (const item of group) collisionGroups.set(item.fid, group);
    const resolvedLosers = new Map<string, string>();
    const deferredLosers = new Set<string>();
    const heldLosers = new Set<string>();
    const deferredPaths = new Map<string, string>();
    const occupied = ctx.occupied;
    for (const item of all) occupied.add(caseKey(item.path));
    for (const group of byPath.values()) {
      if (group.length < 2) continue;
      const ordered = [...group].sort((left, right) => compareFids(left.fid, right.fid));
      for (const loser of ordered.slice(1)) {
        const item = candidates.find(candidate => candidate.fid === loser.fid);
        if (!item || item.record.d) continue;
        const base = state.files[item.fid];
        if (base) {
          const source = item.renameFrom ?? item.path;
          let matchesBase = false;
          if (item.record.g === base.g) {
            try {
              if (await deps.io.exists(source)) {
                const baseKeys = item.baseKeys ?? deps.keysFor(base.kid);
                matchesBase = await contentHash(baseKeys, await deps.io.read(source)) === base.syncedHash;
              }
            } catch { /* An unverifiable local base must remain held. */ }
          }
          if (!matchesBase) {
            if (item.record.g > base.g && await deps.io.exists(source)) {
              if (item.record.p !== source && !source.includes(' (conflict, ')) {
                // The remote rename loses nothing when the local bytes are the loser's own synced content or another file's.
                let ownBytes = false, otherBytes = false;
                // Only when the collision is at the old name; a rename onto a name another file holds stays a collision.
                if (item.path === source) try {
                  const local = await deps.io.read(source);
                  ownBytes = await contentHash(item.baseKeys ?? deps.keysFor(base.kid), local) === base.syncedHash;
                  if (!ownBytes) for (const [fid, file] of Object.entries(nextFiles)) {
                    if (fid !== item.fid && file.path === source && await contentHash(deps.keysFor(file.kid), local) === file.syncedHash) { otherBytes = true; break; }
                  }
                } catch { /* Unverifiable local bytes must remain held. */ }
                if (ownBytes || otherBytes) {
                  item.trail?.push(`collision:released-loser own=${ownBytes}`);
                  deferredLosers.add(item.fid);
                  item.path = item.record.p;
                  // Written like a new file at the new name, so a local file already there keeps its bytes in a conflict copy; case a still trashes the old name.
                  item.released = true;
                  if (otherBytes) { delete item.renameFrom; item.destructive = false; delete item.baseKeys; }
                  continue;
                }
                heldLosers.add(item.fid);
                item.trail?.push('collision:held-loser-rename-not-conflict-copy');
                hold(item.fid, source, 'collision-merge-deferred');
                continue;
              }
              deferredLosers.add(item.fid);
              item.trail?.push('collision:deferred-loser');
              deferredPaths.set(item.fid, source);
              item.path = source;
              delete item.renameFrom;
              let localMatchesBase = false;
              try {
                const baseKeys = item.baseKeys ?? deps.keysFor(base.kid);
                localMatchesBase = await contentHash(baseKeys, await deps.io.read(source)) === base.syncedHash;
              } catch { /* An unverifiable deferred loser must use the merge path. */ }
              item.action = localMatchesBase ? 'write' : 'merge';
            }
            else { heldLosers.add(item.fid); item.trail?.push('collision:held-loser-edited'); hold(item.fid, source, 'collision-loser-edited'); }
            continue;
          }
        }
        let copy = conflictCopyPath(item.path, item.record, new Date(item.record.at));
        let suffix = 2;
        while (occupied.has(caseKey(copy)) || await deps.io.exists(copy)) copy = conflictCopyPath(item.path, item.record, new Date(item.record.at), suffix++);
        occupied.add(caseKey(copy));
        resolvedLosers.set(item.fid, copy);
        item.trail?.push(`collision:resolved-loser copy=${copy}`);
      }
    }
    const safeCandidates = candidates.filter(candidate => {
      const group = collisionGroups.get(candidate.fid);
      if (!group || group.length < 2) { candidate.trail?.push('collision:non-collision-safe'); return true; }
      if (group.some(entry => heldLosers.has(entry.fid))) {
        if (!heldLosers.has(candidate.fid)) { candidate.trail?.push('collision:filtered-group-held'); hold(candidate.fid, candidate.path, 'collision-group-held'); }
        else candidate.trail?.push('collision:filtered-held-loser');
        return false;
      }
      if (group.some(entry => deferredLosers.has(entry.fid))) {
        if (deferredLosers.has(candidate.fid)) { candidate.trail?.push('collision:deferred-safe'); return true; }
        candidate.trail?.push('collision:filtered-by-deferred-loser');
        hold(candidate.fid, candidate.path, 'collision-merge-deferred');
        return false;
      }
      const winnerFid = [...group].sort((left, right) => compareFids(left.fid, right.fid))[0]!.fid;
      const safe = candidate.fid === winnerFid || resolvedLosers.has(candidate.fid) || deferredLosers.has(candidate.fid);
      candidate.trail?.push(`collision:${safe ? 'safe' : 'filtered'} winner=${winnerFid} resolved=${resolvedLosers.has(candidate.fid)} deferred=${deferredLosers.has(candidate.fid)}`);
      return safe;
    }).sort((left, right) => Number(resolvedLosers.has(right.fid)) - Number(resolvedLosers.has(left.fid)));

    return { safeCandidates, resolvedLosers, collisions, deferredPaths };
}
