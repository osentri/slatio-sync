import { guardPath } from './vault-io.js';
import type { Logger } from './log.js';

export type VaultChange =
  | { kind: 'modify' | 'create' | 'delete'; path: string }
  | { kind: 'rename'; from: string; to: string }
  // Changes settled together before a quit, restored together so their deletes still wait for their modifies.
  | { kind: 'group'; changes: { kind: 'modify' | 'delete'; path: string }[] };
export type QueuedChange =
  | { kind: 'upsert' | 'delete'; path: string }
  | { kind: 'rename'; from: string; to: string };
type PendingChange = { kind: 'modify' | 'create' | 'delete'; path: string } | { kind: 'rename'; from: string; to: string };
type Timer = ReturnType<typeof setTimeout>;
interface Timers { set(callback: () => void, ms: number): Timer; clear(timer: Timer): void; now(): number }
// group: changes settled together by state. A delete waits while a sibling that lands a file is pending.
interface Item { id: number; change: PendingChange; paths: Set<string>; timer: Timer | undefined; order: number; addedAt: number; dueAt: number; attempts: number; waitForPull: boolean; group: number | undefined }

export class ChangeQueue<T = unknown> {
  private readonly timers: Timers;
  private readonly pending = new Map<number, Item>();
  private readonly queue: Item[] = []; // pending, kept in send order (order, then id), so drain never sorts
  private readonly expected = new Map<string, { hash: string; expires: number }>();
  private readonly hashes = new Map<string, { hash: string; size: number }>();
  private readonly stuck = new Map<string, PendingChange>();
  private nextId = 1;
  private order = 0;
  private groupSeq = 0;
  // The group each name was last sent in: its server record may hold bytes that a sibling of that group has yet to land.
  // shortcut: not saved across a quit, so a delete made after a group's send is not held back after a restart.
  private readonly sentIn = new Map<string, number>();
  private readonly groupAlias = new Map<number, number>(); // a group settled into a newer one: its in-flight items rejoin the newer one
  private serial: Promise<void> = Promise.resolve();
  private accepting: Promise<void> = Promise.resolve();
  private disposed = false;
  private inFlight: Item | undefined;

  constructor(private readonly deps: {
    handler(change: QueuedChange): Promise<T>;
    timers?: Timers;
    onResult?(result: T | undefined, error?: unknown): void;
    hashOf?(path: string): string | undefined | Promise<string | undefined>;
    sizeOf?(path: string): number | undefined | Promise<number | undefined>;
    lastKnown?(path: string): { hash: string; size: number } | undefined | Promise<{ hash: string; size: number } | undefined>;
    maxHashSize?: number;
    onStuck?(change: QueuedChange, reason?: string): void;
    /** Read-only signal: a change was accepted or removed, so the pending count moved. */
    onQueued?(): void;
    log?: Logger;
  }) {
    this.timers = deps.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: t => clearTimeout(t), now: () => Date.now() };
  }

  expectWrite(path: string, contentHash: string): void {
    try { this.expected.set(guardPath(path), { hash: contentHash, expires: this.timers.now() + 60_000 }); } catch { /* invalid paths cannot be queue targets */ }
  }

  notify(event: VaultChange, options: { force?: boolean } = {}): void {
    if (this.disposed) return;
    try {
      if (event.kind === 'group') {
        for (const change of event.changes) guardPath(change.path);
        this.accepting = this.accepting.then(() => { if (!this.disposed) this.settleGroup(event.changes.map(change => ({ change, order: this.order++ })), this.timers.now()); }).catch(error => { this.deps.log?.error('error', { where: 'queue.accept', error }); });
        return;
      }
      if (event.kind === 'rename') { guardPath(event.from); guardPath(event.to); }
      else guardPath(event.path);
      this.deps.log?.debug('watch.event', { type: event.kind, path: event.kind === 'rename' ? event.to : event.path });
      this.accepting = this.accepting.then(() => this.accept(event, this.timers.now(), options.force === true)).catch(error => { this.deps.log?.error('error', { where: 'queue.accept', error }); });
    } catch { /* vault notifications must not escape into Obsidian */ }
  }

  private async accept(event: Exclude<VaultChange, { kind: 'group' }>, at: number, force: boolean): Promise<void> {
    if (this.disposed) return;
    for (const [path, expected] of this.expected) if (expected.expires <= at) this.expected.delete(path);
    const paths = event.kind === 'rename' ? [event.from, event.to] : [event.path];
    if (force) for (const path of paths) this.expected.delete(path);
    if (!force) {
    for (const path of paths) {
      const expected = this.expected.get(path);
      if (!expected) continue;
      let actual: string | undefined;
      try { actual = await this.deps.hashOf?.(path); } catch { /* treat unavailable content as a real event */ }
      if (actual === expected.hash) { this.expected.delete(path); return; }
      this.expected.delete(path);
    }
    }
    if (this.disposed) return;

    let fingerprint: { hash: string; size: number } | undefined;
    if (this.deps.hashOf && event.kind !== 'rename') {
      try {
        const size = await this.deps.sizeOf?.(event.path);
        if (size !== undefined && (this.deps.maxHashSize === undefined || size <= this.deps.maxHashSize)) {
          const hash = await this.deps.hashOf(event.path);
          if (hash) fingerprint = { hash, size };
        }
      } catch { /* files may disappear between the event and the read */ }
      if (event.kind === 'delete' && !fingerprint) {
        fingerprint = this.hashes.get(event.path);
        if (!fingerprint) try { fingerprint = await this.deps.lastKnown?.(event.path); } catch { /* unavailable sync state */ }
      }
      if (fingerprint) this.hashes.set(event.path, fingerprint);
    }
    if (this.disposed) return;

    if (event.kind === 'rename') { this.acceptRename(event.from, event.to, at); return; }

    // A delete of a pending rename's target: the rename is replaced by state, the target is gone and the old name is vacated.
    if (event.kind === 'delete' && !this.own(event.path) && this.renamedInto(event.path)) {
      this.settleGroup([{ change: { kind: 'delete', path: event.path }, order: this.order++ }], at);
      return;
    }

    // A rename's old name is free again: a create or modify there is its own item, and drain sends the rename first.
    const existing = this.own(event.path) ?? this.renamedInto(event.path);
    if (existing) {
      const prior = existing.change;
      existing.attempts = 0;
      existing.waitForPull = false;
      this.stuck.delete(event.path);
      if (prior.kind === 'rename') {
        this.reschedule(existing, at + 1500, 1500);
        return;
      }
      // A create waiting for a rename from its name is cancelled: that rename moves whatever the server holds there. Otherwise the delete is sent.
      if (prior.kind === 'create' && event.kind === 'delete' && this.renameFromIndex.has(event.path)) { this.remove(existing); return; }
      existing.change = { kind: prior.kind === 'create' && event.kind !== 'delete' ? 'create' : event.kind, path: event.path };
      if (prior.kind === 'delete' && event.kind === 'create') existing.change = { kind: 'modify', path: event.path };
      this.reschedule(existing, at + 1500, event.kind === 'delete' ? 3000 : 1500);
      return;
    }

    if (event.kind === 'create' && fingerprint) {
      const deleted = [...this.pending.values()].find(item => item.change.kind === 'delete' && at - item.addedAt <= 3000 && this.hashes.get(item.change.path)?.hash === fingerprint!.hash && this.hashes.get(item.change.path)?.size === fingerprint!.size);
      if (deleted?.change.kind === 'delete') {
        const from = deleted.change.path;
        this.remove(deleted);
        this.acceptRename(from, event.path, at);
        return;
      }
    }
    this.stuck.delete(event.path);
    this.enqueue({ kind: event.kind, path: event.path }, at, event.kind === 'delete' ? 3000 : 1500);
  }

  /** A rename is one entry unless a pending or in-flight change touches its target, or its old name belongs to a settled group; then it is settled by state. */
  private acceptRename(from: string, to: string, at: number): void {
    const inFlightAt = (name: string) => this.inFlight?.paths.has(name) === true;
    const grouped = [...this.ownIndex.get(from) ?? []].some(item => item.group !== undefined);
    // A plain upsert of the old name in flight does not need state: the rename is sent after it, with the record it leaves.
    const sending = this.inFlight;
    const plainUpsert = sending?.group === undefined && (sending?.change.kind === 'modify' || sending?.change.kind === 'create');
    if (this.touching(to).length > 0 || inFlightAt(to) || (inFlightAt(from) && !plainUpsert) || grouped) {
      this.settleGroup([{ change: { kind: 'rename', from, to }, order: this.order++ }], at);
      return;
    }
    // The rename moves whatever is at its old name, so changes pending there are superseded (the bytes at `to` are read when sent).
    for (const item of [...this.ownIndex.get(from) ?? []]) this.remove(item);
    const into = this.renamedInto(from);
    if (into === undefined) { this.enqueue({ kind: 'rename', from, to }, at, 1500); return; }
    // a->b then b->c is one a->c, when a->b is the only change at a; a->b then b->a is a cycle and is settled by state.
    if (into.change.kind === 'rename' && into.change.from !== to && this.touching(from).length === 1) {
      const prior = into.change;
      this.remove(into);
      this.enqueue({ kind: 'rename', from: prior.from, to }, at, 1500, into.order);
      return;
    }
    this.settleGroup([{ change: { kind: 'rename', from, to }, order: this.order++ }], at);
  }

  /**
   * Replaces the pending changes that touch the given names, and every change in their groups, by state, in the order they happened:
   * each name left holding a file gets a modify; each name that held a file before and no longer does gets a delete. The group's
   * deletes wait until its modifies have landed, so a file's bytes are never removed from the server before a copy of them lands.
   */
  private settleGroup(extra: { change: PendingChange; order: number; group?: number | undefined }[], at: number, maybeHeld: string[] = []): void {
    const group = ++this.groupSeq;
    const names = new Set<string>();
    const pieces = [...extra];
    const open: string[] = [];
    for (const { change, group: from } of extra) { for (const name of this.pathsOf(change)) { names.add(name); open.push(name); } if (from !== undefined) this.aliasGroup(from, group); }
    while (open.length) {
      const name = open.pop()!;
      for (const item of this.touching(name)) this.collect(item, pieces, names, open, group);
    }
    pieces.sort((a, b) => a.order - b.order);
    // A name held before the first change on it: a rename out of it, a delete of it, or a modify of it. Only those may need a delete.
    const held = new Set<string>();
    const seen = new Set<string>();
    const pre = new Set<string>();
    const touch = (name: string, existed: boolean) => { if (seen.has(name)) return; seen.add(name); if (existed) pre.add(name); };
    for (const { change } of pieces) {
      if (change.kind === 'rename') { touch(change.from, true); touch(change.to, false); held.delete(change.from); held.add(change.to); }
      else if (change.kind === 'delete') { touch(change.path, true); held.delete(change.path); }
      else { touch(change.path, change.kind === 'modify'); held.add(change.path); }
    }
    // A failed send whose answer was lost may have applied: its target may hold a file the pending changes do not show.
    for (const name of maybeHeld) pre.add(name);
    const order = pieces.at(-1)!.order;
    for (const name of names) this.stuck.delete(name);
    for (const name of held) this.enqueue({ kind: 'modify', path: name }, at, 1500, order, group);
    for (const name of pre) if (!held.has(name)) this.enqueue({ kind: 'delete', path: name }, at, 3000, order, group);
  }
  /** Takes a pending item into a settlement, with its group's siblings, and the names it touches. */
  private collect(item: Item, pieces: { change: PendingChange; order: number }[], names: Set<string>, open: string[], group: number): void {
    this.remove(item);
    pieces.push({ change: item.change, order: item.order });
    for (const other of item.paths) if (!names.has(other)) { names.add(other); open.push(other); }
    if (item.group === undefined) return;
    this.aliasGroup(item.group, group);
    for (const sibling of [...this.groupIndex.get(item.group) ?? []]) this.collect(sibling, pieces, names, open, group);
  }
  /** What a failed send re-queues as, given the newer changes; undefined drops it. A rename that is no longer plain is settled by state here. */
  private successor(item: Item, unsure: boolean): PendingChange | undefined {
    const change = item.change;
    if (change.kind !== 'rename') {
      if (!this.hasNewer(item)) return change;
      // A dropped delete leaves a record on the server: a create queued during that send replaces it, so it counts as a modify.
      const newer = change.kind === 'delete' ? this.own(change.path) : undefined;
      if (newer?.change.kind === 'create') newer.change = { kind: 'modify', path: change.path };
      return undefined;
    }
    // An error may come after the server applied the rename, and a newer change on either name makes the rename stale: settle both names by state.
    if (unsure || this.touching(change.from).length > 0 || this.touching(change.to).length > 0) {
      this.settleGroup([{ change, order: item.order, group: item.group }], this.timers.now(), unsure ? [change.to] : []);
      return undefined;
    }
    return change;
  }
  private aliasGroup(from: number, to: number): void {
    const current = this.resolve(from);
    if (current !== undefined && current !== to) this.groupAlias.set(current, to);
  }
  private resolve(group: number | undefined): number | undefined {
    let current = group;
    while (current !== undefined && this.groupAlias.has(current)) current = this.groupAlias.get(current);
    return current;
  }
  private pathsOf(change: PendingChange): string[] { return change.kind === 'rename' ? [change.from, change.to] : [change.path]; }
  private enqueue(change: PendingChange, at: number, delay: number, order?: number, group?: number): Item {
    const item = this.add(change, this.pathsOf(change), at + 1500, 0, false, order, group);
    this.deps.log?.debug('queue.enqueue', { kind: change.kind, path: change.kind === 'rename' ? change.to : change.path });
    try { this.deps.onQueued?.(); } catch { /* observers cannot break queue progress */ }
    this.schedule(item, delay);
    return item;
  }

  private key(change: PendingChange): string { return change.kind === 'rename' ? change.to : change.path; }
  // Indexes kept in step with pending, so lookups do not scan the queue.
  private readonly ownIndex = new Map<string, Set<Item>>();        // create, modify, delete by path
  private readonly renameFromIndex = new Map<string, Set<Item>>(); // renames by old name
  private readonly renameToIndex = new Map<string, Set<Item>>();   // renames by new name
  private readonly groupIndex = new Map<number, Set<Item>>();      // settled changes by group
  private indexed<K>(map: Map<K, Set<Item>>, key: K, item: Item, add: boolean): void {
    if (add) { const set = map.get(key) ?? new Set<Item>(); set.add(item); map.set(key, set); return; }
    const set = map.get(key); if (!set) return;
    set.delete(item); if (set.size === 0) map.delete(key);
  }
  private indexItem(item: Item, add: boolean): void {
    if (item.change.kind === 'rename') { this.indexed(this.renameFromIndex, item.change.from, item, add); this.indexed(this.renameToIndex, item.change.to, item, add); }
    else this.indexed(this.ownIndex, item.change.path, item, add);
    if (item.group !== undefined) this.indexed(this.groupIndex, item.group, item, add);
  }
  /** The pending create, modify or delete at this path. */
  private own(path: string): Item | undefined { return this.ownIndex.get(path)?.values().next().value; }
  /** The pending rename that lands on this path. */
  private renamedInto(path: string): Item | undefined { return this.renameToIndex.get(path)?.values().next().value; }
  /** Every pending change that names this path. */
  private touching(path: string): Item[] {
    return [...this.ownIndex.get(path) ?? [], ...this.renameFromIndex.get(path) ?? [], ...this.renameToIndex.get(path) ?? []];
  }
  /** A group delete waits while a pending change that lands a file is newer than its group, or is a plain rename: those can carry the bytes it removes. */
  private landsAfter(item: Item): boolean {
    return [...this.pending.values()].some(other => other.change.kind !== 'delete' && (other.group === undefined ? other.change.kind === 'rename' : other.group >= (item.group ?? 0)));
  }
  /** True while the group this name was last sent in still has a change to land. */
  private siblingPending(path: string): boolean {
    const group = this.resolve(this.sentIn.get(path));
    return group !== undefined && [...this.pending.values()].some(other => other.change.kind !== 'delete' && this.resolve(other.group) === group);
  }
  private add(change: PendingChange, paths: string[], dueAt: number, attempts = 0, waitForPull = false, order = this.order++, group?: number): Item {
    const item: Item = { id: this.nextId++, change, paths: new Set(paths), timer: undefined, order, addedAt: this.timers.now(), dueAt, attempts, waitForPull, group };
    this.pending.set(item.id, item);
    this.queue.splice(this.position(item), 0, item);
    this.indexItem(item, true);
    return item;
  }
  private remove(item: Item): void {
    if (item.timer !== undefined) this.timers.clear(item.timer);
    this.pending.delete(item.id);
    // The check matters: a settlement can reach an item it has already removed.
    const at = this.position(item);
    if (this.queue[at] === item) this.queue.splice(at, 1);
    this.indexItem(item, false);
    if (item.change.kind === 'delete') this.hashes.delete(item.change.path);
    try { this.deps.onQueued?.(); } catch { /* observers cannot break queue progress */ }
  }
  /** Where this item is, or belongs, in the send-ordered queue. */
  private position(item: Item): number {
    let low = 0, high = this.queue.length;
    while (low < high) {
      const mid = (low + high) >> 1, other = this.queue[mid]!;
      if (other.order < item.order || (other.order === item.order && other.id < item.id)) low = mid + 1; else high = mid;
    }
    return low;
  }
  private schedule(item: Item, delay: number): void {
    if (item.timer !== undefined) this.timers.clear(item.timer);
    item.timer = this.timers.set(() => { item.timer = undefined; void this.flush(); }, delay);
  }
  private reschedule(item: Item, dueAt: number, delay: number): void { item.dueAt = dueAt; this.schedule(item, delay); }

  /** The new name of a rename from this path that is queued or in flight. */
  renameTarget(from: string): string | undefined {
    for (const item of [...this.renameFromIndex.get(from) ?? [], ...(this.inFlight ? [this.inFlight] : [])]) {
      if (item.change.kind === 'rename' && item.change.from === from) return item.change.to;
    }
    return undefined;
  }
  stuckCount(): number { return this.stuck.size; }
  /** Read-only: queued changes not yet pushed, stuck ones included. */
  pendingCount(): number { return this.pending.size; }
  retryNow(): void {
    if (this.disposed) return;
    for (const item of this.pending.values()) if (item.waitForPull || this.stuck.has(this.key(item.change))) {
      this.stuck.delete(this.key(item.change));
      item.attempts = 0;
      item.waitForPull = false;
      this.reschedule(item, this.timers.now(), 0);
    }
    void this.flush();
  }
  dispose(): string[] {
    if (this.disposed) return [];
    // A rename is one entry, from + NUL + to; pendingEvents turns it back into a rename.
    const queued = [...this.pending.values(), ...(this.inFlight ? [this.inFlight] : [])];
    // A settled group that holds a delete is one entry, SOH + JSON: restored apart, the delete would no longer wait for its modifies.
    const groups = new Map<number, Item[]>();
    for (const item of queued) if (item.group !== undefined) { const id = this.resolve(item.group)!; groups.set(id, [...groups.get(id) ?? [], item]); }
    const grouped = new Set<Item>();
    const entries: string[] = [];
    for (const items of groups.values()) {
      if (!items.some(item => item.change.kind === 'delete')) continue;
      for (const item of items) grouped.add(item);
      entries.push(`\u0001${JSON.stringify(items.map(item => item.change))}`);
    }
    const paths = [...new Set([...queued.filter(item => !grouped.has(item)).map(({ change }) => change.kind === 'rename' ? `${change.from}\u0000${change.to}` : change.path), ...entries])];
    this.disposed = true;
    for (const item of this.pending.values()) if (item.timer !== undefined) this.timers.clear(item.timer);
    this.pending.clear(); this.queue.length = 0; this.ownIndex.clear(); this.renameFromIndex.clear(); this.renameToIndex.clear(); this.groupIndex.clear();
    this.expected.clear(); this.hashes.clear(); this.stuck.clear(); this.sentIn.clear();
    return paths;
  }

  flush(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const result = this.serial.then(async () => { await this.accepting; await this.drain(); });
    this.serial = result.catch(() => undefined);
    return result;
  }
  private async drain(): Promise<void> {
    while (!this.disposed) {
      // Only ordering waits: a change at a rename's old name waits until that rename is sent, and a delete waits until the
      // modify that replaced its file lands. Nothing else waits, so no edit is held behind a retry, a stuck change or a pull.
      const now = this.timers.now();
      // shortcut: items that are blocked or not yet due are skipped one by one, and grouped deletes still scan pending; index them if huge backlogs of either show up.
      const item = this.queue.find(value =>
        value.dueAt <= now && !value.waitForPull && !this.waitsForSource(value) && !(value.change.kind === 'delete' && ((value.group !== undefined && this.landsAfter(value)) || this.siblingPending(value.change.path))));
      if (!item) {
        // A timer can fire before the clock reaches dueAt (clock stepped back, early timer): re-arm the earliest such item.
        let next: Item | undefined;
        for (const value of this.queue) if (value.dueAt > now && !value.waitForPull && value.timer === undefined && (!next || value.dueAt < next.dueAt)) next = value;
        if (next) this.schedule(next, next.dueAt - now);
        return;
      }
      if (item.change.kind === 'delete') {
        const path = item.change.path;
        if (this.touching(path).some(value => value.order > item.order && !(value.change.kind === 'rename' && value.change.to === path))) { this.remove(item); continue; }
      }
      this.remove(item);
      this.stuck.delete(this.key(item.change));
      if (item.change.kind !== 'delete' && item.group !== undefined) this.sentIn.set(this.key(item.change), item.group);
      const change: QueuedChange = item.change.kind === 'rename' ? item.change : item.change.kind === 'delete' ? { kind: 'delete', path: item.change.path } : { kind: 'upsert', path: item.change.path };
      this.inFlight = item;
      try {
        const result = await this.deps.handler(change);
        // Events raised during the send are accepted first, while the send still counts as in flight.
        await this.accepting;
        this.inFlight = undefined;
        if (this.disposed) return;
        try { this.deps.onResult?.(result); } catch { /* observers cannot break queue progress */ }
        const failure = result as { status?: string; reason?: string; detail?: string } | undefined;
        const why = { ...(failure?.reason ? { reason: failure.reason } : {}), ...(failure?.detail ? { detail: failure.detail } : {}) };
        const status = failure?.status;
        // The target is held by a record this device has not applied: the rename's bytes land by a modify, and the old name goes after it.
        // The file was gone at send time: a newer change on the name (a rename) covers it, else it is a delete.
        if (status === 'skipped' && why.reason === 'gone') { if (!this.hasNewer(item)) this.enqueue({ kind: 'delete', path: this.key(item.change) }, this.timers.now(), 3000, item.order, this.resolve(item.group)); }
        else if (status === 'conflict' && why.reason === 'path-held' && item.change.kind === 'rename') this.settleGroup([{ change: item.change, order: item.order, group: item.group }], this.timers.now());
        else if (status === 'transient' || status === 'conflict') this.retry(item, status === 'conflict', status, why);
        else if (status === 'refused') this.markStuck(item, false, why);
        else if (status === 'alarm') this.markStuck(item, true, why);
        else if (item.change.kind !== 'delete' && item.change.kind !== 'rename' && item.group !== undefined && (status === 'skipped' || status === 'skipped-large')) this.dropGroupDeletes(item.group);
      } catch (error) {
        this.inFlight = undefined;
        try { this.deps.onResult?.(undefined, error); } catch { /* observers cannot break queue progress */ }
        if (this.disposed) return;
        this.retry(item, false, error instanceof Error ? error.constructor.name : typeof error, {}, true);
      }
    }
  }
  /** A grouped upsert that will never land: its group's deletes would remove the only server copy, so they are dropped (stale is safe). */
  private dropGroupDeletes(group: number): void {
    const id = this.resolve(group);
    for (const value of [...this.pending.values()]) if (value.change.kind === 'delete' && this.resolve(value.group) === id) this.remove(value);
  }
  /** A non-rename change at a pending rename's old name: sent after the rename. */
  private waitsForSource(value: Item): boolean {
    return value.change.kind !== 'rename' && this.renameFromIndex.has(value.change.path);
  }
  private retry(item: Item, waitForPull: boolean, errorClass: string, why: { reason?: string; detail?: string }, unsure = false): void {
    item.attempts++;
    if (item.attempts >= 8) { this.markStuck(item, waitForPull, why, unsure); return; }
    const change = this.successor(item, unsure);
    if (!change) { this.stuck.delete(this.key(item.change)); return; }
    const delay = Math.min(5000 * 2 ** (item.attempts - 1), 300_000);
    this.deps.log?.warn('queue.retry', { attempt: item.attempts, delayMs: delay, errorClass, ...why });
    // Keeps the failed item's order: changes queued after it stay behind the retry.
    const retry = this.add(change, this.pathsOf(change), this.timers.now() + delay, item.attempts, waitForPull, item.order, this.resolve(item.group));
    if (!waitForPull) this.schedule(retry, delay);
  }

  private hasNewer(item: Item): boolean { return [...item.paths].some(path => this.touching(path).some(value => value.order > item.order)); }
  private markStuck(item: Item, waitForPull: boolean, why: { reason?: string; detail?: string }, unsure = false): void {
    const change = this.successor(item, unsure);
    const oldKey = this.key(item.change);
    if (!change) { this.stuck.delete(oldKey); return; }
    const key = this.key(change);
    const first = !this.stuck.has(key);
    this.stuck.delete(oldKey);
    this.stuck.set(key, change);
    const retry = this.add(change, this.pathsOf(change), this.timers.now() + 300_000, item.attempts, waitForPull, item.order, this.resolve(item.group));
    if (!waitForPull) this.schedule(retry, 300_000);
    if (first) {
      // The path only at debug level: the log lives in the vault folder.
      this.deps.log?.warn('queue.stuck', { kind: change.kind, ...why });
      this.deps.log?.debug('queue.stuck.path', { path: change.kind === 'rename' ? change.to : change.path });
      try { this.deps.onStuck?.(change.kind === 'rename' ? change : change.kind === 'delete' ? { kind: 'delete', path: change.path } : { kind: 'upsert', path: change.path }, why.reason); } catch { /* observers cannot break queue progress */ }
    }
  }
}


/** Paths read back from pending.json. A rename entry (from NUL to) becomes a rename when its target exists, else both names are checked. */
export function pendingEvents(paths: string[], exists: (path: string) => boolean): VaultChange[] {
  const renames = new Map<string, { from: string; to: string }>();
  const plain = new Set<string>();
  const groups: VaultChange[] = [];
  for (const entry of paths) {
    if (entry.startsWith('\u0001')) {
      const names = (JSON.parse(entry.slice(1)) as { path: string }[]).map(change => change.path.normalize('NFC'));
      groups.push({ kind: 'group', changes: names.map(path => ({ kind: exists(path) ? 'modify' : 'delete', path })) });
      continue;
    }
    const parts = entry.split('\u0000').map(part => part.normalize('NFC'));
    if (parts.length === 1) { plain.add(parts[0]!); continue; }
    const [from, to] = parts as [string, string];
    if (exists(to)) { renames.set(`${from}\u0000${to}`, { from, to }); if (exists(from)) plain.add(from); }
    else { plain.add(from); plain.add(to); }
  }
  const held = new Set([...renames.values()].map(rename => rename.to));
  const events: VaultChange[] = [...renames.values()].map(({ from, to }): VaultChange => ({ kind: 'rename', from, to }));
  for (const path of plain) if (!held.has(path)) events.push({ kind: exists(path) ? 'modify' : 'delete', path });
  return [...events, ...groups];
}
