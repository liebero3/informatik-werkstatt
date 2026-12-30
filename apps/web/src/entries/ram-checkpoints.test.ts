import { describe, expect, it, vi } from "vitest";
import {
  MAX_RAM_CHECKPOINTS,
  restoreRamCheckpoint,
  saveRamCheckpoint,
  type RamCheckpointStore,
} from "./ram-checkpoints.js";

describe("ram-checkpoints — strictly in-memory session checkpoints (0 browser storage)", () => {
  it("saves named & timestamped checkpoints newest-first and clones immutably on restore", () => {
    let store: RamCheckpointStore = { nextSeq: 1, items: [] };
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

    const javaList = store.items.filter((cp) => cp.moduleKind === "java");
    expect(javaList.map((cp) => cp.label)).toEqual(["Vor Umbau", first.checkpoint.label]);

    const restored = restoreRamCheckpoint(store, first.checkpoint.id);
    expect(restored?.files).toEqual([{ path: "Main.java", content: "v1" }]);

    // Mutating restored files must not alter stored checkpoint
    (restored!.files[0] as { content: string }).content = "changed-after-restore";
    const restoredAgain = restoreRamCheckpoint(store, first.checkpoint.id);
    expect(restoredAgain?.files[0]!.content).toBe("v1");
    expect(restoreRamCheckpoint(store, "nonexistent-id")).toBeNull();
  });

  it("enforces MAX_RAM_CHECKPOINTS eviction cap in memory", () => {
    let store: RamCheckpointStore = { nextSeq: 1, items: [] };
    for (let i = 1; i <= MAX_RAM_CHECKPOINTS + 5; i += 1) {
      store = saveRamCheckpoint(store, {
        moduleKind: "python",
        activeFilePath: "main.py",
        files: [{ path: "main.py", content: `x = ${i}` }],
        label: `Step ${i}`,
      }).store;
    }

    expect(store.items).toHaveLength(MAX_RAM_CHECKPOINTS);
    expect(store.items[0]!.label).toBe(`Step ${MAX_RAM_CHECKPOINTS + 5}`);
    expect(store.items.at(-1)!.label).toBe("Step 6");
  });

  it("writes 0 bytes to localStorage, sessionStorage, or IndexedDB (safe on sharedDevice)", () => {
    const localSetItem = vi.fn();
    const sessionSetItem = vi.fn();
    const idbOpen = vi.fn();
    vi.stubGlobal("localStorage", { setItem: localSetItem, getItem: vi.fn() });
    vi.stubGlobal("sessionStorage", { setItem: sessionSetItem, getItem: vi.fn() });
    vi.stubGlobal("indexedDB", { open: idbOpen });
    try {
      const saved = saveRamCheckpoint(
        { nextSeq: 1, items: [] },
        {
          moduleKind: "java",
          activeFilePath: "Main.java",
          files: [{ path: "Main.java", content: "class Main {}" }],
          label: "Checkpoint 1",
        },
      );
      expect(restoreRamCheckpoint(saved.store, saved.checkpoint.id)?.label).toBe("Checkpoint 1");
      expect(localSetItem).not.toHaveBeenCalled();
      expect(sessionSetItem).not.toHaveBeenCalled();
      expect(idbOpen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
