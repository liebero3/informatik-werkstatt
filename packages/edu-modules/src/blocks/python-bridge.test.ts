import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateParsonsSubmission } from "@oide/ui";
import {
  BLOCKS_SCHEMA_VERSION,
  serializeBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { XRayPanel } from "./BlocksInspectorPanels.js";
import { BlocksWorkspaceView, resolveBlocksBridgePolicy } from "./BlocksWorkspaceView.js";
import { BlockTreeView } from "./BlockTreeView.js";
import { getBlocksPreset } from "./examples.js";
import { runPython } from "../python/vm.js";
import {
  describeBlockForSyntaxMode,
  formatBlockHeader,
  formatElseLabel,
  formatExprForSyntaxMode,
  formatFiberHeader,
} from "./syntax-labels.js";
import {
  AUTO_PARSONS_MAX_INDENT,
  AUTO_PARSONS_MAX_LINES,
  blocksToParsons,
} from "./to-parsons.js";
import { buildBlocksToPythonHandoff } from "./to-python-handoff.js";
import { runBlocksProgram } from "./vm.js";
import {
  computeChangedLineNumbers,
  emitBlocksToJava,
  emitBlocksToPython,
  LEVEL_FILE_NAME,
} from "./xray.js";

/** Minimal DOM fake matching `block-tree-view.test.ts` (zero external DOM library). */
class FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => {} };
  readonly listeners = new Map<string, (event: unknown) => void>();
  parentNode: FakeNode | null = null;
  constructor(
    readonly localName: string,
    readonly data = "",
  ) {}
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  insertBefore(node: FakeNode, before: FakeNode | null): FakeNode {
    node.parentNode?.removeChild(node);
    const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: FakeNode): void {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type.toLowerCase(), listener.bind(this));
  }
  removeEventListener(): void {}
  scrollIntoView(): void {}
  matches(): boolean {
    return false;
  }
  closest(): FakeNode | null {
    return null;
  }
  contains(): boolean {
    return false;
  }
  querySelector(selector: string): FakeNode | null {
    const lineMatch = /^\[data-line="(\d+)"\]$/.exec(selector);
    if (lineMatch !== null) {
      return this.descendants.find((n) => n.attributes.get("data-line") === lineMatch[1]) ?? null;
    }
    const blockRowMatch = /^\[data-block-id="([^"]+)"\] > \.oide-blk-row$/.exec(selector);
    if (blockRowMatch !== null) {
      const blk = this.descendants.find(
        (n) => n.attributes.get("data-block-id") === blockRowMatch[1],
      );
      return (
        blk?.childNodes.find((child) =>
          (child.attributes.get("class") ?? "").split(/\s+/).includes("oide-blk-row"),
        ) ?? null
      );
    }
    return this.descendants.find((node) => node.attributes.get("data-active") === "true") ?? null;
  }
  get textContent(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((child) => child.textContent).join("");
  }
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
}

describe("#160 X-Ray blockSpans & lightweight line flash", () => {
  it("records full inclusive line ranges for enclosing loops, branches, fill, and disabled blocks", () => {
    const hexagon = getBlocksPreset("hexagon").document;
    const py = emitBlocksToPython(hexagon);
    const pyLines = py.code.trimEnd().split("\n");

    expect(Object.getPrototypeOf(py.blockSpans)).toBeNull();
    const repeatSpan = py.blockSpans["hex-repeat"]!;
    const fwdSpan = py.blockSpans["hex-fwd"]!;
    const leftSpan = py.blockSpans["hex-left"]!;
    expect(repeatSpan).toBeDefined();
    expect(pyLines[repeatSpan.startLine - 1]).toContain("for _ in range(6):");
    expect(repeatSpan.endLine).toBe(leftSpan.endLine);
    expect(fwdSpan.startLine).toBe(fwdSpan.endLine);
    expect(fwdSpan.startLine).toBeGreaterThan(repeatSpan.startLine);
    expect(fwdSpan.endLine).toBeLessThanOrEqual(repeatSpan.endLine);

    const maze = getBlocksPreset("maze").document;
    const mazePy = emitBlocksToPython(maze);
    const loopSpan = mazePy.blockSpans["maze-loop"]!;
    const checkFrontSpan = mazePy.blockSpans["maze-check-front"]!;
    const leftTurnSpan = mazePy.blockSpans["maze-left"]!;
    expect(loopSpan.startLine).toBeLessThan(checkFrontSpan.startLine);
    expect(loopSpan.endLine).toBe(leftTurnSpan.endLine);
    expect(checkFrontSpan.endLine).toBe(leftTurnSpan.endLine);

    // Java spans include the closing brace of enclosing blocks
    const java = emitBlocksToJava(hexagon);
    const javaLines = java.code.trimEnd().split("\n");
    const javaRepeatSpan = java.blockSpans["hex-repeat"]!;
    expect(javaLines[javaRepeatSpan.startLine - 1]).toContain("for (int i = 0;");
    expect(javaLines[javaRepeatSpan.endLine - 1]?.trim()).toBe("}");

    // Disabled enclosing block covers header and disabled children
    const pausedDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "p-loop",
              kind: "repeat",
              disabled: true,
              times: { kind: "number", value: 3 },
              body: [{ id: "p-fwd", kind: "turtle_forward", steps: { kind: "number", value: 40 } }],
            },
          ],
        },
      ],
    };
    const pausedPy = emitBlocksToPython(pausedDoc);
    expect(pausedPy.blockSpans["p-loop"]!.startLine).toBeLessThan(
      pausedPy.blockSpans["p-loop"]!.endLine,
    );
    expect(pausedPy.blockSpans["p-fwd"]!.startLine).toBe(pausedPy.blockSpans["p-loop"]!.endLine);
  });

  it("detects edited, inserted, wrapped, and reordered lines without a diff library", () => {
    const base = [
      "from werkstatt import Turtle",
      "t = Turtle(width=600, height=460)",
      "for _ in range(6):",
      "    t.forward(80)",
      "    t.left(60)",
    ].join("\n");

    // Identical
    expect(computeChangedLineNumbers(base, base)).toEqual([]);

    // Single edited line (6 -> 4)
    const edited = base.replace("range(6)", "range(4)");
    expect(computeChangedLineNumbers(base, edited)).toEqual([3]);

    // Inserted line at the end
    const inserted = `${base}\nprint("fertig")`;
    expect(computeChangedLineNumbers(base, inserted)).toEqual([6]);

    // Deleted line -> no false flash
    const deleted = base.split("\n").slice(0, 4).join("\n");
    expect(computeChangedLineNumbers(base, deleted)).toEqual([]);

    // Swapped / reordered lines
    const swapped = [
      "from werkstatt import Turtle",
      "t = Turtle(width=600, height=460)",
      "for _ in range(6):",
      "    t.left(60)",
      "    t.forward(80)",
    ].join("\n");
    expect(computeChangedLineNumbers(base, swapped)).toEqual([4, 5]);
  });
});

describe("#160 Hybrid block syntax labels (Deutsch | Python)", () => {
  const allBlocks: readonly BlockNode[] = [
    { id: "b1", kind: "repeat", times: { kind: "number", value: 4 }, body: [] },
    {
      id: "b2",
      kind: "if_else",
      cond: { kind: "sensor", sensor: "grid_front_clear" },
      thenBody: [],
      elseBody: [],
    },
    {
      id: "b3",
      kind: "while_do",
      cond: { kind: "unary", op: "not", arg: { kind: "sensor", sensor: "grid_on_goal" } },
      body: [],
    },
    { id: "b4", kind: "set_var", name: "länge", value: { kind: "number", value: 5 } },
    { id: "b5", kind: "change_var", name: "länge", delta: { kind: "number", value: 10 } },
    { id: "b6", kind: "say", text: { kind: "string", value: "Hallo" } },
    { id: "b7", kind: "broadcast", eventName: "start" },
    { id: "b8", kind: "turtle_forward", steps: { kind: "number", value: 100 } },
    { id: "b9", kind: "turtle_backward", steps: { kind: "number", value: 20 } },
    { id: "b10", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } },
    { id: "b11", kind: "turtle_turn_left", deg: { kind: "number", value: 60 } },
    { id: "b12", kind: "turtle_pen", down: true },
    { id: "b13", kind: "turtle_pen", down: false },
    { id: "b14", kind: "turtle_color", color: "#0072B2" },
    { id: "b15", kind: "turtle_width", width: { kind: "number", value: 3 } },
    { id: "b16", kind: "turtle_fill", color: "#56B4E9", body: [] },
    { id: "b17", kind: "grid_move" },
    { id: "b18", kind: "grid_turn_left" },
    { id: "b19", kind: "grid_turn_right" },
    { id: "b20", kind: "grid_pick_up" },
    { id: "b21", kind: "grid_put_down" },
    { id: "b22", kind: "grid_mark" },
    { id: "b23", kind: "grid_unmark" },
  ];

  it("formats every block kind cleanly in German and Python while keeping editable slots", () => {
    expect(formatBlockHeader(allBlocks[0]!, "de")).toBe("Wiederhole 4 mal");
    expect(formatBlockHeader(allBlocks[0]!, "python")).toBe("for _ in range(4):");
    expect(formatBlockHeader(allBlocks[1]!, "python")).toBe("if bot.is_front_clear():");
    expect(formatBlockHeader(allBlocks[2]!, "python")).toBe("while not bot.is_on_goal():");
    expect(formatBlockHeader(allBlocks[3]!, "python")).toBe("laenge = 5");
    expect(formatBlockHeader(allBlocks[4]!, "python")).toBe("laenge += 10");
    expect(formatBlockHeader(allBlocks[5]!, "python")).toBe('print("Hallo")');
    expect(formatBlockHeader(allBlocks[6]!, "python")).toBe("on_event_start()");
    expect(formatBlockHeader(allBlocks[7]!, "python")).toBe("t.forward(100)");
    expect(formatBlockHeader(allBlocks[11]!, "python")).toBe("t.pen_down()");
    expect(formatBlockHeader(allBlocks[12]!, "python")).toBe("t.pen_up()");
    expect(formatBlockHeader(allBlocks[15]!, "python")).toBe('with t.fill("#56B4E9"):');
    expect(formatBlockHeader(allBlocks[16]!, "python")).toBe("bot.move()");
    expect(formatElseLabel("de")).toBe("Sonst");
    expect(formatElseLabel("python")).toBe("else:");
    expect(
      formatFiberHeader({ id: "main", trigger: "on_start", blocks: [] }, "python"),
    ).toBe("# Start");
    expect(
      formatFiberHeader(
        { id: "ev", trigger: "on_broadcast", eventName: "los", blocks: [] },
        "python",
      ),
    ).toBe("def on_event_los():");
    expect(
      formatExprForSyntaxMode(
        {
          kind: "binary",
          op: "and",
          left: { kind: "boolean", value: true },
          right: { kind: "sensor", sensor: "grid_is_marked" },
        },
        "python",
      ),
    ).toBe("True and bot.is_marked()");

    // Every block preserves the exact same editable slot/choice count in Python mode
    for (const block of allBlocks) {
      const de = describeBlockForSyntaxMode(block, "de");
      const py = describeBlockForSyntaxMode(block, "python");
      expect(py.category).toBe(de.category);
      const countEditable = (parts: typeof de.parts) =>
        parts.filter((part) => part.type === "slot" || part.type === "choice").length;
      expect(countEditable(py.parts)).toBe(countEditable(de.parts));
    }
  });
});

describe("#160 Kl.-6 protection profile policy", () => {
  it("hides code bridge in explorer by default, allows opt-in, and restricts Java X-Ray to sek2", () => {
    expect(resolveBlocksBridgePolicy("explorer", false)).toEqual({
      showXrayTab: false,
      showSyntaxToggle: false,
      allowJavaXray: false,
      showExplorerToggle: true,
    });
    expect(resolveBlocksBridgePolicy("explorer", true)).toEqual({
      showXrayTab: true,
      showSyntaxToggle: true,
      allowJavaXray: false,
      showExplorerToggle: true,
    });
    expect(resolveBlocksBridgePolicy("workshop", false)).toEqual({
      showXrayTab: true,
      showSyntaxToggle: true,
      allowJavaXray: false,
      showExplorerToggle: false,
    });
    expect(resolveBlocksBridgePolicy("sek2", false)).toEqual({
      showXrayTab: true,
      showSyntaxToggle: true,
      allowJavaXray: true,
      showExplorerToggle: false,
    });
  });
});

describe("#161 Auto-Parsons from blocks (`blocksToParsons`)", () => {
  it.each(["hexagon", "spiral", "maze"] as const)(
    "generates a deterministic, solvable 2D Python Parsons puzzle with 1-2 distractors for preset '%s'",
    (presetId) => {
      const doc = getBlocksPreset(presetId).document;
      const first = blocksToParsons(doc);
      const second = blocksToParsons(doc);

      expect(first).toEqual(second); // 100% deterministic, zero Math.random()
      expect(first.ok).toBe(true);
      if (!first.ok) {
        return;
      }

      const solution = first.blocks.filter((b) => b.isDistractor !== true);
      const distractors = first.blocks.filter((b) => b.isDistractor === true);
      expect(solution.length).toBeGreaterThanOrEqual(4);
      expect(solution.length).toBeLessThanOrEqual(AUTO_PARSONS_MAX_LINES);
      expect(distractors.length).toBeGreaterThanOrEqual(1);
      expect(distractors.length).toBeLessThanOrEqual(2);
      expect(first.initialOrder).toHaveLength(first.blocks.length);

      // Puzzle does not start already solved AND solution blocks themselves are scrambled (#161 R1-5)
      const solutionIds = solution.map((b) => b.id);
      const solutionOrderInInitial = first.initialOrder.filter((id) => solutionIds.includes(id));
      expect(solutionOrderInInitial).not.toEqual(solutionIds);
      const initialEval = evaluateParsonsSubmission(
        first.blocks,
        first.initialOrder.map((blockId) => ({ blockId, indent: 0 })),
        first.maxIndent,
      );
      expect(initialEval.solved).toBe(false);

      // Canonical solution solves cleanly in ParsonsWidget evaluator
      const solvedEval = evaluateParsonsSubmission(
        first.blocks,
        solution.map((b) => ({ blockId: b.id, indent: b.expectedIndent })),
        first.maxIndent,
      );
      expect(solvedEval.solved).toBe(true);
    },
  );

  it("keeps deep nesting (>= 7) solvable via dynamic maxIndent and rejects > 16 honestly (R1-2 & R1-5)", () => {
    const buildNestedRepeats = (depth: number): BlockProgramDocument => {
      let inner: BlockNode = {
        id: "leaf-fwd",
        kind: "turtle_forward",
        steps: { kind: "number", value: 10 },
      };
      for (let level = depth; level >= 1; level -= 1) {
        inner = {
          id: `rep-${level}`,
          kind: "repeat",
          times: { kind: "number", value: level + 1 },
          body: [inner],
        };
      }
      return {
        schema: BLOCKS_SCHEMA_VERSION,
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [inner] }],
      };
    };

    // Depth 7 -> indent 7, must be solvable with returned maxIndent
    const deep7 = blocksToParsons(buildNestedRepeats(7));
    expect(deep7.ok).toBe(true);
    if (deep7.ok) {
      const solution = deep7.blocks.filter((b) => b.isDistractor !== true);
      const maxExpected = Math.max(...solution.map((b) => b.expectedIndent));
      expect(maxExpected).toBe(7);
      expect(deep7.maxIndent).toBeGreaterThanOrEqual(maxExpected);
      const solutionIds = solution.map((b) => b.id);
      expect(deep7.initialOrder.filter((id) => solutionIds.includes(id))).not.toEqual(solutionIds);
      const solved = evaluateParsonsSubmission(
        deep7.blocks,
        solution.map((b) => ({ blockId: b.id, indent: b.expectedIndent })),
        deep7.maxIndent,
      );
      expect(solved.solved).toBe(true);
    }

    // Depth 17 AND depth 18 (> AUTO_PARSONS_MAX_INDENT=16) -> honest rejection before truncation (R1-2 & R4-1)
    for (const badDepth of [AUTO_PARSONS_MAX_INDENT + 1, AUTO_PARSONS_MAX_INDENT + 2]) {
      const tooDeep = blocksToParsons(buildNestedRepeats(badDepth));
      expect(tooDeep.ok).toBe(false);
      if (!tooDeep.ok) {
        expect(tooDeep.reasonDe).toContain("verschachtelt");
      }
    }

    // 2 prefix statements + 16 nested repeats (19 lines total): truncating to 18 leaves only
    // dangling headers after line 2 -> must reject honestly instead of emitting dangling `for ...:` (R4-1)
    const prefixPlusNested: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "p1", kind: "set_var", name: "a", value: { kind: "number", value: 1 } },
            { id: "p2", kind: "set_var", name: "b", value: { kind: "number", value: 2 } },
            ...buildNestedRepeats(AUTO_PARSONS_MAX_INDENT).fibers[0]!.blocks,
          ],
        },
      ],
    };
    const truncatedTooShort = blocksToParsons(prefixPlusNested);
    expect(truncatedTooShort.ok).toBe(false);
    if (!truncatedTooShort.ok) {
      expect(truncatedTooShort.reasonDe).toContain("kürzen");
    }

    // Minimal 3-line program: solution lines themselves must also be scrambled
    const minimalDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "m1", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
            { id: "m2", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } },
            { id: "m3", kind: "say", text: { kind: "string", value: "ok" } },
          ],
        },
      ],
    };
    const minRes = blocksToParsons(minimalDoc);
    expect(minRes.ok).toBe(true);
    if (minRes.ok) {
      const solutionIds = minRes.blocks.filter((b) => b.isDistractor !== true).map((b) => b.id);
      expect(minRes.initialOrder.filter((id) => solutionIds.includes(id))).not.toEqual(solutionIds);
    }
  });

  it("truncates long programs cleanly to <= 18 lines without dangling block headers", () => {
    const manyBlocks: BlockNode[] = Array.from({ length: 24 }, (_, idx) => ({
      id: `m-${idx}`,
      kind: "turtle_forward",
      steps: { kind: "number", value: 10 + idx },
    }));
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: manyBlocks }],
    };

    const result = blocksToParsons(doc);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const solution = result.blocks.filter((b) => b.isDistractor !== true);
    expect(solution.length).toBeLessThanOrEqual(AUTO_PARSONS_MAX_LINES);
    expect(result.truncated).toBe(true);
    expect(result.totalCodeLines).toBe(24);
    expect(result.noteDe).toContain("18");
    expect(solution.at(-1)!.code.endsWith(":")).toBe(false);
  });

  it("returns honest German explanations for too-short or multi-fiber/event programs", () => {
    const tooShort: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "a", kind: "turtle_forward", steps: { kind: "number", value: 50 } }],
        },
      ],
    };
    const shortRes = blocksToParsons(tooShort);
    expect(shortRes.ok).toBe(false);
    if (!shortRes.ok) {
      expect(shortRes.reasonDe).toContain("zu kurz");
    }

    const withKeyEvent: BlockProgramDocument = {
      ...getBlocksPreset("hexagon").document,
      fibers: [
        ...getBlocksPreset("hexagon").document.fibers,
        {
          id: "k1",
          trigger: "on_key_pressed",
          key: "Space",
          blocks: [{ id: "kf", kind: "turtle_forward", steps: { kind: "number", value: 20 } }],
        },
      ],
    };
    const keyRes = blocksToParsons(withKeyEvent);
    expect(keyRes.ok).toBe(false);
    if (!keyRes.ok) {
      expect(keyRes.reasonDe).toContain("Tasten- oder Signal-Stränge");
    }

    const parallelStarts: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "s1",
          trigger: "on_start",
          blocks: [{ id: "a", kind: "turtle_forward", steps: { kind: "number", value: 20 } }],
        },
        {
          id: "s2",
          trigger: "on_start",
          blocks: [{ id: "b", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } }],
        },
      ],
    };
    const parRes = blocksToParsons(parallelStarts);
    expect(parRes.ok).toBe(false);
    if (!parRes.ok) {
      expect(parRes.reasonDe).toContain("parallele Start-Stränge");
    }
  });

  it("ignores empty or fully paused sibling on_start fibers so no synthetic top-level pass leaks into puzzles (R6-2)", () => {
    // (a1) Paused start fiber at index 0 + active 3-block start fiber at index 1
    const pausedFirstDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "paused-start",
          trigger: "on_start",
          blocks: [
            {
              id: "p0",
              kind: "turtle_forward",
              steps: { kind: "number", value: 10 },
              disabled: true,
            },
          ],
        },
        {
          id: "active-start",
          trigger: "on_start",
          blocks: [
            { id: "a1", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
            { id: "a2", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } },
            { id: "a3", kind: "say", text: { kind: "string", value: "ok" } },
          ],
        },
      ],
    };
    const pausedFirstRes = blocksToParsons(pausedFirstDoc);
    expect(pausedFirstRes.ok).toBe(true);
    if (pausedFirstRes.ok) {
      const solution = pausedFirstRes.blocks.filter((b) => b.isDistractor !== true);
      expect(solution.map((b) => b.code)).toEqual([
        "t.forward(40)",
        "t.right(90)",
        'print("ok")',
      ]);
      expect(solution.some((b) => b.code === "pass")).toBe(false);
      expect(pausedFirstRes.noteDe).toContain("Pausierte Bausteine");
    }

    // (a2) Active 3-block start fiber + empty sibling start fiber
    const emptySiblingDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        pausedFirstDoc.fibers[1]!,
        { id: "empty-start", trigger: "on_start", blocks: [] },
      ],
    };
    const emptySiblingRes = blocksToParsons(emptySiblingDoc);
    expect(emptySiblingRes.ok).toBe(true);
    if (emptySiblingRes.ok) {
      const solution = emptySiblingRes.blocks.filter((b) => b.isDistractor !== true);
      expect(solution.map((b) => b.code)).toEqual([
        "t.forward(40)",
        "t.right(90)",
        'print("ok")',
      ]);
    }

    // (b) 2 active blocks + 1 paused sibling start fiber must stay rejected (cannot sneak past 3-line min via `pass`)
    const twoActivePlusPaused: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "active-short",
          trigger: "on_start",
          blocks: [
            { id: "s1", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
            { id: "s2", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } },
          ],
        },
        pausedFirstDoc.fibers[0]!,
      ],
    };
    const shortWithPausedRes = blocksToParsons(twoActivePlusPaused);
    expect(shortWithPausedRes.ok).toBe(false);
    if (!shortWithPausedRes.ok) {
      expect(shortWithPausedRes.reasonDe).toContain("2 von mindestens 3");
    }

    // (c) All start fibers empty or paused -> honest 0-line rejection
    const allPausedDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [pausedFirstDoc.fibers[0]!],
    };
    const allPausedRes = blocksToParsons(allPausedDoc);
    expect(allPausedRes.ok).toBe(false);
    if (!allPausedRes.ok) {
      expect(allPausedRes.reasonDe).toContain("0 von mindestens 3");
    }
  });
});

describe("#161 One-way Python handoff (`buildBlocksToPythonHandoff`)", () => {
  it("builds executable main.py for Turtle and main.py + level.grid.json for GridWorld without mutating doc", () => {
    const hexagon = getBlocksPreset("hexagon").document;
    const beforeHex = JSON.stringify(hexagon);
    const hexBundle = buildBlocksToPythonHandoff(hexagon);

    expect(hexBundle.entryFilePath).toBe("main.py");
    expect(hexBundle.files.map((f) => f.path)).toEqual(["main.py"]);
    expect(hexBundle.dataFiles).toEqual({});
    expect(hexBundle.isExact).toBe(true);
    expect(hexBundle.warnings).toEqual([]);
    expect(JSON.stringify(hexagon)).toBe(beforeHex);

    const hexRun = runPython(hexBundle.mainPy);
    expect(hexRun.exitStatus).toBe("ok");
    expect(hexRun.stdout.trim()).toBe("Sechseck fertig!");

    // GridWorld includes level.grid.json and executes identically in runPython
    const maze = getBlocksPreset("maze").document;
    const mazeBundle = buildBlocksToPythonHandoff(maze);
    expect(mazeBundle.files.map((f) => f.path)).toEqual(["main.py", LEVEL_FILE_NAME]);
    expect(mazeBundle.dataFiles[LEVEL_FILE_NAME]).toBeDefined();
    expect(mazeBundle.isExact).toBe(true);

    const mazeBlocksRun = runBlocksProgram(maze);
    const mazePyRun = runPython(mazeBundle.mainPy, { files: mazeBundle.dataFiles });
    expect(mazePyRun.exitStatus).toBe("ok");
    expect(mazePyRun.stdout.trim()).toBe(mazeBlocksRun.stdout.join("\n"));
  });

  it("emits honest warnings for non-1:1 constructs (key events, parallel fibers, broadcast interleaving)", () => {
    const multiEventDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "start-1",
          trigger: "on_start",
          blocks: [{ id: "bc", kind: "broadcast", eventName: "go" }],
        },
        {
          id: "start-2",
          trigger: "on_start",
          blocks: [{ id: "f2", kind: "turtle_forward", steps: { kind: "number", value: 10 } }],
        },
        {
          id: "key-space",
          trigger: "on_key_pressed",
          key: "Space",
          blocks: [{ id: "kf", kind: "turtle_turn_right", deg: { kind: "number", value: 45 } }],
        },
        {
          id: "recv-1",
          trigger: "on_broadcast",
          eventName: "go",
          blocks: [{ id: "r1", kind: "turtle_forward", steps: { kind: "number", value: 20 } }],
        },
        {
          id: "recv-2",
          trigger: "on_broadcast",
          eventName: "go",
          blocks: [{ id: "r2", kind: "turtle_turn_left", deg: { kind: "number", value: 90 } }],
        },
      ],
    };

    const bundle = buildBlocksToPythonHandoff(multiEventDoc);
    expect(bundle.isExact).toBe(false);
    const kinds = bundle.warnings.map((w) => w.kind);
    expect(kinds).toContain("key_events");
    expect(kinds).toContain("parallel_start_fibers");
    expect(kinds).toContain("broadcast_interleaving");
    expect(bundle.warnings.some((w) => w.messageDe.includes("sinngemäß"))).toBe(true);
  });

  it("detects broadcast interleaving inside loops, before outer follow-ups, and with compound receivers (R1-6)", () => {
    // Case 1: broadcast inside a repeat loop with a 2-step receiver
    const loopBroadcast: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "rep",
              kind: "repeat",
              times: { kind: "number", value: 2 },
              body: [{ id: "bc", kind: "broadcast", eventName: "ping" }],
            },
          ],
        },
        {
          id: "recv",
          trigger: "on_broadcast",
          eventName: "ping",
          blocks: [
            { id: "r1", kind: "say", text: { kind: "string", value: "a" } },
            { id: "r2", kind: "say", text: { kind: "string", value: "b" } },
          ],
        },
      ],
    };
    const loopRes = buildBlocksToPythonHandoff(loopBroadcast);
    expect(loopRes.isExact).toBe(false);
    expect(loopRes.warnings.map((w) => w.kind)).toContain("broadcast_interleaving");

    // Case 2: broadcast inside if_else before an outer follow-up block, with single compound receiver
    const compoundReceiver: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "cond",
              kind: "if_else",
              cond: { kind: "boolean", value: true },
              thenBody: [{ id: "bc", kind: "broadcast", eventName: "ping" }],
              elseBody: [],
            },
            { id: "after", kind: "say", text: { kind: "string", value: "done" } },
          ],
        },
        {
          id: "recv",
          trigger: "on_broadcast",
          eventName: "ping",
          blocks: [
            {
              id: "r-loop",
              kind: "repeat",
              times: { kind: "number", value: 2 },
              body: [{ id: "r-say", kind: "say", text: { kind: "string", value: "a" } }],
            },
          ],
        },
      ],
    };
    const compoundRes = buildBlocksToPythonHandoff(compoundReceiver);
    expect(compoundRes.isExact).toBe(false);
    expect(compoundRes.warnings.map((w) => w.kind)).toContain("broadcast_interleaving");

    // Positive control: trailing broadcast with a single receiver remains exact
    const trailingBroadcast: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "bc", kind: "broadcast", eventName: "ping" }],
        },
        {
          id: "recv",
          trigger: "on_broadcast",
          eventName: "ping",
          blocks: [
            { id: "r1", kind: "say", text: { kind: "string", value: "a" } },
            { id: "r2", kind: "say", text: { kind: "string", value: "b" } },
          ],
        },
      ],
    };
    const trailingRes = buildBlocksToPythonHandoff(trailingBroadcast);
    expect(trailingRes.isExact).toBe(true);
    expect(trailingRes.warnings).toEqual([]);

    // Trailing broadcast inside `turtle_fill` still interleaves with the trailing `fill_end` frame (R6-3)
    const fillTrailingBroadcast: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "fill-1",
              kind: "turtle_fill",
              color: "#ef4444",
              body: [{ id: "bc-fill", kind: "broadcast", eventName: "ping" }],
            },
          ],
        },
        {
          id: "recv",
          trigger: "on_broadcast",
          eventName: "ping",
          blocks: [
            { id: "r1", kind: "say", text: { kind: "string", value: "a" } },
            { id: "r2", kind: "say", text: { kind: "string", value: "b" } },
          ],
        },
      ],
    };
    const fillRes = buildBlocksToPythonHandoff(fillTrailingBroadcast);
    expect(fillRes.isExact).toBe(false);
    expect(fillRes.warnings.map((w) => w.kind)).toContain("broadcast_interleaving");
  });
});

describe("#160 + #161 UI integration (BlockTreeView, XRayPanel, BlocksWorkspaceView)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", {
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      cb();
      return 1;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders BlockTreeView with Python hybrid headers when syntaxMode='python'", async () => {
    const doc = getBlocksPreset("hexagon").document;
    const root = new FakeNode("root");
    await act(() => {
      render(
        h(BlockTreeView, {
          doc,
          syntaxMode: "python",
          hoveredBlockId: "hex-fwd",
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    const tree = root.descendants.find((n) => n.attributes.get("class") === "oide-blk-tree")!;
    expect(tree.attributes.get("data-syntax-mode")).toBe("python");
    expect(root.textContent).toContain("for _ in range(");
    expect(root.textContent).toContain("t.forward(");
    expect(root.textContent).toContain("print(");
    const hovered = root.descendants.find((n) => n.attributes.get("data-block-id") === "hex-fwd")!;
    expect(hovered.attributes.get("data-hovered")).toBe("true");

    await act(() => {
      render(null, root as unknown as Element);
    });
  });

  it("highlights the entire blockSpan and flashed lines in XRayPanel and hides Java outside sek2", async () => {
    const doc = getBlocksPreset("hexagon").document;
    const emission = emitBlocksToPython(doc);
    const repeatSpan = emission.blockSpans["hex-repeat"]!;
    const onSelectBlock = vi.fn();
    const onHoverBlock = vi.fn();

    const root = new FakeNode("root");
    await act(() => {
      render(
        h(XRayPanel, {
          emission,
          highlightedBlockId: "hex-repeat",
          flashedLines: new Set([repeatSpan.startLine]),
          allowJava: false,
          onSelectLanguage: () => {},
          onSelectBlock,
          onHoverBlock,
          footer: null,
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    // Java toggle must be absent when allowJava=false
    expect(root.textContent).not.toContain("Java (Sek II)");

    const activeLines = root.descendants
      .filter((n) => n.attributes.get("class") === "oide-blk-xray-line" && n.attributes.get("data-active") === "true")
      .map((n) => Number(n.attributes.get("data-line")));
    expect(activeLines).toEqual([repeatSpan.startLine, repeatSpan.startLine + 1, repeatSpan.endLine]);

    const flashed = root.descendants
      .filter((n) => n.attributes.get("data-flashed") === "true")
      .map((n) => Number(n.attributes.get("data-line")));
    expect(flashed).toEqual([repeatSpan.startLine]);

    // Clicking a mapped line selects the corresponding block
    const fwdLine = root.descendants.find(
      (n) => n.attributes.get("data-block-id") === "hex-fwd",
    )!;
    fwdLine.listeners.get("click")?.({});
    expect(onSelectBlock).toHaveBeenCalledWith("hex-fwd");

    // With allowJava=true (sek2), the Java option appears
    const sek2Root = new FakeNode("root");
    await act(() => {
      render(
        h(XRayPanel, {
          emission,
          highlightedBlockId: null,
          allowJava: true,
          onSelectLanguage: () => {},
          onSelectBlock: () => {},
          footer: null,
        }) as ComponentChild,
        sek2Root as unknown as Element,
      );
    });
    expect(sek2Root.textContent).toContain("Java (Sek II)");

    await act(() => {
      render(null, root as unknown as Element);
      render(null, sek2Root as unknown as Element);
    });
  });

  it("enforces Kl.-6 protection in explorer profile, exam guard, and confirms Python handoff", async () => {
    const mazeDoc = getBlocksPreset("maze").document;
    const source = serializeBlockProgram(mazeDoc);
    let reportedTabs: readonly string[] = [];

    const root = new FakeNode("root");
    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source,
          profile: "explorer",
          canHandoffToPython: true,
          onHandoffToPython: () => {},
          onSecondarySlotChange: (payload) => {
            reportedTabs = payload?.tabs.map((t) => t.id) ?? [];
          },
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    // Explorer hides X-Ray tab & Deutsch|Python by default, offering the discreet opt-in toggle
    expect(reportedTabs).toEqual(["stage", "vars"]);
    expect(root.textContent).toContain("Python-Einblick");
    expect(root.textContent).not.toContain("In Python weiterbearbeiten");

    // Clicking the opt-in toggle reveals the Python X-Ray tab and syntax toggle
    const toggleBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent.includes("Python-Einblick"),
    )!;
    await act(() => {
      toggleBtn.listeners.get("click")?.({});
    });
    expect(reportedTabs).toEqual(["stage", "xray", "vars"]);
    expect(root.textContent).toContain("Als Code-Puzzle üben");
    expect(root.textContent).toContain("In Python weiterbearbeiten");

    // Workshop profile with exam guard (canPracticeParsons=false, canHandoffToPython=false)
    // hides BOTH Auto-Parsons and Python handoff (R2-1)
    const onHandoff = vi.fn();
    const examRoot = new FakeNode("root");
    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source,
          profile: "workshop",
          canPracticeParsons: false,
          canHandoffToPython: false,
          onHandoffToPython: onHandoff,
          onSecondarySlotChange: (payload) => {
            reportedTabs = payload?.tabs.map((t) => t.id) ?? [];
          },
        }) as ComponentChild,
        examRoot as unknown as Element,
      );
    });
    expect(reportedTabs).toEqual(["stage", "xray", "vars"]);
    expect(examRoot.textContent).not.toContain("Als Code-Puzzle üben");
    expect(examRoot.textContent).not.toContain("In Python weiterbearbeiten");

    // Switching canPracticeParsons from true -> false closes an already-open BlocksParsonsDialog (R2-1)
    const liveExamRoot = new FakeNode("root");
    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source,
          profile: "workshop",
          canPracticeParsons: true,
          canHandoffToPython: true,
          onHandoffToPython: onHandoff,
          onSecondarySlotChange: () => {},
        }) as ComponentChild,
        liveExamRoot as unknown as Element,
      );
    });
    const openParsonsBtn = liveExamRoot.descendants.find(
      (n) => n.localName === "button" && n.textContent === "Als Code-Puzzle üben",
    )!;
    await act(() => {
      openParsonsBtn.listeners.get("click")?.({});
    });
    expect(liveExamRoot.descendants.some((n) => n.localName === "dialog")).toBe(true);

    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source,
          profile: "workshop",
          canPracticeParsons: false,
          canHandoffToPython: false,
          onHandoffToPython: onHandoff,
          onSecondarySlotChange: () => {},
        }) as ComponentChild,
        liveExamRoot as unknown as Element,
      );
    });
    expect(liveExamRoot.descendants.some((n) => n.localName === "dialog")).toBe(false);
    expect(liveExamRoot.textContent).not.toContain("Als Code-Puzzle üben");

    // Opening and confirming the handoff dialog passes main.py + level.grid.json
    const handoffRoot = new FakeNode("root");
    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source,
          profile: "workshop",
          canHandoffToPython: true,
          onHandoffToPython: onHandoff,
          onSecondarySlotChange: () => {},
        }) as ComponentChild,
        handoffRoot as unknown as Element,
      );
    });
    const handoffBtn = handoffRoot.descendants.find(
      (n) => n.localName === "button" && n.textContent === "In Python weiterbearbeiten",
    )!;
    await act(() => {
      handoffBtn.listeners.get("click")?.({});
    });
    expect(handoffRoot.textContent).toContain(LEVEL_FILE_NAME);
    const confirmBtn = handoffRoot.descendants.find(
      (n) => n.localName === "button" && n.textContent === "In Python öffnen",
    )!;
    await act(() => {
      confirmBtn.listeners.get("click")?.({});
    });
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(onHandoff.mock.calls[0]![0].dataFiles[LEVEL_FILE_NAME]).toBeDefined();

    await act(() => {
      render(null, root as unknown as Element);
      render(null, examRoot as unknown as Element);
      render(null, liveExamRoot as unknown as Element);
      render(null, handoffRoot as unknown as Element);
    });
  });

  it("flashes edited X-Ray lines for ~1.5 s and clears the timer cleanly", async () => {
    vi.useFakeTimers();
    const doc1 = getBlocksPreset("hexagon").document;
    const doc2: BlockProgramDocument = {
      ...doc1,
      fibers: [
        {
          ...doc1.fibers[0]!,
          blocks: doc1.fibers[0]!.blocks.map((b) =>
            b.id === "hex-repeat" && b.kind === "repeat"
              ? { ...b, times: { kind: "number", value: 4 } }
              : b,
          ),
        },
      ],
    };

    let renderXray: (() => ComponentChild) | null = null;
    const root = new FakeNode("root");
    const xrayRoot = new FakeNode("xray");

    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source: serializeBlockProgram(doc1),
          profile: "workshop",
          onSecondarySlotChange: (payload) => {
            renderXray = payload?.tabs.find((t) => t.id === "xray")?.render ?? null;
          },
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    // Update source (6 -> 4) to trigger line flash
    await act(() => {
      render(
        h(BlocksWorkspaceView, {
          source: serializeBlockProgram(doc2),
          profile: "workshop",
          onSecondarySlotChange: (payload) => {
            renderXray = payload?.tabs.find((t) => t.id === "xray")?.render ?? null;
          },
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    expect(renderXray).not.toBeNull();
    await act(() => {
      render(renderXray!(), xrayRoot as unknown as Element);
    });
    const flashedDuring = xrayRoot.descendants.filter(
      (n) => n.attributes.get("data-flashed") === "true",
    );
    expect(flashedDuring.length).toBe(1);
    expect(flashedDuring[0]!.textContent).toContain("for _ in range(4):");

    // After 1.5 s the flash clears automatically
    await act(() => {
      vi.advanceTimersByTime(1600);
    });
    await act(() => {
      render(renderXray!(), xrayRoot as unknown as Element);
    });
    const flashedAfter = xrayRoot.descendants.filter(
      (n) => n.attributes.get("data-flashed") === "true",
    );
    expect(flashedAfter).toHaveLength(0);

    await act(() => {
      render(null, root as unknown as Element);
      render(null, xrayRoot as unknown as Element);
    });
  });

  it("unfolds folded scripts and scrolls activeBlockId into view without blocking manual folding (R1-7)", async () => {
    const twoScriptsDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "f-main",
          trigger: "on_start",
          blocks: [{ id: "b-main", kind: "turtle_forward", steps: { kind: "number", value: 30 } }],
        },
        {
          id: "f-other",
          trigger: "on_broadcast",
          eventName: "go",
          blocks: [{ id: "b-other", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } }],
        },
      ],
    };
    const scrollSpy = vi.spyOn(FakeNode.prototype, "scrollIntoView");
    const root = new FakeNode("root");

    const drawTree = (activeBlockId: string | null) =>
      act(() => {
        render(
          h(BlockTreeView, {
            doc: twoScriptsDoc,
            activeBlockId,
            onSelectBlock: () => {},
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    await drawTree(null);
    const foldButtons = () =>
      root.descendants.filter(
        (n) => n.localName === "button" && n.attributes.has("aria-expanded"),
      );

    // Manually fold the second script
    await act(() => {
      foldButtons()[1]!.listeners.get("click")?.({});
    });
    expect(foldButtons()[1]!.attributes.get("aria-expanded")).toBe("false");
    expect(root.descendants.some((n) => n.attributes.get("data-block-id") === "b-other")).toBe(
      false,
    );

    // Stepping into b-other unfolds its script and scrolls its row into view
    scrollSpy.mockClear();
    await drawTree("b-other");
    expect(foldButtons()[1]!.attributes.get("aria-expanded")).toBe("true");
    expect(root.descendants.some((n) => n.attributes.get("data-block-id") === "b-other")).toBe(
      true,
    );
    expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

    // Manually folding the script again while activeBlockId stays unchanged must remain folded
    scrollSpy.mockClear();
    await act(() => {
      foldButtons()[1]!.listeners.get("click")?.({});
    });
    expect(foldButtons()[1]!.attributes.get("aria-expanded")).toBe("false");
    expect(scrollSpy).not.toHaveBeenCalled();

    scrollSpy.mockRestore();
    await act(() => {
      render(null, root as unknown as Element);
    });
  });

  it("blocks Ctrl+Z undo while Auto-Parsons or Python-handoff dialog is open and freezes Parsons snapshot (R1-8)", async () => {
    const keydownListeners = new Set<(event: unknown) => void>();
    const fakeBody = new FakeNode("body");
    vi.stubGlobal("document", {
      body: fakeBody,
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "keydown") {
          keydownListeners.add(fn);
        }
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "keydown") {
          keydownListeners.delete(fn);
        }
      },
    });

    const source = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const changes: string[] = [];
    const root = new FakeNode("root");
    const renderView = (currentSource: string) =>
      act(() => {
        render(
          h(BlocksWorkspaceView, {
            source: currentSource,
            profile: "workshop",
            canHandoffToPython: true,
            onHandoffToPython: () => {},
            onChange: (next) => {
              changes.push(next);
            },
            onSecondarySlotChange: () => {},
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    await renderView(source);

    // Create a real undo history entry by clicking a palette block
    const paletteBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        (n.attributes.get("class") ?? "").includes("oide-blocks-palette-btn"),
    )!;
    await act(() => {
      paletteBtn.listeners.get("click")?.({});
    });
    expect(changes).toHaveLength(1);
    const editedSource = changes[0]!;
    await renderView(editedSource);

    // Open Auto-Parsons dialog
    const parsonsBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent === "Als Code-Puzzle üben",
    )!;
    await act(() => {
      parsonsBtn.listeners.get("click")?.({});
    });
    expect(root.descendants.some((n) => n.localName === "dialog")).toBe(true);

    // Dispatch Ctrl+Z while dialog is open -> must be ignored (no undo!)
    const undoEvent = {
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      target: fakeBody,
      preventDefault: vi.fn(),
    };
    await act(() => {
      for (const listener of keydownListeners) {
        listener(undoEvent);
      }
    });
    expect(undoEvent.preventDefault).not.toHaveBeenCalled();
    expect(changes).toHaveLength(1);

    // Close Auto-Parsons dialog, open Python handoff dialog, verify Ctrl+Z stays blocked there too
    const closeParsonsBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent === "Schließen",
    )!;
    await act(() => {
      closeParsonsBtn.listeners.get("click")?.({});
    });
    const handoffBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent === "In Python weiterbearbeiten",
    )!;
    await act(() => {
      handoffBtn.listeners.get("click")?.({});
    });
    await act(() => {
      for (const listener of keydownListeners) {
        listener(undoEvent);
      }
    });
    expect(undoEvent.preventDefault).not.toHaveBeenCalled();
    expect(changes).toHaveLength(1);

    // Close handoff dialog -> now Ctrl+Z works again
    const cancelBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent === "Abbrechen",
    )!;
    await act(() => {
      cancelBtn.listeners.get("click")?.({});
    });
    await act(() => {
      for (const listener of keydownListeners) {
        listener(undoEvent);
      }
    });
    expect(undoEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(changes).toHaveLength(2);
    expect(changes[1]).toBe(source);

    await act(() => {
      render(null, root as unknown as Element);
    });
  });
});
