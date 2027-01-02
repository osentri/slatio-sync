import { CouchError, isTransient, withRetry, type CouchClient } from './couch.js';
import { type LocalRecord, type VerifiedParts, checkCoverage, verifyParts } from '../../packages/sync-format/src/checkpoint.js';
import { FormatError } from '../../packages/sync-format/src/errors.js';
import { type Logger, sanitize } from './log.js';
import type { AdoptResult } from './adopt.js';
import type { Doc } from '../../packages/sync-format/src/envelope.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import {
  type CheckpointBody,
  type HeaderBody,
  type LegacyCheckpointBody,
  type SeenSigned,
  verifyCheckpoint,
  verifyHeader,
} from '../../packages/sync-format/src/signed.js';

export type AlarmReason =
  | 'unchecked' | 'header-signature' | 'header-rollback' | 'header-fork'
  | 'checkpoint-signature' | 'checkpoint-rollback' | 'checkpoint-fork'
  | 'unsupported' | 'part-invalid' | 'part-missing' | 'count' | 'coverage' | 'missing-root'
  | 'unexpected' | 'storage' | 'access' | 'revoked' | 'needs-pairing' | 'record-rollback' | 'record-fork';

type Verified = VerifiedParts | { legacy: true };
export type TrustHooks = {
  onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void>;
  /** onVerified may run twice for one check: it must replace, not append, what it collected, and must not drop what the first call collected. */
  rerunSafe?: boolean;
};
type CheckResult =
  | { status: 'ok'; header: HeaderBody; checkpoint: CheckpointBody | LegacyCheckpointBody; verified: Verified }
  | { status: 'alarm'; reason: AlarmReason; detail?: string };
export type HeaderRefreshResult =
  | { status: 'ok'; header: HeaderBody }
  | { status: 'alarm'; reason: AlarmReason; detail?: string }
  | { status: 'transient' };
export const RECHECK_DELAY_MS = 5000;
// Only these failures get one re-read. Forks, unsupported, access, storage and local errors alarm at once.
const RECHECK = new Set<AlarmReason>(['header-signature', 'header-rollback', 'checkpoint-signature', 'checkpoint-rollback', 'part-invalid', 'part-missing', 'count', 'coverage', 'missing-root']);
// Marks verified earlier in the same call. The second read is held to them.
type Floor = { header?: SeenSigned; checkpoint?: SeenSigned };
// ran: an onVerified call started in this check. proof: a signed fork proof, which is never re-read.
type Scope = { floor: Floor; ran: boolean; proof: boolean };
type AlarmResult = { status: 'alarm'; reason: AlarmReason; detail?: string };
const isAlarm = (r: { status: string }): r is AlarmResult => r.status === 'alarm';
const laterMark = (floor: SeenSigned | undefined, stored: SeenSigned | undefined) => floor && (!stored || floor.gen >= stored.gen) ? floor : stored;

// The cause for alarms and the sync error command. sanitize applies the logger's redaction rules.
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'non-Error thrown';
  const name = error instanceof FormatError ? `FormatError(${error.code})` : error.name;
  const frames = (error.stack ?? '').split('\n').map(line => line.trim()).filter(line => line.startsWith('at ')).slice(0, 3).map(line => {
    const m = /^at (?:(.*?) \((.*)\)|(.*))$/.exec(line);
    return `${m?.[1] || '<anonymous>'}@${(m?.[2] ?? m?.[3] ?? '').replace(/^.*[\\/]/, '')}`;
  });
  return sanitize([`${name}: ${error.message.slice(0, 160)}`, ...frames].join(' | ')) as string;
}
// Obsidian reports local disk and adapter failures only as messages, so match those.
export const unexpectedReason = (error: unknown): AlarmReason =>
  error instanceof Error && /already exists|ENOENT|EACCES|EEXIST|ENOSPC/.test(error.message) ? 'storage' : 'unexpected';
const alarmOf = (reason: AlarmReason, error: unknown) => ({ status: 'alarm' as const, reason: reason === 'unexpected' ? unexpectedReason(error) : reason, detail: describeFailure(error) });
// A 401 from the database means the device login was refused, as when the device is removed in Slatio.
export const accessReason = (error: CouchError): AlarmReason => error.kind === 'auth' ? 'revoked' : 'access';

function signedAlarm(error: unknown, kind: 'header' | 'checkpoint'): AlarmReason {
  if (!(error instanceof FormatError)) return 'unexpected';
  if (error.code === 'unsupported') return 'unsupported';
  if (error.code === 'bad-signature') return `${kind}-signature`;
  if (error.code === 'rollback') return `${kind}-rollback`;
  if (error.code === 'fork') return `${kind}-fork`;
  return 'unexpected';
}

export class TrustChecker {
  private readonly partCache = new Map<string, Doc>();
  private latchedReason: AlarmReason | null = 'unchecked';
  private latchedDetail: string | null = null;
  private alarmVersion = 0;
  private runChain: Promise<void> = Promise.resolve();
  private rechecking = false;

  constructor(private readonly deps: {
    client: Pick<CouchClient, 'getDoc' | 'docsByIds'>;
    vid: string;
    authorityPublic: CryptoKey;
    keysFor: (kid: string) => KeySet;
    store: {
      load(): Promise<{ header?: SeenSigned; checkpoint?: SeenSigned }>;
      /** `loaded` is what this check read first: a field that is gone now was reset, and is not written back. */
      save(s: { header: SeenSigned; checkpoint?: SeenSigned }, loaded: { header?: SeenSigned; checkpoint?: SeenSigned }): Promise<void>;
    };
    localRecords: () => Promise<ReadonlyMap<string, LocalRecord | null>>;
    onVerified?: (verified: VerifiedParts, header: HeaderBody) => Promise<void>;
    /** Takes over keys the header names and this device does not hold yet. */
    adopt?: (header: HeaderBody, previousCheckpoint?: SeenSigned) => Promise<AdoptResult>;
    sleep?: (ms: number) => Promise<void>;
    log?: Logger;
  }) {}

  // 'pending' is transient: nothing is read or written until the key is proven.
  private async adopt(header: HeaderBody, previous?: SeenSigned): Promise<AlarmResult | null> {
    if (!this.deps.adopt) return null;
    let outcome: AdoptResult;
    try { outcome = await this.deps.adopt(header, previous); }
    catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf(error instanceof FormatError ? 'part-invalid' : 'unexpected', error);
    }
    if (outcome === 'pending') throw new CouchError('server');
    return outcome === 'needs-pairing' ? { status: 'alarm', reason: 'needs-pairing' } : null;
  }

  get alarmed(): boolean { return this.latchedReason !== null; }
  get alarmReason(): AlarmReason | null { return this.latchedReason; }
  get alarmDetail(): string | null { return this.latchedDetail; }

  reportAlarm(reason: AlarmReason, detail?: string): void { this.latchedReason = reason; this.latchedDetail = detail ?? null; this.alarmVersion++; this.deps.log?.warn('trust.alarm', { reason, detail }); }

  assertMayChange(): void {
    if (this.alarmed || this.rechecking) throw new Error('integrity alarm');
  }

  run(hooks?: TrustHooks): Promise<CheckResult | { status: 'transient' }> {
    const current = this.runChain.then(() => this.runOne(hooks));
    this.runChain = current.then(() => undefined, () => undefined);
    return current;
  }

  refreshHeader(): Promise<HeaderRefreshResult> {
    const current = this.runChain.then(() => this.refreshHeaderOne());
    this.runChain = current.then(() => undefined, () => undefined);
    return current;
  }

  private async refreshHeaderOne(): Promise<HeaderRefreshResult> {
    const span = this.deps.log?.span('trust.check', { kind: 'header' });
    const result = await this.checkTwice((scope) => this.checkHeader(scope));
    if (result.status === 'transient') { span?.end({ ok: false, transient: true }); return { status: 'transient' }; }
    if (result.status === 'alarm') {
      this.latchedReason = result.reason;
      this.latchedDetail = result.detail ?? null;
      this.deps.log?.warn('trust.alarm', { reason: result.reason, detail: result.detail });
      span?.end({ ok: false, reason: result.reason, detail: result.detail });
    } else span?.end({ ok: true, headerGen: result.header.gen });
    return result;
  }

  // One attempt with retries. A transient failure is returned as transient; anything else as an alarm.
  private async settle<R>(attempt: () => Promise<R>): Promise<R | { status: 'transient' } | AlarmResult> {
    try { return await withRetry(attempt, { tries: 3, ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}) }); }
    catch (error) {
      if (error instanceof CouchError && isTransient(error)) return { status: 'transient' };
      return error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden') ? { status: 'alarm', reason: accessReason(error) } : alarmOf('unexpected', error);
    }
  }

  // The first alarm in RECHECK gets one more read. No write happens between the reads. The second read is final,
  // except that a transient or thrown second read keeps the first alarm.
  private async checkTwice<R extends { status: string }>(attempt: (scope: Scope) => Promise<R>, hooks?: TrustHooks): Promise<R | { status: 'transient' } | AlarmResult> {
    // An alarm latched during this call (reportAlarm) is never cleared by a later good read.
    const version = this.alarmVersion;
    const scope: Scope = { floor: {}, ran: false, proof: false };
    const first = await this.settle(() => attempt(scope));
    let result: R | { status: 'transient' } | AlarmResult = first;
    if (isAlarm(first) && RECHECK.has(first.reason) && !scope.proof && this.alarmVersion === version && (!scope.ran || hooks?.rerunSafe === true)) {
      this.deps.log?.warn('trust.recheck', { reason: first.reason, detail: first.detail });
      this.rechecking = true;
      try {
        await (this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))))(RECHECK_DELAY_MS);
        result = await withRetry(() => attempt(scope), { tries: 3, ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}) });
      } catch (error) {
        // A refused login is final. Any other failure of the second read keeps the first alarm.
        result = error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden') ? { status: 'alarm', reason: accessReason(error) } : first;
      } finally { this.rechecking = false; }
    }
    // An alarm reported during the call keeps its reason, whatever the check returned.
    if (this.alarmVersion !== version && this.latchedReason !== null) {
      return { status: 'alarm', reason: this.latchedReason, ...(this.latchedDetail !== null ? { detail: this.latchedDetail } : {}) };
    }
    return result;
  }

  private async checkHeader(scope: Scope): Promise<Exclude<HeaderRefreshResult, { status: 'transient' }>> {
    const { client, vid, authorityPublic, store } = this.deps;
    let remembered: Awaited<ReturnType<typeof store.load>>;
    try { remembered = await store.load(); }
    catch (error) { return alarmOf('unexpected', error); }
    let headerDoc: Doc | null;
    try { headerDoc = await client.getDoc('vault:header'); }
    catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf('unexpected', error);
    }
    if (!headerDoc) return { status: 'alarm', reason: 'missing-root' };
    let headerResult: Awaited<ReturnType<typeof verifyHeader>>;
    try { headerResult = await verifyHeader(headerDoc, vid, authorityPublic, laterMark(scope.floor.header, remembered.header)); }
    catch (error) { return alarmOf(signedAlarm(error, 'header'), error); }
    scope.floor.header = headerResult.seen;
    const refused = await this.adopt(headerResult.header, laterMark(scope.floor.checkpoint, remembered.checkpoint));
    if (refused) return refused;
    // Saves the header only. A reset during this check is not written back: the store compares against what was loaded.
    try { await store.save({ header: headerResult.seen }, remembered); }
    catch (error) { return alarmOf('unexpected', error); }
    return { status: 'ok', header: headerResult.header };
  }

  private async runOne(hooks?: TrustHooks): Promise<CheckResult | { status: 'transient' }> {
    const span = this.deps.log?.span('trust.check', { kind: 'full' });
    const result = await this.checkTwice((scope) => this.check(hooks, scope), hooks);
    if (result.status === 'transient') { span?.end({ ok: false, transient: true }); return { status: 'transient' }; }
    this.latchedReason = result.status === 'alarm' ? result.reason : null;
    this.latchedDetail = result.status === 'alarm' ? result.detail ?? null : null;
    if (result.status === 'alarm') {
      this.deps.log?.warn('trust.alarm', { reason: result.reason, detail: result.detail });
      span?.end({ ok: false, reason: result.reason, detail: result.detail });
    } else {
      span?.end({
        ok: true, headerGen: result.header.gen, checkpointGen: result.checkpoint.gen,
        parts: 'parts' in result.checkpoint ? result.checkpoint.parts.length : 0,
      });
    }
    return result;
  }

  private async check(hooks: TrustHooks | undefined, scope: Scope): Promise<CheckResult> {
    const { client, vid, authorityPublic, keysFor, store, localRecords } = this.deps;
    let remembered: Awaited<ReturnType<typeof store.load>>;
    try { remembered = await store.load(); }
    catch (error) { return alarmOf('unexpected', error); }
    let checkpointDoc: Doc | null;
    let headerDoc: Doc | null;
    try {
      checkpointDoc = await client.getDoc('vault:checkpoint');
      headerDoc = await client.getDoc('vault:header');
    } catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf('unexpected', error);
    }
    if (!checkpointDoc || !headerDoc) return { status: 'alarm', reason: 'missing-root' };

    let headerResult: Awaited<ReturnType<typeof verifyHeader>>;
    try {
      headerResult = await verifyHeader(headerDoc, vid, authorityPublic, laterMark(scope.floor.header, remembered.header));
    } catch (error) {
      return alarmOf(signedAlarm(error, 'header'), error);
    }
    scope.floor.header = headerResult.seen;

    const previousCheckpoint = laterMark(scope.floor.checkpoint, remembered.checkpoint);
    const refused = await this.adopt(headerResult.header, previousCheckpoint);
    if (refused) return refused;
    let checkpointResult: Awaited<ReturnType<typeof verifyCheckpoint>>;
    try {
      checkpointResult = await verifyCheckpoint(checkpointDoc, vid, authorityPublic, previousCheckpoint);
    } catch (error) {
      if (error instanceof CouchError) throw error;
      // A v1 checkpoint after an accepted v2 is signed proof whatever the code: it is never re-read.
      if (checkpointDoc?.v === 1 && previousCheckpoint?.v === 2) scope.proof = true;
      if (error instanceof FormatError && error.code === 'fork' && checkpointDoc?.v === 1 && previousCheckpoint?.v === 2) {
        scope.proof = true;
        return alarmOf('checkpoint-rollback', error);
      }
      return alarmOf(signedAlarm(error, 'checkpoint'), error);
    }
    scope.floor.checkpoint = checkpointResult.seen;

    if (checkpointResult.checkpoint.headerGen > headerResult.header.gen) {
      return { status: 'alarm', reason: 'header-rollback' };
    }

    if (checkpointResult.legacy) {
      try {
        await store.save({ header: headerResult.seen, checkpoint: checkpointResult.seen }, remembered);
      } catch (error) {
        return alarmOf('unexpected', error);
      }
      this.partCache.clear();
      return { status: 'ok', header: headerResult.header, checkpoint: checkpointResult.checkpoint, verified: { legacy: true } };
    }

    const checkpoint: CheckpointBody = checkpointResult.checkpoint;
    const needed = checkpoint.parts.filter((id) => id !== '' && !this.partCache.has(id));
    let fetched: Array<Doc | null>;
    try {
      fetched = await client.docsByIds(needed.map((id) => `cpp:${id}`));
    } catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf('unexpected', error);
    }
    const docs = new Map<string, Doc>();
    const missing: string[] = [];
    needed.forEach((id, i) => {
      const doc = fetched[i];
      if (!doc) missing.push(id);
      else docs.set(id, doc);
    });
    if (missing.length) {
      let retry: Array<Doc | null>;
      try {
        retry = await client.docsByIds(missing.map((id) => `cpp:${id}`));
      } catch (error) {
        if (error instanceof CouchError) throw error;
        return alarmOf('unexpected', error);
      }
      missing.forEach((id, i) => {
        const doc = retry[i];
        if (doc) docs.set(id, doc);
      });
    }
    if (checkpoint.parts.some((id) => id !== '' && !this.partCache.has(id) && !docs.has(id))) {
      return { status: 'alarm', reason: 'part-missing' };
    }

    const partDocs = checkpoint.parts.flatMap((id) => {
      if (id === '') return [];
      const doc = this.partCache.get(id) ?? docs.get(id);
      return doc ? [doc] : [];
    });
    let verified: VerifiedParts;
    try {
      verified = await verifyParts(checkpoint, partDocs, keysFor, headerResult.header);
    } catch (error) {
      const reason = error instanceof FormatError && error.code === 'integrity' && error.message.includes('entry count differs') ? 'count' : 'part-invalid';
      return alarmOf(reason, error);
    }
    for (const [id, doc] of docs) this.partCache.set(id, doc);

    const alarmVersion = this.alarmVersion;
    try {
      const onVerified = hooks === undefined ? this.deps.onVerified : hooks.onVerified;
      if (onVerified) scope.ran = true;
      await onVerified?.(verified, headerResult.header);
    } catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf('unexpected', error);
    }
    if (this.alarmVersion !== alarmVersion && (this.latchedReason === 'record-rollback' || this.latchedReason === 'record-fork')) {
      return { status: 'alarm', reason: this.latchedReason };
    }

    try {
      checkCoverage(verified.listed, await localRecords());
    } catch (error) {
      if (error instanceof CouchError) throw error;
      return alarmOf(error instanceof FormatError && error.code === 'integrity' ? 'coverage' : 'unexpected', error);
    }

    try {
      await store.save({ header: headerResult.seen, checkpoint: checkpointResult.seen }, remembered);
    } catch (error) {
      return alarmOf('unexpected', error);
    }
    const currentParts = new Set(checkpoint.parts.filter((id) => id !== ''));
    for (const id of this.partCache.keys()) if (!currentParts.has(id)) this.partCache.delete(id);
    return { status: 'ok', header: headerResult.header, checkpoint, verified };
  }
}
