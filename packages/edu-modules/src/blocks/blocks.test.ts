import { describe, expect, it } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  BlockProgramValidationError,
  MAX_DEPTH,
  MAX_FIBERS,
  MAX_NODES,
  hasBlocksOptOut,
  parseBlockProgram,
  serializeBlockProgram,
  setBlocksOptOut,
  validateBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import { TimelineHistory } from "@oide/stage/renderer";
import { BLOCKS_PRESETS, getBlocksPreset } from "./examples.js";
import { findTraceStepForStageHit } from "./timeline.js";
import {
  BlocksVm,
  MAX_STEPS,
  MAX_STRING_LENGTH,
  diffFrameVars,
  diffTraceFrameVars,
  runBlocksProgram,
} from "./vm.js";
import {
  emitBlocksToJava,
  emitBlocksToPython,
  sanitizeJavaIdentifier,
  sanitizePythonIdentifier,
} from "./xray.js";

describe("Kl. 6 Blocks Multi-Fiber AST VM & X-Ray Emitter", () => {
  it("executes the Turtle hexagon preset and produces an exact closed 6-segment polygon", () => {
    const preset = getBlocksPreset("hexagon");
    const result = runBlocksProgram(preset.document);

    expect(result.terminatedReason).toBe("completed");
    expect(result.mode).toBe("turtle");
    expect(result.packets.length).toBeGreaterThan(0);
    expect(result.turtleSnapshot).toBeDefined();
    expect(result.turtleSnapshot!.segments).toHaveLength(6);

    // Every segment should have length 80 and carry a blockId anchor for reverse source-mapping
    for (const seg of result.turtleSnapshot!.segments) {
      const len = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
      expect(len).toBeCloseTo(80, 4);
      expect(seg.anchor?.blockId).toBe("hex-fwd");
      expect(seg.anchor?.file).toBe("program.blocks.json");
      expect(seg.anchor?.line).toBe(0);
    }

    // Closed polygon: returns to (0, 0) with heading 0
    expect(result.turtleState!.x).toBeCloseTo(0, 4);
    expect(result.turtleState!.y).toBeCloseTo(0, 4);
    expect(result.turtleState!.heading).toBeCloseTo(0, 4);
    expect(result.stdout).toEqual(["Sechseck fertig!"]);
  });

  it("executes the Turtle spiral preset with variables and growing step lengths", () => {
    const preset = getBlocksPreset("spiral");
    const result = runBlocksProgram(preset.document);

    expect(result.terminatedReason).toBe("completed");
    expect(result.turtleSnapshot!.segments).toHaveLength(18);
    expect(result.finalVars["laenge"]).toBe(20 + 18 * 8);

    const firstLen = Math.hypot(
      result.turtleSnapshot!.segments[0]!.x2 - result.turtleSnapshot!.segments[0]!.x1,
      result.turtleSnapshot!.segments[0]!.y2 - result.turtleSnapshot!.segments[0]!.y1,
    );
    const lastSeg = result.turtleSnapshot!.segments[17]!;
    const lastLen = Math.hypot(lastSeg.x2 - lastSeg.x1, lastSeg.y2 - lastSeg.y1);
    expect(firstLen).toBeCloseTo(20, 4);
    expect(lastLen).toBeCloseTo(20 + 17 * 8, 4);
  });

  it("executes the GridWorld maze sensor loop so the robot picks up the item and reaches the goal", () => {
    const preset = getBlocksPreset("maze");
    const result = runBlocksProgram(preset.document);

    expect(result.terminatedReason).toBe("completed");
    expect(result.mode).toBe("grid");
    expect(result.gridState).toBeDefined();
    expect(result.gridState!.isOnGoal).toBe(true);
    expect(result.gridState!.inventory).toBe(1);
    expect(result.gridState!.collisions).toBe(0);
    expect(result.stdout).toEqual(["Ziel erreicht!"]);
  });

  it("executes multi-fiber broadcast cooperatively in round-robin order", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "b1", kind: "set_var", name: "count", value: { kind: "number", value: 1 } },
            { id: "b2", kind: "broadcast", eventName: "ping" },
            { id: "b3", kind: "say", text: { kind: "string", value: "main-done" } },
          ],
        },
        {
          id: "listener",
          trigger: "on_broadcast",
          eventName: "ping",
          blocks: [
            { id: "l1", kind: "change_var", name: "count", delta: { kind: "number", value: 41 } },
            { id: "l2", kind: "say", text: { kind: "var", name: "count" } },
          ],
        },
      ],
    };

    const result = new BlocksVm().run(doc);
    expect(result.terminatedReason).toBe("completed");
    expect(result.finalVars["count"]).toBe(42);
    expect(result.stdout).toContain("main-done");
    expect(result.stdout).toContain("42");
  });

  it("terminates infinite while(true) loops cleanly at MAX_STEPS without hanging", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "inf",
              kind: "while_do",
              cond: { kind: "boolean", value: true },
              body: [
                { id: "inc", kind: "change_var", name: "ticks", delta: { kind: "number", value: 1 } },
              ],
            },
          ],
        },
      ],
    };

    const result = runBlocksProgram(doc);
    expect(result.terminatedReason).toBe("max_steps");
    expect(result.stepsExecuted).toBe(MAX_STEPS);
    expect(result.trace).toHaveLength(MAX_STEPS);
    expect(Number(result.finalVars["ticks"])).toBeGreaterThan(0);
  });

  it("supports forward and backward time-travel scrubbing with blockId and monotonic stageSeq", () => {
    const preset = getBlocksPreset("hexagon");
    const full = runBlocksProgram(preset.document);

    expect(full.trace.length).toBeGreaterThan(6);
    for (let i = 1; i < full.trace.length; i += 1) {
      expect(full.trace[i]!.stepIndex).toBe(i);
      expect(full.trace[i]!.stageSeq).toBeGreaterThanOrEqual(full.trace[i - 1]!.stageSeq);
      expect(full.trace[i]!.blockId.length).toBeGreaterThan(0);
    }

    // Replaying up to an earlier step produces fewer drawn segments than the full run
    const midStep = Math.floor(full.trace.length / 2);
    const partial = runBlocksProgram(preset.document, { maxSteps: midStep });
    expect(partial.stepsExecuted).toBe(midStep);
    expect(partial.turtleSnapshot!.segments.length).toBeLessThan(
      full.turtleSnapshot!.segments.length,
    );
  });

  it("emits clean Python & Java X-Ray code with sanitized identifiers and accurate lineToBlockId", () => {
    const spiral = getBlocksPreset("spiral").document;
    const py = emitBlocksToPython(spiral);
    const java = emitBlocksToJava(spiral);

    expect(py.code).toContain("from werkstatt import Turtle");
    // Same stage size as the block program; it sets its own pen width, so no default is repeated.
    expect(py.code).toContain("t = Turtle(width=600, height=460)\n\nt.set_color");
    expect(py.code).toContain("laenge = 20");
    expect(py.code).toContain("    t.forward(laenge)");
    expect(Object.values(py.lineToBlockId)).toContain("sp-fwd");
    expect(Object.values(py.lineToBlockId)).toContain("sp-repeat");

    expect(java.code).toContain("import oide.turtle.Turtle;");
    expect(java.code).toContain("Turtle t = new Turtle();");
    expect(java.code).toContain("double laenge = 20;");
    expect(java.code).toContain("t.forward(laenge);");
    expect(Object.values(java.lineToBlockId)).toContain("sp-fwd");
    expect(Object.values(java.lineToBlockId)).toContain("sp-repeat");

    // Identifier sanitization for German umlauts, digits, and keywords
    expect(sanitizePythonIdentifier("länge 1")).toBe("laenge_1");
    expect(sanitizePythonIdentifier("class")).toBe("class_var");
    expect(sanitizePythonIdentifier("9lives")).toBe("_9lives");
    expect(sanitizeJavaIdentifier("größe")).toBe("groesse");
    expect(sanitizeJavaIdentifier("public")).toBe("publicVar");
  });

  it("marks a field, notices the mark and removes it again", () => {
    const isMarked: ExprNode = { kind: "sensor", sensor: "grid_is_marked" };
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "set", kind: "grid_mark" },
            { id: "yes", kind: "say", text: isMarked },
            { id: "clear", kind: "grid_unmark" },
            { id: "no", kind: "say", text: isMarked },
          ],
        },
      ],
    };
    const run = runBlocksProgram(JSON.stringify(doc));
    expect(run.stdout).toEqual(["true", "false"]);
    const java = emitBlocksToJava(doc);
    expect(java.code).toContain(
      "        bot.mark();\n        System.out.println(bot.isMarked());\n        bot.unmark();\n",
    );
    expect(java.lineToBlockId[java.code.split("\n").findIndex((l) => l.includes("unmark")) + 1]).toBe(
      "clear",
    );
    // In a turtle program there is no robot: the sensor says no, the block does nothing.
    expect(runBlocksProgram({ ...doc, mode: "turtle" }).stdout).toEqual(["false", "false"]);
  });

  it("preserves Beamer opt-out metadata cleanly", () => {
    const raw = serializeBlockProgram(BLOCKS_PRESETS[0]!.document);
    expect(hasBlocksOptOut(raw)).toBe(false);
    const optedOut = setBlocksOptOut(raw, true);
    expect(hasBlocksOptOut(optedOut)).toBe(true);
    const cleared = setBlocksOptOut(optedOut, false);
    expect(hasBlocksOptOut(cleared)).toBe(false);
  });

  it("rejects adversarial AST payloads (deep nesting > 32, __proto__, > 512 nodes, NaN)", () => {
    // 1. Deep nesting > MAX_DEPTH (32)
    let nested: BlockNode = { id: "leaf", kind: "grid_move" };
    for (let i = 0; i < MAX_DEPTH + 4; i += 1) {
      nested = {
        id: `rep-${i}`,
        kind: "repeat",
        times: { kind: "number", value: 1 },
        body: [nested],
      };
    }
    const deepRes = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      fibers: [{ id: "main", trigger: "on_start", blocks: [nested] }],
    });
    expect(deepRes.valid).toBe(false);
    expect(deepRes.issues.some((i) => i.message.includes("depth"))).toBe(true);

    // 2. Prototype-polluting variable name
    expect(() =>
      parseBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "bad", kind: "set_var", name: "__proto__", value: { kind: "number", value: 1 } },
            ],
          },
        ],
      }),
    ).toThrow(BlockProgramValidationError);

    // 3. > MAX_NODES (512)
    const manyBlocks: BlockNode[] = [];
    for (let i = 0; i < MAX_NODES + 5; i += 1) {
      manyBlocks.push({ id: `m-${i}`, kind: "grid_mark" });
    }
    const wideRes = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      fibers: [{ id: "main", trigger: "on_start", blocks: manyBlocks }],
    });
    expect(wideRes.valid).toBe(false);
    expect(wideRes.issues.some((i) => i.message.includes("node limit"))).toBe(true);

    // 4. NaN literal
    const nanRes = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "n1", kind: "turtle_forward", steps: { kind: "number", value: Number.NaN } },
          ],
        },
      ],
    });
    expect(nanRes.valid).toBe(false);

    // 5. > MAX_FIBERS (16)
    const manyFibers = Array.from({ length: MAX_FIBERS + 2 }, (_, idx) => ({
      id: `f-${idx}`,
      trigger: "on_start" as const,
      blocks: [],
    }));
    const fiberRes = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: manyFibers,
    });
    expect(fiberRes.valid).toBe(false);
  });

  it("terminates cleanly on exponential string doubling without uncaught RangeError (MAX_STRING_LENGTH)", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "s0", kind: "set_var", name: "s", value: { kind: "string", value: "abcdefgh" } },
            {
              id: "rep",
              kind: "repeat",
              times: { kind: "number", value: 25 },
              body: [
                {
                  id: "dbl",
                  kind: "set_var",
                  name: "s",
                  value: {
                    kind: "binary",
                    op: "+",
                    left: { kind: "var", name: "s" },
                    right: { kind: "var", name: "s" },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const result = runBlocksProgram(doc);
    expect(result.terminatedReason).toBe("error");
    expect(result.error).toContain(String(MAX_STRING_LENGTH));
    expect(String(result.finalVars["s"]).length).toBeLessThanOrEqual(MAX_STRING_LENGTH);
  });

  it("rejects control chars & overlong fiber.id in AST validation and sanitizes X-Ray comments without shifting lineToBlockId", () => {
    const badNewline = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main\nprint('injected')",
          trigger: "on_start",
          blocks: [{ id: "b1", kind: "turtle_forward", steps: { kind: "number", value: 10 } }],
        },
      ],
    });
    expect(badNewline.valid).toBe(false);

    const badLength = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "f".repeat(65),
          trigger: "on_start",
          blocks: [],
        },
      ],
    });
    expect(badLength.valid).toBe(false);

    // Defense-in-depth: even if an unvalidated AST object with newline in fiber.id is passed to X-Ray
    const craftedDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "first\nprint('INJECTED')",
          trigger: "on_start",
          blocks: [{ id: "blk-1", kind: "turtle_forward", steps: { kind: "number", value: 42 } }],
        },
        {
          id: "second\u2028# evil",
          trigger: "on_start",
          blocks: [{ id: "blk-2", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } }],
        },
      ],
    };

    const py = emitBlocksToPython(craftedDoc);
    const pyLines = py.code.split("\n");
    expect(pyLines.some((l) => l.trim() === "print('INJECTED')")).toBe(false);
    // Verify lineToBlockId maps to the exact emitted statement lines
    const blk1Line = Object.entries(py.lineToBlockId).find(([, id]) => id === "blk-1");
    const blk2Line = Object.entries(py.lineToBlockId).find(([, id]) => id === "blk-2");
    expect(blk1Line).toBeDefined();
    expect(blk2Line).toBeDefined();
    expect(pyLines[Number(blk1Line![0]) - 1]).toContain("t.forward(42)");
    expect(pyLines[Number(blk2Line![0]) - 1]).toContain("t.right(90)");
  });

  it("escapes U+2028, U+2029, and NUL in X-Ray string literals and handles Java 9+ '_' keyword", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "say-ctrl",
              kind: "say",
              text: { kind: "string", value: "a\u2028b\u2029c\u0000d" },
            },
          ],
        },
      ],
    };

    const py = emitBlocksToPython(doc);
    const java = emitBlocksToJava(doc);

    expect(py.code).toContain('print("a\\u2028b\\u2029c\\u0000d")');
    expect(java.code).toContain('System.out.println("a\\u2028b\\u2029c\\u0000d");');
    expect(py.code).not.toContain("\u2028");
    expect(java.code).not.toContain("\u2029");

    // JLS §3.9: single underscore '_' is a reserved keyword since Java 9
    expect(sanitizeJavaIdentifier("_")).toBe("var_");
    expect(sanitizeJavaIdentifier("!")).toBe("var_");
  });
});

describe("paused blocks (`disabled`)", () => {
  const run = (blocks: readonly object[]) =>
    runBlocksProgram(
      parseBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks }],
      }),
    );
  const forward = (id: string, more: object = {}) => ({
    id,
    kind: "turtle_forward",
    steps: { kind: "number", value: 10 },
    ...more,
  });
  const loop = (body: readonly object[], more: object = {}) => ({
    id: "loop",
    kind: "while_do",
    cond: { kind: "boolean", value: true },
    body,
    ...more,
  });

  it("are skipped with everything inside, exactly as if they were not there", () => {
    const paused = { disabled: true };
    const result = run([forward("a"), loop([forward("b")], paused), forward("c", paused), forward("d")]);
    expect(result.trace.map((frame) => frame.blockId)).toEqual(["a", "d"]);
    expect(result).toEqual(run([forward("a"), forward("d")]));
    expect(run([forward("a", { disabled: false })]).stepsExecuted).toBe(1);
  });

  it("have to be marked with a truth value", () => {
    const file = (disabled: unknown) => ({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [forward("a", { disabled })] }],
    });
    expect(validateBlockProgram(file(true)).valid).toBe(true);
    expect(validateBlockProgram(file("ja")).issues).toEqual([
      { path: "$.fibers[0].blocks[0].disabled", message: "'disabled' must be a boolean." },
    ]);
  });

  it("become comments in Java that cannot turn into code", () => {
    const say = { id: "s", kind: "say", text: { kind: "string", value: "a\\u000aint x;\nint y;" } };
    const { code, lineToBlockId } = emitBlocksToJava(
      parseBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [loop([say], { disabled: true }), forward("d")] }],
      }),
    );
    const lines = code.split("\n");
    const first = lines.indexOf("        // (deaktiviert) Solange wahr");
    expect(lines.slice(first, first + 3)).toEqual([
      "        // (deaktiviert) Solange wahr",
      "        //     Sage a\\\\u000aint x; int y;",
      "        t.forward(10);",
    ]);
    expect([1, 2, 3].map((n) => lineToBlockId[first + n])).toEqual(["loop", "s", "d"]);
  });
});

describe("O(1) time-travel trace metadata, exact stageSeq, and stage back-jump (#151)", () => {
  it("records exact encoder stageSeq on every trace frame (including turtle_fill end and GridWorld overlays)", () => {
    // 1. Turtle with turtle_fill as the very last block
    const fillDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "fill-sq",
              kind: "turtle_fill",
              color: "#56B4E9",
              body: [
                { id: "f1", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
                { id: "t1", kind: "turtle_turn_left", deg: { kind: "number", value: 90 } },
                { id: "f2", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
                { id: "t2", kind: "turtle_turn_left", deg: { kind: "number", value: 90 } },
                { id: "f3", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
              ],
            },
          ],
        },
      ],
    };
    const fillRun = runBlocksProgram(fillDoc);
    const fillHistory = new TimelineHistory();
    for (const pkt of fillRun.packets) fillHistory.appendBatch(pkt);

    expect(fillRun.initSeq).toBe(2);
    expect(fillRun.trace.at(-1)!.stageSeq).toBe(fillHistory.maxSeq);
    // Start state at initSeq has 0 segments and 0 polygons
    const startState = fillHistory.seekToSeq(fillRun.initSeq);
    expect(startState.segments).toHaveLength(0);
    expect(startState.polygons).toHaveLength(0);
    // Final trace frame seq renders the completed filled polygon
    const endState = fillHistory.seekToSeq(fillRun.trace.at(-1)!.stageSeq);
    expect(endState.polygons).toHaveLength(1);
    expect(endState.segments).toHaveLength(3);

    // 2. GridWorld with initial overlays (marker + multi-item stack) + no-op pickUp + wall collision
    const gridDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: {
        schema: "oide.gridworld.v1",
        cols: 3,
        rows: 1,
        theme: "clean",
        cells: [
          { tile: "start", marked: true },
          { tile: "floor", items: 2 },
          { tile: "wall" },
        ],
        actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
      },
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "noop-pick", kind: "grid_pick_up" },
            { id: "step-1", kind: "grid_move" },
            { id: "real-pick", kind: "grid_pick_up" },
            { id: "bump-wall", kind: "grid_move" },
          ],
        },
      ],
    };
    const gridRun = runBlocksProgram(gridDoc);
    const gridHistory = new TimelineHistory();
    for (const pkt of gridRun.packets) gridHistory.appendBatch(pkt);

    // InitStage(1) + GridInit(2) + marker(3) + extra item(4) + actor spawn(5)
    expect(gridRun.initSeq).toBe(5);
    expect(gridRun.trace[0]!.stageSeq).toBe(5); // no-op pickUp did not emit a command
    expect(gridRun.trace[1]!.stageSeq).toBe(6); // move
    expect(gridRun.trace[2]!.stageSeq).toBe(7); // pickUp
    expect(gridRun.trace[3]!.stageSeq).toBe(8); // wall collision
    expect(gridRun.trace[3]!.stageSeq).toBe(gridHistory.maxSeq);
    expect(gridRun.trace[3]!.diagnosticCode).toBe("wall_collision");
    expect(gridHistory.seekToSeq(gridRun.trace[3]!.stageSeq).lastCollision).not.toBeNull();
  });

  it("tracks loopProgress, activeLoops, branchTaken, and live variable diffs (44 → 52)", () => {
    const spiral = runBlocksProgram(getBlocksPreset("spiral").document);
    // Find pass 4 of 18 on sp-grow (initial laenge=20 -> pass1: 28, pass2: 36, pass3: 44, pass4: 44 -> 52)
    const growFrames = spiral.trace.filter((f) => f.blockId === "sp-grow");
    expect(growFrames).toHaveLength(18);
    const pass4Grow = growFrames[3]!;
    expect(pass4Grow.loopProgress).toEqual({ current: 4, total: 18 });
    expect(pass4Grow.activeLoops?.["sp-repeat"]).toEqual({ current: 4, total: 18 });
    expect(pass4Grow.changedVars).toEqual(["laenge"]);
    expect(pass4Grow.prevVars?.["laenge"]).toBe(44);
    expect(pass4Grow.vars["laenge"]).toBe(52);

    const frameDiffs = diffFrameVars(pass4Grow);
    expect(frameDiffs).toEqual([
      {
        name: "laenge",
        previous: 44,
        current: 52,
        changed: true,
        formattedDe: "44 → 52",
      },
    ]);
    expect(diffTraceFrameVars(spiral.trace, pass4Grow.stepIndex)).toEqual(frameDiffs);

    // Maze preset records JA / NEIN branchTaken on while_do and if_else blocks
    const maze = runBlocksProgram(getBlocksPreset("maze").document);
    const whileFrames = maze.trace.filter((f) => f.blockId === "maze-loop");
    expect(whileFrames.some((f) => f.branchTaken === true)).toBe(true);
    expect(whileFrames.at(-1)?.branchTaken).toBe(false);
    expect(whileFrames[0]?.loopProgress).toEqual({ current: 1 });

    const ifFrames = maze.trace.filter((f) => f.blockId === "maze-check-item");
    expect(ifFrames.some((f) => f.branchTaken === true)).toBe(true);
    expect(ifFrames.some((f) => f.branchTaken === false)).toBe(true);
  });

  it("maps a clicked Turtle segment seq back to the exact generating block and loop iteration", () => {
    const hex = runBlocksProgram(getBlocksPreset("hexagon").document);
    const seg4 = hex.turtleSnapshot!.segments[3]!;
    expect(seg4.anchor?.blockId).toBe("hex-fwd");

    const match = findTraceStepForStageHit(hex, seg4.anchor!, seg4.seq);
    expect(match).not.toBeNull();
    expect(match!.blockId).toBe("hex-fwd");
    expect(match!.loopProgress).toEqual({ current: 4, total: 6 });
    expect(hex.trace[match!.stepIndex]!.stageSeq).toBe(seg4.seq);
  });
});
