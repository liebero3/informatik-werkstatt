import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  MAX_PROCEDURES,
  MAX_PROCEDURE_PARAMS,
  defaultExprForParamType,
  hasProcedureFeatures,
  isValidParamName,
  isValidProcedureName,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureDefinition,
  type ProcedureParam,
  type ProcedureParamType,
} from "./ast.js";
import {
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
 * Pure edits on `oide.blocks.v1` / `oide.blocks.v2` documents.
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
  edit: (blocks: readonly BlockNode[], stackId: string) => readonly BlockNode[],
): BlockProgramDocument {
  const fibers = mapStable(doc.fibers, (fiber) => {
    const blocks = edit(fiber.blocks, fiber.id);
    return blocks === fiber.blocks ? fiber : { ...fiber, blocks };
  });
  const procedures =
    doc.procedures === undefined
      ? undefined
      : mapStable(doc.procedures, (proc) => {
          const body = edit(proc.body, proc.id);
          return body === proc.body ? proc : { ...proc, body };
        });
  if (fibers === doc.fibers && procedures === doc.procedures) {
    return doc;
  }
  return {
    ...doc,
    fibers,
    ...(procedures !== undefined ? { procedures } : {}),
  };
}

function normalizeDocSchema(doc: BlockProgramDocument): BlockProgramDocument {
  const usesProcedures = hasProcedureFeatures(doc);
  if (usesProcedures) {
    return doc.schema === BLOCKS_SCHEMA_VERSION_V2
      ? doc
      : { ...doc, schema: BLOCKS_SCHEMA_VERSION_V2 };
  }
  if (doc.procedures !== undefined && doc.procedures.length === 0) {
    const { procedures: _empty, ...rest } = doc;
    return { ...rest, schema: BLOCKS_SCHEMA_VERSION };
  }
  return doc;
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
  const next = editListAt(doc, point, (blocks) => blocks.toSpliced(point.index, 0, inserted));
  return normalizeDocSchema(next);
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
  const next = editListAt(doc, point, (blocks) =>
    mapStable(blocks, (block) => {
      if (block.id !== blockId) {
        return block;
      }
      const updated = update(block);
      return updated.id === blockId ? updated : { ...updated, id: blockId };
    }),
  );
  return next === doc ? doc : normalizeDocSchema(next);
}

// ---------- Custom procedures (#154 / #169) ----------

function getAllUsedStackIds(doc: BlockProgramDocument): Set<string> {
  return new Set(getBlockStacks(doc).map((stack) => stack.id));
}

function getAllUsedParamIds(doc: BlockProgramDocument): Set<string> {
  const ids = new Set<string>();
  for (const proc of doc.procedures ?? []) {
    for (const param of proc.params) {
      ids.add(param.id);
    }
  }
  return ids;
}

export function createUnusedProcedureId(doc: BlockProgramDocument): string {
  const used = getAllUsedStackIds(doc);
  let counter = 1;
  while (used.has(`proc-${counter}`)) {
    counter += 1;
  }
  return `proc-${counter}`;
}

export function createUnusedParamId(
  doc: BlockProgramDocument,
  extraUsed: ReadonlySet<string> = new Set(),
): string {
  const used = getAllUsedParamIds(doc);
  let counter = 1;
  while (used.has(`param-${counter}`) || extraUsed.has(`param-${counter}`)) {
    counter += 1;
  }
  return `param-${counter}`;
}

/** Builds a call block with default argument literals for every parameter of `procedure`. */
export function createProcedureCallBlock(
  procedure: ProcedureDefinition,
  id = "call_procedure-1",
): BlockNode {
  const args: Record<string, ExprNode> = {};
  for (const param of procedure.params) {
    Object.defineProperty(args, param.id, {
      value: defaultExprForParamType(param.type),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return {
    id,
    kind: "call_procedure",
    procedureId: procedure.id,
    args,
  };
}

/** Builds a new procedure definition with fresh unique ids, or `null` if input is invalid. */
export function createProcedureDefinition(
  doc: BlockProgramDocument,
  name: string,
  params: readonly { readonly id?: string; readonly name: string; readonly type: ProcedureParamType }[] = [],
  id?: string,
): ProcedureDefinition | null {
  if (!isValidProcedureName(name) || params.length > MAX_PROCEDURE_PARAMS) {
    return null;
  }
  const usedStackIds = getAllUsedStackIds(doc);
  const procId =
    id !== undefined && isValidProcedureName(id) && !usedStackIds.has(id.trim())
      ? id.trim()
      : createUnusedProcedureId(doc);
  const claimedParamIds = new Set<string>();
  const builtParams: ProcedureParam[] = [];
  for (const raw of params) {
    if (!isValidParamName(raw.name)) {
      return null;
    }
    const candidateId =
      raw.id !== undefined &&
      isValidParamName(raw.id) &&
      !claimedParamIds.has(raw.id.trim())
        ? raw.id.trim()
        : createUnusedParamId(doc, claimedParamIds);
    claimedParamIds.add(candidateId);
    builtParams.push({
      id: candidateId,
      name: raw.name.trim(),
      type: raw.type,
    });
  }
  return {
    id: procId,
    name: name.trim(),
    params: builtParams,
    body: [],
  };
}

/** Counts every `call_procedure` block in the document that references `procedureId`. */
export function countProcedureCalls(doc: BlockProgramDocument, procedureId: string): number {
  let count = 0;
  const visit = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      if (block.kind === "call_procedure" && block.procedureId === procedureId) {
        count += 1;
      }
      for (const { blocks: nested } of getBlockBranches(block)) {
        visit(nested);
      }
    }
  };
  for (const stack of getBlockStacks(doc)) {
    visit(stack.blocks);
  }
  return count;
}

function mapExpr(expr: ExprNode, edit: (node: ExprNode) => ExprNode): ExprNode {
  let next = expr;
  if (expr.kind === "unary") {
    const arg = mapExpr(expr.arg, edit);
    if (arg !== expr.arg) {
      next = { ...expr, arg };
    }
  } else if (expr.kind === "binary") {
    const left = mapExpr(expr.left, edit);
    const right = mapExpr(expr.right, edit);
    if (left !== expr.left || right !== expr.right) {
      next = { ...expr, left, right };
    }
  }
  return edit(next);
}

function mapBlockExprs(block: BlockNode, edit: (node: ExprNode) => ExprNode): BlockNode {
  switch (block.kind) {
    case "repeat": {
      const times = mapExpr(block.times, edit);
      return times === block.times ? block : { ...block, times };
    }
    case "if_else": {
      const cond = mapExpr(block.cond, edit);
      return cond === block.cond ? block : { ...block, cond };
    }
    case "while_do": {
      const cond = mapExpr(block.cond, edit);
      return cond === block.cond ? block : { ...block, cond };
    }
    case "set_var": {
      const value = mapExpr(block.value, edit);
      return value === block.value ? block : { ...block, value };
    }
    case "change_var": {
      const delta = mapExpr(block.delta, edit);
      return delta === block.delta ? block : { ...block, delta };
    }
    case "say": {
      const text = mapExpr(block.text, edit);
      return text === block.text ? block : { ...block, text };
    }
    case "turtle_forward":
    case "turtle_backward": {
      const steps = mapExpr(block.steps, edit);
      return steps === block.steps ? block : { ...block, steps };
    }
    case "turtle_turn_right":
    case "turtle_turn_left": {
      const deg = mapExpr(block.deg, edit);
      return deg === block.deg ? block : { ...block, deg };
    }
    case "turtle_width": {
      const width = mapExpr(block.width, edit);
      return width === block.width ? block : { ...block, width };
    }
    case "call_procedure": {
      let changed = false;
      const nextArgs: Record<string, ExprNode> = {};
      for (const key of Object.keys(block.args)) {
        const prev = block.args[key]!;
        const updated = mapExpr(prev, edit);
        if (updated !== prev) {
          changed = true;
        }
        Object.defineProperty(nextArgs, key, {
          value: updated,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return changed ? { ...block, args: nextArgs } : block;
    }
    default:
      return block;
  }
}

function isLiteralCompatibleWithParamType(expr: ExprNode, type: ProcedureParamType): boolean {
  if (expr.kind === "number" || expr.kind === "string" || expr.kind === "boolean") {
    return expr.kind === type;
  }
  return true;
}

/** Appends a new procedure definition (assigning fresh block & procedure ids if needed). */
export function addProcedure(
  doc: BlockProgramDocument,
  procedure: ProcedureDefinition,
): BlockProgramDocument {
  const existing = doc.procedures ?? [];
  if (
    existing.length >= MAX_PROCEDURES ||
    !isValidProcedureName(procedure.name) ||
    procedure.params.length > MAX_PROCEDURE_PARAMS
  ) {
    return doc;
  }
  const seenParamIds = new Set<string>();
  for (const param of procedure.params) {
    if (!isValidParamName(param.id) || !isValidParamName(param.name) || seenParamIds.has(param.id)) {
      return doc;
    }
    seenParamIds.add(param.id);
  }
  const usedStackIds = getAllUsedStackIds(doc);
  const procId =
    isValidProcedureName(procedure.id) && !usedStackIds.has(procedure.id.trim())
      ? procedure.id.trim()
      : createUnusedProcedureId(doc);
  const usedBlockIds = new Set(flattenBlockIds(doc));
  const body = mapStable(procedure.body, (block) => claimIds(block, usedBlockIds));
  const nextProc: ProcedureDefinition = {
    ...procedure,
    id: procId,
    name: procedure.name.trim(),
    params: procedure.params.map((p) => ({ ...p, id: p.id.trim(), name: p.name.trim() })),
    body,
  };
  return normalizeDocSchema({
    ...doc,
    procedures: [...existing, nextProc],
  });
}

/**
 * Updates a procedure's name and parameter list atomically while preserving its stable `id`.
 * Keeps all `call_procedure` blocks synchronized (preserving existing args by `paramId`, adding
 * defaults for new params, dropping removed params, and replacing removed `param_ref` nodes with
 * safe literal defaults).
 */
export function updateProcedure(
  doc: BlockProgramDocument,
  procedureId: string,
  next: { readonly name: string; readonly params: readonly ProcedureParam[] },
): BlockProgramDocument {
  const procedures = doc.procedures;
  const current = procedures?.find((p) => p.id === procedureId);
  if (
    procedures === undefined ||
    current === undefined ||
    !isValidProcedureName(next.name) ||
    next.params.length > MAX_PROCEDURE_PARAMS
  ) {
    return doc;
  }
  const nextName = next.name.trim();
  const seenParamIds = new Set<string>();
  const normalizedParams: ProcedureParam[] = [];
  for (const param of next.params) {
    if (!isValidParamName(param.id) || !isValidParamName(param.name)) {
      return doc;
    }
    const id = param.id.trim();
    if (seenParamIds.has(id)) {
      return doc;
    }
    seenParamIds.add(id);
    normalizedParams.push({ id, name: param.name.trim(), type: param.type });
  }

  const unchanged =
    current.name === nextName &&
    current.params.length === normalizedParams.length &&
    current.params.every(
      (p, i) =>
        p.id === normalizedParams[i]!.id &&
        p.name === normalizedParams[i]!.name &&
        p.type === normalizedParams[i]!.type,
    );
  if (unchanged) {
    return doc;
  }

  const oldParamsById = new Map(current.params.map((p) => [p.id, p]));
  const removedParamDefaults = new Map<string, ExprNode>();
  for (const oldParam of current.params) {
    if (!seenParamIds.has(oldParam.id)) {
      removedParamDefaults.set(oldParam.id, defaultExprForParamType(oldParam.type));
    }
  }

  const nextProcedures = procedures.map((p) =>
    p.id === procedureId ? { ...p, name: nextName, params: normalizedParams } : p,
  );
  let result: BlockProgramDocument = { ...doc, procedures: nextProcedures };

  // Synchronize all call_procedure blocks and replace any param_ref pointing to removed params.
  const syncBlocks = (blocks: readonly BlockNode[]): readonly BlockNode[] =>
    mapStable(blocks, (rawBlock) => {
      let block = mapBranches(rawBlock, syncBlocks);
      if (removedParamDefaults.size > 0) {
        block = mapBlockExprs(block, (expr) =>
          expr.kind === "param_ref"
            ? (removedParamDefaults.get(expr.paramId) ?? expr)
            : expr,
        );
      }
      if (block.kind === "call_procedure" && block.procedureId === procedureId) {
        const nextArgs: Record<string, ExprNode> = {};
        let argsChanged = Object.keys(block.args).length !== normalizedParams.length;
        for (const param of normalizedParams) {
          const hadOwn = Object.hasOwn(block.args, param.id);
          const existingArg = hadOwn ? block.args[param.id]! : undefined;
          const prevParam = oldParamsById.get(param.id);
          const typeChanged = prevParam !== undefined && prevParam.type !== param.type;
          const chosen =
            existingArg !== undefined && (!typeChanged || isLiteralCompatibleWithParamType(existingArg, param.type))
              ? existingArg
              : defaultExprForParamType(param.type);
          if (!hadOwn || chosen !== existingArg) {
            argsChanged = true;
          }
          Object.defineProperty(nextArgs, param.id, {
            value: chosen,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        if (argsChanged) {
          block = { ...block, args: nextArgs };
        }
      }
      return block;
    });

  result = mapStacks(result, syncBlocks);
  return normalizeDocSchema(result);
}

/** Renames a procedure without breaking any `call_procedure` blocks (which reference `procedureId`). */
export function renameProcedure(
  doc: BlockProgramDocument,
  procedureId: string,
  nextName: string,
): BlockProgramDocument {
  const proc = doc.procedures?.find((p) => p.id === procedureId);
  return proc === undefined ? doc : updateProcedure(doc, procedureId, { name: nextName, params: proc.params });
}

/** Adds a typed parameter to a procedure and populates default args on existing call blocks. */
export function addProcedureParam(
  doc: BlockProgramDocument,
  procedureId: string,
  param: { readonly id?: string; readonly name: string; readonly type: ProcedureParamType },
): BlockProgramDocument {
  const proc = doc.procedures?.find((p) => p.id === procedureId);
  if (proc === undefined || proc.params.length >= MAX_PROCEDURE_PARAMS || !isValidParamName(param.name)) {
    return doc;
  }
  const existingIds = new Set(proc.params.map((p) => p.id));
  const paramId =
    param.id !== undefined && isValidParamName(param.id) && !existingIds.has(param.id.trim())
      ? param.id.trim()
      : createUnusedParamId(doc, existingIds);
  return updateProcedure(doc, procedureId, {
    name: proc.name,
    params: [...proc.params, { id: paramId, name: param.name.trim(), type: param.type }],
  });
}

/** Renames a procedure parameter in place without breaking any `param_ref` or `call_procedure` args. */
export function renameProcedureParam(
  doc: BlockProgramDocument,
  procedureId: string,
  paramId: string,
  nextName: string,
): BlockProgramDocument {
  const proc = doc.procedures?.find((p) => p.id === procedureId);
  if (proc === undefined || !proc.params.some((p) => p.id === paramId)) {
    return doc;
  }
  return updateProcedure(doc, procedureId, {
    name: proc.name,
    params: proc.params.map((p) => (p.id === paramId ? { ...p, name: nextName } : p)),
  });
}

/** Changes a procedure parameter's type and resets incompatible literal args on existing call blocks. */
export function changeProcedureParamType(
  doc: BlockProgramDocument,
  procedureId: string,
  paramId: string,
  nextType: ProcedureParamType,
): BlockProgramDocument {
  const proc = doc.procedures?.find((p) => p.id === procedureId);
  if (proc === undefined || !proc.params.some((p) => p.id === paramId)) {
    return doc;
  }
  return updateProcedure(doc, procedureId, {
    name: proc.name,
    params: proc.params.map((p) => (p.id === paramId ? { ...p, type: nextType } : p)),
  });
}

/** Removes a parameter from a procedure, cleans up `call_procedure.args`, and replaces dangling `param_ref`s. */
export function removeProcedureParam(
  doc: BlockProgramDocument,
  procedureId: string,
  paramId: string,
): BlockProgramDocument {
  const proc = doc.procedures?.find((p) => p.id === procedureId);
  if (proc === undefined || !proc.params.some((p) => p.id === paramId)) {
    return doc;
  }
  return updateProcedure(doc, procedureId, {
    name: proc.name,
    params: proc.params.filter((p) => p.id !== paramId),
  });
}

/** Removes a procedure definition and cleanly removes all `call_procedure` blocks that called it. */
export function removeProcedure(
  doc: BlockProgramDocument,
  procedureId: string,
): BlockProgramDocument {
  const procedures = doc.procedures;
  const target = procedures?.find((p) => p.id === procedureId);
  if (procedures === undefined || target === undefined) {
    return doc;
  }
  const removedParamDefaults = new Map<string, ExprNode>(
    target.params.map((param) => [param.id, defaultExprForParamType(param.type)]),
  );
  const remaining = procedures.filter((p) => p.id !== procedureId);
  const pruneCalls = (blocks: readonly BlockNode[]): readonly BlockNode[] => {
    const filtered = blocks.some(
      (block) => block.kind === "call_procedure" && block.procedureId === procedureId,
    )
      ? blocks.filter(
          (block) => !(block.kind === "call_procedure" && block.procedureId === procedureId),
        )
      : blocks;
    return mapStable(filtered, (rawBlock) => {
      let block = mapBranches(rawBlock, pruneCalls);
      if (removedParamDefaults.size > 0) {
        block = mapBlockExprs(block, (expr) =>
          expr.kind === "param_ref"
            ? (removedParamDefaults.get(expr.paramId) ?? expr)
            : expr,
        );
      }
      return block;
    });
  };
  const withoutProc: BlockProgramDocument = { ...doc, procedures: remaining };
  return normalizeDocSchema(mapStacks(withoutProc, pruneCalls));
}
