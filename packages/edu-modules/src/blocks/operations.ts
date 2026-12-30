import type { BlockNode, BlockProgramDocument } from "./ast.js";
import {
  findBlockPath,
  flattenBlockIds,
  getBlockBranches,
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

/** The program as it runs: paused blocks and everything inside them are gone. */
export function withoutDisabledBlocks(doc: BlockProgramDocument): BlockProgramDocument {
  const prune = (blocks: readonly BlockNode[]): readonly BlockNode[] =>
    mapStable(
      blocks.some((block) => block.disabled === true)
        ? blocks.filter((block) => block.disabled !== true)
        : blocks,
      (block) => mapBranches(block, prune),
    );
  return mapStacks(doc, prune);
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

/** Returns true when this single block is locked as part of a faded worked example (#152). */
export function isBlockLocked(block: BlockNode): boolean {
  return block.locked === true;
}

/**
 * Returns true when `block` itself is locked or contains any locked descendant block.
 * Deleting, moving, pausing, or wrapping such a subtree would alter a locked template block.
 */
export function containsLockedBlock(block: BlockNode): boolean {
  if (block.locked === true) {
    return true;
  }
  return getBlockBranches(block).some(({ blocks }) => blocks.some(containsLockedBlock));
}

/** Removes `locked` flags from a duplicated block subtree so copies never become un-deletable. */
function stripLocked(block: BlockNode): BlockNode {
  const { locked: _locked, ...rest } = block;
  const unlocked = block.locked !== undefined ? (rest as BlockNode) : block;
  return mapBranches(unlocked, (blocks) => mapStable(blocks, stripLocked));
}

/** Removes a block together with everything inside it. Locked blocks cannot be removed. */
export function removeById(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  const point = getPointBefore(doc, blockId);
  if (path === null || point === null || containsLockedBlock(path.block)) {
    return doc;
  }
  return editListAt(doc, point, (blocks) => blocks.toSpliced(point.index, 1));
}

/**
 * Moves a block with its content. `point` refers to the document before the move.
 * A block cannot be moved into itself, and locked blocks (or containers holding them) cannot move.
 */
export function moveBlock(
  doc: BlockProgramDocument,
  blockId: string,
  point: InsertionPoint,
): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  const source = getPointBefore(doc, blockId);
  if (
    path === null ||
    source === null ||
    containsLockedBlock(path.block) ||
    !isValidInsertionPoint(doc, point)
  ) {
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

/** Inserts a copy with fresh ids directly behind the original. Locked blocks cannot be copied. */
export function duplicateBlock(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  const point = getPointAfter(doc, blockId);
  if (path === null || point === null || isBlockLocked(path.block)) {
    return doc;
  }
  return insertAt(doc, point, stripLocked(path.block));
}

/**
 * Puts the neighbours `blockIds` (as returned by `getBlockRange`) into the first body of the empty
 * bracket `wrapper`. The wrapped blocks keep their ids, the bracket gets a free one.
 * Locked blocks (or subtrees containing them) cannot be wrapped.
 */
export function wrapRange(
  doc: BlockProgramDocument,
  blockIds: readonly string[],
  wrapper: BlockNode,
): BlockProgramDocument {
  const [firstId] = blockIds;
  const point = firstId === undefined ? null : getPointBefore(doc, firstId);
  const body = getBlockBranches(wrapper)[0];
  if (point === null || body === undefined) {
    return doc;
  }
  const bracket = claimIds(wrapper, new Set(flattenBlockIds(doc)));
  return editListAt(doc, point, (blocks) => {
    const inside = blocks.slice(point.index, point.index + blockIds.length);
    if (
      !blockIds.every((id, index) => inside[index]?.id === id) ||
      inside.some(containsLockedBlock)
    ) {
      return blocks;
    }
    return blocks.toSpliced(point.index, blockIds.length, withBranch(bracket, body.branch, inside));
  });
}

/** Pauses a block, or switches it on again. Locked blocks (or subtrees containing them) cannot pause. */
export function toggleDisabled(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  const path = findBlockPath(doc, blockId);
  if (path === null || containsLockedBlock(path.block)) {
    return doc;
  }
  return updateBlock(doc, blockId, ({ disabled, ...block }) =>
    disabled === true ? block : { ...block, disabled: true },
  );
}

/** Replaces a single block. The id always stays the same; locked blocks cannot be edited. */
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
      if (block.id !== blockId || isBlockLocked(block)) {
        return block;
      }
      const next = update(block);
      return next.id === blockId ? next : { ...next, id: blockId };
    }),
  );
}
