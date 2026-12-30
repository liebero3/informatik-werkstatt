import { describe, expect, it } from "vitest";
import {
  extractStruktogrammPseudocode,
  parseStruktogrammDocument,
  type StruktolabNode,
} from "../struktogramm/struktogramm-doc.js";
import {
  BLOCKS_SCHEMA_VERSION,
  parseBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { BLOCKS_PRESETS, getBlocksPreset } from "./examples.js";
import { blocksToStruktogramm } from "./to-struktogramm.js";

function collectLinearSequence(head: StruktolabNode | null): StruktolabNode[] {
  const nodes: StruktolabNode[] = [];
  let cursor = head;
  while (cursor !== null && cursor !== undefined) {
    nodes.push(cursor);
    cursor = cursor.followElement ?? null;
  }
  return nodes;
}

describe("blocksToStruktogramm (#170)", () => {
  it("converts all built-in presets (hexagon, spiral, maze) into valid StruktogrammDocuments", () => {
    for (const preset of BLOCKS_PRESETS) {
      const converted = blocksToStruktogramm(preset.document);
      expect(converted.version).toBe(2);
      expect(converted.settings.lang).toBe("de");
      expect(converted.settings.codeMode).toBe("pseudocode");
      expect(converted.settings.hideCode).toBe(true);
      expect(converted.model).not.toBeNull();

      const parsed = parseStruktogrammDocument(JSON.stringify(converted));
      expect(parsed.ok, `preset ${preset.id} must validate cleanly`).toBe(true);
      if (parsed.ok) {
        const pseudocode = extractStruktogrammPseudocode(parsed.doc);
        expect(pseudocode.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("maps the hexagon preset with CountLoopNode, Turtle commands, and OutputNode", () => {
    const doc = blocksToStruktogramm(getBlocksPreset("hexagon").document);
    const seq = collectLinearSequence(doc.model);
    expect(seq.map((node) => ({ type: node.type, text: node.text }))).toEqual([
      { type: "TaskNode", text: "Stiftfarbe Blau" },
      { type: "TaskNode", text: "Stiftdicke 3" },
      { type: "CountLoopNode", text: "Wiederhole 6 mal" },
      { type: "OutputNode", text: "Sechseck fertig!" },
    ]);

    const loopBody = collectLinearSequence(seq[2]!.child ?? null);
    expect(loopBody.map((node) => ({ type: node.type, text: node.text }))).toEqual([
      { type: "TaskNode", text: "Gehe 80 vor" },
      { type: "TaskNode", text: "Drehe 60° links" },
    ]);
  });

  it("maps the spiral preset with set_var and change_var inside CountLoopNode", () => {
    const doc = blocksToStruktogramm(getBlocksPreset("spiral").document);
    const seq = collectLinearSequence(doc.model);
    expect(seq.map((n) => n.text)).toContain("Setze laenge auf 20");

    const loop = seq.find((n) => n.type === "CountLoopNode")!;
    expect(loop.text).toBe("Wiederhole 18 mal");
    const loopBody = collectLinearSequence(loop.child ?? null);
    expect(loopBody.map((n) => n.text)).toEqual([
      "Gehe laenge vor",
      "Drehe 62° rechts",
      "Ändere laenge um 8",
    ]);
  });

  it("maps the maze preset with HeadLoopNode and nested BranchNodes (with and without elseBody)", () => {
    const doc = blocksToStruktogramm(getBlocksPreset("maze").document);
    const seq = collectLinearSequence(doc.model);
    expect(seq.map((n) => n.type)).toEqual(["HeadLoopNode", "OutputNode"]);
    expect(seq[0]!.text).toBe("Solange nicht am Ziel?");
    expect(seq[1]!.text).toBe("Ziel erreicht!");

    const loopBody = collectLinearSequence(seq[0]!.child ?? null);
    expect(loopBody).toHaveLength(2);
    expect(loopBody[0]!.type).toBe("BranchNode");
    expect(loopBody[0]!.text).toBe("Gegenstand hier?");
    expect(loopBody[0]!.trueChild?.text).toBe("Gegenstand aufheben");
    expect(loopBody[0]!.falseChild).toBeNull();

    const frontCheck = loopBody[1]!;
    expect(frontCheck.type).toBe("BranchNode");
    expect(frontCheck.text).toBe("vor mir frei?");
    expect(frontCheck.trueChild?.text).toBe("Schritt vor");
    expect(frontCheck.falseChild?.type).toBe("BranchNode");
    expect(frontCheck.falseChild?.text).toBe("rechts frei?");
    expect(frontCheck.falseChild?.trueChild?.text).toBe("Rechts drehen");
    expect(frontCheck.falseChild?.falseChild?.text).toBe("Links drehen");
  });

  it("maps all remaining Turtle and GridWorld commands including turtle_fill sequences", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "p1", kind: "turtle_pen", down: false },
            { id: "b1", kind: "turtle_backward", steps: { kind: "number", value: 25 } },
            {
              id: "f1",
              kind: "turtle_fill",
              color: "#009E73",
              body: [{ id: "f-fwd", kind: "turtle_forward", steps: { kind: "number", value: 40 } }],
            },
            { id: "g1", kind: "grid_put_down" },
            { id: "g2", kind: "grid_mark" },
            { id: "g3", kind: "grid_unmark" },
            { id: "bc", kind: "broadcast", eventName: "fertig" },
          ],
        },
      ],
    };

    const result = blocksToStruktogramm(doc);
    expect(parseStruktogrammDocument(JSON.stringify(result)).ok).toBe(true);
    const seq = collectLinearSequence(result.model);
    expect(seq.map((n) => n.text)).toEqual([
      "Stift heben (zeichnet nicht)",
      "Gehe 25 zurück",
      "Füllung starten (Grün)",
      "Gehe 40 vor",
      "Füllung beenden",
      "Gegenstand ablegen",
      "Feld markieren",
      "Markierung entfernen",
      "Sende Signal fertig",
    ]);
  });

  it("renders disabled (paused) blocks as clearly labeled TaskNodes without expanding their skipped body", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "p1",
              kind: "turtle_forward",
              steps: { kind: "number", value: 50 },
              disabled: true,
            },
            {
              id: "p2",
              kind: "repeat",
              times: { kind: "number", value: 4 },
              disabled: true,
              body: [{ id: "inner", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } }],
            },
            { id: "ok", kind: "say", text: { kind: "string", value: "aktiv" } },
          ],
        },
      ],
    };

    const result = blocksToStruktogramm(doc);
    expect(parseStruktogrammDocument(JSON.stringify(result)).ok).toBe(true);
    const seq = collectLinearSequence(result.model);
    expect(seq.map((n) => ({ type: n.type, text: n.text }))).toEqual([
      { type: "TaskNode", text: "(pausiert) Gehe 50 vor" },
      { type: "TaskNode", text: "(pausiert) Wiederhole 4 mal" },
      { type: "OutputNode", text: "aktiv" },
    ]);
  });

  it("wraps multi-fiber programs cleanly in FunctionNodes", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "b1", kind: "broadcast", eventName: "los" }],
        },
        {
          id: "recv",
          trigger: "on_broadcast",
          eventName: "los",
          blocks: [{ id: "b2", kind: "say", text: { kind: "string", value: "Hallo" } }],
        },
        {
          id: "key",
          trigger: "on_key_pressed",
          key: "Space",
          blocks: [{ id: "b3", kind: "turtle_forward", steps: { kind: "number", value: 10 } }],
        },
      ],
    };

    const result = blocksToStruktogramm(doc);
    expect(parseStruktogrammDocument(JSON.stringify(result)).ok).toBe(true);
    const seq = collectLinearSequence(result.model);
    expect(seq.map((n) => ({ type: n.type, text: n.text }))).toEqual([
      { type: "FunctionNode", text: "Start" },
      { type: "FunctionNode", text: "Signal: los" },
      { type: "FunctionNode", text: "Taste: Space" },
    ]);
    expect(seq[1]!.child?.type).toBe("OutputNode");
    expect(seq[1]!.child?.text).toBe("Hallo");
  });

  it("handles future call_procedure blocks, future procedures definitions, and unknown block kinds gracefully", () => {
    const futureCallWithArgs = {
      id: "call-1",
      kind: "call_procedure",
      name: "quadrat",
      args: [{ kind: "number", value: 80 }],
    } as unknown as BlockNode;
    const futureCallNoArgs = {
      id: "call-2",
      kind: "call_procedure",
      procedureName: "haus",
    } as unknown as BlockNode;
    const futureUnknown = {
      id: "unk-1",
      kind: "pixel_set",
      x: 1,
      y: 2,
    } as unknown as BlockNode;
    const pausedFutureCall = {
      id: "call-3",
      kind: "call_procedure",
      name: "stern",
      disabled: true,
    } as unknown as BlockNode;

    const doc = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle" as const,
      fibers: [
        {
          id: "main",
          trigger: "on_start" as const,
          blocks: [futureCallWithArgs, futureCallNoArgs, futureUnknown, pausedFutureCall],
        },
      ],
      procedures: [
        {
          id: "proc-1",
          name: "quadrat",
          params: ["seite"],
          body: [
            {
              id: "rep",
              kind: "repeat" as const,
              times: { kind: "number" as const, value: 4 },
              body: [
                {
                  id: "fwd",
                  kind: "turtle_forward" as const,
                  steps: { kind: "var" as const, name: "seite" },
                },
              ],
            },
          ],
        },
      ],
    } as unknown as BlockProgramDocument;

    const result = blocksToStruktogramm(doc);
    expect(parseStruktogrammDocument(JSON.stringify(result)).ok).toBe(true);
    const top = collectLinearSequence(result.model);
    expect(top.map((n) => ({ type: n.type, text: n.text }))).toEqual([
      { type: "FunctionNode", text: "Start" },
      { type: "FunctionNode", text: "quadrat" },
    ]);

    const mainSeq = collectLinearSequence(top[0]!.child ?? null);
    expect(mainSeq.map((n) => n.text)).toEqual([
      "Unterprogramm quadrat(80)",
      "Unterprogramm haus()",
      "Baustein (pixel_set)",
      "(pausiert) Unterprogramm stern()",
    ]);
    expect(top[1]!.child?.type).toBe("CountLoopNode");
    expect(top[1]!.child?.text).toBe("Wiederhole 4 mal");
  });

  it("handles empty programs, preserves showcaseOptOut, sanitizes newlines, and caps oversized sequences safely", () => {
    const emptyDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      meta: { showcaseOptOut: true },
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };
    const emptyResult = blocksToStruktogramm(emptyDoc);
    expect(emptyResult.showcaseOptOut).toBe(true);
    expect(emptyResult.model?.type).toBe("TaskNode");
    expect(emptyResult.model?.text).toContain("Noch keine Bausteine");
    expect(parseStruktogrammDocument(JSON.stringify(emptyResult)).ok).toBe(true);

    // Control characters / newlines in text labels must be normalized to single line
    const newlineDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "s1", kind: "say", text: { kind: "string", value: "Zeile 1\nZeile 2\u2028Ende" } },
          ],
        },
      ],
    };
    const newlineResult = blocksToStruktogramm(newlineDoc);
    expect(newlineResult.model?.text).toBe("Zeile 1 Zeile 2 Ende");
    expect(parseStruktogrammDocument(JSON.stringify(newlineResult)).ok).toBe(true);

    // > 300 sequential blocks must stay within StruktoLab's MAX_STRUKTOGRAMM_PATH_LENGTH (300)
    const hugeBlocks: BlockNode[] = Array.from({ length: 350 }, (_, i) => ({
      id: `m-${i}`,
      kind: "grid_move",
    }));
    const hugeDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      fibers: [{ id: "main", trigger: "on_start", blocks: hugeBlocks }],
    };
    const hugeResult = blocksToStruktogramm(hugeDoc);
    const parsedHuge = parseStruktogrammDocument(JSON.stringify(hugeResult));
    expect(parsedHuge.ok).toBe(true);
    const hugeSeq = collectLinearSequence(hugeResult.model);
    expect(hugeSeq.length).toBeLessThanOrEqual(285);
    expect(hugeSeq.at(-1)?.text).toContain("gekürzt");
  });

  it("defensively handles unvalidated malformed procedures payloads carried through parseBlockProgram", () => {
    // Exact reproducer: `withUnknownFields` in parseBlockProgram preserves unknown `procedures`
    const parsedWithNullBody = parseBlockProgram(
      JSON.stringify({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
        procedures: [{ name: "test", body: [null] }],
      }),
    );

    const safeFromNull = blocksToStruktogramm(parsedWithNullBody);
    expect(parseStruktogrammDocument(JSON.stringify(safeFromNull)).ok).toBe(true);
    const topFromNull = collectLinearSequence(safeFromNull.model);
    expect(topFromNull.map((n) => ({ type: n.type, text: n.text }))).toEqual([
      { type: "FunctionNode", text: "Start" },
      { type: "FunctionNode", text: "test" },
    ]);
    expect(topFromNull[1]!.child).toBeNull();

    // Complex malformed procedure entries: non-objects, missing/wrong expr fields, non-array bodies, bogus sensors
    const parsedMalformed = parseBlockProgram(
      JSON.stringify({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
        procedures: [
          null,
          42,
          { name: "non_array_body", body: "not-an-array" },
          {
            name: "broken_blocks",
            params: [null, "", "x", { name: "y" }],
            body: [
              null,
              "string-block",
              {},
              { kind: "repeat", times: null, body: [null, { kind: "grid_move" }] },
              {
                kind: "if_else",
                cond: { kind: "binary", op: "+", left: null, right: { kind: "number", value: 1 } },
                thenBody: "oops",
                elseBody: [null],
              },
              { kind: "set_var", name: "a" },
              { kind: "turtle_color", color: 123 },
              { kind: "turtle_fill", color: null, body: [null] },
              { kind: "say", text: { kind: "sensor", sensor: "nonexistent_sensor" } },
              {
                kind: "call_procedure",
                name: "sub",
                args: [null, { kind: "binary", op: "+", left: null, right: null }],
              },
            ],
          },
        ],
      }),
    );

    const safeComplex = blocksToStruktogramm(parsedMalformed);
    expect(parseStruktogrammDocument(JSON.stringify(safeComplex)).ok).toBe(true);
    const topComplex = collectLinearSequence(safeComplex.model);
    const brokenFn = topComplex.find((n) => n.text === "broken_blocks")!;
    expect(brokenFn).toBeDefined();
    const brokenBody = collectLinearSequence(brokenFn.child ?? null);
    expect(brokenBody.length).toBeGreaterThanOrEqual(7);
    expect(brokenBody[0]!.type).toBe("CountLoopNode");
    expect(brokenBody[0]!.text).toBe("Wiederhole ? mal");
    expect(brokenBody[0]!.child?.text).toBe("Schritt vor");
    expect(brokenBody.some((n) => n.text === "Unterprogramm sub(?, ?)")).toBe(true);
  });

  it("enforces strict operator/sensor allowlists (blocking prototype keys like toString) and preserves empty say strings", () => {
    const validEmptySay: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "empty-say", kind: "say", text: { kind: "string", value: "" } }],
        },
      ],
    };
    const emptySayResult = blocksToStruktogramm(validEmptySay);
    expect(parseStruktogrammDocument(JSON.stringify(emptySayResult)).ok).toBe(true);
    expect(emptySayResult.model?.type).toBe("OutputNode");
    expect(emptySayResult.model?.text).toBe("");

    // Prototype key `op: "toString"` and unknown sensor inside a binary expression in unvalidated procedures
    const adversarialDoc = parseBlockProgram(
      JSON.stringify({
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
        procedures: [
          {
            name: "allowlist_check",
            body: [
              {
                kind: "if_else",
                cond: {
                  kind: "binary",
                  op: "toString",
                  left: { kind: "number", value: 1 },
                  right: { kind: "number", value: 2 },
                },
                thenBody: [],
                elseBody: [],
              },
              {
                kind: "if_else",
                cond: {
                  kind: "binary",
                  op: "==",
                  left: { kind: "sensor", sensor: "nonexistent_sensor" },
                  right: { kind: "number", value: 1 },
                },
                thenBody: [],
                elseBody: [],
              },
            ],
          },
        ],
      }),
    );

    const safe = blocksToStruktogramm(adversarialDoc);
    expect(parseStruktogrammDocument(JSON.stringify(safe)).ok).toBe(true);
    const procFn = collectLinearSequence(safe.model).find((n) => n.text === "allowlist_check")!;
    const branches = collectLinearSequence(procFn.child ?? null);
    expect(branches.map((n) => ({ type: n.type, text: n.text }))).toEqual([
      { type: "BranchNode", text: "?" },
      { type: "BranchNode", text: "?" },
    ]);
    expect(JSON.stringify(safe)).not.toContain("function toString");
    expect(JSON.stringify(safe)).not.toContain("undefined");
  });
});
