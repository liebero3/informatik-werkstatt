import type { TextOrigin } from "@oide/contracts";

/**
 * Unsaved file snapshot tracked by a `DirtyJournal`.
 */
export interface DirtyJournalEntry {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly content: string;
  /** The text of the server at `expectedVersion`; missing in entries of older versions. */
  readonly savedContent?: string;
  readonly expectedVersion: number;
  readonly clientSessionId: string;
  readonly clientSeq: number;
  /** Earlier pages whose unsaved text is part of `content`. */
  readonly formerOrigins?: readonly TextOrigin[];
  readonly updatedAt: number;
}

/**
 * Policy-driven dirty file journal abstraction.
 * - `MemoryOnlyDirtyJournal`: 0 bytes written to browser storage (`sharedDevice === true`).
 * - `IndexedDbDirtyJournal`: user-scoped IndexedDB persistence (`sharedDevice === false`).
 */
export interface DirtyJournal {
  readonly isPersistent: boolean;
  put(entry: DirtyJournalEntry): Promise<void>;
  get(workspaceId: string, fileId: string): Promise<DirtyJournalEntry | undefined>;
  delete(workspaceId: string, fileId: string): Promise<void>;
  listForWorkspace(workspaceId: string): Promise<readonly DirtyJournalEntry[]>;
  listAll(): Promise<readonly DirtyJournalEntry[]>;
  clearAll(): Promise<void>;
}

/**
 * Minimal DOM-compatible structural interfaces for IndexedDB so `@oide/client-core`
 * compiles with zero DOM/UI dependencies and can be tested in Node 26 without jsdom.
 */
export interface IndexedDbRequestLike<T = unknown> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface IndexedDbOpenRequestLike extends IndexedDbRequestLike<IndexedDbDatabaseLike> {
  onupgradeneeded: ((event: unknown) => void) | null;
}

export interface IndexedDbObjectStoreLike {
  put(value: unknown): IndexedDbRequestLike<unknown>;
  get(key: string): IndexedDbRequestLike<unknown>;
  delete(key: string): IndexedDbRequestLike<unknown>;
  getAll(): IndexedDbRequestLike<readonly unknown[]>;
  clear(): IndexedDbRequestLike<unknown>;
}

export interface IndexedDbTransactionLike {
  objectStore(name: string): IndexedDbObjectStoreLike;
  /** Missing in very old browsers. */
  commit?(): void;
  oncomplete: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onabort: ((event: unknown) => void) | null;
  readonly error: unknown;
}

export interface IndexedDbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { keyPath?: string }): IndexedDbObjectStoreLike;
  transaction(storeName: string, mode?: "readonly" | "readwrite"): IndexedDbTransactionLike;
  close(): void;
}

export interface IndexedDbFactoryLike {
  open(name: string, version?: number): IndexedDbOpenRequestLike;
}

const KEY_SEPARATOR = "\u0000";
const STORE_NAME = "dirty_files";
const DB_VERSION = 1;

function makeCompositeKey(workspaceId: string, fileId: string): string {
  return `${workspaceId}${KEY_SEPARATOR}${fileId}`;
}

/**
 * Returns the canonical user-scoped IndexedDB database name for dirty journals.
 */
export function dirtyJournalDbName(userId: string): string {
  return `oide-dirty-v1:${userId}`;
}

/**
 * Strictly in-memory `DirtyJournal` implementation.
 * Guarantees 0 bytes written to `IndexedDB`, `localStorage`, `sessionStorage`, or `CacheStorage`.
 */
export class MemoryOnlyDirtyJournal implements DirtyJournal {
  readonly isPersistent = false as const;
  private readonly entries = new Map<string, DirtyJournalEntry>();

  async put(entry: DirtyJournalEntry): Promise<void> {
    this.entries.set(makeCompositeKey(entry.workspaceId, entry.fileId), { ...entry });
  }

  async get(workspaceId: string, fileId: string): Promise<DirtyJournalEntry | undefined> {
    const found = this.entries.get(makeCompositeKey(workspaceId, fileId));
    return found !== undefined ? { ...found } : undefined;
  }

  async delete(workspaceId: string, fileId: string): Promise<void> {
    this.entries.delete(makeCompositeKey(workspaceId, fileId));
  }

  async listForWorkspace(workspaceId: string): Promise<readonly DirtyJournalEntry[]> {
    const result: DirtyJournalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.workspaceId === workspaceId) {
        result.push({ ...entry });
      }
    }
    return result;
  }

  async listAll(): Promise<readonly DirtyJournalEntry[]> {
    return Array.from(this.entries.values(), (entry) => ({ ...entry }));
  }

  async clearAll(): Promise<void> {
    this.entries.clear();
  }
}

interface StoredDirtyRecord extends DirtyJournalEntry {
  readonly key: string;
}

function stripKey(record: StoredDirtyRecord): DirtyJournalEntry {
  return {
    workspaceId: record.workspaceId,
    fileId: record.fileId,
    content: record.content,
    ...(record.savedContent !== undefined ? { savedContent: record.savedContent } : {}),
    expectedVersion: record.expectedVersion,
    clientSessionId: record.clientSessionId,
    clientSeq: record.clientSeq,
    ...(record.formerOrigins !== undefined ? { formerOrigins: record.formerOrigins } : {}),
    updatedAt: record.updatedAt,
  };
}

function awaitRequest<T>(request: IndexedDbRequestLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("IndexedDB request failed"));
    };
  });
}

function awaitTransaction(tx: IndexedDbTransactionLike): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      resolve();
    };
    tx.onerror = () => {
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    };
    tx.onabort = () => {
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    };
  });
}

/**
 * User-scoped IndexedDB `DirtyJournal` (`oide-dirty-v1:<userId>`) for 1:1 devices.
 * Never instantiated when `sharedDevice === true`.
 */
export class IndexedDbDirtyJournal implements DirtyJournal {
  readonly isPersistent = true as const;
  readonly dbName: string;
  private readonly idbFactory: IndexedDbFactoryLike;
  private dbPromise: Promise<IndexedDbDatabaseLike> | null = null;

  constructor(userId: string, idbFactory: IndexedDbFactoryLike) {
    if (userId.trim().length === 0) {
      throw new Error("IndexedDbDirtyJournal requires a non-empty userId");
    }
    this.dbName = dirtyJournalDbName(userId);
    this.idbFactory = idbFactory;
  }

  private openDb(): Promise<IndexedDbDatabaseLike> {
    if (this.dbPromise === null) {
      this.dbPromise = new Promise<IndexedDbDatabaseLike>((resolve, reject) => {
        const request = this.idbFactory.open(this.dbName, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "key" });
          }
        };
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          this.dbPromise = null;
          reject(request.error ?? new Error(`Failed to open IndexedDB '${this.dbName}'`));
        };
      });
    }
    return this.dbPromise;
  }

  async put(entry: DirtyJournalEntry): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const record: StoredDirtyRecord = {
      ...entry,
      key: makeCompositeKey(entry.workspaceId, entry.fileId),
    };
    store.put(record);
    // Otherwise the last key is lost if the page is closed before the browser commits by itself.
    tx.commit?.();
    await awaitTransaction(tx);
  }

  async get(workspaceId: string, fileId: string): Promise<DirtyJournalEntry | undefined> {
    const db = await this.openDb();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const raw = (await awaitRequest(
      store.get(makeCompositeKey(workspaceId, fileId)),
    )) as StoredDirtyRecord | undefined;
    return raw !== undefined ? stripKey(raw) : undefined;
  }

  async delete(workspaceId: string, fileId: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.delete(makeCompositeKey(workspaceId, fileId));
    await awaitTransaction(tx);
  }

  async listForWorkspace(workspaceId: string): Promise<readonly DirtyJournalEntry[]> {
    const all = await this.listAll();
    return all.filter((entry) => entry.workspaceId === workspaceId);
  }

  async listAll(): Promise<readonly DirtyJournalEntry[]> {
    const db = await this.openDb();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const rawList = (await awaitRequest(store.getAll())) as readonly StoredDirtyRecord[];
    return rawList.map(stripKey);
  }

  async clearAll(): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.clear();
    await awaitTransaction(tx);
  }

  async close(): Promise<void> {
    if (this.dbPromise !== null) {
      const db = await this.dbPromise;
      db.close();
      this.dbPromise = null;
    }
  }
}

export interface CreateDirtyJournalOptions {
  readonly sharedDevice: boolean;
  readonly userId?: string;
  readonly idbFactory?: IndexedDbFactoryLike | null;
}

/**
 * Policy factory for `DirtyJournal`.
 * Hard security invariant: when `sharedDevice === true`, ALWAYS returns
 * `MemoryOnlyDirtyJournal` and NEVER touches `idbFactory`.
 */
export function createDirtyJournal(options: CreateDirtyJournalOptions): DirtyJournal {
  if (options.sharedDevice) {
    return new MemoryOnlyDirtyJournal();
  }

  if (
    options.idbFactory !== undefined &&
    options.idbFactory !== null &&
    options.userId !== undefined &&
    options.userId.trim().length > 0
  ) {
    return new IndexedDbDirtyJournal(options.userId, options.idbFactory);
  }

  return new MemoryOnlyDirtyJournal();
}
