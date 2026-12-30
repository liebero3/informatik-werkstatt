import type { BlockNode, BlockProgramDocument, ProcedureDefinition } from "./ast.js";

/**
 * Read-only structure helpers for `oide.blocks.v1` / `oide.blocks.v2`: which lists a block
 * contains, where blocks can be inserted, and in which order everything appears on screen.
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */

/** Name of a nested block list inside a container block. */
export type BlockBranch = "body" | "thenBody" | "elseBody";

/** `blocks` addresses the top level of a script, everything else a list inside a container. */
export type InsertionBranch = "blocks" | BlockBranch;

/**
 * Canonical position in front of the block at `index` (or behind the last one when `index`
 * equals the list length). `containerBlockId` is set exactly when `branch` is not `blocks`.
 */
export interface InsertionPoint {
  readonly fiberId: string;
  readonly containerBlockId?: string;
  readonly branch: InsertionBranch;
  readonly index: number;
}

export interface BlockBranchContent {
  readonly branch: BlockBranch;
  readonly blocks: readonly BlockNode[];
}

/** One container on the way from the script down to a block. */
export interface BlockPathStep {
  readonly blockId: string;
  readonly branch: BlockBranch;
}

export interface BlockPath {
  readonly fiberId: string;
  /** Enclosing containers from the outside in; empty for top-level blocks. */
  readonly ancestors: readonly BlockPathStep[];
  readonly index: number;
  readonly block: BlockNode;
}

/** Top-level stack of blocks with its own hat (either a fiber or a procedure definition). */
export interface BlockStack {
  readonly id: string;
  readonly blocks: readonly BlockNode[];
  readonly procedureId?: string;
}

/**
 * Every stack of a program in screen order; the starting point of all searching and counting.
 * `mapStacks` in `operations.ts` is its writing counterpart.
 */
export function getBlockStacks(doc: BlockProgramDocument): readonly BlockStack[] {
  const procedures = doc.procedures ?? [];
  if (procedures.length === 0) {
    return doc.fibers;
  }
  return [
    ...doc.fibers,
    ...procedures.map(
      (proc): BlockStack => ({
        id: proc.id,
        blocks: proc.body,
        procedureId: proc.id,
      }),
    ),
  ];
}

function hasBlockInList(blocks: readonly BlockNode[], blockId: string): boolean {
  for (const block of blocks) {
    if (block.id === blockId) {
      return true;
    }
    for (const { blocks: nested } of getBlockBranches(block)) {
      if (hasBlockInList(nested, blockId)) {
        return true;
      }
    }
  }
  return false;
}

/** Returns the procedure definition that encloses `blockId`, or `null` if it is in a fiber. */
export function findEnclosingProcedure(
  doc: Pick<BlockProgramDocument, "procedures">,
  blockId: string,
): ProcedureDefinition | null {
  const procedures = doc.procedures;
  if (procedures === undefined || procedures.length === 0) {
    return null;
  }
  return procedures.find((proc) => hasBlockInList(proc.body, blockId)) ?? null;
}

/** Fails to compile when a union member is not handled; throws if it still happens at runtime. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled block variant: ${JSON.stringify(value)}`);
}

/** Lists the nested branches of a block in reading order (empty for simple blocks). */
export function getBlockBranches(block: BlockNode): readonly BlockBranchContent[] {
  switch (block.kind) {
    case "repeat":
    case "while_do":
    case "turtle_fill":
      return [{ branch: "body", blocks: block.body }];
    case "if_else":
      return [
        { branch: "thenBody", blocks: block.thenBody },
        { branch: "elseBody", blocks: block.elseBody },
      ];
    case "set_var":
    case "change_var":
    case "say":
    case "broadcast":
    case "turtle_forward":
    case "turtle_backward":
    case "turtle_turn_right":
    case "turtle_turn_left":
    case "turtle_pen":
    case "turtle_color":
    case "turtle_width":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
    case "grid_unmark":
    case "call_procedure":
      return [];
    default:
      return assertNever(block);
  }
}

export function isSameInsertionPoint(
  a: InsertionPoint | null | undefined,
  b: InsertionPoint | null | undefined,
): boolean {
  if (a == null || b == null) {
    return a == null && b == null;
  }
  return (
    a.fiberId === b.fiberId &&
    a.containerBlockId === b.containerBlockId &&
    a.branch === b.branch &&
    a.index === b.index
  );
}

/** Finds a block together with the way that leads to it, or `null`. */
export function findBlockPath(doc: BlockProgramDocument, blockId: string): BlockPath | null {
  const search = (
    fiberId: string,
    blocks: readonly BlockNode[],
    ancestors: readonly BlockPathStep[],
  ): BlockPath | null => {
    for (const [index, block] of blocks.entries()) {
      if (block.id === blockId) {
        return { fiberId, ancestors, index, block };
      }
      for (const { branch, blocks: nested } of getBlockBranches(block)) {
        const found = search(fiberId, nested, [...ancestors, { blockId: block.id, branch }]);
        if (found !== null) {
          return found;
        }
      }
    }
    return null;
  };

  for (const stack of getBlockStacks(doc)) {
    const found = search(stack.id, stack.blocks, []);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** Returns the block list a point refers to, or `null` when that list does not exist (any more). */
export function getBlocksAt(
  doc: BlockProgramDocument,
  point: InsertionPoint,
): readonly BlockNode[] | null {
  if (point.branch === "blocks") {
    return point.containerBlockId === undefined
      ? (getBlockStacks(doc).find((stack) => stack.id === point.fiberId)?.blocks ?? null)
      : null;
  }
  if (point.containerBlockId === undefined) {
    return null;
  }
  const path = findBlockPath(doc, point.containerBlockId);
  if (path === null || path.fiberId !== point.fiberId) {
    return null;
  }
  return getBlockBranches(path.block).find((entry) => entry.branch === point.branch)?.blocks ?? null;
}

export function isValidInsertionPoint(doc: BlockProgramDocument, point: InsertionPoint): boolean {
  const blocks = getBlocksAt(doc, point);
  return (
    blocks !== null &&
    Number.isInteger(point.index) &&
    point.index >= 0 &&
    point.index <= blocks.length
  );
}

/** The position directly in front of a block. */
export function getPointBefore(doc: BlockProgramDocument, blockId: string): InsertionPoint | null {
  const path = findBlockPath(doc, blockId);
  if (path === null) {
    return null;
  }
  const parent = path.ancestors.at(-1);
  return parent === undefined
    ? { fiberId: path.fiberId, branch: "blocks", index: path.index }
    : {
        fiberId: path.fiberId,
        containerBlockId: parent.blockId,
        branch: parent.branch,
        index: path.index,
      };
}

/** The position directly behind a block (behind the closing bracket for containers). */
export function getPointAfter(doc: BlockProgramDocument, blockId: string): InsertionPoint | null {
  const before = getPointBefore(doc, blockId);
  return before === null ? null : { ...before, index: before.index + 1 };
}

/**
 * The position right below the visible head row of a block: the start of the first branch for
 * containers, otherwise the position behind the block.
 */
export function getPointBelow(doc: BlockProgramDocument, blockId: string): InsertionPoint | null {
  const path = findBlockPath(doc, blockId);
  if (path === null) {
    return null;
  }
  const first = getBlockBranches(path.block)[0];
  return first === undefined
    ? getPointAfter(doc, blockId)
    : { fiberId: path.fiberId, containerBlockId: blockId, branch: first.branch, index: 0 };
}

/** The position behind the last block of a script. */
export function getFiberEndPoint(stack: BlockStack): InsertionPoint {
  return { fiberId: stack.id, branch: "blocks", index: stack.blocks.length };
}

/** Lists every position where a block can be inserted, from top to bottom as seen on screen. */
export function listInsertionPoints(doc: BlockProgramDocument): readonly InsertionPoint[] {
  const points: InsertionPoint[] = [];
  const visit = (list: Omit<InsertionPoint, "index">, blocks: readonly BlockNode[]): void => {
    points.push({ ...list, index: 0 });
    for (const [index, block] of blocks.entries()) {
      for (const { branch, blocks: nested } of getBlockBranches(block)) {
        visit({ fiberId: list.fiberId, containerBlockId: block.id, branch }, nested);
      }
      points.push({ ...list, index: index + 1 });
    }
  };
  for (const stack of getBlockStacks(doc)) {
    visit({ fiberId: stack.id, branch: "blocks" }, stack.blocks);
  }
  return points;
}

/** Steps to the neighbouring position in reading order, or `null` at either end. */
export function getNextInsertionPoint(
  doc: BlockProgramDocument,
  point: InsertionPoint,
  direction: "next" | "previous" = "next",
): InsertionPoint | null {
  const points = listInsertionPoints(doc);
  const index = points.findIndex((candidate) => isSameInsertionPoint(candidate, point));
  if (index === -1) {
    return null;
  }
  return points[direction === "next" ? index + 1 : index - 1] ?? null;
}

/**
 * Where a block lands when it moves one visible step. Moving down from the end of a loop leaves
 * the loop, moving down onto a loop enters it, so every position is reachable step by step.
 */
export function getMoveTarget(
  doc: BlockProgramDocument,
  blockId: string,
  direction: "up" | "down",
): InsertionPoint | null {
  const edge = direction === "up" ? getPointBefore(doc, blockId) : getPointAfter(doc, blockId);
  return edge === null
    ? null
    : getNextInsertionPoint(doc, edge, direction === "up" ? "previous" : "next");
}

/**
 * Neighbouring blocks from one block to another, in screen order. If they are not in the same
 * list, the range covers the brackets around them that are. Empty if the scripts differ.
 */
export function getBlockRange(
  doc: BlockProgramDocument,
  fromId: string,
  toId: string,
): readonly string[] {
  const listsAround = (blockId: string): readonly InsertionPoint[] =>
    [...(findBlockPath(doc, blockId)?.ancestors ?? []), { blockId }].flatMap(
      (step) => getPointBefore(doc, step.blockId) ?? [],
    );
  const to = listsAround(toId);
  const shared = listsAround(fromId)
    .map((from, depth) => ({ from, to: to[depth] }))
    .findLast(
      (step): step is { from: InsertionPoint; to: InsertionPoint } =>
        step.to !== undefined &&
        isSameInsertionPoint({ ...step.from, index: 0 }, { ...step.to, index: 0 }),
    );
  if (shared === undefined) {
    return [];
  }
  const [first, last] = [shared.from.index, shared.to.index].sort((a, b) => a - b);
  return (getBlocksAt(doc, shared.from) ?? []).slice(first, last! + 1).map(({ id }) => id);
}

/**
 * The next end of a range when it grows or shrinks by one block, or `toId` at the edge of the
 * list. If `toId` lies inside a bracket of the range, the bracket is the end that moves.
 */
export function stepRangeEnd(
  doc: BlockProgramDocument,
  fromId: string,
  toId: string,
  direction: "up" | "down",
): string {
  const range = getBlockRange(doc, fromId, toId);
  const around = findBlockPath(doc, toId)?.ancestors.map(({ blockId }) => blockId) ?? [];
  const endId = [...around, toId].find((id) => range.includes(id)) ?? toId;
  const point = getPointBefore(doc, endId);
  const next =
    point === null
      ? undefined
      : getBlocksAt(doc, point)?.[point.index + (direction === "up" ? -1 : 1)];
  return next?.id ?? endId;
}

export interface EditingPlace {
  readonly selectedBlockId: string | null;
  /** `null` stands for the end of the program. */
  readonly mark: InsertionPoint | null;
}

/**
 * Selection and insertion mark after the program changed from `before` to `after` by undo or from
 * outside. A mark right below or behind the selected block goes with it; if the block is gone, the
 * mark takes its place. What no longer exists is forgotten and does not come back later.
 */
export function followChange(
  before: BlockProgramDocument,
  after: BlockProgramDocument,
  { selectedBlockId, mark }: EditingPlace,
): EditingPlace {
  const keepValid = (point: InsertionPoint | null): InsertionPoint | null =>
    point !== null && isValidInsertionPoint(after, point) ? point : null;
  if (selectedBlockId === null) {
    return { selectedBlockId, mark: keepValid(mark) };
  }
  if (findBlockPath(after, selectedBlockId) === null) {
    return { selectedBlockId: null, mark: keepValid(getPointBefore(before, selectedBlockId)) };
  }
  const getPoint = [getPointBelow, getPointAfter].find((getCandidate) => {
    const point = getCandidate(before, selectedBlockId);
    return point !== null && mark !== null && isSameInsertionPoint(point, mark);
  });
  return {
    selectedBlockId,
    mark: getPoint === undefined ? keepValid(mark) : getPoint(after, selectedBlockId),
  };
}

/** All block ids from top to bottom as seen on screen. */
export function flattenBlockIds(doc: BlockProgramDocument): readonly string[] {
  const ids: string[] = [];
  const visit = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      ids.push(block.id);
      for (const { blocks: nested } of getBlockBranches(block)) {
        visit(nested);
      }
    }
  };
  for (const stack of getBlockStacks(doc)) {
    visit(stack.blocks);
  }
  return ids;
}
