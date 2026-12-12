import { describe, expect, it } from "vitest";
import {
  computeLineDiff,
  findChangedFilesBetween,
  findDiffHunkStartIndices,
  MAX_LCS_DIFF_LINES,
  MAX_SNAPSHOT_LABEL_LENGTH,
  sanitizeSnapshotLabelInput,
} from "./SnapshotHistoryModal.js";

describe("computeLineDiff (zero-dep LCS diff with safe cap, Refs #70)", () => {
  it("handles empty inputs cleanly", () => {
    expect(computeLineDiff("", "")).toEqual({
      lines: [],
      addedCount: 0,
      removedCount: 0,
      unchangedCount: 0,
      truncated: false,
    });
  });

  it("handles pure insertions and pure deletions", () => {
    const inserted = computeLineDiff("", "a\nb\nc");
    expect(inserted.addedCount).toBe(3);
    expect(inserted.removedCount).toBe(0);
    expect(inserted.unchangedCount).toBe(0);
    expect(inserted.truncated).toBe(false);
    expect(inserted.lines.map((l) => [l.kind, l.text, l.oldLineNumber, l.newLineNumber])).toEqual([
      ["add", "a", null, 1],
      ["add", "b", null, 2],
      ["add", "c", null, 3],
    ]);

    const deleted = computeLineDiff("x\ny", "");
    expect(deleted.addedCount).toBe(0);
    expect(deleted.removedCount).toBe(2);
    expect(deleted.lines.map((l) => [l.kind, l.text, l.oldLineNumber, l.newLineNumber])).toEqual([
      ["remove", "x", 1, null],
      ["remove", "y", 2, null],
    ]);
  });

  it("computes minimal equal/remove/add lines with accurate line numbers", () => {
    const before = [
      "class Main {",
      "  public static void main(String[] args) {",
      "    int x = 1;",
      "    System.out.println(x);",
      "  }",
      "}",
    ].join("\n");

    const after = [
      "class Main {",
      "  public static void main(String[] args) {",
      "    int x = 42;",
      "    int y = x + 1;",
      "    System.out.println(y);",
      "  }",
      "}",
    ].join("\n");

    const diff = computeLineDiff(before, after);
    expect(diff.truncated).toBe(false);
    expect(diff.unchangedCount).toBe(4);
    expect(diff.removedCount).toBe(2);
    expect(diff.addedCount).toBe(3);
    expect(diff.lines[0]).toEqual({
      kind: "equal",
      text: "class Main {",
      oldLineNumber: 1,
      newLineNumber: 1,
    });
    expect(diff.lines[diff.lines.length - 1]).toEqual({
      kind: "equal",
      text: "}",
      oldLineNumber: 6,
      newLineNumber: 7,
    });
  });

  it("handles CRLF line endings identically to LF", () => {
    const diff = computeLineDiff("a\r\nb\r\nc", "a\nb\nc");
    expect(diff.addedCount).toBe(0);
    expect(diff.removedCount).toBe(0);
    expect(diff.unchangedCount).toBe(3);
  });

  it("falls back safely in linear time without hanging when large-file cap is exceeded", () => {
    const bigBefore = Array.from({ length: 1200 }, (_, i) => `old_line_${i}`).join("\n");
    const bigAfter = Array.from({ length: 1200 }, (_, i) => `new_line_${i}`).join("\n");
    expect(1200 + 1200).toBeGreaterThan(MAX_LCS_DIFF_LINES);

    const start = performance.now();
    const diff = computeLineDiff(bigBefore, bigAfter);
    const elapsedMs = performance.now() - start;

    expect(diff.truncated).toBe(true);
    expect(diff.removedCount).toBe(1200);
    expect(diff.addedCount).toBe(1200);
    expect(elapsedMs).toBeLessThan(250);
  });
});

describe("SnapshotHistoryModal pure helpers (#125)", () => {
  it("sanitizes manual snapshot labels by stripping control chars, collapsing whitespace, and capping length", () => {
    expect(sanitizeSnapshotLabelInput("  Vor\tUmbau\n\x00der Schleife  ")).toBe(
      "Vor Umbau der Schleife",
    );
    expect(sanitizeSnapshotLabelInput("   \t\r\n  ")).toBe("");
    const overlong = "a".repeat(MAX_SNAPSHOT_LABEL_LENGTH + 25);
    expect(sanitizeSnapshotLabelInput(overlong)).toHaveLength(
      MAX_SNAPSHOT_LABEL_LENGTH,
    );
  });

  it("finds contiguous changed hunk start indices for next-change navigation", () => {
    const diff = computeLineDiff(
      "line1\nold2\nold3\nline4\nline5\nold6\nline7",
      "line1\nnew2\nline4\nline5\nnew6\nadded7\nline7",
    );
    const hunks = findDiffHunkStartIndices(diff.lines);
    expect(hunks.length).toBe(2);
    expect(diff.lines[hunks[0]!]!.kind).not.toBe("equal");
    expect(diff.lines[hunks[1]!]!.kind).not.toBe("equal");
    expect(diff.lines[hunks[0]! - 1]!.kind).toBe("equal");
    expect(diff.lines[hunks[1]! - 1]!.kind).toBe("equal");

    const identical = computeLineDiff("same\nfile", "same\nfile");
    expect(findDiffHunkStartIndices(identical.lines)).toEqual([]);
  });

  it("lists changed, added, and deleted files deterministically", () => {
    const changed = findChangedFilesBetween(
      {
        "Main.java": "v1",
        "Same.java": "unchanged",
        "Removed.java": "gone",
      },
      {
        "Main.java": "v2",
        "Same.java": "unchanged",
        "Added.java": "new",
      },
    );
    expect(changed).toEqual(["Added.java", "Main.java", "Removed.java"]);
  });
});
