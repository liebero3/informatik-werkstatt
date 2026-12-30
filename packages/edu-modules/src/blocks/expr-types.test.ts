import { describe, expect, it } from "vitest";
import { BLOCKS_SCHEMA_VERSION, type BinaryOp, type BlockProgramDocument, type ExprNode } from "./ast.js";
import {
  ARITHMETIC_OPERATORS,
  canBeBoolean,
  COMPARISON_OPERATORS,
  filterAllowedOperators,
  getExprNestingDepth,
  getTypeHintDe,
  inferExprType,
  inferProgramVariableTypes,
  isEditableExprDepth,
  isOperatorAllowed,
  LOGIC_OPERATORS,
  validateExprForSlot,
} from "./expr-types.js";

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

  it("checks inner operator operand types and explains mismatches in German", () => {
    expect(getTypeHintDe(bin(five, "*", yes), "number")).toMatch(/Zahlen/);
    expect(getTypeHintDe(bin(word, "<", five), "boolean")).toMatch(/Zahlen/);
    expect(getTypeHintDe(bin(five, "and", yes), "boolean")).toMatch(/Ja\/Nein-Fragen/);
    expect(getTypeHintDe(bin(five, "+", yes), "number")).toMatch(/Ja\/Nein-Frage/);
    expect(getTypeHintDe(bin(variable, "+", yes), "any")).toMatch(/Ja\/Nein-Frage/);
    expect(getTypeHintDe(bin(word, "==", five), "boolean")).toMatch(/Werttyp/);
    expect(getTypeHintDe({ kind: "unary", op: "-", arg: yes }, "number")).toBe(number);
  });

  it("rejects binary '+' with untyped variables as a boolean condition (vm.ts only returns number|string)", () => {
    const plusUntyped = bin(variable, "+", { kind: "number", value: 1 });
    expect(canBeBoolean(plusUntyped)).toBe(false);
    expect(getTypeHintDe(plusUntyped, "boolean")).toBe(question);
    expect(validateExprForSlot(plusUntyped, "boolean").valid).toBe(false);
    expect(getTypeHintDe(bin(plusUntyped, "and", yes), "boolean")).toMatch(/Ja\/Nein-Fragen/);
    expect(canBeBoolean(variable)).toBe(true);
    expect(canBeBoolean(yes)).toBe(true);
  });

  it("allows string + boolean concatenation (matching vm.ts) while rejecting it in number slots", () => {
    const strPlusBool = bin(word, "+", isOnGoal);
    const boolPlusStr = bin(yes, "+", word);
    expect(inferExprType(strPlusBool)).toBe("string");
    expect(inferExprType(boolPlusStr)).toBe("string");
    expect(getTypeHintDe(strPlusBool, "string")).toBeNull();
    expect(getTypeHintDe(strPlusBool, "any")).toBeNull();
    expect(getTypeHintDe(boolPlusStr, "string")).toBeNull();
    expect(getTypeHintDe(strPlusBool, "number")).toBe(number);
  });
});

describe("inferProgramVariableTypes & validateExprForSlot (#168)", () => {
  const docWithTypedVars: BlockProgramDocument = {
    schema: BLOCKS_SCHEMA_VERSION,
    mode: "turtle",
    fibers: [
      {
        id: "main",
        trigger: "on_start",
        blocks: [
          { id: "a", kind: "set_var", name: "laenge", value: { kind: "number", value: 20 } },
          { id: "b", kind: "set_var", name: "kopie", value: { kind: "var", name: "laenge" } },
          { id: "c", kind: "set_var", name: "name", value: { kind: "string", value: "Ada" } },
          { id: "d", kind: "set_var", name: "fertig", value: { kind: "boolean", value: false } },
          { id: "e", kind: "set_var", name: "gemischt", value: { kind: "number", value: 1 } },
          { id: "f", kind: "set_var", name: "gemischt", value: { kind: "string", value: "eins" } },
          { id: "g", kind: "change_var", name: "zaehler", delta: { kind: "number", value: 1 } },
          {
            id: "h",
            kind: "set_var",
            name: "pausiert",
            disabled: true,
            value: { kind: "string", value: "egal" },
          },
        ],
      },
    ],
  };

  it("infers variable types from program assignments and widens mixed types safely", () => {
    const types = inferProgramVariableTypes(docWithTypedVars);
    expect(Object.getPrototypeOf(types)).toBeNull();
    expect(types["laenge"]).toBe("number");
    expect(types["kopie"]).toBe("number");
    expect(types["name"]).toBe("string");
    expect(types["fertig"]).toBe("boolean");
    expect(types["zaehler"]).toBe("number");
    expect(types["gemischt"]).toBe("unknown");
    expect(types["pausiert"]).toBeUndefined();
    expect(inferExprType({ kind: "var", name: "__proto__" }, { variableTypes: types })).toBe(
      "unknown",
    );
  });

  it("converges monotonically on self-referential updates and is order-independent", () => {
    const mkDoc = (blocks: BlockProgramDocument["fibers"][0]["blocks"]): BlockProgramDocument => ({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks }],
    });

    // (a) set punkte = 0; set punkte = punkte + 1 -> "number"
    const counterDoc = mkDoc([
      { id: "p1", kind: "set_var", name: "punkte", value: { kind: "number", value: 0 } },
      {
        id: "p2",
        kind: "set_var",
        name: "punkte",
        value: bin({ kind: "var", name: "punkte" }, "+", { kind: "number", value: 1 }),
      },
    ]);
    expect(inferProgramVariableTypes(counterDoc)["punkte"]).toBe("number");

    // (b) set text = "P: "; set text = text + 1 -> "string" (and rejected in a number slot)
    const textAccumDoc = mkDoc([
      { id: "t1", kind: "set_var", name: "text", value: { kind: "string", value: "P: " } },
      {
        id: "t2",
        kind: "set_var",
        name: "text",
        value: bin({ kind: "var", name: "text" }, "+", { kind: "number", value: 1 }),
      },
    ]);
    const textTypes = inferProgramVariableTypes(textAccumDoc);
    expect(textTypes["text"]).toBe("string");
    expect(
      validateExprForSlot({ kind: "var", name: "text" }, "number", { variableTypes: textTypes })
        .valid,
    ).toBe(false);

    // (c) Order independence with unassigned variable `u`
    const orderA = mkDoc([
      { id: "x1", kind: "set_var", name: "x", value: { kind: "var", name: "u" } },
      { id: "x2", kind: "set_var", name: "x", value: { kind: "number", value: 5 } },
    ]);
    const orderB = mkDoc([
      { id: "x1", kind: "set_var", name: "x", value: { kind: "number", value: 5 } },
      { id: "x2", kind: "set_var", name: "x", value: { kind: "var", name: "u" } },
    ]);
    expect(inferProgramVariableTypes(orderA)["x"]).toBe("unknown");
    expect(inferProgramVariableTypes(orderB)["x"]).toBe("unknown");

    // Reverse assignment chain converges regardless of statement order
    const reverseChain = mkDoc([
      { id: "b1", kind: "set_var", name: "b", value: { kind: "var", name: "a" } },
      { id: "a1", kind: "set_var", name: "a", value: { kind: "number", value: 5 } },
    ]);
    expect(inferProgramVariableTypes(reverseChain)["a"]).toBe("number");
    expect(inferProgramVariableTypes(reverseChain)["b"]).toBe("number");

    // Mixed variable added to self-referencing variable must stay "unknown", not collapse to "string"
    const mixedSelfAdd = mkDoc([
      { id: "a1", kind: "set_var", name: "a", value: { kind: "number", value: 1 } },
      {
        id: "if1",
        kind: "if_else",
        cond: { kind: "boolean", value: false },
        thenBody: [{ id: "a2", kind: "set_var", name: "a", value: { kind: "string", value: "hi" } }],
        elseBody: [],
      },
      {
        id: "b1",
        kind: "set_var",
        name: "b",
        value: bin({ kind: "var", name: "a" }, "+", { kind: "var", name: "b" }),
      },
    ]);
    const mixedTypes = inferProgramVariableTypes(mixedSelfAdd);
    expect(mixedTypes["a"]).toBe("unknown");
    expect(mixedTypes["b"]).toBe("unknown");
  });

  it("validates expressions with inferred variable types and contextual German hints", () => {
    const variableTypes = inferProgramVariableTypes(docWithTypedVars);
    const badChange = validateExprForSlot({ kind: "var", name: "fertig" }, "number", {
      variableTypes,
      slotLabelDe: "Änderung für laenge",
    });
    expect(badChange).toEqual({
      valid: false,
      inferredType: "boolean",
      expectedType: "number",
      hintDe: "Für „Änderung für laenge“: Hier brauchst du eine Zahl.",
    });

    const badTextInNum = validateExprForSlot({ kind: "var", name: "name" }, "number", {
      variableTypes,
    });
    expect(badTextInNum.valid).toBe(false);
    expect(badTextInNum.hintDe).toBe("Hier brauchst du eine Zahl.");

    const goodArith = validateExprForSlot(
      bin(bin({ kind: "var", name: "laenge" }, "+", five), "*", { kind: "number", value: 2 }),
      "number",
      { variableTypes },
    );
    expect(goodArith).toEqual({
      valid: true,
      inferredType: "number",
      expectedType: "number",
      hintDe: null,
    });
  });
});

describe("expression nesting depth & policy operator filters (#168)", () => {
  it("computes nesting depth and enforces max 2 editable levels", () => {
    const depth0 = variable;
    const depth1 = bin(variable, "+", five);
    const depth2Arith = bin(depth1, "*", { kind: "number", value: 2 });
    const depth2Logic = bin(
      bin({ kind: "var", name: "x" }, ">", { kind: "number", value: 0 }),
      "and",
      bin({ kind: "var", name: "y" }, "<", { kind: "number", value: 10 }),
    );
    const depth3 = bin(depth2Arith, "+", { kind: "number", value: 3 });

    expect(getExprNestingDepth(depth0)).toBe(0);
    expect(getExprNestingDepth(depth1)).toBe(1);
    expect(getExprNestingDepth(depth2Arith)).toBe(2);
    expect(getExprNestingDepth(depth2Logic)).toBe(2);
    expect(getExprNestingDepth(depth3)).toBe(3);

    expect(isEditableExprDepth(depth2Arith, "number")).toBe(true);
    expect(isEditableExprDepth(depth2Logic, "boolean")).toBe(true);
    expect(isEditableExprDepth(not(depth2Logic), "boolean")).toBe(true);
    expect(isEditableExprDepth(not(depth2Logic), "any")).toBe(true);
    expect(isEditableExprDepth(not(depth2Logic), "number")).toBe(false);
    expect(isEditableExprDepth(depth3, "number")).toBe(false);
  });

  it("filters operators strictly against policy allowlists", () => {
    expect(filterAllowedOperators(ARITHMETIC_OPERATORS)).toEqual(ARITHMETIC_OPERATORS);
    expect(filterAllowedOperators(ARITHMETIC_OPERATORS, ["+", "-"])).toEqual(["+", "-"]);
    expect(filterAllowedOperators(COMPARISON_OPERATORS, [])).toEqual([]);
    expect(filterAllowedOperators(LOGIC_OPERATORS, ["and"])).toEqual(["and"]);
    expect(isOperatorAllowed("not")).toBe(true);
    expect(isOperatorAllowed("not", ["+", "-"])).toBe(false);
    expect(isOperatorAllowed("not", ["not", "=="])).toBe(true);
  });
});
