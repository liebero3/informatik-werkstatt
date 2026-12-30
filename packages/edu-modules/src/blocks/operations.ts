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

/**
 * Puts the neighbours `blockIds` (as returned by `getBlockRange`) into the first body of the empty
 * bracket `wrapper`. The wrapped blocks keep their ids, the bracket gets a free one.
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
    return blockIds.every((id, index) => inside[index]?.id === id)
      ? blocks.toSpliced(point.index, blockIds.length, withBranch(bracket, body.branch, inside))
      : blocks;
  });
}

/** Pauses a block, or switches it on again. A block that runs has no `disabled` field. */
export function toggleDisabled(doc: BlockProgramDocument, blockId: string): BlockProgramDocument {
  return updateBlock(doc, blockId, ({ disabled, ...block }) =>
    disabled === true ? block : { ...block, disabled: true },
  );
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

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isCleanVariableName(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    !CONTROL_CHAR_RE.test(raw) &&
    isValidVariableName(raw)
  );
}

/** Deterministic code-point sort (independent of host ICU locales). */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validates a candidate variable name and returns a pupil-friendly German message when invalid,
 * or `null` when valid. Prototype-safe (`Set` / `isValidVariableName`).
 */
export function validateVariableNameDe(
  rawName: string,
  existingNames?: ReadonlySet<string> | readonly string[],
  currentName?: string,
): string | null {
  if (CONTROL_CHAR_RE.test(rawName)) {
    return "Der Variablenname enthält nicht erlaubte Zeichen.";
  }
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return "Bitte gib einen Variablennamen ein.";
  }
  if (trimmed.length > 64) {
    return "Der Variablenname darf höchstens 64 Zeichen lang sein.";
  }
  if (!isValidVariableName(trimmed)) {
    return `„${trimmed}“ ist ein reservierter Name und kann nicht als Variable verwendet werden.`;
  }
  if (existingNames !== undefined) {
    const existing =
      existingNames instanceof Set ? existingNames : new Set<string>(existingNames);
    const normalizedCurrent = currentName?.trim();
    if (trimmed !== normalizedCurrent && existing.has(trimmed)) {
      return `Eine Variable mit dem Namen „${trimmed}“ gibt es bereits.`;
    }
  }
  return null;
}

/** Combines multiple variable name lists into one deduplicated, deterministically sorted list. */
export function mergeVariableNames(
  ...lists: readonly (readonly string[])[]
): readonly string[] {
  const names = new Set<string>();
  for (const list of lists) {
    for (const candidate of list) {
      if (isCleanVariableName(candidate)) {
        names.add(candidate.trim());
      }
    }
  }
  return [...names].sort(compareNames);
}

function visitExprVarNames(expr: ExprNode, visit: (name: string) => void): void {
  switch (expr.kind) {
    case "var":
      visit(expr.name);
      return;
    case "unary":
      visitExprVarNames(expr.arg, visit);
      return;
    case "binary":
      visitExprVarNames(expr.left, visit);
      visitExprVarNames(expr.right, visit);
      return;
    case "number":
    case "string":
    case "boolean":
    case "sensor":
      return;
    default:
      return assertNever(expr);
  }
}

function visitBlockDirectVarNames(block: BlockNode, visit: (name: string) => void): void {
  switch (block.kind) {
    case "repeat":
      visitExprVarNames(block.times, visit);
      return;
    case "if_else":
    case "while_do":
      visitExprVarNames(block.cond, visit);
      return;
    case "set_var":
      visit(block.name);
      visitExprVarNames(block.value, visit);
      return;
    case "change_var":
      visit(block.name);
      visitExprVarNames(block.delta, visit);
      return;
    case "say":
      visitExprVarNames(block.text, visit);
      return;
    case "turtle_forward":
    case "turtle_backward":
      visitExprVarNames(block.steps, visit);
      return;
    case "turtle_turn_right":
    case "turtle_turn_left":
      visitExprVarNames(block.deg, visit);
      return;
    case "turtle_width":
      visitExprVarNames(block.width, visit);
      return;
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
    case "grid_unmark":
      return;
    default:
      return assertNever(block);
  }
}

function visitAllProgramVarNames(
  doc: BlockProgramDocument,
  visit: (name: string, block: BlockNode) => void,
): void {
  const walk = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      visitBlockDirectVarNames(block, (name) => visit(name, block));
      for (const { blocks: nested } of getBlockBranches(block)) {
        walk(nested);
      }
    }
  };
  for (const fiber of doc.fibers) {
    walk(fiber.blocks);
  }
}

/**
 * Collects every variable name referenced in `set_var`, `change_var`, or nested `var` expressions
 * across all fibers (including disabled blocks), deterministically sorted and prototype-safe.
 */
export function listProgramVariables(doc: BlockProgramDocument): readonly string[] {
  const names = new Set<string>();
  visitAllProgramVarNames(doc, (name) => {
    if (isCleanVariableName(name)) {
      names.add(name.trim());
    }
  });
  return [...names].sort(compareNames);
}

/** Counts every occurrence (`set_var`, `change_var`, and `var` expression) of one variable. */
export function countVariableReferences(doc: BlockProgramDocument, name: string): number {
  const target = name.trim();
  if (target.length === 0) {
    return 0;
  }
  let count = 0;
  visitAllProgramVarNames(doc, (found) => {
    if (found === target) {
      count += 1;
    }
  });
  return count;
}

/**
 * Prototype-safe dictionary (`Object.create(null)`) mapping each variable name in `doc`
 * to its total reference count across all fibers.
 */
export function countProgramVariableReferences(
  doc: BlockProgramDocument,
): Readonly<Record<string, number>> {
  const counts = Object.create(null) as Record<string, number>;
  visitAllProgramVarNames(doc, (name) => {
    counts[name] = (counts[name] ?? 0) + 1;
  });
  return counts;
}

function renameExprVar(expr: ExprNode, oldName: string, newName: string): ExprNode {
  switch (expr.kind) {
    case "var":
      return expr.name === oldName ? { ...expr, name: newName } : expr;
    case "unary": {
      const arg = renameExprVar(expr.arg, oldName, newName);
      return arg === expr.arg ? expr : { ...expr, arg };
    }
    case "binary": {
      const left = renameExprVar(expr.left, oldName, newName);
      const right = renameExprVar(expr.right, oldName, newName);
      return left === expr.left && right === expr.right ? expr : { ...expr, left, right };
    }
    case "number":
    case "string":
    case "boolean":
    case "sensor":
      return expr;
    default:
      return assertNever(expr);
  }
}

function renameBlockOwnVars(block: BlockNode, oldName: string, newName: string): BlockNode {
  switch (block.kind) {
    case "repeat": {
      const times = renameExprVar(block.times, oldName, newName);
      return times === block.times ? block : { ...block, times };
    }
    case "if_else": {
      const cond = renameExprVar(block.cond, oldName, newName);
      return cond === block.cond ? block : { ...block, cond };
    }
    case "while_do": {
      const cond = renameExprVar(block.cond, oldName, newName);
      return cond === block.cond ? block : { ...block, cond };
    }
    case "set_var": {
      const value = renameExprVar(block.value, oldName, newName);
      const nameChanged = block.name === oldName;
      return !nameChanged && value === block.value
        ? block
        : { ...block, name: nameChanged ? newName : block.name, value };
    }
    case "change_var": {
      const delta = renameExprVar(block.delta, oldName, newName);
      const nameChanged = block.name === oldName;
      return !nameChanged && delta === block.delta
        ? block
        : { ...block, name: nameChanged ? newName : block.name, delta };
    }
    case "say": {
      const text = renameExprVar(block.text, oldName, newName);
      return text === block.text ? block : { ...block, text };
    }
    case "turtle_forward":
    case "turtle_backward": {
      const steps = renameExprVar(block.steps, oldName, newName);
      return steps === block.steps ? block : { ...block, steps };
    }
    case "turtle_turn_right":
    case "turtle_turn_left": {
      const deg = renameExprVar(block.deg, oldName, newName);
      return deg === block.deg ? block : { ...block, deg };
    }
    case "turtle_width": {
      const width = renameExprVar(block.width, oldName, newName);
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
    case "grid_unmark":
      return block;
    default:
      return assertNever(block);
  }
}

export interface RenameVariableOptions {
  /** Allow renaming onto a variable name that already exists in `doc`. @default false */
  readonly allowMerge?: boolean;
  /** Block ids that may not be modified; if any of them uses `oldName`, the rename is aborted. */
  readonly lockedBlockIds?: ReadonlySet<string>;
}

/**
 * Consistently renames a variable across all `set_var`, `change_var`, and nested `var` nodes in
 * every fiber. Returns the identical document (`===`) when the rename is invalid, collides with
 * an existing variable (unless `allowMerge`), touches a locked block, or `oldName` is absent.
 */
export function renameVariable(
  doc: BlockProgramDocument,
  oldName: string,
  newName: string,
  options: RenameVariableOptions = {},
): BlockProgramDocument {
  if (!isCleanVariableName(oldName) || !isCleanVariableName(newName)) {
    return doc;
  }
  const from = oldName.trim();
  const to = newName.trim();
  if (from === to) {
    return doc;
  }

  let hasOld = false;
  let hasTarget = false;
  let touchesLocked = false;
  const locked = options.lockedBlockIds;

  visitAllProgramVarNames(doc, (name, block) => {
    if (name === from) {
      hasOld = true;
      if (locked?.has(block.id) === true) {
        touchesLocked = true;
      }
    } else if (name === to) {
      hasTarget = true;
    }
  });

  if (!hasOld || touchesLocked || (hasTarget && options.allowMerge !== true)) {
    return doc;
  }

  const renameList = (blocks: readonly BlockNode[]): readonly BlockNode[] =>
    mapStable(blocks, (block) => {
      const ownRenamed = renameBlockOwnVars(block, from, to);
      return mapBranches(ownRenamed, renameList);
    });

  return mapStacks(doc, renameList);
}
