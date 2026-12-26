/**
 * Hand-written IndexedDB fake for the subset the plugin uses: open with one object store, transactions,
 * get/put/delete requests with onsuccess/onerror, oncomplete/onabort, versionchange/close on connections.
 * Transactions on one database run one after another (each snapshots the data the previous one committed),
 * so two contexts on one origin cannot interleave a read and a write. A failing request aborts its transaction.
 */
type Handler = (() => void) | null;

class FakeRequest {
  result: unknown = undefined;
  error: unknown = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
}

class FakeTransaction {
  error: unknown = null;
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  private staged = new Map<string, string>();
  private pending = 0;
  private done = false;
  private started: Promise<void>;
  private finish: () => void = () => undefined;

  constructor(private readonly fake: FakeIndexedDb, private readonly mode: string) {
    // The next transaction starts only after this one commits or aborts (finish).
    const finished = new Promise<void>(resolve => { this.finish = resolve; });
    this.started = fake.gate.then(() => {
      this.staged = new Map(fake.data);
      queueMicrotask(() => this.settle());
    });
    fake.gate = finished;
  }

  objectStore(_name: string) {
    return {
      get: (key: string) => this.request(false, () => this.staged.get(key)),
      getAllKeys: () => this.request(false, () => [...this.staged.keys()]),
      put: (value: string, key: string) => this.request(true, () => { this.staged.set(key, value); }),
      delete: (key: string) => this.request(true, () => { this.staged.delete(key); }),
    };
  }

  private request(write: boolean, op: () => unknown): FakeRequest {
    const req = new FakeRequest();
    this.pending++;
    void this.started.then(() => {
      this.pending--;
      if (this.done) return;
      try {
        if (write && this.mode === 'readonly') throw new Error('readonly transaction');
        if (write && this.fake.failWrite) { const error = this.fake.failWrite; this.fake.failWrite = null; throw error; }
        req.result = op();
      } catch (error) {
        req.error = error;
        req.onerror?.();
        this.abort(error);
        return;
      }
      req.onsuccess?.();
      this.settle();
    });
    return req;
  }

  private settle(): void {
    if (this.done || this.pending > 0) return;
    this.done = true;
    this.fake.data = this.staged;
    this.oncomplete?.();
    this.finish();
  }

  private abort(error: unknown): void {
    if (this.done) return;
    this.done = true;
    this.error = error;
    this.onerror?.();
    this.onabort?.();
    this.finish();
  }
}

/** One connection to the database. After close() every transaction throws, as in the browser. */
class FakeConnection {
  readonly objectStoreNames = { contains: (name: string) => this.fake.stores.has(name) };
  onversionchange: Handler = null;
  onclose: Handler = null;
  private closed = false;

  constructor(private readonly fake: FakeIndexedDb) {}

  createObjectStore(name: string): void { this.fake.stores.add(name); }
  transaction(_name: string, mode: string): FakeTransaction {
    if (this.closed) throw new Error('InvalidStateError: connection is closed');
    return new FakeTransaction(this.fake, mode);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  get isClosed(): boolean { return this.closed; }
}

export class FakeIndexedDb {
  /** Committed entries: one IndexedDB origin, shared by every open of the same fake. */
  data = new Map<string, string>();
  stores = new Set<string>();
  /** The next write request fails and aborts its transaction. */
  failWrite: Error | null = null;
  /** Every open fails. */
  failOpen: Error | null = null;
  /** Successful opens (connections), for reconnect checks. */
  opens = 0;
  /** Transactions queue behind this chain. */
  gate: Promise<void> = Promise.resolve();
  private connections: FakeConnection[] = [];

  open(_name: string, _version?: number): FakeRequest {
    const req = new FakeRequest();
    queueMicrotask(() => {
      if (this.failOpen) { req.error = this.failOpen; req.onerror?.(); return; }
      const connection = new FakeConnection(this);
      this.connections.push(connection);
      this.opens++;
      req.result = connection;
      (req as unknown as { onupgradeneeded?: Handler }).onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  }

  /** Another context asks for a version change: every open connection gets versionchange and should close. */
  versionChange(): void {
    for (const connection of this.connections) if (!connection.isClosed) connection.onversionchange?.();
  }

  /** The factory as the plugin receives it (window.indexedDB). */
  asFactory(): Pick<IDBFactory, 'open'> { return this as unknown as Pick<IDBFactory, 'open'>; }
}
