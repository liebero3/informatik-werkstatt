import { describe, expect, it } from "vitest";
import {
  DEFAULT_PARSONS_INDENT_STEP_PX,
  adjustParsonsIndent,
  computeIndentFromDeltaX,
  computeIndentStepPx,
  computeTargetIndexFromPointerY,
  reorderParsonsItem,
  type ParsonsItemRect,
} from "./parsons-interaction.js";

describe("parsons-interaction pure helpers", () => {
  describe("reorderParsonsItem", () => {
    it("moves an item forward and backward without mutating the original array", () => {
      const original = ["a", "b", "c", "d"] as const;

      const movedDown = reorderParsonsItem(original, 0, 2);
      expect(movedDown).toEqual(["b", "c", "a", "d"]);
      expect(original).toEqual(["a", "b", "c", "d"]);

      const movedUp = reorderParsonsItem(original, 3, 1);
      expect(movedUp).toEqual(["a", "d", "b", "c"]);
      expect(original).toEqual(["a", "b", "c", "d"]);
    });

    it("clamps out-of-bounds target indices to valid bounds", () => {
      const items = ["a", "b", "c"];
      expect(reorderParsonsItem(items, 0, 99)).toEqual(["b", "c", "a"]);
      expect(reorderParsonsItem(items, 2, -5)).toEqual(["c", "a", "b"]);
    });

    it("returns the exact same reference on no-op or invalid inputs", () => {
      const items = ["a", "b", "c"];
      expect(reorderParsonsItem(items, 1, 1)).toBe(items);
      expect(reorderParsonsItem(items, -1, 2)).toBe(items);
      expect(reorderParsonsItem(items, 3, 0)).toBe(items);
      expect(reorderParsonsItem(items, 1.5, 2)).toBe(items);
      expect(reorderParsonsItem(items, Number.NaN, 1)).toBe(items);
      expect(reorderParsonsItem(items, 0, Number.NaN)).toBe(items);
      expect(reorderParsonsItem(items, 0, Number.POSITIVE_INFINITY)).toBe(items);

      const single = ["only"];
      expect(reorderParsonsItem(single, 0, 0)).toBe(single);
      const empty: string[] = [];
      expect(reorderParsonsItem(empty, 0, 0)).toBe(empty);
    });
  });

  describe("adjustParsonsIndent", () => {
    it("increments and decrements indentation within [0, maxIndent] without mutating", () => {
      const items = [
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 1 },
        { blockId: "b3", indent: 3 },
      ];

      const inc = adjustParsonsIndent(items, 1, 1, 3);
      expect(inc).toEqual([
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 2 },
        { blockId: "b3", indent: 3 },
      ]);
      expect(items[1]!.indent).toBe(1);

      const dec = adjustParsonsIndent(items, 2, -2, 3);
      expect(dec[2]!.indent).toBe(1);
    });

    it("clamps at 0 and maxIndent and returns the same reference when unchanged", () => {
      const items = [
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 4 },
      ];

      expect(adjustParsonsIndent(items, 0, -1, 4)).toBe(items);
      expect(adjustParsonsIndent(items, 1, 1, 4)).toBe(items);

      const clampedUp = adjustParsonsIndent(items, 0, 10, 4);
      expect(clampedUp[0]!.indent).toBe(4);

      const clampedDown = adjustParsonsIndent(items, 1, -10, 4);
      expect(clampedDown[1]!.indent).toBe(0);
    });

    it("handles invalid indices, non-finite deltas, and negative maxIndent safely", () => {
      const items = [{ blockId: "b1", indent: 2 }];
      expect(adjustParsonsIndent(items, -1, 1, 4)).toBe(items);
      expect(adjustParsonsIndent(items, 5, 1, 4)).toBe(items);
      expect(adjustParsonsIndent(items, 0.5, 1, 4)).toBe(items);
      expect(adjustParsonsIndent(items, 0, Number.NaN, 4)).toBe(items);
      expect(adjustParsonsIndent(items, 0, Number.POSITIVE_INFINITY, 4)).toBe(items);

      const clampedZero = adjustParsonsIndent(items, 0, 1, -2);
      expect(clampedZero[0]!.indent).toBe(0);
    });
  });

  describe("computeIndentFromDeltaX", () => {
    it("maps horizontal drag distance to discrete indent levels with nearest-step rounding", () => {
      expect(computeIndentFromDeltaX(1, 0, 20, 4)).toBe(1);
      expect(computeIndentFromDeltaX(1, 9, 20, 4)).toBe(1);
      expect(computeIndentFromDeltaX(1, 11, 20, 4)).toBe(2);
      expect(computeIndentFromDeltaX(1, 40, 20, 4)).toBe(3);
      expect(computeIndentFromDeltaX(2, -19, 20, 4)).toBe(1);
      expect(computeIndentFromDeltaX(2, -35, 20, 4)).toBe(0);
    });

    it("clamps results to [0, maxIndent] and avoids -0", () => {
      const zeroResult = computeIndentFromDeltaX(0, -5, 20, 4);
      expect(Object.is(zeroResult, 0)).toBe(true);
      expect(computeIndentFromDeltaX(0, -100, 20, 4)).toBe(0);
      expect(computeIndentFromDeltaX(3, 120, 20, 4)).toBe(4);
    });

    it("falls back safely on invalid stepPx or non-finite values", () => {
      expect(computeIndentFromDeltaX(2, 40, 0, 4)).toBe(2);
      expect(computeIndentFromDeltaX(2, 40, -10, 4)).toBe(2);
      expect(computeIndentFromDeltaX(2, Number.NaN, 20, 4)).toBe(2);
      expect(computeIndentFromDeltaX(Number.NaN, 20, 20, 4)).toBe(1);
      expect(computeIndentFromDeltaX(1, 20, 20, -1)).toBe(0);
    });
  });

  describe("computeTargetIndexFromPointerY", () => {
    const rects: readonly ParsonsItemRect[] = [
      { top: 0, height: 40 }, // mid = 20
      { top: 46, height: 40 }, // mid = 66
      { top: 92, height: 40 }, // mid = 112
      { top: 138, height: 40 }, // mid = 158
    ];

    it("computes target index when dragging downward from index 0", () => {
      expect(computeTargetIndexFromPointerY(rects, 15, 0)).toBe(0);
      expect(computeTargetIndexFromPointerY(rects, 65, 0)).toBe(0);
      expect(computeTargetIndexFromPointerY(rects, 67, 0)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 115, 0)).toBe(2);
      expect(computeTargetIndexFromPointerY(rects, 200, 0)).toBe(3);
    });

    it("computes target index when dragging upward from index 3", () => {
      expect(computeTargetIndexFromPointerY(rects, 160, 3)).toBe(3);
      expect(computeTargetIndexFromPointerY(rects, 113, 3)).toBe(3);
      expect(computeTargetIndexFromPointerY(rects, 111, 3)).toBe(2);
      expect(computeTargetIndexFromPointerY(rects, 65, 3)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 5, 3)).toBe(0);
    });

    it("keeps a middle item stable while pointer stays between neighbor midpoints", () => {
      expect(computeTargetIndexFromPointerY(rects, 25, 1)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 66, 1)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 110, 1)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 19, 1)).toBe(0);
      expect(computeTargetIndexFromPointerY(rects, 113, 1)).toBe(2);
    });

    it("handles variable wrapped row heights without premature swapping", () => {
      const variableRects: readonly ParsonsItemRect[] = [
        { top: 0, height: 40 }, // mid = 20
        { top: 46, height: 100 }, // tall wrapped row, mid = 96
        { top: 152, height: 40 }, // mid = 172
      ];
      // Dragging short row 0 down: must cross tall row 1's midpoint (96)
      expect(computeTargetIndexFromPointerY(variableRects, 80, 0)).toBe(0);
      expect(computeTargetIndexFromPointerY(variableRects, 97, 0)).toBe(1);

      // Dragging tall row 1 up: must cross short row 0's midpoint (20)
      expect(computeTargetIndexFromPointerY(variableRects, 30, 1)).toBe(1);
      expect(computeTargetIndexFromPointerY(variableRects, 19, 1)).toBe(0);
    });

    it("handles empty, single-item, and non-finite inputs safely", () => {
      expect(computeTargetIndexFromPointerY([], 50, 0)).toBe(0);
      expect(computeTargetIndexFromPointerY([{ top: 0, height: 40 }], 50, 0)).toBe(0);
      expect(computeTargetIndexFromPointerY(rects, Number.NaN, 2)).toBe(2);
      expect(computeTargetIndexFromPointerY(rects, 100, -5)).toBe(1);
      expect(computeTargetIndexFromPointerY(rects, 10, 99)).toBe(0);
    });
  });

  describe("computeIndentStepPx", () => {
    it("clamps responsive indent step between 14px and 24px", () => {
      expect(computeIndentStepPx(280)).toBe(14);
      expect(computeIndentStepPx(500)).toBe(20);
      expect(computeIndentStepPx(900)).toBe(24);
      expect(computeIndentStepPx(0)).toBe(DEFAULT_PARSONS_INDENT_STEP_PX);
      expect(computeIndentStepPx(Number.NaN)).toBe(DEFAULT_PARSONS_INDENT_STEP_PX);
    });
  });
});
