import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushChange } from '../src/push.js';
import { allFileRecords, queue, recordPullChanges, settle, settledOutcome, useRealQueue, watcherEvent, world, type Device } from '../test-support/devices.js';
import type { FakeCouch } from '../test-support/fake-couch.js';
import { SimSlatio } from '../test-support/sim-slatio.js';
import { openChunk } from '../../packages/sync-format/src/chunks.js';
import { deriveKeySet } from '../../packages/sync-format/src/keys.js';
import { fromB32 } from '../../packages/sync-format/src/encoding.js';
import { openFileRecord } from '../../packages/sync-format/src/records.js';
import { mulberry32, type Rng } from '../test-support/seeded.js';
import { checkInvariants, invariantsEnabled, type InvariantFailure } from '../test-support/invariants.js';

const paths = ['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/d.md', 'notes/e.md', 'notes/f.md', 'notes/data.json'] as const;

function pick<T>(rng: Rng, items: readonly T[]): T { return items[Math.floor(rng() * items.length)]!; }

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function setFault(fake: FakeCouch, rng: Rng): void {
  fake.setLatency(Math.floor(rng() * 4));
  if (rng() >= 0.15) return;
  const fault = rng();
  const deviceRequest = (request: Parameters<FakeCouch['request']>[0]) => request.headers?.Authorization === `Basic ${btoa('device:simulated-password')}`;
  if (fault < 0.34) fake.failNext(1, 'network', deviceRequest);
  else if (fault < 0.67) fake.failNext(1, '500', deviceRequest);
  else fake.dropResponseNext(1, request => request.method === 'PUT' && /\/f%3A/i.test(new URL(request.url).pathname));
}

async function requestPull(device: Device, fake: FakeCouch, slatio: SimSlatio, rng: Rng, faults: boolean, seed: number, round: number, failures: InvariantFailure[]): Promise<void> {
  if (faults) setFault(fake, rng);
  const result = await device.runtime.pull();
  fake.setLatency(0);
  device.pullResults.push(result);
  const diagEnabled = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1';
  if (diagEnabled) {
    const current = await allFileRecords(fake, slatio);
    device.decisionLog.push(...current.map(record => `${device.name} pull status=${result.status} fid=${record.fid.slice(0, 6)} p=${record.p} dv=${record.dv} g=${record.g} retry=${result.retry.includes(record.fid)}`));
  }
  if (diagEnabled && result.status !== 'ok') {
    console.log(`[DIAG-PULL seed=${seed} op=${round} device=${device.name}] ${JSON.stringify({ status: result.status, written: result.written, conflicts: result.conflicts, merged: result.merged, collisionsResolved: result.collisionsResolved, retry: result.retry.map(fid => ({ fid, reason: result.heldReasons?.[fid] })) })}`);
  }
  if (diagEnabled && round === 121) {
    console.log(`[DIAG-FINAL seed=${seed} ${device.name}] ${JSON.stringify({ status: result.status, written: result.written, localChanged: result.localChanged, conflicts: result.conflicts, retry: result.retry.map(fid => ({ fid: fid.slice(0, 6), reason: result.heldReasons?.[fid] ?? 'unknown' })) })}`);
  }
  if (invariantsEnabled()) {
    const messages = await checkInvariants(device, fake, slatio);
    for (const message of messages) {
      const split = message.indexOf(':');
      failures.push({ seed, round, device: device.name, pullStatus: result.status, invariant: message.slice(0, split), detail: message.slice(split + 1).trim() });
    }
  }
  if (result.status === 'alarm') {
    const firstAlarm = !device.alarmEver;
    device.alarmEver = true;
    device.alarmEvents.push(`pull:${JSON.stringify(device.runtime.trustStatus())}`);
    void firstAlarm;
  }
  await recordPullChanges(device);
  // As the plugin's afterPull: a pull that did not fail retries the queue at once.
  if (device.cq && result.status !== 'transient') { faultsOn = faults; device.cq.queue.retryNow(); await device.cq.queue.flush(); faultsOn = false; }
}
let faultsOn = false;
const TIMEOUT_3X1000 = 600_000;

async function requestPush(device: Device, change: PushChange, fake: FakeCouch, rng: Rng, faults: boolean) {
  if (faults) setFault(fake, rng);
  const result = await device.runtime.push(change);
  fake.setLatency(0);
  device.pushResults.push(result);
  if ((globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
    const path = change.kind === 'rename' ? change.to : change.path;
    device.decisionLog.push(`${device.name} push status=${result.status} fid=${result.fid?.slice(0, 6) ?? '-'} path=${path}`);
  }
  if (invariantsEnabled() && result.status === 'conflict') {
    if (result.fid) device.conflictFids.add(result.fid);
    else {
      const stateText = await device.files.read('sync-state.json');
      const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string }> } : {};
      const path = change.kind === 'rename' ? change.to : change.path;
      for (const [fid, entry] of Object.entries(state.files ?? {})) if (entry.path === path) device.conflictFids.add(fid);
    }
  }
  if (result.status === 'alarm') {
    const firstAlarm = !device.alarmEver;
    device.alarmEver = true;
    device.alarmEvents.push(`push:${JSON.stringify(device.runtime.trustStatus())}`);
    void firstAlarm;
  }
  return result;
}

async function scheduledSync(device: Device, fake: FakeCouch, slatio: SimSlatio, rng: Rng, mode: 'pull' | 'push' | 'both', seed: number, round: number, failures: InvariantFailure[]): Promise<void> {
  if (mode !== 'push') await requestPull(device, fake, slatio, rng, true, seed, round, failures);
  if (mode !== 'pull' && device.cq) { faultsOn = true; await device.cq.run(); faultsOn = false; return; }
  if (mode !== 'pull') {
    const changes = [...device.dirty.entries()];
    for (const [key, change] of changes) {
      const event = await watcherEvent(device, change);
      const result = await requestPush(device, event, fake, rng, true);
      if (result.status === 'pushed' || await settledOutcome(event, result)) device.dirty.delete(key);
      await slatio.checkpoint();
    }
  }
}

function currentSeedSet(phase: 1 | 2): number[] {
  const seedEnv = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.SEED;
  if (seedEnv !== undefined) {
    const seed = Number(seedEnv);
    if (!Number.isInteger(seed) || seed < 1 || seed > 25) throw new Error(`SEED must be 1..25 for phase ${phase}`);
    if (phase === 2 && seed > 15) return [];
    return [seed];
  }
  return Array.from({ length: phase === 1 ? 25 : 15 }, (_, index) => index + 1);
}

async function chaos(seed: number, phase: 1 | 2, deviceCount: 2 | 3 = 2, opCount = 120): Promise<void> {
  const rng = mulberry32(seed * 101 + phase * 7_919);
  const { fake, slatio, a, b, c } = await world(`chaos-${phase}-${seed}`, { seed: seed * 101 + phase * 7_919, instant: true, devices: deviceCount });
  const devices = deviceCount === 3 ? [a, b, c] : [a, b];
  const actors = [...devices.map(device => device.name), 'agent'];
  for (const device of devices) {
    const cq = useRealQueue(device);
    cq.hooks.before = () => { if (faultsOn) setFault(fake, rng); };
    cq.hooks.after = async (change, result) => {
      fake.setLatency(0);
      if (invariantsEnabled() && result.status === 'conflict') {
        if (result.fid) device.conflictFids.add(result.fid);
        else {
          const stateText = await device.files.read('sync-state.json');
          const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string }> } : {};
          const path = change.kind === 'rename' ? change.to : change.path;
          for (const [fid, entry] of Object.entries(state.files ?? {})) if (entry.path === path) device.conflictFids.add(fid);
        }
      }
      if (result.status === 'alarm') { device.alarmEver = true; device.alarmEvents.push(`push:${JSON.stringify(device.runtime.trustStatus())}`); }
      if ((globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') device.decisionLog.push(`${device.name} push status=${result.status} reason=${result.reason ?? '-'} fid=${result.fid?.slice(0, 6) ?? '-'} path=${change.kind === 'rename' ? `${change.from}->${change.to}` : change.path}`);
      await slatio.checkpoint();
    };
  }
  const ledger: Array<{ token: string; path: string }> = [];
  const invalidated = new Set<string>();
  const usedForCreate = new Set<string>();
  const opLog: string[] = [];
  let targetToken = '';
  let targetPath = '';
  let lastTracedRev = '';
  const traceKeys = await deriveKeySet(slatio.vaultKey, fromB32(slatio.vid), 'v1');
  const offline = new Map<Device, number>(devices.map(device => [device, 0]));
  let counter = 0;
  const invariantFailures: InvariantFailure[] = [];

  const tokenLine = (actor: string) => `tok-${++counter}-${actor}`;
  const remember = (token: string, path: string) => ledger.push({ token, path });
  const existingFor = (device: Device) => device.io.list().filter(path => paths.includes(path as typeof paths[number]));
  const createPath = () => paths.find(path => !usedForCreate.has(path));

  for (let op = 0; op < opCount; op++) {
    const requestStart = fake.calls.length;
    const resultStarts = new Map(devices.map(device => [device, { pulls: device.pullResults.length, pushes: device.pushResults.length }]));
    const actor = pick(rng, actors);
    const device = devices.find(candidate => candidate.name === actor);
    const availableLocal = device ? existingFor(device) : [];
    let mode = pick(rng, phase === 1
      ? ['create', 'appendLine', 'insertLine', 'agentWrite'] as const
      : ['create', 'appendLine', 'insertLine', 'agentWrite', 'delete', 'rename'] as const);

    if (actor === 'agent' && mode !== 'agentWrite') mode = 'agentWrite';
    let opPath = '';
    let opTarget = '';
    let opToken = '';
    let agentSource = '';
    if (mode === 'agentWrite') {
      const records = await allFileRecords(fake, slatio);
      const candidates = records.filter(record => !record.d && paths.includes(record.p as typeof paths[number]));
      if (candidates.length) {
        const path = pick(rng, candidates).p;
        opPath = path;
        const source = await slatio.currentText(path) ?? '';
        agentSource = source;
        const token = tokenLine('agent');
        opToken = token;
        const text = `${source}${source && !source.endsWith('\n') ? '\n' : ''}${token}\n`;
        try {
          await slatio.agentWrite(path, text);
          remember(token, path);
          if (token === 'tok-4-agent') { targetToken = token; targetPath = path; }
          await slatio.checkpoint();
        } catch {
          // Only successful authority writes enter the ledger.
        }
      }
    } else if (device) {
      const freshPath = createPath();
      if (mode === 'create' && freshPath) {
        const path = freshPath;
        const token = tokenLine(actor);
        opPath = path; opToken = token;
        device.io.setText(path, `${token}\n`);
        queue(device, { kind: 'upsert', path });
        remember(token, path);
        usedForCreate.add(path);
      } else if (mode === 'delete' || mode === 'rename') {
        const candidates = availableLocal;
        const source = candidates.length ? pick(rng, candidates) : undefined;
        if (source && mode === 'delete') {
          opPath = source;
          invalidated.add(source);
          device.io.remove(source);
          queue(device, { kind: 'delete', path: source });
        } else if (source && mode === 'rename') {
          const target = paths.find(path => path !== source && !devices.some(candidate => candidate.io.list().includes(path)));
          if (target) {
            opPath = source;
            opTarget = target;
            invalidated.add(source);
            invalidated.add(target);
            await device.io.rename(source, target);
            queue(device, { kind: 'rename', from: source, to: target });
            usedForCreate.add(target);
          }
        }
      } else {
        const candidates = availableLocal;
        if (candidates.length) {
          const path = pick(rng, candidates);
          const token = tokenLine(actor);
          opPath = path; opToken = token;
          const lines = (device.io.text(path) ?? '').split('\n');
          if (mode === 'insertLine') lines.splice(Math.floor(rng() * (lines.length + 1)), 0, token);
          else lines.splice(lines.length - 1, 0, token);
          device.io.setText(path, `${lines.join('\n').replace(/\n+$/, '')}\n`);
          queue(device, { kind: 'upsert', path });
          remember(token, path);
        } else if (freshPath) {
          const token = tokenLine(actor);
          opPath = freshPath; opToken = token;
          device.io.setText(freshPath, `${token}\n`);
          queue(device, { kind: 'upsert', path: freshPath });
          remember(token, freshPath);
          usedForCreate.add(freshPath);
        }
      }
    }

    if (device && rng() < 0.06 && offline.get(device) === 0) offline.set(device, 2 + Math.floor(rng() * 7));
    const syncDevice = device ?? pick(rng, devices);
    if ((offline.get(syncDevice) ?? 0) > 0) offline.set(syncDevice, offline.get(syncDevice)! - 1);
    else if (rng() < 0.58) await scheduledSync(syncDevice, fake, slatio, rng, pick(rng, ['pull', 'push', 'both'] as const), seed, op + 1, invariantFailures);
    if (rng() < 0.035) await slatio.checkpoint();
    const decisions = devices.map(device => ({
      device: device.name,
      pulls: device.pullResults.slice(resultStarts.get(device)!.pulls).map(result => ({ status: result.status, retry: result.retry.map(fid => fid.slice(0, 6)), written: result.written, conflicts: result.conflicts, pendingDeletes: result.pendingDeletes })),
      pushes: device.pushResults.slice(resultStarts.get(device)!.pushes).map(result => ({ status: result.status, fid: result.fid?.slice(0, 6) })),
    }));
    const liveRecordsNow: Array<{ fid: string; p: string; g: number; d: boolean; rev?: string }> = [];
    if ((globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
      for (const doc of Object.values(fake.snapshot()).filter(candidate => candidate._id.startsWith('f:'))) {
        const opened = await openFileRecord(doc, kid => traceKeys);
        liveRecordsNow.push({ fid: opened.fid.slice(0, 6), p: opened.record.p, g: opened.record.g, d: opened.record.d, rev: doc._rev });
      }
    }
    opLog.push(`${op} actor=${actor} kind=${mode} path=${opPath || '-'} to=${opTarget || '-'} token=${opToken || '-'} decisions=${JSON.stringify(decisions)} records=${JSON.stringify(liveRecordsNow)} agentSource=${JSON.stringify(agentSource)} requests=${JSON.stringify(fake.calls.slice(requestStart))}`);
    if (targetPath) {
      const pathDocs = Object.values(fake.snapshot()).filter(candidate => candidate._id.startsWith('f:'));
      for (const candidate of pathDocs) {
        const opened = await openFileRecord(candidate, () => traceKeys);
        if (opened.record.p !== targetPath || candidate._rev === lastTracedRev) continue;
        const bytes = new Uint8Array((await Promise.all(opened.record.ch.map(async id => openChunk(fake.snapshot()[`c:${id}`]!, () => traceKeys)))).reduce((all, chunk) => [...all, ...chunk], [] as number[]));
        const text = new TextDecoder().decode(bytes);
        lastTracedRev = candidate._rev;
      }
      if (op <= 8) {
        const deviceState = devices.map(device => ({
          name: device.name,
          local: device.io.text(targetPath),
          pulls: device.pullResults.slice(resultStarts.get(device)!.pulls),
          pushes: device.pushResults.slice(resultStarts.get(device)!.pushes),
        }));
        const recordRequest = fake.calls.slice(requestStart).filter(call => call.path.includes('f%3A'));
      }
    }
  }

  if (phase === 2 && (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
    const fids = new Set(opLog.flatMap(line => [...line.matchAll(/\{"fid":"([^"]+)","p":"notes\/b\.md"/g)].map(match => match[1]!)));
    const timeline = opLog.filter(line => line.includes('path=notes/b.md ') || [...fids].some(fid => line.includes(`"fid":"${fid}"`)));
    console.log(`[DIAG-SEED12-TIMELINE seed=${seed} path=notes/b.md]\n${timeline.map(line => line.split(' requests=')[0]).join('\n')}`);
  }

  fake.setLatency(0);
  // Ledger invariant, checked even when settle stalls: every recorded edit whose path was not deleted or renamed away
  // must still be in some file on at least one device (a conflict copy counts).
  const ledgerLoss = async () => {
    const texts = await Promise.all(devices.flatMap(device => device.io.list().map(file => device.io.read(file).then(bytes => new TextDecoder().decode(bytes)))));
    const all = texts.join('\n');
    return ledger.filter(({ token, path }) => !invalidated.has(path) && !all.includes(token));
  };
  // A failure with a lost token is DATA LOSS whatever the assertion said; otherwise the original error is kept.
  const failUnlessLedgerHolds = async (error: unknown): Promise<never> => {
    const lost = await ledgerLoss();
    const message = error instanceof Error ? error.message : String(error);
    if (lost.length) throw new Error(`DATA LOSS in seed ${seed}: ${lost.slice(0, 5).map(({ token, path }) => `${token} from ${path}`).join('; ')} (${message})`, { cause: error });
    throw error;
  };
  try { await settle(devices, slatio, new Map(), 40, { seed, failures: invariantFailures }); }
  catch (error) {
    const diag = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1';
    if (diag) {
      const stuckPaths = new Set(devices.flatMap(device => [...device.dirty.values()].map(change => change.kind === 'rename' ? change.to : change.path)));
      for (const path of stuckPaths) {
        const relevant = opLog.filter(line => line.includes(` path=${path} `) || line.includes(` to=${path} `)).map(line => line.split(' requests=')[0] ?? line);
        console.log(`[DIAG-TIMELINE seed=${seed} path=${path}] ${relevant.map(line => line.match(/^\d+ actor=\S+ kind=\S+ path=\S+ to=\S+/)?.[0] ?? line).join('\n')}`);
        for (const device of devices) {
          const stateText = await device.files.read('sync-state.json');
          const state = stateText ? JSON.parse(stateText) as { files?: Record<string, { path: string }> } : {};
          for (const [fid, entry] of Object.entries(state.files ?? {}).filter(([, entry]) => entry.path === path)) {
            const decisions = devices.flatMap(candidate => candidate.decisionLog).filter(line => line.includes(`fid=${fid.slice(0, 6)} `) || line.includes(`path=${path}`));
            console.log(`[DIAG-LAST5 seed=${seed} path=${path} fid=${fid.slice(0, 6)}] ${decisions.slice(-5).join(' | ')}`);
          }
        }
      }
    }
    await failUnlessLedgerHolds(error);
  }
  try {
    await settle(devices, slatio, new Map(), 40, { seed, failures: invariantFailures });
    if (invariantFailures.length) {
      const first = invariantFailures[0]!;
      throw new Error(`invariant violation ${JSON.stringify(first)}; total=${invariantFailures.length}`);
    }
    const label = `seed=${seed} phase=${phase}`;
    const leftPaths = a.io.list().sort();
    const rightPaths = b.io.list().sort();
    const otherPaths = devices.slice(1).map(device => device.io.list().sort());
    if (phase === 2 && (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
      console.log(`[DIAG-PATH-DIFF seed=${seed}] A=${JSON.stringify(leftPaths)} B=${JSON.stringify(rightPaths)}`);
    }
    if (phase === 2 && (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1' && leftPaths.join('\n') !== rightPaths.join('\n')) {
      const bRecords = await allFileRecords(fake, slatio);
      const fids = new Set(bRecords.filter(record => record.p === 'notes/b.md').map(record => record.fid.slice(0, 6)));
      const relevant = opLog.filter(line => line.includes('path=notes/b.md ') || [...fids].some(fid => line.includes(`"fid":"${fid}"`)));
      console.log(`[DIAG-SEED12-TIMELINE seed=${seed} path=notes/b.md]\\n${relevant.join('\n')}`);
    }
    if ((globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1' && phase === 2) {
      const describe = async (device: Device) => Promise.all(device.io.list().sort().map(async path => ({ path, text: new TextDecoder().decode(await device.io.read(path)) })));
      const stateFor = async (device: Device) => {
        const text = await device.files.read('sync-state.json');
        const state = text ? JSON.parse(text) as { files?: Record<string, { path: string; rev: string; g: number }> } : {};
        const records = await allFileRecords(fake, slatio);
        const byFid = new Map(records.map(record => [record.fid, record]));
        return { name: device.name, dirty: [...device.dirty.values()], finalPull: device.pullResults.at(-1), files: Object.entries(state.files ?? {}).map(([fid, entry]) => ({ fid: fid.slice(0, 6), ...entry, remote: byFid.get(fid) ? { p: byFid.get(fid)!.p, g: byFid.get(fid)!.g } : null })) };
      };
      console.log(`[DIAG-FINAL-VAULTS seed=${seed}] ${JSON.stringify({ A: await describe(a), B: await describe(b) })}`);
      const finalStates = await Promise.all(devices.map(stateFor));
      console.log(`[DIAG-FINAL-STATE seed=${seed}] ${JSON.stringify(finalStates)}`);
      if (leftPaths.join('\n') !== rightPaths.join('\n')) {
        const recordsByFid = new Map((await allFileRecords(fake, slatio)).map(record => [record.fid, { p: record.p, g: record.g }]));
        for (const device of devices) {
          const text = await device.files.read('sync-state.json');
          const state = text ? JSON.parse(text) as { files?: Record<string, { path: string; g: number; rev: string }> } : {};
          console.log(`[DIAG-HOLDERS seed=${seed} device=${device.name}] ${JSON.stringify({ local: device.io.list().filter(path => path === 'notes/b.md'), state: Object.entries(state.files ?? {}).filter(([, file]) => file.path === 'notes/b.md'), records: Object.entries(state.files ?? {}).filter(([fid]) => recordsByFid.has(fid)).map(([fid, file]) => ({ fid: fid.slice(0, 6), path: file.path, g: file.g, remote: recordsByFid.get(fid) })) })}`);
          console.log(`[DIAG-B-DECISIONS seed=${seed} device=${device.name}] ${device.decisionLog.filter(line => line.includes('path=notes/b.md') || line.includes('fid=nkdgrj') || line.includes('fid=fkwxu2')).join(' | ')}`);
        }
      }
      const finalPathDiff = [...new Set([...leftPaths, ...rightPaths])].filter(path => leftPaths.includes(path) !== rightPaths.includes(path));
      for (const path of finalPathDiff) {
        const source = path.replace(/ \(conflict,.*$/, '') + (path.match(/\.[^./]+$/)?.[0] ?? '');
        const events = opLog.filter(line => line.includes(` path=${source} `) || line.includes(` to=${source} `));
        console.log(`[DIAG-TIMELINE-FINAL seed=${seed} path=${path}] ${events.map(line => line.match(/^\d+ actor=\S+ kind=\S+ path=\S+ to=\S+/)?.[0] ?? line).join(' | ')}`);
      }
      for (const device of devices) {
        const finalPull = device.pullResults.at(-1)!;
        for (const fid of finalPull.retry) {
          const decisions = devices.flatMap(candidate => candidate.decisionLog).filter(line => line.includes(`fid=${fid.slice(0, 6)} `));
          console.log(`[DIAG-LAST5 seed=${seed} held=${fid.slice(0, 6)} reason=${finalPull.heldReasons?.[fid] ?? 'unknown'}] ${decisions.slice(-5).join(' | ')}`);
        }
      }
    }
    for (const [index, paths] of otherPaths.entries()) expect(leftPaths, `${label}: file path sets diverged (${devices[index + 1]!.name})`).toEqual(paths);
    for (const path of leftPaths) for (const other of devices.slice(1)) {
      const leftBytes = await a.io.read(path);
      const rightBytes = await other.io.read(path);
      if (!sameBytes(leftBytes, rightBytes) && (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
        const source = path.replace(/ \(conflict, .*\)(\.[^./]+)?$/, '$1');
        console.log(`[DIAG-MISMATCH seed=${seed} path=${path}] A=${JSON.stringify(new TextDecoder().decode(leftBytes))} B=${JSON.stringify(new TextDecoder().decode(rightBytes))}`);
        console.log(`[DIAG-OPS seed=${seed} source=${source}] ${opLog.filter(line => line.includes(` path=${source} `)).join('\n')}`);
      }
      expect(sameBytes(leftBytes, rightBytes), `${label}: byte mismatch at ${path} (A vs ${other.name})`).toBe(true);
    }
    expect(devices.some(device => device.runtime.trustStatus().alarmed || device.alarmEver),
      `${label}: integrity alarm occurred (${devices.map(device => `${device.name}=${device.alarmEvents[0] ?? JSON.stringify(device.runtime.trustStatus())}`).join(', ')})`).toBe(false);
    for (const device of devices) {
      const finalPull = device.pullResults.at(-1)!;
      expect(finalPull.status, `${label}: ${device.name} final pull status`).toBe('ok');
      expect(finalPull.retry, `${label}: ${device.name} retry items`).toEqual([]);
      expect(finalPull.localChanged, `${label}: ${device.name} localChanged items`).toEqual([]);
      expect(finalPull.collisions, `${label}: ${device.name} collisions`).toEqual([]);
      expect(finalPull.damaged, `${label}: ${device.name} damaged items`).toEqual([]);
      expect(device.dirty.size + (device.cq?.queue.pendingCount() ?? 0), `${label}: ${device.name} dirty items`).toBe(0);
    }

    const records = await allFileRecords(fake, slatio);
    const recordsByPath = new Map<string, number>();
    for (const record of records) recordsByPath.set(record.p, (recordsByPath.get(record.p) ?? 0) + 1);
    const duplicates = [...recordsByPath].filter(([, count]) => count !== 1).map(([path, count]) => `${path} (${count})`);
    expect(duplicates, `${label}: expected one live record per path; duplicates: ${duplicates.join(', ')}`).toEqual([]);
    if (phase === 1) {
      if ((globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIAG === '1') {
        const vaultPaths = new Set(leftPaths);
        const recordPaths = new Set(records.map(record => record.p));
        const missing = [...vaultPaths].filter(path => !recordPaths.has(path)).sort();
        const extra = [...recordPaths].filter(path => !vaultPaths.has(path)).sort();
        const stateFor = async (device: Device) => {
          const text = await device.files.read('sync-state.json');
          return text ? JSON.parse(text) as { files?: Record<string, { path: string }> } : {};
        };
        const states = await Promise.all(devices.map(async device => [device.name, await stateFor(device)] as const));
        const stateByDevice = new Map(states);
        const describePath = (path: string) => ({
          path,
          conflictCopy: / \(conflict, /.test(path),
          files: devices.map(device => ({ device: device.name, holds: device.io.list().includes(path) })),
          records: records.filter(record => record.p === path).map(record => ({ fid: record.fid.slice(0, 6), p: record.p, dv: record.dv })),
          stateEntries: devices.flatMap(device => Object.entries(stateByDevice.get(device.name)?.files ?? {}).filter(([, entry]) => entry.path === path).map(([fid]) => {
            const record = records.find(candidate => candidate.fid === fid);
            return { device: device.name, fid: fid.slice(0, 6), record: record ? { p: record.p, dv: record.dv } : null };
          })),
          localSameFidPaths: records.filter(record => record.p === path).map(record => {
            const fid = record.fid;
            return { fid: fid.slice(0, 6), devices: devices.map(device => ({ device: device.name, path: stateByDevice.get(device.name)?.files?.[fid]?.path ?? null })) };
          }),
        });
        console.log(`[DIAG-DIFF seed=${seed}] ${JSON.stringify({ recordsNotInVaults: extra.map(describePath), vaultsNotInRecords: missing.map(describePath) })}`);
        const involved = new Set([...extra, ...missing]);
        const sources = new Set([...involved].map(path => path.replace(/ \(conflict,.*$/, '') + (path.match(/\.[^./]+$/)?.[0] ?? '')));
        const timeline = opLog.filter(line => [...sources].some(path => line.includes(` path=${path} `) || line.includes(` path=${path} token=`)));
        console.log(`[DIAG-TIMELINE seed=${seed}] ${timeline.map(line => line.split(' agentSource=')[0]).join('\n')}`);
        const involvedFids = new Set(missing.flatMap(path => devices.flatMap(device => Object.entries(stateByDevice.get(device.name)?.files ?? {}).filter(([, entry]) => entry.path === path).map(([fid]) => fid.slice(0, 6)))));
        for (const fid of involvedFids) {
          const decisions = devices.flatMap(device => device.decisionLog).filter(line => line.includes(`fid=${fid} `));
          console.log(`[DIAG-LAST5 seed=${seed} fid=${fid}] ${decisions.slice(-5).join('\n')}`);
        }
      }
      expect([...recordsByPath.keys()].sort(), `${label}: live record paths differ from vault files`).toEqual(leftPaths);
      const text = (await Promise.all(a.io.list().map(path => a.io.read(path).then(bytes => new TextDecoder().decode(bytes))))).join('\n');
      for (const { token } of ledger) expect(text.includes(token), `${label}: missing token ${token}`).toBe(true);
    } else {
      for (const { token, path } of ledger) {
        if (invalidated.has(path)) continue;
        const text = (await Promise.all(a.io.list().map(file => a.io.read(file).then(bytes => new TextDecoder().decode(bytes))))).join('\n');
        expect(text.includes(token), `${label}: missing surviving token ${token} from ${path}`).toBe(true);
      }
    }
  } catch (error) {
    await failUnlessLedgerHolds(error);
  }
}

describe('seeded two-device chaos acceptance', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-15T09:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());
  // Removed nondeterminism classes: random vault/key/fid entropy, wall-clock naming, and concurrent seeds.
  // A known-failing seed may only stall: settle does not converge, and the ledger still holds (no token lost).
  // A stall with a lost token fails as DATA LOSS in every mode. A known-failing seed that converges fails too, so it gets removed from the set.
  // The oracle counts only pushed, unchanged, skipped-large, and a delete skipped as still-exists as settled.
  const KNOWN_FAILING_PHASE1 = new Set<number>([]);
  const KNOWN_FAILING_PHASE2 = new Set<number>([]);
  const allStrict = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.ALL_STRICT === '1';

  const runSeed = async (seed: number, phase: 1 | 2, known: boolean) => {
    try { await chaos(seed, phase); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (known && /did not settle within|file path sets diverged|byte mismatch|dirty items|retry items|expected one live record/.test(message) && !/DATA LOSS/.test(message)) return;
      throw new Error(`seed=${seed} phase=${phase}: ${message}`, { cause: error });
    }
    if (known) throw new Error(`seed=${seed} phase=${phase}: converges now; remove it from KNOWN_FAILING_PHASE${phase}`);
  };
  for (const seed of currentSeedSet(1)) {
    const known = !allStrict && KNOWN_FAILING_PHASE1.has(seed);
    it(`seed ${seed}: phase 1`, () => runSeed(seed, 1, known), 60_000);
  }
  for (const seed of currentSeedSet(2)) {
    const known = !allStrict && KNOWN_FAILING_PHASE2.has(seed);
    it(`seed ${seed}: phase 2`, () => runSeed(seed, 2, known), 60_000);
  }
});

describe('seeded three-device 1,000-edit chaos acceptance', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-15T09:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());
  // Same oracle as the two-device suite on a fresh fake database per seed; no known-failing seeds are allowed here.
  const seedEnv = (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env?.SEED;
  const seeds = seedEnv !== undefined ? currentSeedSet(1) : [1, 2, 3, 4, 5];
  // Reduced repro of the seed 5 phase 2 stall: device C holds a stale base entry for a fid whose remote rename target is
  // occupied by another tracked fid, so its pull holds 'collision-merge-deferred' forever and its modify is 'path-held'.
  it('seed 5: phase 2, 3 devices x 946 ops (reduced repro: the shorter run that hit the collision-hold deadlock)', () => chaos(5, 2, 3, 946), TIMEOUT_3X1000);
  for (const seed of seeds) {
    for (const phase of [1, 2] as const) {
      it(`seed ${seed}: phase ${phase}, 3 devices x 1000 ops`, async () => {
        try { await chaos(seed, phase, 3, 1_000); }
        catch (error) { throw new Error(`seed=${seed} phase=${phase} (3 devices, 1000 ops): ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      }, TIMEOUT_3X1000);
    }
  }
});
