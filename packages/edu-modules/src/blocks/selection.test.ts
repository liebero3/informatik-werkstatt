import { describe, expect, it } from "vitest";
import { getBlocksPreset } from "./examples.js";
import { insertAt } from "./operations.js";
import {
  findBlockPath,
  flattenBlockIds,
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
