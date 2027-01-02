import { bytesEqual } from '../../packages/sync-format/src/encoding.js';
import { FormatError } from '../../packages/sync-format/src/errors.js';
import { contentHash } from '../../packages/sync-format/src/records.js';
import { applyRecord, ContentMismatchError, fetchContent, MissingChunkError, replaceFile } from './materialize.js';
import { CouchError, isTransient } from './couch.js';
import { mergeJson, mergeText } from './merge.js';
import { caseKey, guardPath, PathError, type VaultIO } from './vault-io.js';
import type { PullContext, PullResult } from './pull-context.js';
import { withoutStamp } from './sync-state.js';
import { conflictCopyFor, renameCaseConflict } from './pull-collisions.js';
import { accessReason, describeFailure, unexpectedReason } from './trust.js';

const TRANSIENT_STOP = 3;

export async function applyCandidates(
  ctx: PullContext,
  safeCandidates: PullContext['candidates'],
  resolvedLosers: Map<string, string>,
  deferredPaths: Map<string, string>,
): Promise<PullResult> {
  const { deps, result, state, seq, candidates, nextFiles, hold, storeBase, removeBase, baseStore } = ctx;
  // Before any write, persist the candidates' entries without their stamps. If that save fails, nothing is written and the pull stops.
  // After a crash the next start therefore reads every file this pull may have changed.
  // Each file about to be overwritten is also marked with the incoming hash, so a write cut short is never auto-merged.
  const persisted = { ...state, files: { ...state.files } };
  let changed = false;
  for (const item of safeCandidates) {
    const entry = state.files[item.fid];
    if (!entry) continue;
    const overwrites = item.action !== 'trash' && !item.record.d;
    if (!overwrites && entry.mtime === undefined && entry.size === undefined) continue;
    persisted.files[item.fid] = { ...withoutStamp(entry), ...(overwrites ? { applying: item.record.h } : entry.applying ? { applying: entry.applying } : {}) };
    changed = true;
  }
  if (changed) {
    try { await deps.stateStore.save(persisted); }
    catch (error) { deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error)); return { ...result, status: 'alarm' }; }
  }
    const verifiedSources = new Set<string>();
    const collisionMovedPaths = new Set<string>();
    const terminalOutcomes = new Set<string>();
    // Consecutive transient failures; this many in a row mean the server is out of reach, so the pass stops.
    let transientRun = 0;
    // A merge with a renameFrom to another name is a move-merge (a case-only one respells in place). It runs before any write that could take its old name.
    const moveMerge = (item: PullContext['candidates'][number]) => item.action === 'merge' && !!item.renameFrom && caseKey(item.renameFrom) !== caseKey(item.path);
    const vacated = new Set<string>();
    const rank = (item: PullContext['candidates'][number]) => resolvedLosers.has(item.fid) ? 0 : moveMerge(item) ? 1 : 2;
    // The vault listing, built once per pull (listing per record is quadratic): case key to spellings. Every write, rename and trash below updates it.
    let listing: Map<string, Set<string>> | undefined;
    const relist = (gone?: string, added?: string) => {
      if (!listing) return;
      if (gone) listing.get(caseKey(gone))?.delete(gone.normalize('NFC'));
      if (added) listing.set(caseKey(added), (listing.get(caseKey(added)) ?? new Set<string>()).add(added.normalize('NFC')));
    };
    const listedNames = async (): Promise<string[]> => {
      if (!listing) {
        const listed = await deps.io.listFiles?.() ?? [];
        listing = new Map();
        for (const path of listed) relist(undefined, path);
      }
      return [...listing.values()].flatMap(names => [...names]);
    };
    // Open editors are saved before the compare, so typing still in memory counts as an edit. A retired key cannot authorize a trash.
    const edited = async (path: string, keys: Parameters<typeof contentHash>[0], hash: string) => {
      await deps.io.saveViews?.(path);
      const bytes = await deps.io.read(path);
      try { return await contentHash(keys, bytes) !== hash; } catch { return true; }
    };
    for (const item of [...safeCandidates].sort((left, right) => rank(left) - rank(right))) {
      // A pull may write or move this file. Drop its stamp before any write, so a failed pull cannot leave a stamp that matches the new bytes.
      // An unresolved crash marker stays until this item reaches an outcome that replaces the entry.
      const applying = state.files[item.fid]?.applying;
      if (nextFiles[item.fid]) nextFiles[item.fid] = { ...withoutStamp(nextFiles[item.fid]!), ...(applying ? { applying } : {}) };
      try {
        const collisionPath = resolvedLosers.get(item.fid);
        if (collisionPath) {
          const base = nextFiles[item.fid];
          if (base) {
            const source = item.renameFrom ?? item.path;
            if (!deps.io.rename || !await deps.io.exists(source) || await deps.io.exists(collisionPath)) { hold(item.fid, source, 'collision-target-unavailable'); continue; }
            const before = await deps.io.read(source);
            deps.trust.assertMayChange();
            await deps.io.rename(source, collisionPath);
            relist(source, collisionPath);
            if (!await deps.io.exists(collisionPath) || (await deps.io.read(collisionPath)).some((byte, index) => byte !== before[index]) || (await deps.io.read(collisionPath)).length !== before.length) {
              nextFiles[item.fid] = { ...base, path: collisionPath };
              hold(item.fid, collisionPath, 'collision-move-verification-failed');
              continue;
            }
            collisionMovedPaths.add(source);
            result.moved?.push(collisionPath);
            terminalOutcomes.add(item.fid);
          } else {
            const bytes = await fetchContent(item.record, { client: deps.client, keysFor: deps.keysFor, kid: String(item.doc.kid) });
            if (await deps.io.exists(collisionPath)) { hold(item.fid, collisionPath, 'collision-target-occupied'); continue; }
            deps.trust.assertMayChange();
            await deps.io.write(collisionPath, bytes, item.record.mt);
            relist(undefined, collisionPath);
            result.written++;
            terminalOutcomes.add(item.fid);
          }
          nextFiles[item.fid] = {
            path: collisionPath,
            rev: item.doc._rev ?? '',
            g: item.record.g,
            kid: String(item.doc.kid),
            syncedHash: base?.syncedHash ?? item.record.h,
            ...(base?.applying ? { applying: base.applying } : {}),
          };
          result.collisionsResolved = (result.collisionsResolved ?? 0) + 1;
          continue;
        }
        // A local file at the new or the old path that already hashes to record.h holds the remote bytes: no download.
        const localMatch = async () => {
          for (const candidate of new Set([item.path, item.renameFrom].filter((path): path is string => !!path))) {
            try {
              const local = await deps.io.read(candidate);
              if (local.length === item.record.s && await contentHash(deps.keysFor(String(item.doc.kid)), local) === item.record.h) return local;
            } catch { /* A missing, unreadable or unkeyed file is fetched instead. */ }
          }
          return undefined;
        };
        const bytes = item.record.d ? undefined : await localMatch() ?? await fetchContent(item.record, {
          client: deps.client, keysFor: deps.keysFor, kid: String(item.doc.kid),
        });
        transientRun = 0;
        const base = item.released ? undefined : state.files[item.fid];
        let exists = await deps.io.exists(item.path);
        // A case-insensitive disk: the file at this name is a local note spelled differently that no record tracks.
        // It is the second note of the pair, so it moves aside; the pulled note is then written to a free name.
        if (!base && exists && !item.record.d && deps.io.listFiles) {
          await listedNames();
          const names = listing!.get(caseKey(item.path));
          const local = names?.has(item.path.normalize('NFC')) ? undefined : names?.values().next().value;
          // exists: the user may have removed the file since the listing was built.
          if (local && await deps.io.exists(local) && !Object.values(nextFiles).some(file => file.path.normalize('NFC') === local)) {
            deps.trust.assertMayChange();
            if (bytesEqual(await deps.io.read(local), bytes!)) {
              // The same note under another spelling takes the synced spelling, or the next scan would send the local one as a rename.
              await deps.io.rename?.(local, item.path);
              relist(local, item.path);
            } else {
              const to = await renameCaseConflict(deps.io, local, deps.deviceId ?? 'device', deps.recordStore.all().filter(({ record }) => !record.d).map(({ record }) => record.p));
              relist(local, to);
              (result.caseRenamed ??= []).push({ from: local, to });
              result.moved?.push(to);
              exists = await deps.io.exists(item.path);
            }
          }
        }
        const caseRename = !!item.renameFrom && caseKey(item.renameFrom) === caseKey(item.path);
        const targetOwner = candidates.find(other => other.fid !== item.fid && !resolvedLosers.has(other.fid) && !vacated.has(other.fid) && other.renameFrom === item.path);
        // The edited file a move-merge reads; it is trashed once its bytes are at the new name or in a conflict copy.
        const movedFrom = moveMerge(item) ? item.renameFrom! : undefined;
        const source = movedFrom ?? item.path;
        const vacate = async (hash: string) => {
          vacated.add(item.fid);
          try {
            await deps.io.saveViews?.(movedFrom!);
            if (await contentHash(item.baseKeys!, await deps.io.read(movedFrom!)) !== hash) return;
            deps.trust.assertMayChange();
            await deps.io.trash(movedFrom!);
            relist(movedFrom);
            result.trashed++;
          } catch { /* An old name left in place is pushed as a new file: a copy, never a loss. */ }
        };
        if (movedFrom) {
          if (exists || !await deps.io.exists(movedFrom)) { hold(item.fid, movedFrom, exists ? 'target-occupied' : 'rename-source-missing'); continue; }
          // Saved before the target write: after a crash the entry names the new path with no synced hash, so the pull
          // restores or merges there, and can never read the empty new name as a local delete.
          persisted.files[item.fid] = { path: item.path, rev: base!.rev, g: base!.g, kid: base!.kid, syncedHash: '', applying: item.record.h };
          try { await deps.stateStore.save(persisted); }
          catch (error) { deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error)); return { ...result, status: 'alarm' }; }
        } else if (item.renameFrom && !item.released) {
          if (!caseRename && exists && !targetOwner && await deps.io.exists(item.renameFrom) && !Object.values(nextFiles).some(file => caseKey(file.path) === caseKey(item.path))) {
            // An untracked local note holds the new name: it moves to a conflict copy name and is sent from there, so both notes are kept.
            const aside = deps.io.renameAside?.bind(deps.io) ?? deps.io.rename?.bind(deps.io);
            const copy = await conflictCopyFor(deps.io, item.path, item.record, new Date(), await deps.io.read(item.path), await listedNames());
            if (aside && !copy.reuse) {
              deps.trust.assertMayChange();
              await aside(item.path, copy.path);
              relist(item.path, copy.path);
              result.moved?.push(copy.path);
              exists = await deps.io.exists(item.path);
            }
          }
          if ((!caseRename && exists && !targetOwner) || !await deps.io.exists(item.renameFrom)) { hold(item.fid, item.renameFrom, exists ? 'target-occupied' : 'rename-source-missing'); continue; }
          // A merge reads the edited file on purpose: only a plain write needs the old name to hold the synced bytes.
          if (!verifiedSources.has(item.fid) && item.action !== 'merge') {
            const oldBytes = await deps.io.read(item.renameFrom);
            let oldHash: string;
            try { oldHash = await contentHash(item.baseKeys!, oldBytes); }
            catch { hold(item.fid, item.renameFrom, 'key-unavailable'); continue; }
            if (oldHash !== base!.syncedHash) { hold(item.fid, item.renameFrom, 'rename-source-edited'); continue; }
          }
          if (caseRename) {
            if (!deps.io.rename) { hold(item.fid, item.path, 'case-rename-unsupported'); continue; }
            await listedNames();
            const names = listing!.get(caseKey(item.path));
            if (names?.has(item.path.normalize('NFC')) && names.has(item.renameFrom.normalize('NFC'))) {
              // A case-sensitive disk with both spellings: the other file is a second note, which moves aside unless a record tracks it.
              if (Object.values(nextFiles).some(file => file.path.normalize('NFC') === item.path.normalize('NFC'))) { hold(item.fid, item.renameFrom, 'target-occupied'); continue; }
              deps.trust.assertMayChange();
              const to = await renameCaseConflict(deps.io, item.path, deps.deviceId ?? 'device', deps.recordStore.all().filter(({ record }) => !record.d).map(({ record }) => record.p));
              relist(item.path, to);
              (result.caseRenamed ??= []).push({ from: item.path, to });
              result.moved?.push(to);
            }
            deps.trust.assertMayChange();
            await deps.io.rename(item.renameFrom, item.path);
            relist(item.renameFrom, item.path);
          }
        } else if (base && !exists && item.action !== 'restore' && !collisionMovedPaths.has(item.path)) { hold(item.fid, item.path, 'tracked-file-missing'); continue; }
        if (!base && exists && !item.record.d) {
          const localBytes = await deps.io.read(item.path);
          if (localBytes.length === bytes!.length && localBytes.every((value, index) => value === bytes![index])) {
            nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
            if (item.record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
              try { await storeBase(item.fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { /* Non-UTF-8 text has no merge base. */ }
            }
            terminalOutcomes.add(item.fid);
            continue;
          }
          // Never synced here, so the file date says nothing (a copied folder has fresh dates): the server's version keeps the name.
          // This also repairs a new file cut short when the app was killed while writing it.
          const localMtime = !state.restoring?.includes(item.fid) ? null
            : await (deps.io as VaultIO & { mtime?: (path: string) => Promise<number | null> }).mtime?.(item.path).catch(() => null) ?? Number.MAX_SAFE_INTEGER;
          const remoteWins = localMtime === null || item.record.mt > localMtime;
          try {
            const copy = await conflictCopyFor(deps.io, item.path, item.record, new Date(), remoteWins ? localBytes : bytes!, await listedNames());
            const copyPath = copy.path;
            const current = await deps.io.read(item.path);
            if (current.length !== localBytes.length || !current.every((value, index) => value === localBytes[index])) { hold(item.fid, item.path, 'toctou'); continue; }
            deps.trust.assertMayChange();
            if (!copy.reuse) await deps.io.write(copyPath, remoteWins ? localBytes : bytes!, remoteWins ? Date.now() : item.record.mt);
            relist(undefined, copyPath);
            if (remoteWins) {
              deps.trust.assertMayChange();
              if (!await replaceFile(deps.io, guardPath(item.path), localBytes, bytes!, item.record.mt)) { hold(item.fid, item.path, 'toctou'); continue; }
            }
            if (item.record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
              try { await storeBase(item.fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { /* Non-UTF-8 text has no merge base. */ }
            }
          } catch { result.retry.push(item.fid); result.heldReasons![item.fid] = 'conflict-copy-write-failed'; continue; }
          nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
          result.conflicts!.push(item.path);
          terminalOutcomes.add(item.fid);
          continue;
        }
        if (item.action === 'merge') {
          // replace() flushes for the in-place merge; a move-merge never calls it on the old name.
          if (movedFrom) await deps.io.saveViews?.(movedFrom);
          const localBytes = await deps.io.read(source);
          if (!movedFrom && bytesEqual(localBytes, bytes!)) {
            // The file already holds the remote bytes (a send whose answer was lost, or a pull cut short): nothing to merge or copy.
            nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
            if (item.record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
              try { await storeBase(item.fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { /* Non-UTF-8 text has no merge base. */ }
            }
            terminalOutcomes.add(item.fid);
            continue;
          }
          if (!movedFrom && base && await contentHash(item.baseKeys!, localBytes) === base.syncedHash) {
            // The file holds the last synced bytes (it was only renamed here): the remote version replaces it.
            try {
              deps.trust.assertMayChange();
              if (!await replaceFile(deps.io, guardPath(item.path), localBytes, bytes!, item.record.mt)) { hold(item.fid, item.path, 'toctou'); continue; }
            } catch { result.retry.push(item.fid); result.heldReasons![item.fid] = 'merge-write-failed'; continue; }
            if (item.record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
              try { await storeBase(item.fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { /* Non-UTF-8 text has no merge base. */ }
            }
            nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
            // Nothing to send for an offline rename but the rename itself, and the scan does that.
            if (!item.renamedOffline) result.merged!.push(item.path);
            result.written++;
            terminalOutcomes.add(item.fid);
            continue;
          }
          const localHash = movedFrom ? await contentHash(item.baseKeys!, localBytes) : '';
          // The target of a move-merge is empty, so it is written, not replaced.
          const writeTarget = async (next: Uint8Array, mtimeMs: number) => {
            if (!movedFrom) return replaceFile(deps.io, guardPath(item.path), localBytes, next, mtimeMs);
            await deps.io.saveViews?.(movedFrom);
            if (await deps.io.exists(item.path) || await contentHash(item.baseKeys!, await deps.io.read(movedFrom)) !== localHash) return false;
            await deps.io.write(guardPath(item.path), next, mtimeMs);
            relist(undefined, item.path);
            return true;
          };
          const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
          let localText: string | undefined;
          let remoteText: string | undefined;
          let baseText: string | null = null;
          try { localText = decoder.decode(localBytes); remoteText = decoder.decode(bytes); baseText = await baseStore!.get(item.fid); }
          catch { /* Non-UTF-8 or unavailable base content uses a conflict copy. */ }
          let merge: ReturnType<typeof mergeText> = { status: 'conflict' };
          if (!item.noMerge && item.record.k === 'text' && baseText !== null && localText !== undefined && remoteText !== undefined &&
            await contentHash(item.baseKeys!, new TextEncoder().encode(baseText)) === base!.syncedHash) {
            try {
              const decodeBase = decoder.decode(new TextEncoder().encode(baseText));
              merge = /\.(json|canvas)$/i.test(item.path)
                ? mergeJson(decodeBase, localText, remoteText)
                : mergeText(decodeBase, localText, remoteText);
            } catch { /* Invalid UTF-8 in a stored base uses a conflict copy. */ }
          }
          if (merge.status === 'merged') {
            try {
              deps.trust.assertMayChange();
              if (!await writeTarget(new TextEncoder().encode(merge.text), Date.now())) { hold(item.fid, item.path, 'toctou'); continue; }
              await storeBase(item.fid, remoteText!);
            } catch { result.retry.push(item.fid); result.heldReasons![item.fid] = 'merge-write-failed'; continue; }
            nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
            result.merged!.push(item.path);
            result.written++;
            terminalOutcomes.add(item.fid);
            if (movedFrom) await vacate(localHash);
            continue;
          }
          const localMtime = await (deps.io as VaultIO & { mtime?: (path: string) => Promise<number | null> }).mtime?.(item.path).catch(() => undefined);
          // The new name of a move-merge is empty, and a torn file may be cut short: the remote bytes take the name, the local bytes go to its conflict copy.
          const remoteWins = !!movedFrom || !!item.noMerge || (typeof localMtime === 'number' && item.record.mt > localMtime);
          try {
            const copy = await conflictCopyFor(deps.io, item.path, item.record, new Date(), remoteWins ? localBytes : bytes!, await listedNames());
            const copyPath = copy.path;
            deps.trust.assertMayChange();
            if (!copy.reuse) await deps.io.write(copyPath, remoteWins ? localBytes : bytes!, remoteWins ? Date.now() : item.record.mt);
            relist(undefined, copyPath);
            if (remoteWins) {
              deps.trust.assertMayChange();
              if (!await writeTarget(bytes!, item.record.mt)) { result.retry.push(item.fid); result.heldReasons![item.fid] = 'toctou'; continue; }
            }
            if (item.record.k === 'text' && remoteText !== undefined && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
              await storeBase(item.fid, remoteText);
            }
          } catch { result.retry.push(item.fid); result.heldReasons![item.fid] = 'merge-conflict-copy-write-failed'; continue; }
          nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
          result.conflicts!.push(item.path);
          terminalOutcomes.add(item.fid);
          if (movedFrom) await vacate(localHash);
          continue;
        }
        if (item.record.d) {
          const deletePath = item.renameFrom ?? item.path;
          if (await deps.io.exists(deletePath)) {
            const changed = async () => !!base && !!item.baseKeys && await edited(deletePath, item.baseKeys, base.syncedHash);
            if (await changed()) { hold(item.fid, deletePath, 'delete-source-edited'); continue; }
            deps.trust.assertMayChange();
            // Again right before the trash: typing may have arrived during the compare.
            if (await changed()) { hold(item.fid, deletePath, 'delete-source-edited'); continue; }
            await deps.io.trash(deletePath);
            relist(deletePath);
            result.trashed++;
          }
          delete nextFiles[item.fid];
          await removeBase(item.fid);
        } else {
          if (item.action === 'restore' && await contentHash(item.baseKeys!, bytes!) === base!.syncedHash && !item.path.includes(' (conflict, ')) {
            // This is the intentional local-delete safeguard for unchanged content.
            nextFiles[item.fid] = { path: deferredPaths.get(item.fid) ?? item.record.p, rev: item.doc._rev ?? '', g: item.record.g, kid: String(item.doc.kid), syncedHash: item.record.h };
            ctx.preservedLocalDeletes.add(item.fid);
            // The entry now names the record path; a delete queued under the old name would find no entry.
            result.pendingDeletes.push(nextFiles[item.fid]!.path);
            await removeBase(item.fid);
            continue;
          }
          const fastForwardLoser = item.action === 'write' && deferredPaths.has(item.fid);
          const resolvedConflictPaths = new Set([...resolvedLosers].flatMap(([fid, copyPath]) => {
            const resolved = candidates.find(candidate => candidate.fid === fid);
            return resolved ? [caseKey(copyPath), caseKey(resolved.renameFrom ?? resolved.path)] : [];
          }));
          if (fastForwardLoser && (collisionMovedPaths.has(item.path) || resolvedConflictPaths.has(caseKey(item.path)))) {
            hold(item.fid, item.path, 'collision-merge-deferred');
            continue;
          }
          const writeRecord = fastForwardLoser ? { ...item.record, p: item.path } : item.record;
          const applied = await applyRecord(deps.io, writeRecord, bytes!, {
            onWrite: () => deps.trust.assertMayChange(),
            ...(() => {
              const expectedBase = fastForwardLoser ? { path: item.path, keys: item.baseKeys!, hash: base!.syncedHash }
                : item.action === 'restore' || collisionMovedPaths.has(item.path) ? undefined : targetOwner
                ? { path: item.path, keys: targetOwner.baseKeys!, hash: state.files[targetOwner.fid]!.syncedHash }
                : base ? { path: caseRename ? item.path : item.renameFrom ?? item.path, keys: item.baseKeys!, hash: base.syncedHash } : undefined;
              return expectedBase ? { expectedBase } : {};
            })(),
          });
          if (applied === 'localChanged') { hold(item.fid, item.path, 'local-changed-during-apply'); continue; }
          if (targetOwner) verifiedSources.add(targetOwner.fid);
          if (applied === 'written') { result.written++; relist(undefined, writeRecord.p); }
          if (item.action === 'restore' && applied === 'written') result.restored!.push(item.path);
          if (applied === 'written' || applied === 'unchanged') terminalOutcomes.add(item.fid);
          if (item.record.k === 'text' && /\.(md|txt|json|canvas|base)$/i.test(item.path)) {
            try { await storeBase(item.fid, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
            catch { /* Do not store non-UTF-8 text as a merge base. */ }
          }
          nextFiles[item.fid] = {
            path: deferredPaths.get(item.fid) ?? item.record.p,
            rev: item.doc._rev ?? '',
            g: item.record.g,
            kid: String(item.doc.kid),
            syncedHash: item.record.h,
          };
          const oldPathReused = item.renameFrom && safeCandidates.some(other => other.fid !== item.fid && other.path === item.renameFrom);
          if (item.renameFrom && !caseRename && !oldPathReused && await deps.io.exists(item.renameFrom)) {
            const changed = () => edited(item.renameFrom!, item.baseKeys!, (base ?? state.files[item.fid]!).syncedHash);
            if (await changed()) hold(item.fid, item.renameFrom, 'rename-source-edited');
            else {
              deps.trust.assertMayChange();
              try {
                // Again right before the trash: typing may have arrived during the compare.
                if (await changed()) hold(item.fid, item.renameFrom, 'rename-source-edited');
                else {
                  await deps.io.trash(item.renameFrom);
                  relist(item.renameFrom);
                  result.trashed++;
                }
              } catch {
                nextFiles[item.fid] = { ...nextFiles[item.fid]!, orphan: guardPath(item.renameFrom) };
                hold(item.fid, item.renameFrom, 'rename-orphan');
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof PathError) { result.damaged.push(item.fid); result.retry.push(item.fid); result.heldReasons![item.fid] = 'invalid-path'; }
        else if (error instanceof MissingChunkError) { result.retry.push(item.fid); result.heldReasons![item.fid] = 'missing-chunk'; }
        else if (error instanceof ContentMismatchError) result.damaged.push(item.fid);
        else if (error instanceof FormatError) result.damaged.push(item.fid);
        else if (error instanceof CouchError && isTransient(error) && ++transientRun < TRANSIENT_STOP) {
          // One file that cannot be fetched now (a slow link, a 5xx) is held; the records after it still land.
          result.retry.push(item.fid); result.heldReasons![item.fid] = 'fetch-transient';
        }
        else if (error instanceof CouchError && isTransient(error)) {
          try { await deps.stateStore.save({ ...state, files: nextFiles }); }
          catch (error) { deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error)); return { ...result, status: 'alarm' }; }
          return { ...result, status: 'transient' };
        }
        // A file-system error on one path (a name the disk refuses, a file removed mid-pull, no permission) holds that record only.
        else if (!(error instanceof CouchError) && (() => { try { deps.trust.assertMayChange(); return true; } catch { return false; } })()) { result.retry.push(item.fid); result.heldReasons![item.fid] = 'local-io-failed'; }
        else {
          deps.trust.reportAlarm(error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden') ? accessReason(error) : unexpectedReason(error), describeFailure(error));
          try { await deps.stateStore.save({ ...state, files: nextFiles }); }
          catch (error) { deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error)); }
          return { ...result, status: 'alarm' };
        }
      }
    }

  // The sequence advances past every accepted live record, so each needs a
  // durable terminal outcome or a place in the held list.
  const diag = (window as Window & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1';
  for (const accepted of ctx.acceptedLive) {
    const accounted = result.retry.includes(accepted.fid) || result.damaged.includes(accepted.fid) ||
      ctx.skippedLargeFids.has(accepted.fid) || ctx.preservedLocalDeletes.has(accepted.fid) ||
      (terminalOutcomes.has(accepted.fid) && nextFiles[accepted.fid]?.rev === accepted.rev);
    if (accounted) continue;
    result.retry.push(accepted.fid);
    result.heldReasons![accepted.fid] = 'dropped-unaccounted';
    accepted.trail?.push('accounting:dropped-unaccounted');
    if (diag) console.error(`[PULL-DROP fid=${accepted.fid} rev=${accepted.rev}] trail=${JSON.stringify(accepted.trail ?? [])}`);
  }

    // Records not applied yet are kept by id, so one that never applies does not make every later pull read the feed again from before it.
    const held = [...new Set(result.retry)];
    const restoring = held.filter(fid => state.restoring?.includes(fid));
    try { await deps.saveRecords?.(); await deps.stateStore.save({ seq, files: nextFiles, ...(held.length ? { held } : {}), ...(restoring.length ? { restoring } : {}) }); }
    catch (error) { deps.trust.reportAlarm(unexpectedReason(error), describeFailure(error)); return { ...result, status: 'alarm' }; }
    return held.length ? { ...result, status: 'retry' } : result;
}
