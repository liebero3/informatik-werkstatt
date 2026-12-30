import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "@oide/java-engine";
import { TurtleEngine } from "@oide/stage/core";
import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  BlockProgramValidationError,
  MAX_DEPTH,
  MAX_FIBERS,
  MAX_NODES,
  MAX_PROCEDURES,
  MAX_PROCEDURE_PARAMS,
  hasBlocksOptOut,
  parseBlockProgram,
  serializeBlockProgram,
  setBlocksOptOut,
  validateBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import { BLOCKS_PRESETS, getBlocksPreset } from "./examples.js";
import {
  BlocksVm,
  MAX_CALL_DEPTH,
  MAX_STEPS,
  MAX_STRING_LENGTH,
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

describe("custom procedures (`oide.blocks.v2`, #154 & #169)", () => {
  it("serializes pure v1 documents as v1 and upgrades to v2 when procedures or calls appear", () => {
    const v1 = getBlocksPreset("hexagon").document;
    expect(JSON.parse(serializeBlockProgram(v1)).schema).toBe(BLOCKS_SCHEMA_VERSION);

    const v2 = getBlocksPreset("polygon").document;
    const serialized = serializeBlockProgram(v2);
    expect(JSON.parse(serialized).schema).toBe(BLOCKS_SCHEMA_VERSION_V2);
    expect(parseBlockProgram(serialized)).toEqual(v2);

    // A document declared with v1 schema that already contains procedures upgrades to v2 on serialize
    const upgraded = serializeBlockProgram({ ...v2, schema: BLOCKS_SCHEMA_VERSION });
    expect(JSON.parse(upgraded).schema).toBe(BLOCKS_SCHEMA_VERSION_V2);
  });

  it("rejects adversarial procedure payloads (DoS caps, duplicate ids, bad types, prototype keys)", () => {
    // > MAX_PROCEDURES
    const tooManyProcs = Array.from({ length: MAX_PROCEDURES + 1 }, (_, i) => ({
      id: `p-${i}`,
      name: `Proc${i}`,
      params: [],
      body: [],
    }));
    expect(
      validateBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION_V2,
        mode: "turtle",
        procedures: tooManyProcs,
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }).valid,
    ).toBe(false);

    // > MAX_PROCEDURE_PARAMS
    const tooManyParams = Array.from({ length: MAX_PROCEDURE_PARAMS + 1 }, (_, i) => ({
      id: `arg-${i}`,
      name: `a${i}`,
      type: "number",
    }));
    expect(
      validateBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION_V2,
        mode: "turtle",
        procedures: [{ id: "p1", name: "Viele", params: tooManyParams, body: [] }],
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }).valid,
    ).toBe(false);

    // Duplicate procedure id and collision with fiber id
    expect(
      validateBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION_V2,
        mode: "turtle",
        procedures: [
          { id: "dup", name: "A", params: [], body: [] },
          { id: "dup", name: "B", params: [], body: [] },
        ],
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }).valid,
    ).toBe(false);
    expect(
      validateBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION_V2,
        mode: "turtle",
        procedures: [{ id: "main", name: "Main", params: [], body: [] }],
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }).valid,
    ).toBe(false);

    // Invalid param type
    expect(
      validateBlockProgram({
        schema: BLOCKS_SCHEMA_VERSION_V2,
        mode: "turtle",
        procedures: [
          { id: "p1", name: "Test", params: [{ id: "a", name: "x", type: "object" }], body: [] },
        ],
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }).valid,
    ).toBe(false);

    // Prototype pollution keys via JSON string in procedure id, param id, args, param_ref
    for (const badJson of [
      '{"schema":"oide.blocks.v2","mode":"turtle","procedures":[{"id":"__proto__","name":"A","params":[],"body":[]}],"fibers":[{"id":"main","trigger":"on_start","blocks":[]}]}',
      '{"schema":"oide.blocks.v2","mode":"turtle","procedures":[{"id":"p1","name":"A","params":[{"id":"constructor","name":"x","type":"number"}],"body":[]}],"fibers":[{"id":"main","trigger":"on_start","blocks":[]}]}',
      '{"schema":"oide.blocks.v2","mode":"turtle","fibers":[{"id":"main","trigger":"on_start","blocks":[{"id":"c1","kind":"call_procedure","procedureId":"p1","args":{"__proto__":{"kind":"number","value":1}}}]}]}',
      '{"schema":"oide.blocks.v2","mode":"turtle","fibers":[{"id":"main","trigger":"on_start","blocks":[{"id":"s1","kind":"say","text":{"kind":"param_ref","paramId":"prototype"}}]}]}',
    ]) {
      expect(() => parseBlockProgram(badJson), badJson).toThrow(BlockProgramValidationError);
    }
  });

  it("executes the polygon procedure preset and exposes callStack & activeFrameLocals in trace", () => {
    const preset = getBlocksPreset("polygon");
    const result = runBlocksProgram(preset.document);

    expect(result.terminatedReason).toBe("completed");
    // Triangle (3) + Square (4) + Hexagon (6) = 13 segments
    expect(result.turtleSnapshot!.segments).toHaveLength(13);

    const insideFrame = result.trace.find((frame) => frame.blockId === "poly-fwd");
    expect(insideFrame).toBeDefined();
    expect(insideFrame!.callStack).toHaveLength(1);
    expect(insideFrame!.callStack[0]!.procedureName).toBe("Vieleck");
    expect(insideFrame!.activeFrameLocals).toEqual({ seiten: 3, laenge: 70 });

    const topFrame = result.trace.find((frame) => frame.blockId === "poly-c2");
    expect(topFrame!.callStack).toEqual([]);
    expect(topFrame!.activeFrameLocals).toEqual({});
  });

  it("isolates local parameters across recursion and preserves shadowed global variables", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-count",
          name: "Countdown",
          params: [{ id: "p-n", name: "n", type: "number" }],
          body: [
            { id: "say-pre", kind: "say", text: { kind: "param_ref", paramId: "p-n" } },
            {
              id: "if-pos",
              kind: "if_else",
              cond: {
                kind: "binary",
                op: ">",
                left: { kind: "param_ref", paramId: "p-n" },
                right: { kind: "number", value: 1 },
              },
              thenBody: [
                {
                  id: "rec-call",
                  kind: "call_procedure",
                  procedureId: "proc-count",
                  args: {
                    "p-n": {
                      kind: "binary",
                      op: "-",
                      left: { kind: "param_ref", paramId: "p-n" },
                      right: { kind: "number", value: 1 },
                    },
                  },
                },
              ],
              elseBody: [],
            },
            { id: "say-post", kind: "say", text: { kind: "param_ref", paramId: "p-n" } },
          ],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "set-global", kind: "set_var", name: "n", value: { kind: "number", value: 99 } },
            {
              id: "start-call",
              kind: "call_procedure",
              procedureId: "proc-count",
              args: { "p-n": { kind: "number", value: 3 } },
            },
            { id: "say-global", kind: "say", text: { kind: "var", name: "n" } },
          ],
        },
      ],
    };

    const result = runBlocksProgram(doc);
    expect(result.terminatedReason).toBe("completed");
    expect(result.stdout).toEqual(["3", "2", "1", "1", "2", "3", "99"]);
    expect(result.finalVars["n"]).toBe(99);

    const deepest = result.trace.find(
      (frame) => frame.blockId === "say-pre" && frame.activeFrameLocals["n"] === 1,
    );
    expect(deepest!.callStack.map((c) => c.locals["n"])).toEqual([3, 2, 1]);
  });

  it("enforces MAX_CALL_DEPTH = 32 with a clear German error and handles invalid param_ref / missing proc", () => {
    const recursiveDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-inf",
          name: "Endlos",
          params: [],
          body: [{ id: "self", kind: "call_procedure", procedureId: "proc-inf", args: {} }],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "go", kind: "call_procedure", procedureId: "proc-inf", args: {} }],
        },
      ],
    };
    const overflow = runBlocksProgram(recursiveDoc);
    expect(overflow.terminatedReason).toBe("error");
    expect(overflow.error).toContain(String(MAX_CALL_DEPTH));
    expect(overflow.error).toContain("Endlos");

    // Depth exactly MAX_CALL_DEPTH succeeds cleanly
    const boundedDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-depth",
          name: "Tiefe",
          params: [{ id: "p-d", name: "d", type: "number" }],
          body: [
            {
              id: "if-more",
              kind: "if_else",
              cond: {
                kind: "binary",
                op: ">",
                left: { kind: "param_ref", paramId: "p-d" },
                right: { kind: "number", value: 1 },
              },
              thenBody: [
                {
                  id: "next-d",
                  kind: "call_procedure",
                  procedureId: "proc-depth",
                  args: {
                    "p-d": {
                      kind: "binary",
                      op: "-",
                      left: { kind: "param_ref", paramId: "p-d" },
                      right: { kind: "number", value: 1 },
                    },
                  },
                },
              ],
              elseBody: [{ id: "done", kind: "say", text: { kind: "string", value: "ok" } }],
            },
          ],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "call-32",
              kind: "call_procedure",
              procedureId: "proc-depth",
              args: { "p-d": { kind: "number", value: MAX_CALL_DEPTH } },
            },
          ],
        },
      ],
    };
    const ok32 = runBlocksProgram(boundedDoc);
    expect(ok32.terminatedReason).toBe("completed");
    expect(ok32.stdout).toEqual(["ok"]);

    // param_ref outside any procedure fails with clear German error
    const badParamRef = runBlocksProgram({
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "bad-say", kind: "say", text: { kind: "param_ref", paramId: "p-1" } }],
        },
      ],
    });
    expect(badParamRef.terminatedReason).toBe("error");
    expect(badParamRef.error).toContain("Parameter");

    // call_procedure to missing procedure fails with clear German error
    const missingProc = runBlocksProgram({
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "bad-call", kind: "call_procedure", procedureId: "gibts-nicht", args: {} },
          ],
        },
      ],
    });
    expect(missingProc.terminatedReason).toBe("error");
    expect(missingProc.error).toContain("gibts-nicht");
  });

  it("emits Python and Java X-Ray code for procedures with clean definitions and lineToBlockId", () => {
    const poly = getBlocksPreset("polygon").document;
    const py = emitBlocksToPython(poly);
    expect(py.code).toContain("def Vieleck(seiten, laenge):");
    expect(py.code).toContain("Vieleck(6, 70)");
    expect(py.code.indexOf("def Vieleck")).toBeLessThan(py.code.indexOf("Vieleck(3, 70)"));
    expect(Object.values(py.lineToBlockId)).toContain("poly-fwd");
    expect(Object.values(py.lineToBlockId)).toContain("poly-call-6");

    const java = emitBlocksToJava(poly);
    expect(java.code).toContain("private static void Vieleck(Turtle t, double seiten, double laenge)");
    expect(java.code).toContain("Vieleck(t, 6, 70);");
  });

  it("emits compilable Java X-Ray when procedure parameters collide with loop counters or body variables", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-quadrat",
          name: "Quadrat",
          params: [{ id: "p-i", name: "i", type: "number" }],
          body: [
            {
              id: "rep-q",
              kind: "repeat",
              times: { kind: "number", value: 4 },
              body: [
                { id: "fwd-q", kind: "turtle_forward", steps: { kind: "param_ref", paramId: "p-i" } },
                { id: "turn-q", kind: "turtle_turn_left", deg: { kind: "number", value: 90 } },
              ],
            },
          ],
        },
        {
          id: "proc-demo",
          name: "Demo",
          params: [{ id: "p-x", name: "x", type: "number" }],
          body: [
            { id: "set-x", kind: "set_var", name: "x", value: { kind: "string", value: "hi" } },
            { id: "say-param", kind: "say", text: { kind: "param_ref", paramId: "p-x" } },
            { id: "say-var", kind: "say", text: { kind: "var", name: "x" } },
          ],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "call-q",
              kind: "call_procedure",
              procedureId: "proc-quadrat",
              args: { "p-i": { kind: "number", value: 50 } },
            },
            {
              id: "call-d",
              kind: "call_procedure",
              procedureId: "proc-demo",
              args: { "p-x": { kind: "number", value: 42 } },
            },
          ],
        },
      ],
    };

    const java = emitBlocksToJava(doc);
    // Quadrat(i) avoids re-declaring loop counter `i`
    expect(java.code).toContain("private static void Quadrat(Turtle t, double i)");
    expect(java.code).not.toContain("for (int i = 0;");
    // Demo(x) disambiguates parameter `x` against body variable `x` (`String x = "hi";`)
    expect(java.code).toContain("private static void Demo(Turtle t, double xParam)");
    expect(java.code).toContain('String x = "hi";');
    expect(java.code).toContain("System.out.println(xParam);");

    // Verify with the actual Java compiler & VM on a live TurtleEngine!
    const turtle = new TurtleEngine();
    const compiled = compileAndRunJavaWithStdlib(java.code, { turtlePort: turtle });
    expect(compiled.compiled, JSON.stringify(compiled.diagnostics)).toBe(true);
    expect(compiled.exitStatus, compiled.trap?.message).toBe("ok");
    expect(turtle.snapshot().segments).toHaveLength(4);
    expect(compiled.stdout.trim().split("\n")).toEqual(["42.0", "hi"]);
  });

  it("disambiguates Java X-Ray procedure names against on_broadcast/on_key event handlers", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-collide",
          name: "onEvent_los",
          params: [],
          body: [{ id: "say-proc", kind: "say", text: { kind: "string", value: "from-proc" } }],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "call-p", kind: "call_procedure", procedureId: "proc-collide", args: {} },
            { id: "bcast", kind: "broadcast", eventName: "los" },
          ],
        },
        {
          id: "evt-los",
          trigger: "on_broadcast",
          eventName: "los",
          blocks: [{ id: "say-evt", kind: "say", text: { kind: "string", value: "from-event" } }],
        },
      ],
    };

    const java = emitBlocksToJava(doc);
    expect(java.code).toContain("private static void onEvent_los(Turtle t)");
    expect(java.code).toContain("private static void onEvent_los_2(Turtle t)");

    const turtle = new TurtleEngine();
    const compiled = compileAndRunJavaWithStdlib(java.code, { turtlePort: turtle });
    expect(compiled.compiled, JSON.stringify(compiled.diagnostics)).toBe(true);
    expect(compiled.exitStatus, compiled.trap?.message).toBe("ok");
    expect(compiled.stdout.trim().split("\n")).toEqual(["from-proc", "from-event"]);
  });
});
