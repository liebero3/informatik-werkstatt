import type {
  BinaryOp,
  BlockNode,
  BlockProgramDocument,
  ExprNode,
} from "./ast.js";
import { BINARY_OP_DE, type SlotType } from "./block-registry.js";
import { assertNever, getBlockBranches } from "./selection.js";

/**
 * What kind of value an expression has, read from the expression alone or with known program
 * variable types. A variable without a clear program type is `unknown`; `python-scope.ts` follows
 * control flow where code generation needs flow-sensitive precision.
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */
export type ExprType = "number" | "boolean" | "string" | "unknown";

/** Maximum expression nesting depth editable inside the SlotPopover (#168). */
export const MAX_EDITABLE_EXPR_DEPTH = 2;

export const ARITHMETIC_OPERATORS: readonly BinaryOp[] = ["+", "-", "*", "/", "%"];
export const COMPARISON_OPERATORS: readonly BinaryOp[] = ["==", "!=", "<", "<=", ">", ">="];
export const LOGIC_OPERATORS: readonly BinaryOp[] = ["and", "or"];

export interface ExprTypeContext {
  /** Prototype-safe map of known variable types inferred from assignments. */
  readonly variableTypes?: Readonly<Record<string, ExprType>> | undefined;
}

export interface ValidateExprOptions extends ExprTypeContext {
  /** Optional German context label (e.g. `"Ändere Variable um …"`). */
  readonly slotLabelDe?: string | undefined;
}

export interface ExprValidationResult {
  readonly valid: boolean;
  readonly inferredType: ExprType;
  readonly expectedType: SlotType;
  readonly hintDe: string | null;
}

/** Filters candidate operators against an optional policy allowlist (`#152`). */
export function filterAllowedOperators<T extends string>(
  candidates: readonly T[],
  allowedOperators?: readonly string[],
): readonly T[] {
  if (allowedOperators === undefined) {
    return candidates;
  }
  const allowed = new Set(allowedOperators);
  return candidates.filter((op) => allowed.has(op));
}

export function isOperatorAllowed(
  op: string,
  allowedOperators?: readonly string[],
): boolean {
  return allowedOperators === undefined || allowedOperators.includes(op);
}

/**
 * Counts operator nesting levels of an expression:
 * - atomic values (`number`, `string`, `boolean`, `var`, `sensor`) -> `0`
 * - `a + 1`, `not x` -> `1`
 * - `(a + 1) * 2`, `(x > 0) and (y < 10)` -> `2`
 */
export function getExprNestingDepth(expr: ExprNode): number {
  switch (expr.kind) {
    case "number":
    case "string":
    case "boolean":
    case "var":
    case "sensor":
      return 0;
    case "unary":
      return 1 + getExprNestingDepth(expr.arg);
    case "binary":
      return 1 + Math.max(getExprNestingDepth(expr.left), getExprNestingDepth(expr.right));
    default:
      return assertNever(expr);
  }
}

/**
 * Whether the SlotPopover can edit `expr` directly without losing structure.
 * For `boolean` and `any` slots a single outer `not` is handled by the top-level toggle button.
 */
export function isEditableExprDepth(expr: ExprNode, expected?: SlotType): boolean {
  const effective =
    (expected === "boolean" || expected === "any") && expr.kind === "unary" && expr.op === "not"
      ? expr.arg
      : expr;
  return getExprNestingDepth(effective) <= MAX_EDITABLE_EXPR_DEPTH;
}

/**
 * Whether `expr` can evaluate to a boolean at runtime.
 * Binary `+` always yields a number or a string (`vm.ts`), never a boolean, even when an operand
 * is an untyped variable (`inferExprType === "unknown"`).
 */
export function canBeBoolean(expr: ExprNode, context?: ExprTypeContext): boolean {
  if (expr.kind === "binary" && expr.op === "+") {
    return false;
  }
  const type = inferExprType(expr, context);
  return type === "boolean" || type === "unknown";
}

export function inferExprType(expr: ExprNode, context?: ExprTypeContext): ExprType {
  switch (expr.kind) {
    case "number":
    case "boolean":
    case "string":
      return expr.kind;
    case "var": {
      const table = context?.variableTypes;
      return table !== undefined && Object.hasOwn(table, expr.name)
        ? (table[expr.name] ?? "unknown")
        : "unknown";
    }
    case "sensor":
      switch (expr.sensor) {
        case "grid_front_clear":
        case "grid_left_clear":
        case "grid_right_clear":
        case "grid_on_item":
        case "grid_on_goal":
        case "grid_is_marked":
          return "boolean";
        case "turtle_x":
        case "turtle_y":
        case "turtle_heading":
          return "number";
        default:
          return assertNever(expr.sensor);
      }
    case "unary":
      return expr.op === "not" ? "boolean" : "number";
    case "binary": {
      const { op } = expr;
      switch (op) {
        case "+": {
          // Joins as soon as one side is a text.
          const sides = [inferExprType(expr.left, context), inferExprType(expr.right, context)];
          return sides.includes("string")
            ? "string"
            : sides.includes("unknown")
              ? "unknown"
              : "number";
        }
        case "-":
        case "*":
        case "/":
        case "%":
          return "number";
        case "==":
        case "!=":
        case "<":
        case "<=":
        case ">":
        case ">=":
        case "and":
        case "or":
          return "boolean";
        default:
          return assertNever(op);
      }
    }
    default:
      return assertNever(expr);
  }
}

const TYPE_BIT_NUM = 1;
const TYPE_BIT_STR = 2;
const TYPE_BIT_BOOL = 4;
const TYPE_BIT_TOP = 8;

function evalExprTypeBits(
  expr: ExprNode,
  table: Readonly<Record<string, number>>,
  assignedVars: ReadonlySet<string>,
): number {
  switch (expr.kind) {
    case "number":
      return TYPE_BIT_NUM;
    case "string":
      return TYPE_BIT_STR;
    case "boolean":
      return TYPE_BIT_BOOL;
    case "var":
      if (!assignedVars.has(expr.name)) {
        return TYPE_BIT_TOP;
      }
      return Object.hasOwn(table, expr.name) ? (table[expr.name] ?? 0) : 0;
    case "sensor":
      return inferExprType(expr) === "boolean" ? TYPE_BIT_BOOL : TYPE_BIT_NUM;
    case "unary":
      return expr.op === "not" ? TYPE_BIT_BOOL : TYPE_BIT_NUM;
    case "binary": {
      const { op } = expr;
      switch (op) {
        case "+": {
          const left = evalExprTypeBits(expr.left, table, assignedVars);
          const right = evalExprTypeBits(expr.right, table, assignedVars);
          if (left === TYPE_BIT_STR || right === TYPE_BIT_STR) {
            return TYPE_BIT_STR;
          }
          if (left === 0 || right === 0) {
            return 0;
          }
          let out = (left | right) & TYPE_BIT_STR;
          if ((left & ~TYPE_BIT_STR) !== 0 && (right & ~TYPE_BIT_STR) !== 0) {
            out |= ((left | right) & TYPE_BIT_TOP) !== 0 ? TYPE_BIT_TOP : TYPE_BIT_NUM;
          }
          return out;
        }
        case "-":
        case "*":
        case "/":
        case "%":
          return TYPE_BIT_NUM;
        case "==":
        case "!=":
        case "<":
        case "<=":
        case ">":
        case ">=":
        case "and":
        case "or":
          return TYPE_BIT_BOOL;
        default:
          return assertNever(op);
      }
    }
    default:
      return assertNever(expr);
  }
}

function bitsToExprType(bits: number): ExprType {
  switch (bits) {
    case TYPE_BIT_NUM:
      return "number";
    case TYPE_BIT_STR:
      return "string";
    case TYPE_BIT_BOOL:
      return "boolean";
    default:
      return "unknown";
  }
}

/**
 * Infers static variable types from `set_var` and `change_var` blocks across a program using a
 * monotone, order-independent lattice fixed-point (`bottom < {number|string|boolean} < unknown`).
 * Self-referential updates like `set punkte = 0; set punkte = punkte + 1` converge cleanly to
 * `"number"`, while conflicting or unassigned inputs widen to `"unknown"`. Prototype-safe.
 */
export function inferProgramVariableTypes(
  doc: BlockProgramDocument,
): Readonly<Record<string, ExprType>> {
  const assignments: Array<
    | { readonly kind: "set"; readonly name: string; readonly value: ExprNode }
    | { readonly kind: "change"; readonly name: string }
  > = [];
  const assignedVars = new Set<string>();

  const collect = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      if (block.disabled === true) {
        continue;
      }
      if (block.kind === "set_var") {
        assignedVars.add(block.name);
        assignments.push({ kind: "set", name: block.name, value: block.value });
      } else if (block.kind === "change_var") {
        assignedVars.add(block.name);
        assignments.push({ kind: "change", name: block.name });
      }
      for (const { blocks: nested } of getBlockBranches(block)) {
        collect(nested);
      }
    }
  };
  for (const fiber of doc.fibers) {
    collect(fiber.blocks);
  }

  let table = Object.create(null) as Record<string, number>;
  const maxPasses = Math.min(assignedVars.size + 2, 64);
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = Object.create(null) as Record<string, number>;
    for (const entry of assignments) {
      const contribution =
        entry.kind === "change"
          ? TYPE_BIT_NUM
          : evalExprTypeBits(entry.value, table, assignedVars);
      next[entry.name] = (next[entry.name] ?? 0) | contribution;
    }

    let changed = false;
    for (const name of assignedVars) {
      if ((table[name] ?? 0) !== (next[name] ?? 0)) {
        changed = true;
        break;
      }
    }
    table = next;
    if (!changed) {
      break;
    }
  }

  const resolved = Object.create(null) as Record<string, ExprType>;
  for (const name of assignedVars) {
    resolved[name] = bitsToExprType(table[name] ?? 0);
  }
  return resolved;
}

function getInnerTypeHintDe(expr: ExprNode, context?: ExprTypeContext): string | null {
  switch (expr.kind) {
    case "unary":
      return expr.op === "not"
        ? getTypeHintDe(expr.arg, "boolean", context)
        : getTypeHintDe(expr.arg, "number", context);
    case "binary": {
      const { op } = expr;
      const opLabel = BINARY_OP_DE[op];
      switch (op) {
        case "and":
        case "or": {
          if (!canBeBoolean(expr.left, context) || !canBeBoolean(expr.right, context)) {
            return `Für „${opLabel}“ brauchst du zwei Ja/Nein-Fragen.`;
          }
          return (
            getInnerTypeHintDe(expr.left, context) ?? getInnerTypeHintDe(expr.right, context)
          );
        }
        case "-":
        case "*":
        case "/":
        case "%":
        case "<":
        case "<=":
        case ">":
        case ">=": {
          const leftType = inferExprType(expr.left, context);
          const rightType = inferExprType(expr.right, context);
          if (
            leftType === "boolean" ||
            leftType === "string" ||
            rightType === "boolean" ||
            rightType === "string"
          ) {
            return `Für „${opLabel}“ brauchst du zwei Zahlen.`;
          }
          return (
            getInnerTypeHintDe(expr.left, context) ?? getInnerTypeHintDe(expr.right, context)
          );
        }
        case "+": {
          const leftType = inferExprType(expr.left, context);
          const rightType = inferExprType(expr.right, context);
          // Matches `vm.ts`: string + anything joins via `toDisplayString`; reject boolean only for non-string `+`.
          if (
            leftType !== "string" &&
            rightType !== "string" &&
            (leftType === "boolean" || rightType === "boolean")
          ) {
            return "Für „+“ kannst du keine Ja/Nein-Frage verwenden.";
          }
          return (
            getInnerTypeHintDe(expr.left, context) ?? getInnerTypeHintDe(expr.right, context)
          );
        }
        case "==":
        case "!=": {
          const leftType = inferExprType(expr.left, context);
          const rightType = inferExprType(expr.right, context);
          if (
            leftType !== "unknown" &&
            rightType !== "unknown" &&
            leftType !== rightType
          ) {
            return `Bei „${opLabel}“ sollten beide Seiten denselben Werttyp haben.`;
          }
          return (
            getInnerTypeHintDe(expr.left, context) ?? getInnerTypeHintDe(expr.right, context)
          );
        }
        default:
          return assertNever(op);
      }
    }
    default:
      return null;
  }
}

/** Tells a pupil what belongs into a slot instead; `null` if the value fits or could fit. */
export function getTypeHintDe(
  expr: ExprNode,
  expected: SlotType,
  context?: ExprTypeContext,
): string | null {
  const type = inferExprType(expr, context);
  if (expected === "boolean" && !canBeBoolean(expr, context)) {
    return "Hier brauchst du eine Ja/Nein-Frage.";
  }
  if (expected === "number" && (type === "boolean" || type === "string")) {
    return "Hier brauchst du eine Zahl.";
  }
  return getInnerTypeHintDe(expr, context);
}

/**
 * Validates an expression against an expected slot type and returns both the inferred type and
 * a clear German hint if the expression does not fit.
 */
export function validateExprForSlot(
  expr: ExprNode,
  expected: SlotType,
  options?: ValidateExprOptions,
): ExprValidationResult {
  const inferredType = inferExprType(expr, options);
  const baseHint = getTypeHintDe(expr, expected, options);
  const hintDe =
    baseHint !== null && options?.slotLabelDe !== undefined && options.slotLabelDe.trim().length > 0
      ? `Für „${options.slotLabelDe.trim()}“: ${baseHint}`
      : baseHint;
  return {
    valid: hintDe === null,
    inferredType,
    expectedType: expected,
    hintDe,
  };
}
