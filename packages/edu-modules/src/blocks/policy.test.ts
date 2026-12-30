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
  getAllowedConditionOperators,
  isBlocksPolicyActive,
  isKnownToolboxProfile,
  normalizeBlocksPolicy,
  resolveBlocksPolicy,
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

  it("filters SlotPopover condition operators based on allowedOperators and allowVariables", () => {
    expect(getAllowedConditionOperators({ toolboxProfile: "grid-basic" })).toEqual({
      allowNot: false,
      allowVariables: false,
    });
    expect(getAllowedConditionOperators({ toolboxProfile: "grid-sensors" })).toEqual({
      allowNot: true,
      allowVariables: false,
    });
    expect(getAllowedConditionOperators({ toolboxProfile: "turtle-vars" })).toEqual({
      allowNot: true,
      allowVariables: true,
    });
    expect(getAllowedConditionOperators(undefined)).toEqual({
      allowNot: true,
      allowVariables: true,
    });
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
  });
});
