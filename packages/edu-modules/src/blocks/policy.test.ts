import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  parseBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { getBlocksPreset } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import {
  BLOCKS_TOOLBOX_PRESETS,
  canInsertBlockUnderPolicy,
  evaluateBlocksPolicy,
  filterPaletteItemsByPolicy,
  getBlockKindLabelDe,
  isBlocksPolicyActive,
  isKnownToolboxProfile,
  isNotOperatorAllowed,
  normalizeBlocksPolicy,
  resolveBlocksPolicy,
  validateBlocksPolicyConfig,
  type BlocksPolicyConfig,
} from "./policy.js";

function docOf(
  mode: "turtle" | "grid",
  blocks: readonly BlockNode[],
): BlockProgramDocument {
  return {
    schema: BLOCKS_SCHEMA_VERSION,
    mode,
    fibers: [{ id: "main", trigger: "on_start", blocks }],
  };
}

describe("Kl. 6 Blocks isomorphic policy engine (#152)", () => {
  it("defines all 6 named toolbox presets with expected capabilities", () => {
    for (const id of [
      "turtle-basic",
      "turtle-loops",
      "turtle-vars",
      "grid-basic",
      "grid-sensors",
      "full",
    ] as const) {
      expect(isKnownToolboxProfile(id)).toBe(true);
      expect(BLOCKS_TOOLBOX_PRESETS[id].id).toBe(id);
    }
    expect(isKnownToolboxProfile("unknown-profile")).toBe(false);

    const turtleBasic = resolveBlocksPolicy({ toolboxProfile: "turtle-basic" });
    expect(turtleBasic.allowedBlocks.has("turtle_forward")).toBe(true);
    expect(turtleBasic.allowedBlocks.has("repeat")).toBe(true);
    expect(turtleBasic.allowedBlocks.has("say")).toBe(true);
    expect(turtleBasic.allowedBlocks.has("if_else")).toBe(false);
    expect(turtleBasic.allowedBlocks.has("set_var")).toBe(false);
    expect(turtleBasic.allowVariables).toBe(false);
    expect(turtleBasic.allowProcedures).toBe("none");

    const gridSensors = resolveBlocksPolicy({ toolboxProfile: "grid-sensors" });
    expect(gridSensors.allowedBlocks.has("while_do")).toBe(true);
    expect(gridSensors.allowedBlocks.has("if_else")).toBe(true);
    expect(gridSensors.allowedBlocks.has("grid_move")).toBe(true);
    expect(gridSensors.allowedOperators.has("not")).toBe(true);
    expect(gridSensors.allowVariables).toBe(false);
  });

  it("passes curriculum/kl6-blocks/buntes-sechseck starter & solution under turtle-basic + maxBlocks: 12", () => {
    const policy: BlocksPolicyConfig = { toolboxProfile: "turtle-basic", maxBlocks: 12 };
    const starter = parseBlockProgram(
      readFileSync(
        new URL("../../../../curriculum/kl6-blocks/buntes-sechseck/starter/program.blocks.json", import.meta.url),
        "utf8",
      ),
    );
    const solution = parseBlockProgram(
      readFileSync(
        new URL("../../../../curriculum/kl6-blocks/buntes-sechseck/solution/program.blocks.json", import.meta.url),
        "utf8",
      ),
    );

    const starterEval = evaluateBlocksPolicy(starter, policy);
    expect(starterEval.passed).toBe(true);
    expect(starterEval.blockCount).toBe(5);
    expect(starterEval.remainingBlocks).toBe(7);

    const solutionEval = evaluateBlocksPolicy(solution, policy);
    expect(solutionEval.passed).toBe(true);
    expect(solutionEval.blockCount).toBe(6);
    expect(solutionEval.remainingBlocks).toBe(6);
  });

  it("evaluates maxBlocks, disallowed blocks, variables, operators, and procedures cleanly without breaking readability", () => {
    const spiral = getBlocksPreset("spiral").document;
    // Spiral uses set_var, change_var, and a var expression -> fails under turtle-basic
    const evalBasic = evaluateBlocksPolicy(spiral, {
      toolboxProfile: "turtle-basic",
      maxBlocks: 5,
    });
    expect(evalBasic.passed).toBe(false);
    expect(evalBasic.blockCount).toBe(7);
    expect(evalBasic.remainingBlocks).toBe(0);
    expect(evalBasic.violations.map((v) => v.code)).toContain("max_blocks_exceeded");
    expect(evalBasic.violations.map((v) => v.code)).toContain("variables_disallowed");
    expect(evalBasic.messagesDe.some((m) => m.includes("7 von maximal 5"))).toBe(true);
    expect(evalBasic.messagesDe.some((m) => m.includes("Variablen"))).toBe(true);

    // Same spiral passes under turtle-vars
    expect(evaluateBlocksPolicy(spiral, { toolboxProfile: "turtle-vars", maxBlocks: 10 }).passed).toBe(
      true,
    );

    // Operator restriction check
    const docWithMath = docOf("turtle", [
      {
        id: "fwd",
        kind: "turtle_forward",
        steps: {
          kind: "binary",
          op: "*",
          left: { kind: "number", value: 10 },
          right: { kind: "number", value: 5 },
        },
      },
    ]);
    const opFail = evaluateBlocksPolicy(docWithMath, {
      toolboxProfile: "turtle-basic",
      allowedOperators: ["+"],
    });
    expect(opFail.passed).toBe(false);
    expect(opFail.violations[0]?.code).toBe("disallowed_operator");
    expect(opFail.messagesDe[0]).toContain("×");

    const opPass = evaluateBlocksPolicy(docWithMath, {
      toolboxProfile: "turtle-basic",
      allowedOperators: ["*"],
    });
    expect(opPass.passed).toBe(true);

    // Forward-compatible procedure mode check
    const procDoc = docOf("turtle", [
      { id: "p1", kind: "proc_def", name: "stern", params: ["ecken"], body: [] } as unknown as BlockNode,
    ]);
    expect(
      evaluateBlocksPolicy(procDoc, { allowProcedures: "none" }).violations.map((v) => v.code),
    ).toContain("procedures_disallowed");
    expect(
      evaluateBlocksPolicy(procDoc, { allowProcedures: "simple" }).violations.map((v) => v.code),
    ).toContain("procedure_params_disallowed");
    expect(evaluateBlocksPolicy(procDoc, { allowProcedures: "params" }).passed).toBe(true);
  });

  it("enforces Block-Parsons per-block quotas and annotates palette items with remaining counts", () => {
    const policy: BlocksPolicyConfig = {
      allowedBlocks: ["grid_move", "grid_turn_left", "repeat"],
      blockQuotas: {
        grid_move: 2,
        grid_turn_left: 1,
        repeat: 1,
      },
    };
    const doc = docOf("grid", [
      {
        id: "r1",
        kind: "repeat",
        times: { kind: "number", value: 4 },
        body: [{ id: "m1", kind: "grid_move" }],
      },
    ]);

    const evaluation = evaluateBlocksPolicy(doc, policy);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.remainingQuotas).toEqual({
      grid_move: 1,
      grid_turn_left: 1,
      repeat: 0,
    });

    const entries = filterPaletteItemsByPolicy(getPaletteItems("grid"), doc, policy);
    expect(entries.map((e) => e.item.block.kind)).toEqual(["grid_move", "grid_turn_left", "repeat"]);
    expect(entries.find((e) => e.item.block.kind === "grid_move")).toMatchObject({
      remainingQuota: 1,
      disabled: false,
    });
    expect(entries.find((e) => e.item.block.kind === "repeat")).toMatchObject({
      remainingQuota: 0,
      isQuotaExhausted: true,
      disabled: true,
    });

    // Inserting a 2nd repeat is rejected by quota check
    const insertRepeat = canInsertBlockUnderPolicy(
      doc,
      { id: "r2", kind: "repeat", times: { kind: "number", value: 2 }, body: [] },
      policy,
    );
    expect(insertRepeat.allowed).toBe(false);
    if (!insertRepeat.allowed) {
      expect(insertRepeat.reasonDe).toContain("Kontingent");
    }

    // Exceeding quota in an existing document reports quota_exceeded cleanly
    const overDoc = docOf("grid", [
      { id: "m1", kind: "grid_move" },
      { id: "m2", kind: "grid_move" },
      { id: "m3", kind: "grid_move" },
    ]);
    const overEval = evaluateBlocksPolicy(overDoc, policy);
    expect(overEval.passed).toBe(false);
    expect(overEval.violations.map((v) => v.code)).toContain("quota_exceeded");
    expect(overEval.remainingQuotas["grid_move"]).toBe(0);
  });

  it("supports optional differentiation toggle ONLY when allowExtraBlocksToggle is true", () => {
    const doc = docOf("turtle", []);
    const items = getPaletteItems("turtle");

    const lockedPolicy: BlocksPolicyConfig = {
      toolboxProfile: "turtle-basic",
      allowExtraBlocksToggle: false,
    };
    // Passing extraBlocksUnlocked: true MUST be ignored when allowExtraBlocksToggle is false
    const stillFiltered = filterPaletteItemsByPolicy(items, doc, lockedPolicy, {
      extraBlocksUnlocked: true,
    });
    expect(stillFiltered.some((e) => e.item.block.kind === "set_var")).toBe(false);
    expect(
      canInsertBlockUnderPolicy(
        doc,
        { id: "v1", kind: "set_var", name: "x", value: { kind: "number", value: 1 } },
        lockedPolicy,
        { extraBlocksUnlocked: true },
      ).allowed,
    ).toBe(false);

    const practicePolicy: BlocksPolicyConfig = {
      toolboxProfile: "turtle-basic",
      allowExtraBlocksToggle: true,
    };
    const unlocked = filterPaletteItemsByPolicy(items, doc, practicePolicy, {
      extraBlocksUnlocked: true,
    });
    const setVarEntry = unlocked.find((e) => e.item.block.kind === "set_var");
    expect(setVarEntry).toBeDefined();
    expect(setVarEntry?.isExtraBlock).toBe(true);
    expect(setVarEntry?.disabled).toBe(false);
  });

  it("checks whether unary 'not' is allowed under policy and optional differentiation toggle", () => {
    expect(isNotOperatorAllowed({ toolboxProfile: "grid-basic" })).toBe(false);
    expect(isNotOperatorAllowed({ toolboxProfile: "grid-sensors" })).toBe(true);
    expect(isNotOperatorAllowed({ toolboxProfile: "turtle-vars" })).toBe(true);
    expect(isNotOperatorAllowed(undefined)).toBe(true);
    expect(
      isNotOperatorAllowed(
        { toolboxProfile: "grid-basic", allowExtraBlocksToggle: false },
        { extraBlocksUnlocked: true },
      ),
    ).toBe(false);
    expect(
      isNotOperatorAllowed(
        { toolboxProfile: "grid-basic", allowExtraBlocksToggle: true },
        { extraBlocksUnlocked: true },
      ),
    ).toBe(true);
  });

  it("normalizes untrusted policy configs deterministically and detects active policies", () => {
    expect(isBlocksPolicyActive(undefined)).toBe(false);
    expect(isBlocksPolicyActive({ toolboxProfile: "full" })).toBe(false);
    expect(isBlocksPolicyActive({ toolboxProfile: "full", maxBlocks: 8 })).toBe(true);
    expect(isBlocksPolicyActive({ toolboxProfile: "turtle-basic" })).toBe(true);

    expect(normalizeBlocksPolicy(null)).toBeUndefined();
    expect(normalizeBlocksPolicy({})).toBeUndefined();
    expect(
      normalizeBlocksPolicy({
        toolboxProfile: " grid-basic ",
        maxBlocks: 8,
        blockQuotas: { repeat: 1, grid_move: 3, bad: -1 },
        allowVariables: false,
        allowProcedures: "simple",
        extraIgnored: "nope",
      }),
    ).toEqual({
      toolboxProfile: "grid-basic",
      maxBlocks: 8,
      allowVariables: false,
      allowProcedures: "simple",
      blockQuotas: { grid_move: 3, repeat: 1 },
    });

    // Order-independent canonicalization matches validateBlocksPolicyConfig (no sync hash drift)
    const unsorted = {
      allowedBlocks: ["turtle_turn_right", "repeat", "turtle_forward"],
      allowedOperators: ["not", "+", "and"],
    };
    const sorted = {
      allowedBlocks: ["repeat", "turtle_forward", "turtle_turn_right"],
      allowedOperators: ["+", "and", "not"],
    };
    expect(normalizeBlocksPolicy(unsorted)).toEqual(normalizeBlocksPolicy(sorted));
    expect(validateBlocksPolicyConfig(unsorted)).toEqual({
      ok: true,
      policy: normalizeBlocksPolicy(unsorted),
    });

    // Lenient normalization drops unknown-only allowlists instead of locking out everything as [],
    // while preserving explicit empty allowlists ([])
    expect(normalizeBlocksPolicy({ allowedBlocks: ["future_block_v2"] })).toBeUndefined();
    expect(normalizeBlocksPolicy({ allowedOperators: ["future_op_v2"] })).toBeUndefined();
    expect(
      normalizeBlocksPolicy({ maxBlocks: 6, allowedBlocks: ["future_block_v2"] }),
    ).toEqual({ maxBlocks: 6 });
    expect(normalizeBlocksPolicy({ allowedBlocks: [] })).toEqual({ allowedBlocks: [] });
    expect(normalizeBlocksPolicy({ allowedOperators: [] })).toEqual({ allowedOperators: [] });
  });

  it("handles prototype property names (toString, constructor) safely without NaN or function labels", () => {
    expect(getBlockKindLabelDe("toString")).toBe("toString");
    expect(getBlockKindLabelDe("constructor")).toBe("constructor");
    expect(validateBlocksPolicyConfig({ blockQuotas: { toString: 0 } }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ blockQuotas: { constructor: 1 } }).ok).toBe(false);
    expect(isBlocksPolicyActive({ blockQuotas: { toString: 0 } })).toBe(false);

    const doc = docOf("turtle", [
      { id: "f1", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
    ]);
    const evalRes = evaluateBlocksPolicy(doc, {
      blockQuotas: { toString: 0, constructor: 0, turtle_forward: 2 },
    });
    expect(evalRes.passed).toBe(true);
    expect(evalRes.remainingQuotas).toEqual({ turtle_forward: 1 });
    expect(Object.hasOwn(evalRes.remainingQuotas, "toString")).toBe(false);
    expect(Object.hasOwn(evalRes.remainingQuotas, "constructor")).toBe(false);
    expect(Object.getPrototypeOf(evalRes.countsByKind)).toBeNull();
  });

  it("strictly validates blocksPolicy fail-closed (rejecting typos, bad types, unknown blocks/ops, no-op policies)", () => {
    expect(validateBlocksPolicyConfig({ toolboxProfile: "turtel-basic" }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ maxBlocks: "zehn" }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ maxBlocks: 0 }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ blockQuotas: { repeat: -2 } }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ blockQuotas: { unknown_block: 2 } }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ blockQuotas: {} }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ allowedBlocks: ["turtle_fly"] }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ allowedOperators: ["xor"] }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ allowVariables: "false" }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ allowProcedures: "recursive" }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({ unknownKey: true }).ok).toBe(false);
    expect(validateBlocksPolicyConfig({}).ok).toBe(false);

    // Unknown keys can be ignored when explicitly requested (e.g. non-strict read), but invalid values still fail
    expect(
      validateBlocksPolicyConfig({ maxBlocks: 5, extra: 1 }, { allowUnknownKeys: true }),
    ).toEqual({ ok: true, policy: { maxBlocks: 5 } });
    expect(
      validateBlocksPolicyConfig({ maxBlocks: "zehn", extra: 1 }, { allowUnknownKeys: true }).ok,
    ).toBe(false);

    // No-op policies are valid objects in oide.yaml but NOT active restrictions
    expect(isBlocksPolicyActive({ toolboxProfile: "full" })).toBe(false);
    expect(isBlocksPolicyActive({ allowExtraBlocksToggle: true })).toBe(false);
    expect(isBlocksPolicyActive({ allowVariables: true, allowProcedures: "params" })).toBe(false);
    expect(isBlocksPolicyActive({ allowVariables: false })).toBe(true);
    expect(isBlocksPolicyActive({ allowProcedures: "none" })).toBe(true);
  });

  it("checks expressions in canInsertBlockUnderPolicy and adapts grid while_do default when 'not' is disallowed", () => {
    const doc = docOf("turtle", []);

    // Duplicating/inserting a block whose expression reads a variable fails when allowVariables is false
    const varExprBlock: BlockNode = {
      id: "f-var",
      kind: "turtle_forward",
      steps: { kind: "var", name: "strecke" },
    };
    const noVarCheck = canInsertBlockUnderPolicy(doc, varExprBlock, {
      toolboxProfile: "turtle-basic",
    });
    expect(noVarCheck.allowed).toBe(false);
    if (!noVarCheck.allowed) {
      expect(noVarCheck.reasonDe).toContain("Variablen");
    }

    // Duplicating/inserting a block whose expression uses a disallowed operator fails
    const opExprBlock: BlockNode = {
      id: "f-op",
      kind: "turtle_forward",
      steps: {
        kind: "binary",
        op: "*",
        left: { kind: "number", value: 10 },
        right: { kind: "number", value: 5 },
      },
    };
    const noOpCheck = canInsertBlockUnderPolicy(doc, opExprBlock, {
      toolboxProfile: "turtle-basic",
      allowedOperators: ["+"],
    });
    expect(noOpCheck.allowed).toBe(false);
    if (!noOpCheck.allowed) {
      expect(noOpCheck.reasonDe).toContain("Operator");
    }

    // Grid while_do adapts default condition to grid_front_clear when 'not' is disallowed
    const gridDoc = docOf("grid", []);
    const gridItems = getPaletteItems("grid");
    const noNotPolicy: BlocksPolicyConfig = {
      toolboxProfile: "grid-sensors",
      allowedOperators: [],
    };
    const adaptedEntries = filterPaletteItemsByPolicy(gridItems, gridDoc, noNotPolicy);
    const adaptedWhile = adaptedEntries.find((e) => e.item.block.kind === "while_do");
    expect(adaptedWhile).toBeDefined();
    expect(adaptedWhile?.disabled).toBe(false);
    expect(adaptedWhile?.item.block.kind).toBe("while_do");
    if (adaptedWhile?.item.block.kind === "while_do") {
      expect(adaptedWhile.item.block.cond).toEqual({
        kind: "sensor",
        sensor: "grid_front_clear",
      });
      // Inserting the adapted while_do MUST satisfy both canInsertBlockUnderPolicy and evaluateBlocksPolicy
      expect(canInsertBlockUnderPolicy(gridDoc, adaptedWhile.item.block, noNotPolicy).allowed).toBe(
        true,
      );
      expect(evaluateBlocksPolicy(docOf("grid", [adaptedWhile.item.block]), noNotPolicy).passed).toBe(
        true,
      );
    }

    // When 'not' IS allowed (grid-sensors default), while_do keeps its not(grid_on_goal) default
    const defaultEntries = filterPaletteItemsByPolicy(gridItems, gridDoc, {
      toolboxProfile: "grid-sensors",
    });
    const defaultWhile = defaultEntries.find((e) => e.item.block.kind === "while_do");
    if (defaultWhile?.item.block.kind === "while_do") {
      expect(defaultWhile.item.block.cond).toEqual({
        kind: "unary",
        op: "not",
        arg: { kind: "sensor", sensor: "grid_on_goal" },
      });
    }
  });
});
