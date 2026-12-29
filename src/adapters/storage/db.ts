const DB_NAME = 'conquestoria';
const DB_VERSION = 1;
const STORE_NAME = 'saves';

type DbConnectionState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'opening'; readonly promise: Promise<IDBDatabase> }
  | { readonly kind: 'open'; readonly db: IDBDatabase };

const CLOSED_DB_CONNECTION: DbConnectionState = { kind: 'closed' };

export type DbWriteOp =
  | { type: 'put'; key: string; value: unknown }
  | { type: 'delete'; key: string };

export interface DbClient {
  dbGet<T>(key: string): Promise<T | undefined>;
  dbBatch(ops: readonly DbWriteOp[]): Promise<void>;
  dbPut<T>(key: string, value: T): Promise<void>;
  dbDelete(key: string): Promise<void>;
  dbGetAllKeys(): Promise<string[]>;
}

function isClosedConnectionError(error: unknown): boolean {
  return typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'InvalidStateError';
}

function describeOps(ops: readonly DbWriteOp[]): string {
  // Keys only -- never values, which are whole game states.
  return ops.map(op => `${op.type}:${op.key}`).join(', ');
}

function describeError(error: unknown): string {
  if (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

export function createDbClient(options: { readonly indexedDB?: IDBFactory } = {}): DbClient {
  let persistRequested = false;
  let connection: DbConnectionState = CLOSED_DB_CONNECTION;

  function invalidateConnection(db: IDBDatabase): void {
    if (connection.kind === 'open' && connection.db === db) {
      connection = CLOSED_DB_CONNECTION;
    }
  }

  function requestPersistentStorage(): void {
    if (persistRequested) return;
    persistRequested = true;
    // Fire-and-forget — don't block DB operations
    // Insecure contexts and older browsers have no storage manager.
    const host: { readonly storage?: Partial<StorageManager> } = navigator;
    if (host.storage?.persist) {
      host.storage.persist().then(granted => {
        console.log(granted ? '[save] Persistent storage granted' : '[save] Persistent storage denied — saves may be evicted');
      }).catch(() => { /* not supported */ });
    }
  }

  function openDB(): Promise<IDBDatabase> {
    if (connection.kind === 'open') {
      return Promise.resolve(connection.db);
    }
    if (connection.kind === 'opening') {
      return connection.promise;
    }

    requestPersistentStorage();

    type OpenRequestState = 'pending' | 'settled';
    let openState: OpenRequestState = 'pending';
    const currentOpenState = (): OpenRequestState => openState;

    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const idbFactory = options.indexedDB ?? indexedDB;
      const request = idbFactory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const opened = request.result;
        if (openState !== 'pending') {
          opened.close();
          return;
        }
        openState = 'settled';
        connection = { kind: 'open', db: opened };
        // Clear cache if connection is closed unexpectedly
        opened.onclose = () => invalidateConnection(opened);
        // Another tab upgrading the DB must not be blocked by this connection.
        opened.onversionchange = () => {
          invalidateConnection(opened);
          opened.close();
        };
        resolve(opened);
      };
      request.onerror = () => {
        if (openState !== 'pending') return;
        openState = 'settled';
        if (connection.kind === 'opening' && connection.promise === opening) {
          connection = CLOSED_DB_CONNECTION;
        }
        reject(request.error);
      };
      request.onblocked = () => {
        if (openState !== 'pending') return;
        openState = 'settled';
        if (connection.kind === 'opening' && connection.promise === opening) {
          connection = CLOSED_DB_CONNECTION;
        }
        reject(new Error('IndexedDB open blocked by another tab or open connection'));
      };
    });

    if (currentOpenState() === 'pending') {
      connection = { kind: 'opening', promise: opening };
    }
    return opening;
  }

  function runReadTransaction<T>(
    db: IDBDatabase,
    createRequest: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      type TransactionState = 'pending' | 'settled';
      let txState: TransactionState = 'pending';
      const finish = (cb: () => void): void => {
        if (txState !== 'pending') return;
        txState = 'settled';
        cb();
      };
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        tx.onabort = () => finish(() => reject(tx.error ?? new Error('IndexedDB read transaction aborted')));
        tx.onerror = () => finish(() => reject(tx.error ?? new Error('IndexedDB read transaction error')));
        const store = tx.objectStore(STORE_NAME);
        const request = createRequest(store);
        request.onsuccess = () => finish(() => resolve(request.result));
        request.onerror = () => finish(() => reject(request.error));
      } catch (error) {
        if (isClosedConnectionError(error)) {
          invalidateConnection(db);
        }
        finish(() => reject(error));
      }
    });
  }

  async function dbRead<T>(createRequest: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await openDB();
    try {
      return await runReadTransaction(db, createRequest);
    } catch (error) {
      if (!isClosedConnectionError(error)) throw error;
      invalidateConnection(db);
      const reopened = await openDB();
      return runReadTransaction(reopened, createRequest);
    }
  }

  /**
   * Applies every op in ONE readwrite transaction. The returned promise settles
   * only on the transaction itself: it resolves on `oncomplete` (the commit) and
   * rejects on `onabort`/`onerror`. A request's `onsuccess` only means the
   * request was accepted -- the transaction can still abort afterwards (quota,
   * eviction, closed connection), so it is never treated as durability.
   *
   * The transaction is opened and all ops are enqueued synchronously, right after
   * the (already awaited) connection is obtained, so the transaction is still
   * active when the requests are placed.
   */
  function runWriteBatch(db: IDBDatabase, ops: readonly DbWriteOp[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      type TransactionState = 'pending' | 'settled';
      let txState: TransactionState = 'pending';
      const fail = (cause: unknown): void => {
        if (txState !== 'pending') return;
        txState = 'settled';
        reject(new Error(`IndexedDB write failed [${describeOps(ops)}]: ${describeError(cause)}`, { cause }));
      };
      let tx: IDBTransaction | undefined;
      try {
        const created = db.transaction(STORE_NAME, 'readwrite');
        tx = created;
        created.oncomplete = () => {
          if (txState !== 'pending') return;
          txState = 'settled';
          resolve();
        };
        created.onabort = () => fail(created.error ?? new Error('transaction aborted'));
        created.onerror = () => fail(created.error ?? new Error('transaction error'));
        const store = created.objectStore(STORE_NAME);
        for (const op of ops) {
          // request.onsuccess/onerror are intentionally unused: the transaction
          // is the only completion boundary. A failed request aborts the tx.
          if (op.type === 'put') store.put(op.value, op.key);
          else store.delete(op.key);
        }
      } catch (error) {
        // Synchronous construction failure (closed connection, DataCloneError,
        // inactive transaction). An already-created tx is aborted so nothing of a
        // half-enqueued batch can commit.
        if (isClosedConnectionError(error)) {
          invalidateConnection(db);
        }
        fail(error);
        try { tx?.abort(); } catch { /* already finished */ }
      }
    });
  }

  async function dbBatch(ops: readonly DbWriteOp[]): Promise<void> {
    if (ops.length === 0) return;
    const db = await openDB();
    try {
      return await runWriteBatch(db, ops);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (!isClosedConnectionError(error) && !isClosedConnectionError(cause)) throw error;
      invalidateConnection(db);
      const reopened = await openDB();
      return runWriteBatch(reopened, ops);
    }
  }

  return {
    dbGet: <T>(key: string) => dbRead(store => store.get(key) as IDBRequest<T | undefined>),
    dbBatch,
    dbPut: <T>(key: string, value: T) => dbBatch([{ type: 'put', key, value }]),
    dbDelete: (key: string) => dbBatch([{ type: 'delete', key }]),
    dbGetAllKeys: () => dbRead(store => store.getAllKeys() as IDBRequest<string[]>),
  };
}

const defaultDbClient = createDbClient();

export function dbGet<T>(key: string): Promise<T | undefined> {
  return defaultDbClient.dbGet<T>(key);
}

export function dbBatch(ops: readonly DbWriteOp[]): Promise<void> {
  return defaultDbClient.dbBatch(ops);
}

export function dbPut<T>(key: string, value: T): Promise<void> {
  return defaultDbClient.dbPut(key, value);
}

export function dbDelete(key: string): Promise<void> {
  return defaultDbClient.dbDelete(key);
}

export function dbGetAllKeys(): Promise<string[]> {
  return defaultDbClient.dbGetAllKeys();
}
