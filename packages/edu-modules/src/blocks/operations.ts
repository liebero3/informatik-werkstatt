import {
  isValidVariableName,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import {
  assertNever,
  findBlockPath,
  flattenBlockIds,
  getBlockBranches,
  getBlockStacks,
  getPointAfter,
  getPointBefore,
  isValidInsertionPoint,
  type BlockBranch,
  type InsertionPoint,
} from "./selection.js";

/**
 * Pure edits on `oide.blocks.v1` documents.
 *
 * Contract shared by every operation:
 * - The input document is never mutated; untouched parts keep their object identity.
 * - An impossible request (unknown id, stale position, moving a block into itself) returns the
 *   very same document object, so callers can detect "nothing happened" with `===`.
 * - Block ids stay unique across the whole document.
 *
 * Size limits (`MAX_NODES`, `MAX_DEPTH`) are checked once before saving, see `program-source.ts`.
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */

/** Replaces one branch of a container; returns the block unchanged if it has no such branch. */
function withBranch(
  block: BlockNode,
  branch: BlockBranch,
  blocks: readonly BlockNode[],
): BlockNode {
  switch (block.kind) {
    case "repeat":
    case "while_do":
    case "turtle_fill":
      return branch === "body" ? { ...block, body: blocks } : block;
    case "if_else":
      return branch === "thenBody"
        ? { ...block, thenBody: blocks }
        : branch === "elseBody"
          ? { ...block, elseBody: blocks }
          : block;
    default:
      return block;
  }
}

/** Applies `edit` to every nested list and keeps the block's identity if nothing changed. */
function mapBranches(
  block: BlockNode,
  edit: (blocks: readonly BlockNode[], branch: BlockBranch) => readonly BlockNode[],
): BlockNode {
  let result = block;
  for (const { branch, blocks } of getBlockBranches(block)) {
    const next = edit(blocks, branch);
    if (next !== blocks) {
      result = withBranch(result, branch, next);
    }
  }
  return result;
}

/** `Array.map` that returns the original array when no element changed. */
function mapStable<T>(items: readonly T[], edit: (item: T) => T): readonly T[] {
  let changed = false;
  const next = items.map((item) => {
    const edited = edit(item);
    changed ||= edited !== item;
    return edited;
  });
  return changed ? next : items;
}

/** Writing counterpart of `getBlockStacks`. */
function mapStacks(
  doc: BlockProgramDocument,
  edit: (blocks: readonly BlockNode[], fiberId: string) => readonly BlockNode[],
): BlockProgramDocument {
  const fibers = mapStable(doc.fibers, (fiber) => {
    const blocks = edit(fiber.blocks, fiber.id);
    return blocks === fiber.blocks ? fiber : { ...fiber, blocks };
  });
  return fibers === doc.fibers ? doc : { ...doc, fibers };
}

/** Edits exactly the list a (valid) point refers to. */
function editListAt(
  doc: BlockProgramDocument,
  point: InsertionPoint,
  edit: (blocks: readonly BlockNode[]) => readonly BlockNode[],
): BlockProgramDocument {
  const visit = (blocks: readonly BlockNode[]): readonly BlockNode[] =>
    mapStable(blocks, (block) =>
      mapBranches(block, (nested, branch) =>
        block.id === point.containerBlockId && branch === point.branch
          ? edit(nested)
          : visit(nested),
      ),
    );
  return mapStacks(doc, (blocks, fiberId) => {
    if (fiberId !== point.fiberId) {
      return blocks;
    }
    return point.branch === "blocks" ? edit(blocks) : visit(blocks);
  });
}

function createUnusedId(kind: BlockNode["kind"], isUsed: (id: string) => boolean): string {
  let counter = 1;
  while (isUsed(`${kind}-${counter}`)) {
    counter += 1;
  }
  return `${kind}-${counter}`;
}

/** Keeps free ids and replaces taken ones, recording every assigned id in `used`. */
function claimIds(
  block: BlockNode,
  used: Set<string>,
  reserved: ReadonlySet<string> = used,
): BlockNode {
  const id = used.has(block.id)
    ? createUnusedId(block.kind, (candidate) => used.has(candidate) || reserved.has(candidate))
    : block.id;
  used.add(id);
  const renamed = id === block.id ? block : { ...block, id };
  return mapBranches(renamed, (blocks) =>
    mapStable(blocks, (child) => claimIds(child, used, reserved)),
  );
}

/**
 * Repairs documents in which two blocks share an id (such files are valid `oide.blocks.v1`).
 * The first block keeps its id. The result depends only on the input.
 */
export function ensureUniqueBlockIds(doc: BlockProgramDocument): BlockProgramDocument {
  const reserved = new Set(flattenBlockIds(doc));
  const used = new Set<string>();
  return mapStacks(doc, (blocks) => mapStable(blocks, (block) => claimIds(block, used, reserved)));
}

/** Inserts a block (with everything inside it). Ids that are already taken get replaced. */
export function insertAt(
  doc: BlockProgramDocument,
  point: InsertionPoint,
  block: BlockNode,
): BlockProgramDocument {
  if (!isValidInsertionPoint(doc, point)) {
    return doc;
  }
  const inserted = claimIds(block, new Set(flattenBlockIds(doc)));
  return editListAt(doc, point, (blocks) => blocks.toSpliced(point.index, 0, inserted));
}

/** Removes a block together with everything inside it. */
export function removeById(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  const point = getPointBefore(doc, blockId);
  return point === null
    ? doc
    : editListAt(doc, point, (blocks) => blocks.toSpliced(point.index, 1));
}

/**
 * Moves a block with its content. `point` refers to the document before the move.
 * A block cannot be moved into itself.
 */
export function moveBlock(
  doc: BlockProgramDocument,
  blockId: string,
  point: InsertionPoint,
): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  const source = getPointBefore(doc, blockId);
  if (path === null || source === null || !isValidInsertionPoint(doc, point)) {
    return doc;
  }
  const targetId = point.containerBlockId;
  if (targetId !== undefined) {
    const targetPath = findBlockPath(doc, targetId);
    if (
      targetId === blockId ||
      targetPath?.ancestors.some((ancestor) => ancestor.blockId === blockId) === true
    ) {
      return doc;
    }
  }

  const isSameList =
    source.fiberId === point.fiberId &&
    source.containerBlockId === point.containerBlockId &&
    source.branch === point.branch;
  if (isSameList && (point.index === source.index || point.index === source.index + 1)) {
    return doc;
  }
  // Taking the block out shifts everything behind it in the same list by one.
  const index = isSameList && point.index > source.index ? point.index - 1 : point.index;
  return editListAt(removeById(doc, blockId), point, (blocks) =>
    blocks.toSpliced(index, 0, path.block),
  );
}

/** Inserts a copy with fresh ids directly behind the original. */
export function duplicateBlock(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  const point = getPointAfter(doc, blockId);
  return path === null || point === null ? doc : insertAt(doc, point, path.block);
}

/** Replaces a single block. The id always stays the same. */
export function updateBlock(
  doc: BlockProgramDocument,
  blockId: string,
  update: (block: BlockNode) => BlockNode,
): BlockProgramDocument {
  const point = getPointBefore(doc, blockId);
  if (point === null) {
    return doc;
  }
  return editListAt(doc, point, (blocks) =>
    mapStable(blocks, (block) => {
      if (block.id !== blockId) {
        return block;
      }
      const next = update(block);
      return next.id === blockId ? next : { ...next, id: blockId };
    }),
  );
}

/**
 * Puts neighbouring blocks (from `firstId` to `lastId`, in either order) into the first branch
 * of `wrapper`, in front of whatever the wrapper already contains.
 */
export function wrapRange(
  doc: BlockProgramDocument,
  firstId: string,
  lastId: string,
  wrapper: BlockNode,
): BlockProgramDocument {
  const first = getPointBefore(doc, firstId);
  const last = getPointBefore(doc, lastId);
  const target = getBlockBranches(wrapper)[0];
  if (
    first === null ||
    last === null ||
    target === undefined ||
    first.fiberId !== last.fiberId ||
    first.containerBlockId !== last.containerBlockId ||
    first.branch !== last.branch
  ) {
    return doc;
  }
  const start = Math.min(first.index, last.index);
  const count = Math.abs(first.index - last.index) + 1;
  // Only the wrapper gets new ids; the wrapped blocks keep theirs.
  const claimed = claimIds(wrapper, new Set(flattenBlockIds(doc)));
  const existing = getBlockBranches(claimed)[0]?.blocks ?? [];
  return editListAt(doc, first, (blocks) =>
    blocks.toSpliced(
      start,
      count,
      withBranch(claimed, target.branch, [...blocks.slice(start, start + count), ...existing]),
    ),
  );
}

/** Applies `edit` to every expression that belongs directly to this block. */
function mapBlockExprs(block: BlockNode, edit: (expr: ExprNode) => ExprNode): BlockNode {
  switch (block.kind) {
    case "repeat": {
      const times = edit(block.times);
      return times === block.times ? block : { ...block, times };
    }
    case "if_else":
    case "while_do": {
      const cond = edit(block.cond);
      return cond === block.cond ? block : { ...block, cond };
    }
    case "set_var": {
      const value = edit(block.value);
      return value === block.value ? block : { ...block, value };
    }
    case "change_var": {
      const delta = edit(block.delta);
      return delta === block.delta ? block : { ...block, delta };
    }
    case "say": {
      const text = edit(block.text);
      return text === block.text ? block : { ...block, text };
    }
    case "turtle_forward":
    case "turtle_backward": {
      const steps = edit(block.steps);
      return steps === block.steps ? block : { ...block, steps };
    }
    case "turtle_turn_right":
    case "turtle_turn_left": {
      const deg = edit(block.deg);
      return deg === block.deg ? block : { ...block, deg };
    }
    case "turtle_width": {
      const width = edit(block.width);
      return width === block.width ? block : { ...block, width };
    }
    case "broadcast":
    case "turtle_pen":
    case "turtle_color":
    case "turtle_fill":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
      return block;
    default:
      return assertNever(block);
  }
}

function renameInExpr(expr: ExprNode, from: string, to: string): ExprNode {
  switch (expr.kind) {
    case "var":
      return expr.name === from ? { ...expr, name: to } : expr;
    case "unary": {
      const arg = renameInExpr(expr.arg, from, to);
      return arg === expr.arg ? expr : { ...expr, arg };
    }
    case "binary": {
      const left = renameInExpr(expr.left, from, to);
      const right = renameInExpr(expr.right, from, to);
      return left === expr.left && right === expr.right ? expr : { ...expr, left, right };
    }
    default:
      return expr;
  }
}

/** Names of all variables that are set, changed or read, in order of first appearance. */
export function collectVariableNames(doc: BlockProgramDocument): readonly string[] {
  const names = new Set<string>();
  const visitExpr = (expr: ExprNode): ExprNode => {
    if (expr.kind === "var") {
      names.add(expr.name);
    } else if (expr.kind === "unary") {
      visitExpr(expr.arg);
    } else if (expr.kind === "binary") {
      visitExpr(expr.left);
      visitExpr(expr.right);
    }
    return expr;
  };
  const visit = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      if (block.kind === "set_var" || block.kind === "change_var") {
        names.add(block.name);
      }
      mapBlockExprs(block, visitExpr);
      for (const { blocks: nested } of getBlockBranches(block)) {
        visit(nested);
      }
    }
  };
  for (const stack of getBlockStacks(doc)) {
    visit(stack.blocks);
  }
  return [...names];
}

/**
 * Renames a variable everywhere. Refuses invalid names and names already in use, because
 * merging two variables would silently change what the program does.
 */
export function renameVariable(
  doc: BlockProgramDocument,
  from: string,
  to: string,
): BlockProgramDocument {
  const name = to.trim();
  if (!isValidVariableName(name) || name === from || collectVariableNames(doc).includes(name)) {
    return doc;
  }
  const visit = (blocks: readonly BlockNode[]): readonly BlockNode[] =>
    mapStable(blocks, (block) => {
      const renamed =
        (block.kind === "set_var" || block.kind === "change_var") && block.name === from
          ? { ...block, name }
          : block;
      return mapBranches(
        mapBlockExprs(renamed, (expr) => renameInExpr(expr, from, name)),
        visit,
      );
    });
  return mapStacks(doc, visit);
}
