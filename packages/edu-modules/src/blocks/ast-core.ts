import type { GridWorldDocument } from "@oide/stage/core";

/**
 * Pure, engine-free AST definitions, validation, and read-only parsing for `oide.blocks.v1`.
 * 100% isomorphic and zero runtime `@oide/stage` imports, so Zone 2 (`@oide/edu-modules/blocks/renderer`)
 * and headless Node tools never pull in any stage simulation engine.
 */
export const BLOCKS_SCHEMA_VERSION = "oide.blocks.v1" as const;

export const MAX_NODES = 512;
export const MAX_DEPTH = 32;
export const MAX_FIBERS = 16;

export type GridWorldSpec = GridWorldDocument;

export type BlockProgramMode = "turtle" | "grid";

export type BlockFiberTrigger = "on_start" | "on_key_pressed" | "on_broadcast";

export type BinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "and"
  | "or";

export type UnaryOp = "-" | "not";

export type SensorKind =
  | "grid_front_clear"
  | "grid_left_clear"
  | "grid_right_clear"
  | "grid_on_item"
  | "grid_on_goal"
  | "grid_is_marked"
  | "turtle_x"
  | "turtle_y"
  | "turtle_heading";

export type ExprNode =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "var"; readonly name: string }
  | {
      readonly kind: "binary";
      readonly op: BinaryOp;
      readonly left: ExprNode;
      readonly right: ExprNode;
    }
  | { readonly kind: "unary"; readonly op: UnaryOp; readonly arg: ExprNode }
  | { readonly kind: "sensor"; readonly sensor: SensorKind };

/** `disabled`: the pupil paused the block. It stays in the program, but never runs. */
export type BlockNode = BlockNodeVariant & { readonly disabled?: boolean };

type BlockNodeVariant =
  // Control & Variables
  | {
      readonly id: string;
      readonly kind: "repeat";
      readonly times: ExprNode;
      readonly body: readonly BlockNode[];
    }
  | {
      readonly id: string;
      readonly kind: "if_else";
      readonly cond: ExprNode;
      readonly thenBody: readonly BlockNode[];
      readonly elseBody: readonly BlockNode[];
    }
  | {
      readonly id: string;
      readonly kind: "while_do";
      readonly cond: ExprNode;
      readonly body: readonly BlockNode[];
    }
  | {
      readonly id: string;
      readonly kind: "set_var";
      readonly name: string;
      readonly value: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "change_var";
      readonly name: string;
      readonly delta: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "say";
      readonly text: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "broadcast";
      readonly eventName: string;
    }
  // Turtle
  | {
      readonly id: string;
      readonly kind: "turtle_forward";
      readonly steps: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_backward";
      readonly steps: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_turn_right";
      readonly deg: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_turn_left";
      readonly deg: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_pen";
      readonly down: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_color";
      readonly color: string;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_width";
      readonly width: ExprNode;
    }
  | {
      readonly id: string;
      readonly kind: "turtle_fill";
      readonly color: string;
      readonly body: readonly BlockNode[];
    }
  // GridWorld
  | { readonly id: string; readonly kind: "grid_move" }
  | { readonly id: string; readonly kind: "grid_turn_left" }
  | { readonly id: string; readonly kind: "grid_turn_right" }
  | { readonly id: string; readonly kind: "grid_pick_up" }
  | { readonly id: string; readonly kind: "grid_put_down" }
  | { readonly id: string; readonly kind: "grid_mark" }
  | { readonly id: string; readonly kind: "grid_unmark" };

export interface BlockFiber {
  readonly id: string;
  readonly trigger: BlockFiberTrigger;
  readonly key?: string;
  readonly eventName?: string;
  readonly blocks: readonly BlockNode[];
}

export interface BlockProgramMeta {
  readonly title?: string;
  readonly showcaseOptOut?: boolean;
}

export interface BlockProgramDocument {
  readonly schema: typeof BLOCKS_SCHEMA_VERSION;
  readonly mode: BlockProgramMode;
  readonly gridMap?: GridWorldSpec;
  readonly fibers: readonly BlockFiber[];
  readonly meta?: BlockProgramMeta;
}

export interface BlockValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface BlockValidationResult {
  readonly valid: boolean;
  readonly issues: readonly BlockValidationIssue[];
  readonly nodeCount: number;
  readonly maxDepth: number;
}

export class BlockProgramValidationError extends Error {
  readonly issues: readonly BlockValidationIssue[];

  constructor(issues: readonly BlockValidationIssue[]) {
    super(
      issues.length > 0
        ? `Invalid block program (${issues.length} issue(s)): ${issues[0]!.path}: ${issues[0]!.message}`
        : "Invalid block program.",
    );
    this.name = "BlockProgramValidationError";
    this.issues = issues;
  }
}

const FORBIDDEN_VAR_NAMES = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const VALID_BINARY_OPS = new Set<string>([
  "+",
  "-",
  "*",
  "/",
  "%",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "and",
  "or",
]);

const VALID_UNARY_OPS = new Set<string>(["-", "not"]);

const VALID_SENSORS = new Set<string>([
  "grid_front_clear",
  "grid_left_clear",
  "grid_right_clear",
  "grid_on_item",
  "grid_on_goal",
  "grid_is_marked",
  "turtle_x",
  "turtle_y",
  "turtle_heading",
]);

const VALID_TRIGGERS = new Set<string>(["on_start", "on_key_pressed", "on_broadcast"]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isSafeIdentifierString(value: unknown, maxLen = 64): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value)
  );
}

interface ValidationState {
  nodeCount: number;
  maxDepth: number;
  readonly issues: BlockValidationIssue[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Carries fields over that this version does not know, so editing a file never drops them.
 * They are not validated and have no effect here.
 */
function withUnknownFields<T extends object>(raw: Record<string, unknown>, parsed: T): T {
  return { ...raw, ...parsed };
}

export function isValidVariableName(name: unknown): name is string {
  if (typeof name !== "string") {
    return false;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return false;
  }
  if (FORBIDDEN_VAR_NAMES.has(trimmed)) {
    return false;
  }
  return true;
}

function parseExprNode(
  raw: unknown,
  path: string,
  depth: number,
  state: ValidationState,
): ExprNode {
  state.nodeCount += 1;
  if (depth > state.maxDepth) {
    state.maxDepth = depth;
  }
  if (state.nodeCount > MAX_NODES) {
    state.issues.push({
      path,
      message: `AST node limit exceeded (max ${MAX_NODES}).`,
    });
    return { kind: "number", value: 0 };
  }
  if (depth > MAX_DEPTH) {
    state.issues.push({
      path,
      message: `Maximum AST nesting depth exceeded (max ${MAX_DEPTH}).`,
    });
    return { kind: "number", value: 0 };
  }

  if (!isPlainRecord(raw)) {
    state.issues.push({ path, message: "Expression must be an object." });
    return { kind: "number", value: 0 };
  }

  const kind = getOwn(raw, "kind");
  switch (kind) {
    case "number": {
      const value = getOwn(raw, "value");
      if (typeof value !== "number" || !Number.isFinite(value)) {
        state.issues.push({ path: `${path}.value`, message: "Number literal must be finite." });
        return { kind: "number", value: 0 };
      }
      return { kind: "number", value };
    }
    case "string": {
      const value = getOwn(raw, "value");
      if (typeof value !== "string") {
        state.issues.push({ path: `${path}.value`, message: "String literal must be a string." });
        return { kind: "string", value: "" };
      }
      if (value.length > 512) {
        state.issues.push({ path: `${path}.value`, message: "String literal exceeds 512 chars." });
      }
      return { kind: "string", value };
    }
    case "boolean": {
      const value = getOwn(raw, "value");
      if (typeof value !== "boolean") {
        state.issues.push({ path: `${path}.value`, message: "Boolean literal must be boolean." });
        return { kind: "boolean", value: false };
      }
      return { kind: "boolean", value };
    }
    case "var": {
      const name = getOwn(raw, "name");
      if (!isValidVariableName(name)) {
        state.issues.push({
          path: `${path}.name`,
          message: `Forbidden or invalid variable name '${String(name)}'.`,
        });
        return { kind: "var", name: "x" };
      }
      return { kind: "var", name: name.trim() };
    }
    case "binary": {
      const op = getOwn(raw, "op");
      if (typeof op !== "string" || !VALID_BINARY_OPS.has(op)) {
        state.issues.push({ path: `${path}.op`, message: `Unknown binary operator '${String(op)}'.` });
        return { kind: "number", value: 0 };
      }
      const left = parseExprNode(getOwn(raw, "left"), `${path}.left`, depth + 1, state);
      const right = parseExprNode(getOwn(raw, "right"), `${path}.right`, depth + 1, state);
      return { kind: "binary", op: op as BinaryOp, left, right };
    }
    case "unary": {
      const op = getOwn(raw, "op");
      if (typeof op !== "string" || !VALID_UNARY_OPS.has(op)) {
        state.issues.push({ path: `${path}.op`, message: `Unknown unary operator '${String(op)}'.` });
        return { kind: "number", value: 0 };
      }
      const arg = parseExprNode(getOwn(raw, "arg"), `${path}.arg`, depth + 1, state);
      return { kind: "unary", op: op as UnaryOp, arg };
    }
    case "sensor": {
      const sensor = getOwn(raw, "sensor");
      if (typeof sensor !== "string" || !VALID_SENSORS.has(sensor)) {
        state.issues.push({
          path: `${path}.sensor`,
          message: `Unknown sensor '${String(sensor)}'.`,
        });
        return { kind: "boolean", value: false };
      }
      return { kind: "sensor", sensor: sensor as SensorKind };
    }
    default:
      state.issues.push({ path: `${path}.kind`, message: `Unknown expression kind '${String(kind)}'.` });
      return { kind: "number", value: 0 };
  }
}

function parseBlockList(
  raw: unknown,
  path: string,
  depth: number,
  state: ValidationState,
): BlockNode[] {
  if (!Array.isArray(raw)) {
    state.issues.push({ path, message: "Block list must be an array." });
    return [];
  }
  const result: BlockNode[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (state.nodeCount >= MAX_NODES) {
      state.issues.push({
        path: `${path}[${i}]`,
        message: `AST node limit exceeded (max ${MAX_NODES}).`,
      });
      break;
    }
    const rawBlock: unknown = raw[i];
    const block = parseBlockNode(rawBlock, `${path}[${i}]`, depth, state);
    if (isPlainRecord(rawBlock) && !["undefined", "boolean"].includes(typeof rawBlock["disabled"])) {
      state.issues.push({ path: `${path}[${i}].disabled`, message: "'disabled' must be a boolean." });
    }
    result.push(isPlainRecord(rawBlock) ? withUnknownFields(rawBlock, block) : block);
  }
  return result;
}

function parseBlockNode(
  raw: unknown,
  path: string,
  depth: number,
  state: ValidationState,
): BlockNode {
  state.nodeCount += 1;
  if (depth > state.maxDepth) {
    state.maxDepth = depth;
  }
  if (state.nodeCount > MAX_NODES) {
    state.issues.push({
      path,
      message: `AST node limit exceeded (max ${MAX_NODES}).`,
    });
    return { id: "overflow", kind: "grid_mark" };
  }
  if (depth > MAX_DEPTH) {
    state.issues.push({
      path,
      message: `Maximum AST nesting depth exceeded (max ${MAX_DEPTH}).`,
    });
    return { id: "depth-overflow", kind: "grid_mark" };
  }

  if (!isPlainRecord(raw)) {
    state.issues.push({ path, message: "Block node must be an object." });
    return { id: "invalid", kind: "grid_mark" };
  }

  const rawId = getOwn(raw, "id");
  const id = isSafeIdentifierString(rawId, 64)
    ? rawId.trim()
    : (() => {
        state.issues.push({
          path: `${path}.id`,
          message: "Block 'id' must be a non-empty string (<= 64 chars) without control characters.",
        });
        return `missing-${state.nodeCount}`;
      })();

  const kind = getOwn(raw, "kind");
  switch (kind) {
    case "repeat":
      return {
        id,
        kind: "repeat",
        times: parseExprNode(getOwn(raw, "times"), `${path}.times`, depth + 1, state),
        body: parseBlockList(getOwn(raw, "body"), `${path}.body`, depth + 1, state),
      };
    case "if_else":
      return {
        id,
        kind: "if_else",
        cond: parseExprNode(getOwn(raw, "cond"), `${path}.cond`, depth + 1, state),
        thenBody: parseBlockList(getOwn(raw, "thenBody"), `${path}.thenBody`, depth + 1, state),
        elseBody: parseBlockList(getOwn(raw, "elseBody") ?? [], `${path}.elseBody`, depth + 1, state),
      };
    case "while_do":
      return {
        id,
        kind: "while_do",
        cond: parseExprNode(getOwn(raw, "cond"), `${path}.cond`, depth + 1, state),
        body: parseBlockList(getOwn(raw, "body"), `${path}.body`, depth + 1, state),
      };
    case "set_var": {
      const name = getOwn(raw, "name");
      if (!isValidVariableName(name)) {
        state.issues.push({
          path: `${path}.name`,
          message: `Forbidden or invalid variable name '${String(name)}'.`,
        });
      }
      return {
        id,
        kind: "set_var",
        name: isValidVariableName(name) ? name.trim() : "x",
        value: parseExprNode(getOwn(raw, "value"), `${path}.value`, depth + 1, state),
      };
    }
    case "change_var": {
      const name = getOwn(raw, "name");
      if (!isValidVariableName(name)) {
        state.issues.push({
          path: `${path}.name`,
          message: `Forbidden or invalid variable name '${String(name)}'.`,
        });
      }
      return {
        id,
        kind: "change_var",
        name: isValidVariableName(name) ? name.trim() : "x",
        delta: parseExprNode(getOwn(raw, "delta"), `${path}.delta`, depth + 1, state),
      };
    }
    case "say":
      return {
        id,
        kind: "say",
        text: parseExprNode(getOwn(raw, "text"), `${path}.text`, depth + 1, state),
      };
    case "broadcast": {
      const eventName = getOwn(raw, "eventName");
      if (!isSafeIdentifierString(eventName, 64)) {
        state.issues.push({
          path: `${path}.eventName`,
          message: "Broadcast 'eventName' must be a non-empty string (<= 64 chars) without control characters.",
        });
        return { id, kind: "broadcast", eventName: "" };
      }
      return { id, kind: "broadcast", eventName: eventName.trim() };
    }
    case "turtle_forward":
      return {
        id,
        kind: "turtle_forward",
        steps: parseExprNode(getOwn(raw, "steps"), `${path}.steps`, depth + 1, state),
      };
    case "turtle_backward":
      return {
        id,
        kind: "turtle_backward",
        steps: parseExprNode(getOwn(raw, "steps"), `${path}.steps`, depth + 1, state),
      };
    case "turtle_turn_right":
      return {
        id,
        kind: "turtle_turn_right",
        deg: parseExprNode(getOwn(raw, "deg"), `${path}.deg`, depth + 1, state),
      };
    case "turtle_turn_left":
      return {
        id,
        kind: "turtle_turn_left",
        deg: parseExprNode(getOwn(raw, "deg"), `${path}.deg`, depth + 1, state),
      };
    case "turtle_pen": {
      const down = getOwn(raw, "down");
      if (typeof down !== "boolean") {
        state.issues.push({ path: `${path}.down`, message: "'down' must be a boolean." });
        return { id, kind: "turtle_pen", down: true };
      }
      return { id, kind: "turtle_pen", down };
    }
    case "turtle_color": {
      const color = getOwn(raw, "color");
      if (typeof color !== "string" || color.trim().length === 0 || color.length > 64) {
        state.issues.push({ path: `${path}.color`, message: "'color' must be a non-empty string." });
        return { id, kind: "turtle_color", color: "#0072B2" };
      }
      return { id, kind: "turtle_color", color: color.trim() };
    }
    case "turtle_width":
      return {
        id,
        kind: "turtle_width",
        width: parseExprNode(getOwn(raw, "width"), `${path}.width`, depth + 1, state),
      };
    case "turtle_fill": {
      const color = getOwn(raw, "color");
      if (typeof color !== "string" || color.trim().length === 0 || color.length > 64) {
        state.issues.push({ path: `${path}.color`, message: "'color' must be a non-empty string." });
      }
      return {
        id,
        kind: "turtle_fill",
        color: typeof color === "string" && color.trim().length > 0 ? color.trim() : "#56B4E9",
        body: parseBlockList(getOwn(raw, "body"), `${path}.body`, depth + 1, state),
      };
    }
    case "grid_move":
      return { id, kind: "grid_move" };
    case "grid_turn_left":
      return { id, kind: "grid_turn_left" };
    case "grid_turn_right":
      return { id, kind: "grid_turn_right" };
    case "grid_pick_up":
      return { id, kind: "grid_pick_up" };
    case "grid_put_down":
      return { id, kind: "grid_put_down" };
    case "grid_mark":
      return { id, kind: "grid_mark" };
    case "grid_unmark":
      return { id, kind: "grid_unmark" };
    default:
      state.issues.push({ path: `${path}.kind`, message: `Unknown block kind '${String(kind)}'.` });
      return { id, kind: "grid_mark" };
  }
}

export type GridMapValidator = (raw: unknown) => GridWorldSpec;

function parseGridMapShallow(raw: unknown): GridWorldSpec {
  if (!isPlainRecord(raw) || getOwn(raw, "schema") !== "oide.gridworld.v1") {
    throw new Error("GridWorld map must be an object with schema 'oide.gridworld.v1'.");
  }
  return raw as unknown as GridWorldSpec;
}

export function parseBlockProgramInternal(
  input: unknown,
  validateGridMap: GridMapValidator = parseGridMapShallow,
): {
  readonly doc: BlockProgramDocument | null;
  readonly validation: BlockValidationResult;
} {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        doc: null,
        validation: {
          valid: false,
          issues: [{ path: "$", message: `Invalid JSON: ${message}` }],
          nodeCount: 0,
          maxDepth: 0,
        },
      };
    }
  }

  const state: ValidationState = {
    nodeCount: 0,
    maxDepth: 0,
    issues: [],
  };

  if (!isPlainRecord(raw)) {
    state.issues.push({ path: "$", message: "Block program document must be a JSON object." });
    return {
      doc: null,
      validation: { valid: false, issues: state.issues, nodeCount: 0, maxDepth: 0 },
    };
  }

  if (getOwn(raw, "schema") !== BLOCKS_SCHEMA_VERSION) {
    state.issues.push({
      path: "$.schema",
      message: `Expected schema '${BLOCKS_SCHEMA_VERSION}', got '${String(getOwn(raw, "schema"))}'.`,
    });
  }

  const rawMode = getOwn(raw, "mode");
  if (rawMode !== "turtle" && rawMode !== "grid") {
    state.issues.push({
      path: "$.mode",
      message: `Expected mode 'turtle' or 'grid', got '${String(rawMode)}'.`,
    });
  }
  const mode: BlockProgramMode = rawMode === "grid" ? "grid" : "turtle";

  let gridMap: GridWorldSpec | undefined;
  const rawGridMap = getOwn(raw, "gridMap");
  if (rawGridMap !== undefined) {
    try {
      gridMap = validateGridMap(rawGridMap);
    } catch (err) {
      state.issues.push({
        path: "$.gridMap",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const rawFibers = getOwn(raw, "fibers");
  const fibers: BlockFiber[] = [];
  if (!Array.isArray(rawFibers)) {
    state.issues.push({ path: "$.fibers", message: "'fibers' must be an array." });
  } else {
    if (rawFibers.length > MAX_FIBERS) {
      state.issues.push({
        path: "$.fibers",
        message: `Fiber limit exceeded (max ${MAX_FIBERS}, got ${rawFibers.length}).`,
      });
    }
    const seenFiberIds = new Set<string>();
    const count = Math.min(rawFibers.length, MAX_FIBERS);
    for (let i = 0; i < count; i += 1) {
      const fRaw = rawFibers[i];
      const fPath = `$.fibers[${i}]`;
      if (!isPlainRecord(fRaw)) {
        state.issues.push({ path: fPath, message: "Fiber must be an object." });
        continue;
      }
      const rawId = getOwn(fRaw, "id");
      const id = isSafeIdentifierString(rawId, 64) ? rawId.trim() : `fiber-${i}`;
      if (!isSafeIdentifierString(rawId, 64)) {
        state.issues.push({
          path: `${fPath}.id`,
          message: "Fiber 'id' must be a non-empty string (<= 64 chars) without control characters.",
        });
      } else if (seenFiberIds.has(id)) {
        state.issues.push({ path: `${fPath}.id`, message: `Duplicate fiber id '${id}'.` });
      }
      seenFiberIds.add(id);

      const rawTrigger = getOwn(fRaw, "trigger");
      if (typeof rawTrigger !== "string" || !VALID_TRIGGERS.has(rawTrigger)) {
        state.issues.push({
          path: `${fPath}.trigger`,
          message: `Invalid fiber trigger '${String(rawTrigger)}'.`,
        });
      }
      const trigger: BlockFiberTrigger =
        rawTrigger === "on_key_pressed" || rawTrigger === "on_broadcast" ? rawTrigger : "on_start";

      const rawKey = getOwn(fRaw, "key");
      const key = isSafeIdentifierString(rawKey, 64) ? rawKey.trim() : undefined;
      if (rawKey !== undefined && key === undefined) {
        state.issues.push({
          path: `${fPath}.key`,
          message: "Fiber 'key' must be a non-empty string (<= 64 chars) without control characters.",
        });
      } else if (trigger === "on_key_pressed" && key === undefined) {
        state.issues.push({
          path: `${fPath}.key`,
          message: "Fiber with trigger 'on_key_pressed' requires a non-empty 'key'.",
        });
      }

      const rawEventName = getOwn(fRaw, "eventName");
      const eventName = isSafeIdentifierString(rawEventName, 64)
        ? rawEventName.trim()
        : undefined;
      if (rawEventName !== undefined && eventName === undefined) {
        state.issues.push({
          path: `${fPath}.eventName`,
          message: "Fiber 'eventName' must be a non-empty string (<= 64 chars) without control characters.",
        });
      } else if (trigger === "on_broadcast" && eventName === undefined) {
        state.issues.push({
          path: `${fPath}.eventName`,
          message: "Fiber with trigger 'on_broadcast' requires a non-empty 'eventName'.",
        });
      }

      const blocks = parseBlockList(getOwn(fRaw, "blocks"), `${fPath}.blocks`, 1, state);
      fibers.push(
        withUnknownFields(fRaw, {
          id,
          trigger,
          ...(key !== undefined ? { key } : {}),
          ...(eventName !== undefined ? { eventName } : {}),
          blocks,
        }),
      );
    }
  }

  let meta: BlockProgramMeta | undefined;
  const rawMeta = getOwn(raw, "meta");
  if (rawMeta !== undefined) {
    if (!isPlainRecord(rawMeta)) {
      state.issues.push({ path: "$.meta", message: "'meta' must be an object." });
    } else {
      const rawTitle = getOwn(rawMeta, "title");
      const rawOptOut = getOwn(rawMeta, "showcaseOptOut");
      if (rawTitle !== undefined && typeof rawTitle !== "string") {
        state.issues.push({ path: "$.meta.title", message: "'meta.title' must be a string." });
      }
      if (rawOptOut !== undefined && typeof rawOptOut !== "boolean") {
        state.issues.push({
          path: "$.meta.showcaseOptOut",
          message: "'meta.showcaseOptOut' must be a boolean.",
        });
      }
      meta = withUnknownFields(rawMeta, {
        ...(typeof rawTitle === "string" ? { title: rawTitle } : {}),
        ...(typeof rawOptOut === "boolean" ? { showcaseOptOut: rawOptOut } : {}),
      });
    }
  }

  const valid = state.issues.length === 0;
  const doc: BlockProgramDocument | null = valid
    ? withUnknownFields(raw, {
        schema: BLOCKS_SCHEMA_VERSION,
        mode,
        ...(gridMap !== undefined ? { gridMap } : {}),
        fibers,
        ...(meta !== undefined ? { meta } : {}),
      })
    : null;

  return {
    doc,
    validation: {
      valid,
      issues: state.issues,
      nodeCount: state.nodeCount,
      maxDepth: state.maxDepth,
    },
  };
}

export type ParseBlockProgramReadOnlyResult =
  | { readonly ok: true; readonly doc: BlockProgramDocument }
  | { readonly ok: false; readonly error: string };

const BLANK_READONLY_DOC: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION,
  mode: "turtle",
  fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
};

/**
 * Engine-free parser for strictly read-only rendering (Zone 2 Beamer / SpeedGrader).
 * Accepts empty string, `{}`, or `{ meta }` blank starters and validates all block AST limits
 * without importing any `@oide/stage` simulation engine.
 */
export function parseBlockProgramReadOnly(source: string): ParseBlockProgramReadOnlyResult {
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    return { ok: true, doc: BLANK_READONLY_DOC };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (isPlainRecord(parsedJson) && Object.keys(parsedJson).every((key) => key === "meta")) {
    const rawMeta = getOwn(parsedJson, "meta");
    if (rawMeta === undefined) {
      return { ok: true, doc: BLANK_READONLY_DOC };
    }
    if (!isPlainRecord(rawMeta)) {
      return { ok: false, error: "$.meta: 'meta' must be an object." };
    }
    const rawOptOut = getOwn(rawMeta, "showcaseOptOut");
    if (rawOptOut !== undefined && typeof rawOptOut !== "boolean") {
      return { ok: false, error: "$.meta.showcaseOptOut: 'showcaseOptOut' must be a boolean." };
    }
    return {
      ok: true,
      doc: {
        ...BLANK_READONLY_DOC,
        meta: {
          ...(typeof getOwn(rawMeta, "title") === "string"
            ? { title: getOwn(rawMeta, "title") as string }
            : {}),
          ...(typeof rawOptOut === "boolean" ? { showcaseOptOut: rawOptOut } : {}),
        },
      },
    };
  }

  const { doc, validation } = parseBlockProgramInternal(parsedJson, parseGridMapShallow);
  if (doc === null || !validation.valid) {
    const first = validation.issues[0];
    return {
      ok: false,
      error: first !== undefined ? `${first.path}: ${first.message}` : "Ungültiges Blockprogramm.",
    };
  }
  return {
    ok: true,
    doc: doc.fibers.length > 0 ? doc : { ...doc, fibers: BLANK_READONLY_DOC.fibers },
  };
}

/**
 * Serializes a `BlockProgramDocument` to formatted JSON.
 */
export function serializeBlockProgram(doc: BlockProgramDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Checks whether a serialized Blocks document has Beamer opt-out enabled (`meta.showcaseOptOut === true`).
 */
export function hasBlocksOptOut(source: string): boolean {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!isPlainRecord(parsed)) {
      return false;
    }
    const meta = getOwn(parsed, "meta");
    return isPlainRecord(meta) && getOwn(meta, "showcaseOptOut") === true;
  } catch {
    return false;
  }
}
