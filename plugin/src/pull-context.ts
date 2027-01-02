import type { Doc } from '../../packages/sync-format/src/envelope.js';
import type { FileRecord } from '../../packages/sync-format/src/records.js';
import type { KeySet } from '../../packages/sync-format/src/keys.js';
import type { BaseStore } from './base-store.js';
import type { ConflictWriter } from './merge.js';
import type { CouchClient } from './couch.js';
import type { RecordStore } from './records-state.js';
import type { SyncState, SyncStateStore } from './sync-state.js';
import type { TrustChecker } from './trust.js';
import type { VaultIO } from './vault-io.js';

/** One destructive remote record the brake counted. key is fid plus the doc _rev the dialog approves. */
export interface BrakeItem { key: string; path: string; action: 'change' | 'delete' }

export interface PullResult {
  status: 'ok' | 'retry' | 'transient' | 'alarm' | 'brake';
  brakeItems?: BrakeItem[];
  written: number;
  skippedLarge: number;
  trashed: number;
  pendingDeletes: string[];
  localChanged: string[];
  moved?: string[];
  /** Unsent local notes renamed because they differed from a pulled note only in letter case. */
  caseRenamed?: { from: string; to: string }[];
  merged?: string[];
  restored?: string[];
  conflicts?: string[];
  retry: string[];
  heldReasons?: Record<string, string>;
  damaged: string[];
  collisions: string[][];
  collisionsResolved?: number;
  changes?: number;
  /** Fids this device wrote over 15 minutes ago that no signed checkpoint lists yet. */
  unlistedOwnWrites?: string[];
}

export type RemoteDoc = Doc & { _id: string; _rev?: string };

export type PullCandidate = {
  doc: RemoteDoc;
  fid: string;
  record: FileRecord;
  path: string;
  renameFrom?: string;
  baseKeys?: KeySet;
  action: 'write' | 'trash' | 'merge' | 'restore';
  destructive: boolean;
  /** The local file may be cut short by a crash: keep both versions, never merge. */
  noMerge?: boolean;
  /** A collision loser renamed remotely whose old name is another file's: written at its new name as a new file. */
  released?: boolean;
  /** path is where the note was renamed to while the plugin was off; the startup scan sends that rename. */
  renamedOffline?: boolean;
  trail?: string[];
};

export interface PullDeps {
  client: Pick<CouchClient, 'changes' | 'docsByIds' | 'missingIds'> & Partial<Pick<CouchClient, 'getDoc'>>;
  trust: TrustChecker;
  recordStore: RecordStore;
  stateStore: SyncStateStore;
  io: VaultIO;
  keysFor: (kid: string) => KeySet;
  baseStore?: BaseStore | undefined;
  maxFileBytes: number;
  /** This device's accepted writes not yet seen in a checkpoint, by fid; the pull removes listed ones. */
  ownWrites?: Map<string, { g: number; at: number }> | undefined;
  now?: (() => number) | undefined;
  /** Names the case conflict copy of an unsent local note. */
  deviceId?: string | undefined;
  /** Persists the record store. Runs before the state save that advances seq, so a kill between them never leaves records older than seq. */
  saveRecords?: (() => Promise<void>) | undefined;
  /** The new name of a local rename from this path that is not sent yet. */
  renamedTo?: ((from: string) => string | undefined) | undefined;
}

export interface PullContext {
  deps: PullDeps;
  result: PullResult;
  state: SyncState;
  seq: string | number;
  candidates: PullCandidate[];
  acceptedLive: Array<{ fid: string; rev: string; trail?: string[] }>;
  skippedLargeFids: Set<string>;
  preservedLocalDeletes: Set<string>;
  nextFiles: SyncState['files'];
  hold: (fid: string, path: string, reason: string) => void;
  storeBase: (fid: string, text: string) => Promise<void>;
  removeBase: (fid: string) => Promise<void>;
  baseStore?: BaseStore | undefined;
  occupied: Set<string>;
  helpers: {
    conflictCopyPath: (path: string, writer: ConflictWriter, when: Date, number?: number) => string;
    compareFids: (left: string, right: string) => number;
    caseKey: (path: string) => string;
  };
}
