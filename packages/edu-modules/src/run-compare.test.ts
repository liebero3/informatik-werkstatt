import { describe, expect, it } from "vitest";
import { StageMode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  clearPinnedRunSnapshots,
  compareRunOutputs,
  compareSqlResults,
  compareStageRuns,
  computeSourceDiff,
  createPinnedRunSnapshot,
  MAX_COMPARE_OUTPUT_CHARS,
  MAX_PINNED_RUN_SNAPSHOTS,
  pinRunSnapshot,
  removePinnedRunSnapshot,
} from "./run-compare.js";

describe("run-compare shared comparison engine (Issue #122)", () => {
  it("caps output size and bounds pinned RAM snapshots cleanly", () => {
    const hugeOut = "A".repeat(MAX_COMPARE_OUTPUT_CHARS + 500);
    const snap = createPinnedRunSnapshot({
      id: "r1",
      workspace: "java",
      exitStatus: "ok",
      files: [{ path: "Main.java", content: "class Main {}" }],
      stdout: hugeOut,
      stdinLines: ["Anna", "16"],
    });

    expect(snap.stdout.length).toBe(MAX_COMPARE_OUTPUT_CHARS);
    expect(snap.stdoutTruncated).toBe(true);
    expect(snap.stdinLines).toEqual(["Anna", "16"]);

    let list = clearPinnedRunSnapshots();
    for (let i = 1; i <= MAX_PINNED_RUN_SNAPSHOTS + 3; i += 1) {
      list = pinRunSnapshot(
        list,
        createPinnedRunSnapshot({
          id: `run-${i}`,
          workspace: "python",
          exitStatus: "ok",
          files: [{ path: "main.py", content: `print(${i})` }],
          stdout: `${i}\n`,
        }),
      );
    }

    expect(list.length).toBe(MAX_PINNED_RUN_SNAPSHOTS);
    expect(list[0]?.id).toBe(`run-${4}`);
    expect(list[list.length - 1]?.id).toBe(`run-${MAX_PINNED_RUN_SNAPSHOTS + 3}`);

    const afterRemove = removePinnedRunSnapshot(list, "run-5");
    expect(afterRemove.some((s) => s.id === "run-5")).toBe(false);
  });

  it("highlights the first differing line and column and flags mismatched stdin", () => {
    const baseline = createPinnedRunSnapshot({
      id: "base",
      workspace: "java",
      exitStatus: "ok",
      files: [{ path: "Main.java", content: "System.out.println(42);" }],
      stdinLines: ["Anna"],
      stdout: "Zeile 1\nSumme = 55\nFertig\n",
    });

    const sameInputDiff = compareRunOutputs(baseline, {
      exitStatus: "ok",
      stdinLines: ["Anna"],
      stdout: "Zeile 1\nSumme = 45\nFertig\n",
    });

    expect(sameInputDiff.identical).toBe(false);
    expect(sameInputDiff.inputsMatch).toBe(true);
    expect(sameInputDiff.comparable).toBe(true);
    expect(sameInputDiff.warningDe).toBeNull();
    expect(sameInputDiff.firstDeviation?.lineNumber).toBe(2);
    expect(sameInputDiff.firstDeviation?.column).toBe(9);
    expect(sameInputDiff.firstDeviation?.summaryDe).toContain("Zeile 2");

    const mismatchedInputDiff = compareRunOutputs(baseline, {
      exitStatus: "ok",
      stdinLines: ["Ben"],
      stdout: "Zeile 1\nSumme = 55\nFertig\n",
    });
    expect(mismatchedInputDiff.inputsMatch).toBe(false);
    expect(mismatchedInputDiff.comparable).toBe(false);
    expect(mismatchedInputDiff.warningDe).toContain("Unterschiedliche Eingaben");
  });

  it("computes read-only source diffs across files without mutating inputs", () => {
    const diffs = computeSourceDiff(
      [{ path: "main.py", content: "s = 0\nfor i in range(1, 11):\n    s += i\nprint(s)\n" }],
      [{ path: "main.py", content: "s = 0\nfor i in range(1, 10):\n    s += i\nprint(s)\n" }],
    );

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.identical).toBe(false);
    expect(diffs[0]?.removedCount).toBe(1);
    expect(diffs[0]?.addedCount).toBe(1);
    expect(diffs[0]?.lines.some((l) => l.kind === "removed" && l.text.includes("range(1, 11)"))).toBe(true);
    expect(diffs[0]?.lines.some((l) => l.kind === "added" && l.text.includes("range(1, 10)"))).toBe(true);
  });

  it("compares Turtle/Stage command batches and reports the first differing drawing command", () => {
    const p1: CommandBatchPacket = {
      kind: "stage:batch",
      runId: 1,
      mode: StageMode.Turtle,
      startSeq: 0,
      endSeq: 2,
      ops: new Int32Array([1, 2]),
      floats: new Float32Array([50, 90]),
      strings: [],
      anchors: [],
      usedInputsMask: 0,
    };
    const p2: CommandBatchPacket = {
      kind: "stage:batch",
      runId: 2,
      mode: StageMode.Turtle,
      startSeq: 0,
      endSeq: 2,
      ops: new Int32Array([1, 2]),
      floats: new Float32Array([50, 120]),
      strings: [],
      anchors: [],
      usedInputsMask: 0,
    };

    const same = compareStageRuns([p1], [p1]);
    expect(same.identical).toBe(true);
    expect(same.firstDiffCommandIndex).toBeNull();

    const diff = compareStageRuns([p1], [p2]);
    expect(diff.identical).toBe(false);
    expect(diff.firstDiffCommandIndex).toBe(2);
    expect(diff.summaryDe).toContain("#2");
  });

  it("compares SQL results with column mapping, key-based matching, and added/removed/changed rows", () => {
    const baseline = {
      columns: ["id", "name", "punkte"],
      rows: [
        [1, "Anna", 12],
        [2, "Ben", 10],
        [3, "Clara", 14],
      ],
    };
    const current = {
      columns: ["id", "name", "punkte"],
      rows: [
        [1, "Anna", 12],
        [2, "Ben", 15],
        [4, "David", 11],
      ],
    };

    const byKey = compareSqlResults(baseline, current, { keyColumn: "id" });
    expect(byKey.comparable).toBe(true);
    expect(byKey.identical).toBe(false);
    expect(byKey.unchangedRowCount).toBe(1);
    expect(byKey.changedRowCount).toBe(1);
    expect(byKey.addedRowCount).toBe(1);
    expect(byKey.removedRowCount).toBe(1);
    expect(byKey.firstDeviationDe).toContain("punkte");
    expect(byKey.firstDeviationDe).toContain("10 → 15");

    const incompatible = compareSqlResults(
      { columns: ["a"], rows: [[1]] },
      { columns: ["b"], rows: [[1]] },
    );
    expect(incompatible.comparable).toBe(false);
    expect(incompatible.warningDe).toContain("Spaltenstruktur");
  });
});
