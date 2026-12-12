import { describe, expect, it } from "vitest";
import {
  computeLineDiff,
  findChangedFilesBetween,
  findDiffHunkStartIndices,
  MAX_SNAPSHOT_LABEL_LENGTH,
  sanitizeSnapshotLabelInput,
} from "./SnapshotHistoryModal.js";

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
