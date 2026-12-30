import type {
  BinaryOp,
  BlockNode,
  BlockProgramDocument,
  ExprNode,
  UnaryOp,
} from "./ast.js";
import type { SlotType } from "./block-registry.js";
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
export const ALL_BINARY_OPERATORS: readonly BinaryOp[] = [
  ...ARITHMETIC_OPERATORS,
  ...COMPARISON_OPERATORS,
  ...LOGIC_OPERATORS,
];
export const ALL_UNARY_OPERATORS: readonly UnaryOp[] = ["not", "-"];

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
 * For boolean slots a single outer `not` is handled by the top-level toggle button.
 */
export function isEditableExprDepth(expr: ExprNode, expected?: SlotType): boolean {
  const effective =
    expected === "boolean" && expr.kind === "unary" && expr.op === "not" ? expr.arg : expr;
  return getExprNestingDepth(effective) <= MAX_EDITABLE_EXPR_DEPTH;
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

/**
 * Infers static variable types from `set_var` and `change_var` blocks across a program.
 * Conflicting assignments widen cleanly to `"unknown"`. Prototype-safe via `Object.create(null)`.
 */
export function inferProgramVariableTypes(
  doc: BlockProgramDocument,
): Readonly<Record<string, ExprType>> {
  const assignments: Array<
    | { readonly kind: "set"; readonly name: string; readonly value: ExprNode }
    | { readonly kind: "change"; readonly name: string }
  > = [];

  const collect = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      if (block.disabled === true) {
        continue;
      }
      if (block.kind === "set_var") {
        assignments.push({ kind: "set", name: block.name, value: block.value });
      } else if (block.kind === "change_var") {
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

  let table = Object.create(null) as Record<string, ExprType>;
  // Bounded fixed-point iteration resolves chains such as `set b = a; set a = 5`.
  for (let pass = 0; pass < 4; pass += 1) {
    const next = Object.create(null) as Record<string, ExprType>;
    const seen = Object.create(null) as Record<string, boolean>;
    let changed = false;

    const merge = (name: string, candidate: ExprType): void => {
      if (candidate === "unknown") {
        if (seen[name] === true && next[name] !== "unknown") {
          next[name] = "unknown";
        }
        return;
      }
      if (!seen[name]) {
        seen[name] = true;
        next[name] = candidate;
      } else if (next[name] !== candidate) {
        next[name] = "unknown";
      }
    };

    for (const entry of assignments) {
      if (entry.kind === "change") {
        merge(entry.name, "number");
      } else {
        merge(entry.name, inferExprType(entry.value, { variableTypes: table }));
      }
    }

    const keys = new Set([...Object.keys(table), ...Object.keys(next)]);
    for (const key of keys) {
      if (table[key] !== next[key]) {
        changed = true;
        break;
      }
    }
    table = next;
    if (!changed) {
      break;
    }
  }

  return table;
}

const OP_LABEL_DE: Readonly<Record<BinaryOp, string>> = {
  "+": "+",
  "-": "−",
  "*": "×",
  "/": "÷",
  "%": "Rest bei ÷",
  "==": "=",
  "!=": "≠",
  "<": "<",
  "<=": "≤",
  ">": ">",
  ">=": "≥",
  and: "und",
  or: "oder",
};

function getInnerTypeHintDe(expr: ExprNode, context?: ExprTypeContext): string | null {
  switch (expr.kind) {
    case "unary":
      return expr.op === "not"
        ? getTypeHintDe(expr.arg, "boolean", context)
        : getTypeHintDe(expr.arg, "number", context);
    case "binary": {
      const { op } = expr;
      const opLabel = OP_LABEL_DE[op];
      switch (op) {
        case "and":
        case "or": {
          const leftType = inferExprType(expr.left, context);
          const rightType = inferExprType(expr.right, context);
          if (
            leftType === "number" ||
            leftType === "string" ||
            rightType === "number" ||
            rightType === "string"
          ) {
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
          if (leftType === "boolean" || rightType === "boolean") {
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
  if (expected === "boolean" && (type === "number" || type === "string")) {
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
