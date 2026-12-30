import type { ExprNode } from "./ast-core.js";
import type { SlotType } from "./block-registry.js";

/**
 * What kind of value an expression has, read from the expression alone. A variable is `unknown`,
 * because that depends on the program; `python-scope.ts` follows the program where it matters.
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */
export type ExprType = "number" | "boolean" | "string" | "unknown";

export function inferExprType(expr: ExprNode): ExprType {
  switch (expr.kind) {
    case "number":
    case "boolean":
    case "string":
      return expr.kind;
    case "var":
      return "unknown";
    case "sensor":
      return expr.sensor.startsWith("grid_") ? "boolean" : "number";
    case "unary":
      return expr.op === "not" ? "boolean" : "number";
    case "binary":
      switch (expr.op) {
        case "+": {
          // Joins as soon as one side is a text.
          const sides = [inferExprType(expr.left), inferExprType(expr.right)];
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
        default:
          return "boolean";
      }
  }
}

/** Tells a pupil what belongs into a slot instead; `null` if the value fits or could fit. */
export function getTypeHintDe(expr: ExprNode, expected: SlotType): string | null {
  const type = inferExprType(expr);
  if (expected === "boolean" && (type === "number" || type === "string")) {
    return "Hier brauchst du eine Ja/Nein-Frage.";
  }
  if (expected === "number" && (type === "boolean" || type === "string")) {
    return "Hier brauchst du eine Zahl.";
  }
  return expr.kind === "unary" && expr.op === "not" ? getTypeHintDe(expr.arg, "boolean") : null;
}
