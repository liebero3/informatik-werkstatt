import { parseGridWorldV1, type GridWorldDocument } from "@oide/stage/core";

/**
 * Canonical schema versions for Blocks programs (`program.blocks.json`).
 * `oide.blocks.v1` is Kl. 6 base; `oide.blocks.v2` adds custom procedures (`#154`, `#169`).
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */
export const BLOCKS_SCHEMA_VERSION = "oide.blocks.v1" as const;
export const BLOCKS_SCHEMA_VERSION_V2 = "oide.blocks.v2" as const;
export type BlockSchemaVersion =
  | typeof BLOCKS_SCHEMA_VERSION
  | typeof BLOCKS_SCHEMA_VERSION_V2;

export const MAX_NODES = 512;
export const MAX_DEPTH = 32;
export const MAX_FIBERS = 16;
export const MAX_PROCEDURES = 32;
export const MAX_PROCEDURE_PARAMS = 8;

export type ProcedureParamType = "number" | "string" | "boolean";

export interface ProcedureParam {
  readonly id: string;
  readonly name: string;
  readonly type: ProcedureParamType;
}

export interface ProcedureDefinition {
  readonly id: string;
  readonly name: string;
  readonly params: readonly ProcedureParam[];
  readonly body: readonly BlockNode[];
}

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
  | { readonly kind: "param_ref"; readonly paramId: string }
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
  | { readonly id: string; readonly kind: "grid_unmark" }
  // Custom Procedures (#154 / #169)
  | {
      readonly id: string;
      readonly kind: "call_procedure";
      readonly procedureId: string;
      readonly args: Readonly<Record<string, ExprNode>>;
    };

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
  readonly schema: BlockSchemaVersion;
  readonly mode: BlockProgramMode;
  readonly gridMap?: GridWorldSpec;
  readonly procedures?: readonly ProcedureDefinition[];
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

const VALID_PARAM_TYPES = new Set<string>(["number", "string", "boolean"]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isSafeIdentifierString(value: unknown, maxLen = 64): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value)
  );
}

function isSafeNonForbiddenId(value: unknown, maxLen = 64): value is string {
  return isSafeIdentifierString(value, maxLen) && !FORBIDDEN_VAR_NAMES.has(value.trim());
}

export function isValidProcedureName(name: unknown): name is string {
  return isSafeNonForbiddenId(name, 64);
}

export function isValidParamName(name: unknown): name is string {
  return isSafeNonForbiddenId(name, 64);
}

export function defaultExprForParamType(type: ProcedureParamType): ExprNode {
  switch (type) {
    case "number":
      return { kind: "number", value: 0 };
    case "string":
      return { kind: "string", value: "" };
    case "boolean":
      return { kind: "boolean", value: false };
  }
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
    case "param_ref": {
      const paramId = getOwn(raw, "paramId");
      if (!isSafeNonForbiddenId(paramId, 64)) {
        state.issues.push({
          path: `${path}.paramId`,
          message: `Forbidden or invalid parameter id '${String(paramId)}'.`,
        });
        return { kind: "param_ref", paramId: "p" };
      }
      return { kind: "param_ref", paramId: paramId.trim() };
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
    case "call_procedure": {
      const rawProcId = getOwn(raw, "procedureId");
      const procedureId = isSafeNonForbiddenId(rawProcId, 64)
        ? rawProcId.trim()
        : (() => {
            state.issues.push({
              path: `${path}.procedureId`,
              message:
                "Procedure call 'procedureId' must be a safe non-empty string (<= 64 chars) without control characters.",
            });
            return "invalid-procedure";
          })();
      const rawArgs = getOwn(raw, "args");
      const args: Record<string, ExprNode> = {};
      if (rawArgs !== undefined) {
        if (!isPlainRecord(rawArgs)) {
          state.issues.push({
            path: `${path}.args`,
            message: "Procedure call 'args' must be an object.",
          });
        } else {
          const keys = Object.keys(rawArgs);
          if (keys.length > MAX_PROCEDURE_PARAMS) {
            state.issues.push({
              path: `${path}.args`,
              message: `Procedure call argument limit exceeded (max ${MAX_PROCEDURE_PARAMS}, got ${keys.length}).`,
            });
          }
          const seenArgKeys = new Set<string>();
          const limit = Math.min(keys.length, MAX_PROCEDURE_PARAMS);
          for (let i = 0; i < limit; i += 1) {
            const key = keys[i]!;
            if (!isSafeNonForbiddenId(key, 64)) {
              state.issues.push({
                path: `${path}.args.${key}`,
                message: `Forbidden or invalid procedure argument key '${key}'.`,
              });
              continue;
            }
            const trimmedKey = key.trim();
            if (seenArgKeys.has(trimmedKey)) {
              state.issues.push({
                path: `${path}.args.${key}`,
                message: `Duplicate procedure argument key '${trimmedKey}'.`,
              });
              continue;
            }
            seenArgKeys.add(trimmedKey);
            const value = parseExprNode(
              getOwn(rawArgs, key),
              `${path}.args.${trimmedKey}`,
              depth + 1,
              state,
            );
            Object.defineProperty(args, trimmedKey, {
              value,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
      }
      return { id, kind: "call_procedure", procedureId, args };
    }
    default:
      state.issues.push({ path: `${path}.kind`, message: `Unknown block kind '${String(kind)}'.` });
      return { id, kind: "grid_mark" };
  }
}

function parseInternal(input: unknown): {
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

  const rawSchema = getOwn(raw, "schema");
  if (rawSchema !== BLOCKS_SCHEMA_VERSION && rawSchema !== BLOCKS_SCHEMA_VERSION_V2) {
    state.issues.push({
      path: "$.schema",
      message: `Expected schema '${BLOCKS_SCHEMA_VERSION}' or '${BLOCKS_SCHEMA_VERSION_V2}', got '${String(rawSchema)}'.`,
    });
  }
  const schema: BlockSchemaVersion =
    rawSchema === BLOCKS_SCHEMA_VERSION_V2 ? BLOCKS_SCHEMA_VERSION_V2 : BLOCKS_SCHEMA_VERSION;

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
      gridMap = parseGridWorldV1(rawGridMap);
    } catch (err) {
      state.issues.push({
        path: "$.gridMap",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const rawFibers = getOwn(raw, "fibers");
  const fibers: BlockFiber[] = [];
  const seenFiberIds = new Set<string>();
  if (!Array.isArray(rawFibers)) {
    state.issues.push({ path: "$.fibers", message: "'fibers' must be an array." });
  } else {
    if (rawFibers.length > MAX_FIBERS) {
      state.issues.push({
        path: "$.fibers",
        message: `Fiber limit exceeded (max ${MAX_FIBERS}, got ${rawFibers.length}).`,
      });
    }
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

  let procedures: ProcedureDefinition[] | undefined;
  const rawProcedures = getOwn(raw, "procedures");
  if (rawProcedures !== undefined) {
    procedures = [];
    if (!Array.isArray(rawProcedures)) {
      state.issues.push({ path: "$.procedures", message: "'procedures' must be an array." });
    } else {
      if (rawProcedures.length > MAX_PROCEDURES) {
        state.issues.push({
          path: "$.procedures",
          message: `Procedure limit exceeded (max ${MAX_PROCEDURES}, got ${rawProcedures.length}).`,
        });
      }
      const seenProcIds = new Set<string>();
      const procCount = Math.min(rawProcedures.length, MAX_PROCEDURES);
      for (let i = 0; i < procCount; i += 1) {
        if (state.nodeCount >= MAX_NODES) {
          state.issues.push({
            path: `$.procedures[${i}]`,
            message: `AST node limit exceeded (max ${MAX_NODES}).`,
          });
          break;
        }
        state.nodeCount += 1;
        const pRaw = rawProcedures[i];
        const pPath = `$.procedures[${i}]`;
        if (!isPlainRecord(pRaw)) {
          state.issues.push({ path: pPath, message: "Procedure must be an object." });
          continue;
        }
        const rawId = getOwn(pRaw, "id");
        const id = isSafeNonForbiddenId(rawId, 64) ? rawId.trim() : `proc-${i}`;
        if (!isSafeNonForbiddenId(rawId, 64)) {
          state.issues.push({
            path: `${pPath}.id`,
            message:
              "Procedure 'id' must be a safe non-empty string (<= 64 chars) without control characters.",
          });
        } else if (seenProcIds.has(id)) {
          state.issues.push({ path: `${pPath}.id`, message: `Duplicate procedure id '${id}'.` });
        } else if (seenFiberIds.has(id)) {
          state.issues.push({
            path: `${pPath}.id`,
            message: `Procedure id '${id}' collides with a fiber id.`,
          });
        }
        seenProcIds.add(id);

        const rawName = getOwn(pRaw, "name");
        const name = isValidProcedureName(rawName) ? rawName.trim() : `Baustein ${i + 1}`;
        if (!isValidProcedureName(rawName)) {
          state.issues.push({
            path: `${pPath}.name`,
            message:
              "Procedure 'name' must be a safe non-empty string (<= 64 chars) without control characters.",
          });
        }

        const rawParams = getOwn(pRaw, "params");
        const params: ProcedureParam[] = [];
        if (!Array.isArray(rawParams)) {
          state.issues.push({ path: `${pPath}.params`, message: "'params' must be an array." });
        } else {
          if (rawParams.length > MAX_PROCEDURE_PARAMS) {
            state.issues.push({
              path: `${pPath}.params`,
              message: `Procedure parameter limit exceeded (max ${MAX_PROCEDURE_PARAMS}, got ${rawParams.length}).`,
            });
          }
          const seenParamIds = new Set<string>();
          const paramCount = Math.min(rawParams.length, MAX_PROCEDURE_PARAMS);
          for (let j = 0; j < paramCount; j += 1) {
            const paramRaw = rawParams[j];
            const paramPath = `${pPath}.params[${j}]`;
            if (!isPlainRecord(paramRaw)) {
              state.issues.push({ path: paramPath, message: "Procedure parameter must be an object." });
              continue;
            }
            const rawParamId = getOwn(paramRaw, "id");
            const paramId = isSafeNonForbiddenId(rawParamId, 64) ? rawParamId.trim() : `p-${j}`;
            if (!isSafeNonForbiddenId(rawParamId, 64)) {
              state.issues.push({
                path: `${paramPath}.id`,
                message:
                  "Parameter 'id' must be a safe non-empty string (<= 64 chars) without control characters.",
              });
            } else if (seenParamIds.has(paramId)) {
              state.issues.push({
                path: `${paramPath}.id`,
                message: `Duplicate parameter id '${paramId}' in procedure '${id}'.`,
              });
            }
            seenParamIds.add(paramId);

            const rawParamName = getOwn(paramRaw, "name");
            const paramName = isValidParamName(rawParamName) ? rawParamName.trim() : `p${j + 1}`;
            if (!isValidParamName(rawParamName)) {
              state.issues.push({
                path: `${paramPath}.name`,
                message:
                  "Parameter 'name' must be a safe non-empty string (<= 64 chars) without control characters.",
              });
            }

            const rawParamType = getOwn(paramRaw, "type");
            if (typeof rawParamType !== "string" || !VALID_PARAM_TYPES.has(rawParamType)) {
              state.issues.push({
                path: `${paramPath}.type`,
                message: `Invalid parameter type '${String(rawParamType)}'. Expected 'number', 'string', or 'boolean'.`,
              });
            }
            const paramType: ProcedureParamType =
              rawParamType === "string" || rawParamType === "boolean" ? rawParamType : "number";

            params.push(
              withUnknownFields(paramRaw, {
                id: paramId,
                name: paramName,
                type: paramType,
              }),
            );
          }
        }

        const body = parseBlockList(getOwn(pRaw, "body"), `${pPath}.body`, 1, state);
        procedures.push(
          withUnknownFields(pRaw, {
            id,
            name,
            params,
            body,
          }),
        );
      }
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
        schema,
        mode,
        ...(gridMap !== undefined ? { gridMap } : {}),
        ...(procedures !== undefined ? { procedures } : {}),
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

function exprHasParamRef(expr: ExprNode): boolean {
  switch (expr.kind) {
    case "param_ref":
      return true;
    case "unary":
      return exprHasParamRef(expr.arg);
    case "binary":
      return exprHasParamRef(expr.left) || exprHasParamRef(expr.right);
    default:
      return false;
  }
}

function blocksHaveProcedureFeatures(blocks: readonly BlockNode[]): boolean {
  for (const block of blocks) {
    switch (block.kind) {
      case "call_procedure":
        return true;
      case "repeat":
        if (exprHasParamRef(block.times) || blocksHaveProcedureFeatures(block.body)) return true;
        break;
      case "while_do":
        if (exprHasParamRef(block.cond) || blocksHaveProcedureFeatures(block.body)) return true;
        break;
      case "if_else":
        if (
          exprHasParamRef(block.cond) ||
          blocksHaveProcedureFeatures(block.thenBody) ||
          blocksHaveProcedureFeatures(block.elseBody)
        ) {
          return true;
        }
        break;
      case "set_var":
        if (exprHasParamRef(block.value)) return true;
        break;
      case "change_var":
        if (exprHasParamRef(block.delta)) return true;
        break;
      case "say":
        if (exprHasParamRef(block.text)) return true;
        break;
      case "turtle_forward":
      case "turtle_backward":
        if (exprHasParamRef(block.steps)) return true;
        break;
      case "turtle_turn_right":
      case "turtle_turn_left":
        if (exprHasParamRef(block.deg)) return true;
        break;
      case "turtle_width":
        if (exprHasParamRef(block.width)) return true;
        break;
      case "turtle_fill":
        if (blocksHaveProcedureFeatures(block.body)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

/** True whenever the document uses v2 procedure definitions, procedure calls, or parameter refs. */
export function hasProcedureFeatures(doc: BlockProgramDocument): boolean {
  if ((doc.procedures?.length ?? 0) > 0) {
    return true;
  }
  return doc.fibers.some((fiber) => blocksHaveProcedureFeatures(fiber.blocks));
}

/**
 * Validates a `BlockProgramDocument` (or raw JSON string/object) without throwing.
 */
export function validateBlockProgram(input: unknown): BlockValidationResult {
  return parseInternal(input).validation;
}

/**
 * Strictly parses and validates an `oide.blocks.v1` or `oide.blocks.v2` JSON string or object.
 * Throws `BlockProgramValidationError` if any validation rule or DoS cap is violated.
 */
export function parseBlockProgram(input: unknown): BlockProgramDocument {
  const { doc, validation } = parseInternal(input);
  if (doc === null || !validation.valid) {
    throw new BlockProgramValidationError(validation.issues);
  }
  return doc;
}

/**
 * Serializes a `BlockProgramDocument` to formatted JSON.
 * Automatically writes `oide.blocks.v2` whenever procedures, `call_procedure`, or `param_ref` are
 * present, while keeping pure `oide.blocks.v1` documents on `oide.blocks.v1`.
 */
export function serializeBlockProgram(doc: BlockProgramDocument): string {
  const schema: BlockSchemaVersion = hasProcedureFeatures(doc)
    ? BLOCKS_SCHEMA_VERSION_V2
    : doc.schema === BLOCKS_SCHEMA_VERSION_V2
      ? BLOCKS_SCHEMA_VERSION_V2
      : BLOCKS_SCHEMA_VERSION;
  const out = schema === doc.schema ? doc : { ...doc, schema };
  return `${JSON.stringify(out, null, 2)}\n`;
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

/**
 * Sets or clears `meta.showcaseOptOut` on a serialized Blocks document while preserving all blocks.
 */
export function setBlocksOptOut(source: string, optOut: boolean): string {
  try {
    const doc = parseBlockProgram(source);
    const updated: BlockProgramDocument = {
      ...doc,
      meta: {
        ...doc.meta,
        showcaseOptOut: optOut,
      },
    };
    return serializeBlockProgram(updated);
  } catch {
    return source;
  }
}
