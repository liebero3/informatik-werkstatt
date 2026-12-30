import { describe, expect, it } from "vitest";
import { getBlocksPreset } from "./examples.js";
import { insertAt } from "./operations.js";
import {
  findBlockPath,
  findEnclosingProcedure,
  flattenBlockIds,
  getBlockRange,
  getBlockStacks,
  getBlocksAt,
  getFiberEndPoint,
  getNextInsertionPoint,
  getPointAfter,
  getPointBefore,
  getPointBelow,
  isSameInsertionPoint,
  isValidInsertionPoint,
  listInsertionPoints,
} from "./selection.js";

const maze = getBlocksPreset("maze").document;

describe("block traversal", () => {
  it("lists blocks in the order they appear on screen", () => {
    expect(flattenBlockIds(maze)).toEqual([
      "maze-loop",
      "maze-check-item",
      "maze-pick",
      "maze-check-front",
      "maze-move",
      "maze-check-right",
      "maze-right",
      "maze-left",
      "maze-say",
    ]);
  });

  it("knows the way to a nested block", () => {
    const path = findBlockPath(maze, "maze-left")!;
    expect(path.fiberId).toBe("main");
    expect(path.index).toBe(0);
    expect(path.ancestors).toEqual([
      { blockId: "maze-loop", branch: "body" },
      { blockId: "maze-check-front", branch: "elseBody" },
      { blockId: "maze-check-right", branch: "elseBody" },
    ]);
    expect(findBlockPath(maze, "missing")).toBeNull();
  });
});

describe("insertion points", () => {
  const points = listInsertionPoints(maze);

  it("offers one position per block plus one per list, each valid and different", () => {
    // 9 blocks; lists: 1 script, 1 loop body, 3 × then/else
    expect(points).toHaveLength(9 + 8);
    expect(new Set(points.map((p) => JSON.stringify(p))).size).toBe(points.length);
    expect(points.every((point) => isValidInsertionPoint(maze, point))).toBe(true);
  });

  it("inserting at the n-th position makes the block appear exactly between its neighbours", () => {
    for (const point of points) {
      const next = insertAt(maze, point, { id: "new", kind: "grid_mark" });
      expect(getBlocksAt(next, point)?.[point.index]?.id).toBe("new");
      expect(flattenBlockIds(next).filter((id) => id !== "new")).toEqual(flattenBlockIds(maze));
    }
  });

  it("steps through all positions in both directions", () => {
    let point = points[0]!;
    const visited = [point];
    for (let next = getNextInsertionPoint(maze, point); next !== null; ) {
      visited.push(next);
      point = next;
      next = getNextInsertionPoint(maze, point);
    }
    expect(visited).toEqual(points);
    expect(getNextInsertionPoint(maze, points[1]!, "previous")).toEqual(points[0]);
    expect(getNextInsertionPoint(maze, points[0]!, "previous")).toBeNull();
    expect(getNextInsertionPoint(maze, { ...points[0]!, index: 99 })).toBeNull();
  });

  it("derives positions from blocks", () => {
    expect(getPointBefore(maze, "maze-left")).toEqual({
      fiberId: "main",
      containerBlockId: "maze-check-right",
      branch: "elseBody",
      index: 0,
    });
    expect(getPointAfter(maze, "maze-loop")).toEqual({ fiberId: "main", branch: "blocks", index: 1 });
    expect(getPointBelow(maze, "maze-loop")).toEqual({
      fiberId: "main",
      containerBlockId: "maze-loop",
      branch: "body",
      index: 0,
    });
    expect(getPointBelow(maze, "maze-say")).toEqual(getFiberEndPoint(maze.fibers[0]!));
    expect(getPointAfter(maze, "missing")).toBeNull();
    expect(isSameInsertionPoint(null, undefined)).toBe(true);
    expect(isSameInsertionPoint(points[0], null)).toBe(false);
  });
});

describe("getBlockRange", () => {
  const range = (fromId: string, toId: string) => getBlockRange(twoScripts, fromId, toId);
  const maze0 = maze.fibers[0]!;
  const twoScripts = {
    ...maze,
    fibers: [
      maze0,
      {
        id: "signal",
        trigger: "on_broadcast" as const,
        eventName: "los",
        blocks: [{ id: "other", kind: "grid_move" as const }],
      },
    ],
  };

  it("covers neighbours in screen order, whichever was chosen first", () => {
    expect(range("maze-check-item", "maze-check-front")).toEqual(["maze-check-item", "maze-check-front"]);
    expect(range("maze-check-front", "maze-check-item")).toEqual(["maze-check-item", "maze-check-front"]);
    expect(range("maze-move", "maze-move")).toEqual(["maze-move"]);
  });

  it("takes the whole bracket if the blocks are not in the same list", () => {
    expect(range("maze-pick", "maze-left")).toEqual(["maze-check-item", "maze-check-front"]);
    expect(range("maze-left", "maze-say")).toEqual(["maze-loop", "maze-say"]);
    expect(range("maze-pick", "maze-loop")).toEqual(["maze-loop"]);
    // Same index, but one is in "Dann" and one in "Sonst"
    expect(range("maze-move", "maze-check-right")).toEqual(["maze-check-front"]);
    expect(range("maze-right", "maze-left")).toEqual(["maze-check-right"]);
  });

  it("is empty for blocks of different scripts and unknown blocks", () => {
    expect(range("maze-say", "other")).toEqual([]);
    expect(range("maze-say", "missing")).toEqual([]);
    expect(range("missing", "maze-say")).toBeDefined();
    expect(range("missing", "maze-say")).toEqual([]);
  });

  it("traverses procedure stacks and resolves enclosing procedure scope", () => {
    const poly = getBlocksPreset("polygon").document;
    expect(getBlockStacks(poly).map((s) => s.id)).toEqual(["main", "proc-vieleck"]);
    expect(findEnclosingProcedure(poly, "poly-fwd")?.id).toBe("proc-vieleck");
    expect(findEnclosingProcedure(poly, "poly-call-3")).toBeNull();
    expect(getBlockRange(poly, "poly-fwd", "poly-turn")).toEqual(["poly-fwd", "poly-turn"]);
    expect(getBlockRange(poly, "poly-call-3", "poly-fwd")).toEqual([]);
    expect(
      isValidInsertionPoint(poly, { fiberId: "proc-vieleck", branch: "blocks", index: 1 }),
    ).toBe(true);
  });
});
