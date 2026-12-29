import { describe, expect, it, vi } from "vitest";
import {
  IndexedDbDirtyJournal,
  MemoryOnlyDirtyJournal,
  createDirtyJournal,
  dirtyJournalDbName,
  type DirtyJournalEntry,
  type IndexedDbDatabaseLike,
  type IndexedDbFactoryLike,
  type IndexedDbObjectStoreLike,
  type IndexedDbOpenRequestLike,
  type IndexedDbRequestLike,
  type IndexedDbTransactionLike,
} from "./dirty-journal.js";

function createFakeIdbFactory(): {
  factory: IndexedDbFactoryLike;
  openSpy: ReturnType<typeof vi.fn>;
  databases: Map<string, Map<string, unknown>>;
  steps: readonly string[];
} {
  const databases = new Map<string, Map<string, unknown>>();

  function makeRequest<T>(value: T): IndexedDbRequestLike<T> {
    const req: IndexedDbRequestLike<T> = {
      result: value,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      req.onsuccess?.({});
    });
    return req;
  }

  const steps: string[] = [];
  const openSpy = vi.fn((name: string, _version?: number): IndexedDbOpenRequestLike => {
    let storeMap = databases.get(name);
    const needsUpgrade = storeMap === undefined;
    if (storeMap === undefined) {
      storeMap = new Map<string, unknown>();
      databases.set(name, storeMap);
    }

    const activeStore = storeMap;
    let storeCreated = !needsUpgrade;

    const makeObjectStore = (): IndexedDbObjectStoreLike => ({
      put(value: unknown) {
        const record = value as { key: string };
        activeStore.set(record.key, structuredClone(value));
        steps.push("put");
        return makeRequest(record.key);
      },
      get(key: string) {
        const value = activeStore.get(key);
        return makeRequest(value !== undefined ? structuredClone(value) : undefined);
      },
      delete(key: string) {
        activeStore.delete(key);
        return makeRequest(undefined);
      },
      getAll() {
        return makeRequest(
          Array.from(activeStore.values(), (entry) => structuredClone(entry)),
        );
      },
      clear() {
        activeStore.clear();
        return makeRequest(undefined);
      },
    });

    const db: IndexedDbDatabaseLike = {
      objectStoreNames: {
        contains(_storeName: string) {
          return storeCreated;
        },
      },
      createObjectStore(_storeName: string) {
        storeCreated = true;
        return makeObjectStore();
      },
      transaction(_storeName: string): IndexedDbTransactionLike {
        const tx: IndexedDbTransactionLike = {
          objectStore() {
            return makeObjectStore();
          },
          commit() {
            steps.push("commit");
          },
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
        };
        queueMicrotask(() => {
          tx.oncomplete?.({});
        });
        return tx;
      },
      close() {},
    };

    const openReq: IndexedDbOpenRequestLike = {
      result: db,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };

    queueMicrotask(() => {
      if (needsUpgrade) {
        openReq.onupgradeneeded?.({});
      }
      openReq.onsuccess?.({});
    });

    return openReq;
  });

  return {
    factory: { open: openSpy },
    openSpy,
    databases,
    steps,
  };
}

const SAMPLE_ENTRY: DirtyJournalEntry = {
  workspaceId: "ws_1",
  fileId: "file_main",
  content: "public class Main {}",
  savedContent: "public class Main",
  expectedVersion: 3,
  clientSessionId: "sess_1",
  clientSeq: 1,
  updatedAt: 1_700_000_000_000,
};

describe("DirtyJournal", () => {
  it("HARD INVARIANT: sharedDevice=true ALWAYS returns MemoryOnlyDirtyJournal and NEVER touches idbFactory (0 calls, 0 bytes)", async () => {
    const fakeIdb = createFakeIdbFactory();

    const journal = createDirtyJournal({
      sharedDevice: true,
      userId: "usr_grade6",
      idbFactory: fakeIdb.factory,
    });

    expect(journal).toBeInstanceOf(MemoryOnlyDirtyJournal);
    expect(journal.isPersistent).toBe(false);

    await journal.put(SAMPLE_ENTRY);
    expect(await journal.get("ws_1", "file_main")).toEqual(SAMPLE_ENTRY);
    expect(await journal.listForWorkspace("ws_1")).toHaveLength(1);
    await journal.delete("ws_1", "file_main");
    expect(await journal.get("ws_1", "file_main")).toBeUndefined();

    // 0 calls to IndexedDB, 0 databases created!
    expect(fakeIdb.openSpy).not.toHaveBeenCalled();
    expect(fakeIdb.databases.size).toBe(0);
  });

  it("uses user-scoped IndexedDbDirtyJournal (oide-dirty-v1:<userId>) when sharedDevice=false", async () => {
    const fakeIdb = createFakeIdbFactory();

    const journal = createDirtyJournal({
      sharedDevice: false,
      userId: "usr_q1_anna",
      idbFactory: fakeIdb.factory,
    });

    expect(journal).toBeInstanceOf(IndexedDbDirtyJournal);
    expect(journal.isPersistent).toBe(true);

    await journal.put(SAMPLE_ENTRY);
    await journal.put({
      ...SAMPLE_ENTRY,
      workspaceId: "ws_2",
      fileId: "file_other",
      content: "print(42)",
    });

    expect(fakeIdb.openSpy).toHaveBeenCalledWith(
      dirtyJournalDbName("usr_q1_anna"),
      1,
    );
    expect(dirtyJournalDbName("usr_q1_anna")).toBe("oide-dirty-v1:usr_q1_anna");

    expect(await journal.get("ws_1", "file_main")).toEqual(SAMPLE_ENTRY);
    expect(await journal.listForWorkspace("ws_1")).toHaveLength(1);
    expect(await journal.listAll()).toHaveLength(2);

    await journal.delete("ws_1", "file_main");
    expect(await journal.get("ws_1", "file_main")).toBeUndefined();

    await journal.clearAll();
    expect(await journal.listAll()).toHaveLength(0);
  });

  it("commits at once, so the last key is kept if the page closes right after it", async () => {
    const fakeIdb = createFakeIdbFactory();
    const journal = createDirtyJournal({
      sharedDevice: false,
      userId: "student_7",
      idbFactory: fakeIdb.factory,
    });

    await journal.put(SAMPLE_ENTRY);

    expect(fakeIdb.steps).toEqual(["put", "commit"]);
  });

  it("falls back safely to MemoryOnlyDirtyJournal when idbFactory is unavailable", () => {
    const journal = createDirtyJournal({
      sharedDevice: false,
      userId: "usr_1",
      idbFactory: null,
    });

    expect(journal).toBeInstanceOf(MemoryOnlyDirtyJournal);
    expect(journal.isPersistent).toBe(false);
  });
});
