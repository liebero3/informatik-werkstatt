import { describe, expect, it } from "vitest";
import type { BinaryOp, ExprNode, ProcedureParam } from "./ast.js";
import { getTypeHintDe, inferExprType } from "./expr-types.js";

const five: ExprNode = { kind: "number", value: 5 };
const word: ExprNode = { kind: "string", value: "a" };
const yes: ExprNode = { kind: "boolean", value: true };
const variable: ExprNode = { kind: "var", name: "laenge" };
const isOnGoal: ExprNode = { kind: "sensor", sensor: "grid_on_goal" };
const position: ExprNode = { kind: "sensor", sensor: "turtle_x" };
const bin = (left: ExprNode, op: BinaryOp, right: ExprNode): ExprNode => ({
  kind: "binary",
  op,
  left,
  right,
});
const not = (arg: ExprNode): ExprNode => ({ kind: "unary", op: "not", arg });

describe("inferExprType", () => {
  it.each<[string, ExprNode, string]>([
    ["number", five, "number"],
    ["text", word, "string"],
    ["truth value", yes, "boolean"],
    ["variable", variable, "unknown"],
    ["robot sensor", isOnGoal, "boolean"],
    ["turtle sensor", position, "number"],
    ["not", not(variable), "boolean"],
    ["minus", { kind: "unary", op: "-", arg: variable }, "number"],
    ["5 + 5", bin(five, "+", five), "number"],
    ["laenge + 5 can join texts", bin(variable, "+", five), "unknown"],
    ["laenge + text", bin(variable, "+", word), "string"],
    ["laenge · 5", bin(variable, "*", five), "number"],
    ["laenge < 5", bin(variable, "<", five), "boolean"],
    ["laenge and laenge", bin(variable, "and", variable), "boolean"],
  ])("%s", (_name, expr, type) => {
    expect(inferExprType(expr)).toBe(type);
  });
});

describe("getTypeHintDe", () => {
  const question = "Hier brauchst du eine Ja/Nein-Frage.";
  const number = "Hier brauchst du eine Zahl.";
  it("explains what belongs into the slot", () => {
    expect(getTypeHintDe(five, "boolean")).toBe(question);
    expect(getTypeHintDe(word, "boolean")).toBe(question);
    expect(getTypeHintDe(not(five), "boolean")).toBe(question);
    expect(getTypeHintDe(isOnGoal, "number")).toBe(number);
    expect(getTypeHintDe(word, "number")).toBe(number);
  });

  it("stays silent if the value fits, or could fit", () => {
    for (const expr of [isOnGoal, not(yes), not(not(isOnGoal)), variable, bin(five, "<", variable)]) {
      expect(getTypeHintDe(expr, "boolean")).toBeNull();
    }
    for (const expr of [five, position, variable, bin(variable, "+", five)]) {
      expect(getTypeHintDe(expr, "number")).toBeNull();
    }
    for (const expr of [five, word, yes, variable]) {
      expect(getTypeHintDe(expr, "string")).toBeNull();
      expect(getTypeHintDe(expr, "any")).toBeNull();
    }
  });

  it("checks typed param_ref expressions against enclosing procedure scope", () => {
    const scopeParams: readonly ProcedureParam[] = [
      { id: "p-num", name: "laenge", type: "number" },
      { id: "p-str", name: "text", type: "string" },
      { id: "p-bool", name: "aktiv", type: "boolean" },
    ];
    const numParam: ExprNode = { kind: "param_ref", paramId: "p-num" };
    const strParam: ExprNode = { kind: "param_ref", paramId: "p-str" };
    const boolParam: ExprNode = { kind: "param_ref", paramId: "p-bool" };
    const foreignParam: ExprNode = { kind: "param_ref", paramId: "p-other" };
    const typeMap = new Map(scopeParams.map((p) => [p.id, p.type]));

    expect(inferExprType(numParam, typeMap)).toBe("number");
    expect(inferExprType(strParam, typeMap)).toBe("string");
    expect(inferExprType(boolParam, typeMap)).toBe("boolean");
    expect(inferExprType(foreignParam, typeMap)).toBe("unknown");

    expect(getTypeHintDe(numParam, "number", scopeParams)).toBeNull();
    expect(getTypeHintDe(boolParam, "boolean", scopeParams)).toBeNull();
    expect(getTypeHintDe(strParam, "string", scopeParams)).toBeNull();
    expect(getTypeHintDe(numParam, "boolean", scopeParams)).toBe(question);
    expect(getTypeHintDe(boolParam, "number", scopeParams)).toBe(number);
    expect(getTypeHintDe(strParam, "number", scopeParams)).toBe(number);
    expect(getTypeHintDe(foreignParam, "number", scopeParams)).toContain("gehört nicht");
    expect(getTypeHintDe(numParam, "number", [])).toContain("gehört nicht");
  });
});
