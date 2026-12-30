import { describe, expect, it } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { analyzeBlocksDiagnostics } from "./error-detective.js";
import { BLOCKS_PRESETS, getBlocksPreset } from "./examples.js";
import { MAX_STEPS, runBlocksProgram } from "./vm.js";

function turtleDoc(blocks: readonly BlockNode[]): BlockProgramDocument {
  return {
    schema: BLOCKS_SCHEMA_VERSION,
    mode: "turtle",
    fibers: [{ id: "main", trigger: "on_start", blocks }],
  };
}

describe("Didactic Error Detective (#151)", () => {
  it("reports zero diagnostics on clean built-in presets (hexagon, spiral, maze)", () => {
    for (const preset of BLOCKS_PRESETS) {
      const run = runBlocksProgram(preset.document);
      expect(analyzeBlocksDiagnostics(preset.document, run), preset.id).toEqual([]);
    }
  });

  it("detects GridWorld wall collisions with target blockId, first stepIndex, and deduplicated occurrence count", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: {
        schema: "oide.gridworld.v1",
        cols: 3,
        rows: 1,
        theme: "clean",
        cells: [
          { tile: "start" },
          { tile: "wall" },
          { tile: "goal" },
        ],
        actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
      },
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "rep-bump",
              kind: "repeat",
              times: { kind: "number", value: 3 },
              body: [{ id: "move-into-wall", kind: "grid_move" }],
            },
          ],
        },
      ],
    };

    const run = runBlocksProgram(doc);
    const items = analyzeBlocksDiagnostics(doc, run);

    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.code).toBe("wall_collision");
    expect(item.severity).toBe("warning");
    expect(item.blockId).toBe("move-into-wall");
    expect(item.stepIndex).toBe(1); // step 0 is repeat, step 1 is first move-into-wall
    expect(item.occurrences).toBe(3);
    expect(item.titleDe).toContain("Wand");
    expect(item.messageDe).toContain("3×");
  });

  it("detects 2,000-step infinite loops with the didactic German condition question", () => {
    const doc = turtleDoc([
      { id: "init-x", kind: "set_var", name: "x", value: { kind: "number", value: 1 } },
      {
        id: "stuck-while",
        kind: "while_do",
        cond: {
          kind: "binary",
          op: ">",
          left: { kind: "var", name: "x" },
          right: { kind: "number", value: 0 },
        },
        body: [
          { id: "turn-only", kind: "turtle_turn_right", deg: { kind: "number", value: 15 } },
        ],
      },
    ]);

    const run = runBlocksProgram(doc);
    expect(run.terminatedReason).toBe("max_steps");
    expect(run.stepsExecuted).toBe(MAX_STEPS);

    const items = analyzeBlocksDiagnostics(doc, run);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.code).toBe("max_steps");
    expect(item.severity).toBe("error");
    expect(item.blockId).toBe("stuck-while");
    expect(item.stepIndex).toBe(MAX_STEPS - 1);
    expect(item.titleDe).toBe("2.000 Schritte erreicht — verändert sich die Bedingung?");
  });

  it("detects empty loop bodies both at runtime and statically (while ignoring paused loops)", () => {
    const doc = turtleDoc([
      {
        id: "empty-repeat",
        kind: "repeat",
        times: { kind: "number", value: 4 },
        body: [],
      },
      {
        id: "if-never",
        kind: "if_else",
        cond: { kind: "boolean", value: false },
        thenBody: [
          {
            id: "unreached-empty-while",
            kind: "while_do",
            cond: { kind: "boolean", value: true },
            body: [],
          },
        ],
        elseBody: [],
      },
      {
        id: "paused-empty-repeat",
        kind: "repeat",
        times: { kind: "number", value: 2 },
        body: [],
        disabled: true,
      },
    ]);

    const run = runBlocksProgram(doc);
    const items = analyzeBlocksDiagnostics(doc, run);

    expect(items.map((i) => ({ code: i.code, blockId: i.blockId, stepIndex: i.stepIndex }))).toEqual([
      { code: "empty_loop_body", blockId: "empty-repeat", stepIndex: 0 },
      { code: "empty_loop_body", blockId: "unreached-empty-while", stepIndex: null },
    ]);
  });

  it("warns on division and modulo by 0 instead of silently returning 0", () => {
    const doc = turtleDoc([
      { id: "set-n", kind: "set_var", name: "n", value: { kind: "number", value: 0 } },
      {
        id: "div-zero",
        kind: "set_var",
        name: "res",
        value: {
          kind: "binary",
          op: "/",
          left: { kind: "number", value: 10 },
          right: { kind: "var", name: "n" },
        },
      },
      {
        id: "mod-zero",
        kind: "say",
        text: {
          kind: "binary",
          op: "%",
          left: { kind: "number", value: 7 },
          right: { kind: "number", value: 0 },
        },
      },
    ]);

    const run = runBlocksProgram(doc);
    expect(run.terminatedReason).toBe("completed");
    expect(run.finalVars["res"]).toBe(0);
    expect(run.stdout).toEqual(["0"]);
    expect(run.trace[1]?.diagnosticCode).toBe("division_by_zero");
    expect(run.trace[2]?.diagnosticCode).toBe("division_by_zero");

    const items = analyzeBlocksDiagnostics(doc, run);
    expect(items.map((i) => ({ code: i.code, blockId: i.blockId, stepIndex: i.stepIndex }))).toEqual([
      { code: "division_by_zero", blockId: "div-zero", stepIndex: 1 },
      { code: "division_by_zero", blockId: "mod-zero", stepIndex: 2 },
    ]);
    expect(items[0]!.titleDe).toContain("Division durch 0");
  });

  it("detects uninitialized variable reads and change_var before first set_var", () => {
    const doc = turtleDoc([
      { id: "read-early", kind: "say", text: { kind: "var", name: "punkte" } },
      { id: "inc-early", kind: "change_var", name: "zaehler", delta: { kind: "number", value: 5 } },
      { id: "set-ok", kind: "set_var", name: "laenge", value: { kind: "number", value: 20 } },
      { id: "inc-ok", kind: "change_var", name: "laenge", delta: { kind: "number", value: 8 } },
    ]);

    const run = runBlocksProgram(doc);
    expect(run.finalVars["zaehler"]).toBe(5);
    expect(run.finalVars["laenge"]).toBe(28);

    const items = analyzeBlocksDiagnostics(doc, run);
    expect(items.map((i) => ({ code: i.code, blockId: i.blockId, stepIndex: i.stepIndex }))).toEqual([
      { code: "uninitialized_var", blockId: "read-early", stepIndex: 0 },
      { code: "uninitialized_var", blockId: "inc-early", stepIndex: 1 },
    ]);
    expect(items[0]!.titleDe).toContain("punkte");
    expect(items[1]!.titleDe).toContain("zaehler");
  });

  it("does not emit a false 2,000-step infinite-loop diagnostic when run with a smaller maxSteps limit", () => {
    const spiral = getBlocksPreset("spiral").document;
    const partial = runBlocksProgram(spiral, { maxSteps: 10 });
    expect(partial.terminatedReason).toBe("max_steps");
    expect(partial.stepsExecuted).toBe(10);
    expect(analyzeBlocksDiagnostics(spiral, partial)).toEqual([]);
  });
});
