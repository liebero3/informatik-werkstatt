import { describe, expect, it, vi } from "vitest";
import {
  MAX_RAM_CHECKPOINTS,
  clearRamCheckpoints,
  createEmptyRamCheckpointStore,
  deleteRamCheckpoint,
  listRamCheckpoints,
  restoreRamCheckpoint,
  saveRamCheckpoint,
} from "./ram-checkpoints.js";

describe("ram-checkpoints — strictly in-memory session checkpoints (0 browser storage)", () => {
  it("saves named & timestamped checkpoints, lists newest-first, and clones immutably on restore", () => {
    let store = createEmptyRamCheckpointStore();
    const mutableFiles = [{ path: "Main.java", content: "v1" }];

    const first = saveRamCheckpoint(store, {
      moduleKind: "java",
      activeFilePath: "Main.java",
      files: mutableFiles,
      now: new Date("2026-12-29T10:15:30.000Z"),
    });
    store = first.store;
    expect(first.checkpoint.label).toMatch(/^Stand #1 \(/);

    // Mutating original array afterwards must not corrupt the saved checkpoint
    mutableFiles[0]!.content = "mutated";

    const second = saveRamCheckpoint(store, {
      moduleKind: "java",
      activeFilePath: "Helper.java",
      files: [
        { path: "Main.java", content: "v2" },
        { path: "Helper.java", content: "class Helper {}" },
      ],
      label: "Vor Umbau",
      now: new Date("2026-12-29T10:20:00.000Z"),
    });
    store = second.store;

    const sqlSnap = saveRamCheckpoint(store, {
      moduleKind: "sql",
      activeFilePath: "query.sql",
      files: [{ path: "query.sql", content: "SELECT 1;" }],
    });
    store = sqlSnap.store;

    const javaList = listRamCheckpoints(store, "java");
    expect(javaList.map((cp) => cp.label)).toEqual(["Vor Umbau", first.checkpoint.label]);

    const restored = restoreRamCheckpoint(store, first.checkpoint.id);
    expect(restored?.files).toEqual([{ path: "Main.java", content: "v1" }]);

    // Mutating restored files must not alter stored checkpoint
    (restored!.files[0] as { content: string }).content = "changed-after-restore";
    const restoredAgain = restoreRamCheckpoint(store, first.checkpoint.id);
    expect(restoredAgain?.files[0]!.content).toBe("v1");
  });

  it("supports deleting individual checkpoints, clearing per-module or globally, and enforces RAM cap", () => {
    let store = createEmptyRamCheckpointStore();
    for (let i = 1; i <= MAX_RAM_CHECKPOINTS + 5; i += 1) {
      store = saveRamCheckpoint(store, {
        moduleKind: "python",
        activeFilePath: "main.py",
        files: [{ path: "main.py", content: `x = ${i}` }],
        label: `Step ${i}`,
      }).store;
    }

    expect(listRamCheckpoints(store, "python")).toHaveLength(MAX_RAM_CHECKPOINTS);
    expect(listRamCheckpoints(store, "python")[0]!.label).toBe(
      `Step ${MAX_RAM_CHECKPOINTS + 5}`,
    );

    const newestId = listRamCheckpoints(store, "python")[0]!.id;
    store = deleteRamCheckpoint(store, newestId);
    expect(restoreRamCheckpoint(store, newestId)).toBeNull();

    store = saveRamCheckpoint(store, {
      moduleKind: "sql",
      activeFilePath: "query.sql",
      files: [{ path: "query.sql", content: "SELECT 2;" }],
    }).store;

    store = clearRamCheckpoints(store, "python");
    expect(listRamCheckpoints(store, "python")).toHaveLength(0);
    expect(listRamCheckpoints(store, "sql")).toHaveLength(1);

    store = clearRamCheckpoints(store);
    expect(listRamCheckpoints(store)).toHaveLength(0);
  });

  it("writes 0 bytes to localStorage, sessionStorage, or IndexedDB (safe on sharedDevice)", () => {
    const localSetItem = vi.fn();
    const sessionSetItem = vi.fn();
    const idbOpen = vi.fn();
    vi.stubGlobal("localStorage", { setItem: localSetItem, getItem: vi.fn() });
    vi.stubGlobal("sessionStorage", { setItem: sessionSetItem, getItem: vi.fn() });
    vi.stubGlobal("indexedDB", { open: idbOpen });
    try {
      const saved = saveRamCheckpoint(createEmptyRamCheckpointStore(), {
        moduleKind: "java",
        activeFilePath: "Main.java",
        files: [{ path: "Main.java", content: "class Main {}" }],
        label: "Checkpoint 1",
      });
      expect(restoreRamCheckpoint(saved.store, saved.checkpoint.id)?.label).toBe("Checkpoint 1");
      expect(localSetItem).not.toHaveBeenCalled();
      expect(sessionSetItem).not.toHaveBeenCalled();
      expect(idbOpen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
