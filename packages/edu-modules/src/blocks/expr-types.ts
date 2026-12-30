import type { ExprNode, ProcedureParam, ProcedureParamType } from "./ast.js";
import type { SlotType } from "./block-registry.js";

/**
 * What kind of value an expression has, read from the expression alone (plus optional enclosing
 * procedure parameter types). A variable is `unknown`, because that depends on the program;
 * `python-scope.ts` follows the program where it matters.
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */
export type ExprType = "number" | "boolean" | "string" | "unknown";

export function inferExprType(
  expr: ExprNode,
  paramTypes?: ReadonlyMap<string, ProcedureParamType>,
): ExprType {
  switch (expr.kind) {
    case "number":
    case "boolean":
    case "string":
      return expr.kind;
    case "var":
      return "unknown";
    case "param_ref":
      return paramTypes?.get(expr.paramId) ?? "unknown";
    case "sensor":
      return expr.sensor.startsWith("grid_") ? "boolean" : "number";
    case "unary":
      return expr.op === "not" ? "boolean" : "number";
    case "binary":
      switch (expr.op) {
        case "+": {
          // Joins as soon as one side is a text.
          const sides = [inferExprType(expr.left, paramTypes), inferExprType(expr.right, paramTypes)];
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

function hasOutOfScopeParamRef(
  expr: ExprNode,
  scopeParamIds: ReadonlySet<string>,
): boolean {
  switch (expr.kind) {
    case "param_ref":
      return !scopeParamIds.has(expr.paramId);
    case "unary":
      return hasOutOfScopeParamRef(expr.arg, scopeParamIds);
    case "binary":
      return (
        hasOutOfScopeParamRef(expr.left, scopeParamIds) ||
        hasOutOfScopeParamRef(expr.right, scopeParamIds)
      );
    default:
      return false;
  }
}

/** Tells a pupil what belongs into a slot instead; `null` if the value fits or could fit. */
export function getTypeHintDe(
  expr: ExprNode,
  expected: SlotType,
  scopeParams?: readonly ProcedureParam[],
): string | null {
  let paramTypes: Map<string, ProcedureParamType> | undefined;
  if (scopeParams !== undefined) {
    const scopeParamIds = new Set(scopeParams.map((p) => p.id));
    if (hasOutOfScopeParamRef(expr, scopeParamIds)) {
      return "Dieser Parameter gehört nicht zu diesem Baustein.";
    }
    paramTypes = new Map(scopeParams.map((p) => [p.id, p.type]));
  }
  const type = inferExprType(expr, paramTypes);
  if (expected === "boolean" && (type === "number" || type === "string")) {
    return "Hier brauchst du eine Ja/Nein-Frage.";
  }
  if (expected === "number" && (type === "boolean" || type === "string")) {
    return "Hier brauchst du eine Zahl.";
  }
  return expr.kind === "unary" && expr.op === "not"
    ? getTypeHintDe(expr.arg, "boolean", scopeParams)
    : null;
}
