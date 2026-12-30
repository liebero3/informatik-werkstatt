import { describe, expect, it } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  parseBlockProgram,
  serializeBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { BLOCKS_PRESETS } from "./examples.js";
import {
  addProcedure,
  countProcedureCalls,
  createProcedureCallBlock,
  createProcedureDefinition,
  duplicateBlock,
  ensureUniqueBlockIds,
  insertAt,
  moveBlock,
  removeById,
  removeProcedure,
  toggleDisabled,
  updateBlock,
  updateProcedure,
  withoutDisabledBlocks,
  wrapRange,
} from "./operations.js";
import { getPaletteItems } from "./palette-items.js";
import {
  findBlockPath,
  flattenBlockIds,
  getBlocksAt,
  getMoveTarget,
  getPointAfter,
  getPointBefore,
  listInsertionPoints,
  type InsertionPoint,
} from "./selection.js";

const say = (id: string, text = id): BlockNode => ({
  id,
  kind: "say",
  text: { kind: "string", value: text },
});
const repeat = (id: string, body: readonly BlockNode[] = []): BlockNode => ({
  id,
  kind: "repeat",
  times: { kind: "number", value: 2 },
  body,
});
const ifElse = (
  id: string,
  thenBody: readonly BlockNode[] = [],
  elseBody: readonly BlockNode[] = [],
): BlockNode => ({
  id,
  kind: "if_else",
  cond: { kind: "boolean", value: true },
  thenBody,
  elseBody,
});

function program(...scripts: readonly (readonly BlockNode[])[]): BlockProgramDocument {
  return {
    schema: BLOCKS_SCHEMA_VERSION,
    mode: "turtle",
    fibers: scripts.map((blocks, index) =>
      index === 0
        ? { id: "main", trigger: "on_start", blocks }
        : { id: `signal-${index}`, trigger: "on_broadcast", eventName: `s${index}`, blocks },
    ),
  };
}

const toggled = (block: BlockNode): BlockNode => ({ ...block, disabled: true });

/** Compact picture of the structure: `r(a b)` is a loop, `i(a|b)` a condition. */
function sketch(blocks: readonly BlockNode[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "repeat":
        case "while_do":
        case "turtle_fill":
          return `${block.id}(${sketch(block.body)})`;
        case "if_else":
          return `${block.id}(${sketch(block.thenBody)}|${sketch(block.elseBody)})`;
        default:
          return block.id;
      }
    })
    .join(" ");
}
const sketchDoc = (doc: BlockProgramDocument) => doc.fibers.map((f) => sketch(f.blocks)).join(" / ");

const top = (index: number, fiberId = "main"): InsertionPoint => ({
  fiberId,
  branch: "blocks",
  index,
});
const inside = (
  containerBlockId: string,
  branch: "body" | "thenBody" | "elseBody",
  index: number,
  fiberId = "main",
): InsertionPoint => ({ fiberId, containerBlockId, branch, index });

describe("insertAt", () => {
  const doc = program([say("a"), repeat("r", [ifElse("i")])], [say("z")]);

  it.each([
    [top(0), "x a r(i(|)) / z"],
    [top(1), "a x r(i(|)) / z"],
    [top(2), "a r(i(|)) x / z"],
    [inside("r", "body", 0), "a r(x i(|)) / z"],
    [inside("r", "body", 1), "a r(i(|) x) / z"],
    [inside("i", "thenBody", 0), "a r(i(x|)) / z"],
    [inside("i", "elseBody", 0), "a r(i(|x)) / z"],
    [top(1, "signal-1"), "a r(i(|)) / z x"],
  ])("reaches every list, including empty bodies, else and further scripts (%#)", (point, want) => {
    expect(sketchDoc(insertAt(doc, point, say("x")))).toBe(want);
  });

  it("returns the same document for positions that do not exist", () => {
    for (const point of [
      top(3),
      top(-1),
      top(0.5),
      top(0, "missing"),
      inside("a", "body", 0),
      inside("r", "thenBody", 0),
      inside("r", "body", 0, "signal-1"),
      { ...inside("r", "body", 0), branch: "blocks" as const },
      { fiberId: "main", branch: "body" as const, index: 0 },
    ]) {
      expect(insertAt(doc, point, say("x"))).toBe(doc);
    }
  });

  it("replaces taken ids of the new block and of everything inside it", () => {
    const next = insertAt(doc, top(0), repeat("r", [say("a"), say("free")]));
    expect(sketchDoc(next)).toBe("repeat-1(say-1 free) a r(i(|)) / z");
  });

  it("works on a program without any block", () => {
    expect(sketchDoc(insertAt(program([]), top(0), say("x")))).toBe("x");
  });
});

describe("removeById", () => {
  const doc = program([say("a"), repeat("r", [ifElse("i", [say("b")], [say("c")])])]);

  it("removes blocks at any depth together with their content", () => {
    expect(sketchDoc(removeById(doc, "c"))).toBe("a r(i(b|))");
    expect(sketchDoc(removeById(doc, "i"))).toBe("a r()");
    expect(sketchDoc(removeById(doc, "r"))).toBe("a");
    expect(removeById(doc, "missing")).toBe(doc);
  });
});

describe("moveBlock", () => {
  const doc = program([say("a"), say("b"), say("c"), repeat("r", [ifElse("i", [say("d")])])], []);

  it("counts positions as they were before the move", () => {
    expect(sketchDoc(moveBlock(doc, "a", top(2)))).toBe("b a c r(i(d|)) / ");
    expect(sketchDoc(moveBlock(doc, "a", top(4)))).toBe("b c r(i(d|)) a / ");
    expect(sketchDoc(moveBlock(doc, "c", top(0)))).toBe("c a b r(i(d|)) / ");
  });

  it("moves into brackets, out of them and into another script", () => {
    expect(sketchDoc(moveBlock(doc, "a", inside("i", "elseBody", 0)))).toBe("b c r(i(d|a)) / ");
    expect(sketchDoc(moveBlock(doc, "d", top(0)))).toBe("d a b c r(i(|)) / ");
    expect(sketchDoc(moveBlock(doc, "r", top(0, "signal-1")))).toBe("a b c / r(i(d|))");
  });

  it("never moves a block into itself or into its own content", () => {
    expect(moveBlock(doc, "r", inside("r", "body", 0))).toBe(doc);
    expect(moveBlock(doc, "r", inside("i", "elseBody", 0))).toBe(doc);
  });

  it("reports moves that change nothing by returning the same document", () => {
    expect(moveBlock(doc, "b", top(1))).toBe(doc);
    expect(moveBlock(doc, "b", top(2))).toBe(doc);
    expect(moveBlock(doc, "missing", top(0))).toBe(doc);
    expect(moveBlock(doc, "a", top(9))).toBe(doc);
  });

  it("walks a block through the whole program one visible step at a time", () => {
    let current = program([say("x"), repeat("r", [say("a")]), ifElse("i")], []);
    const seen = [sketchDoc(current)];
    for (;;) {
      const target = getMoveTarget(current, "x", "down");
      if (target === null) break;
      current = moveBlock(current, "x", target);
      seen.push(sketchDoc(current));
    }
    expect(seen).toEqual([
      "x r(a) i(|) / ",
      "r(x a) i(|) / ",
      "r(a x) i(|) / ",
      "r(a) x i(|) / ",
      "r(a) i(x|) / ",
      "r(a) i(|x) / ",
      "r(a) i(|) x / ",
      "r(a) i(|) / x",
    ]);
    for (const expected of seen.toReversed().slice(1)) {
      current = moveBlock(current, "x", getMoveTarget(current, "x", "up")!);
      expect(sketchDoc(current)).toBe(expected);
    }
    expect(getMoveTarget(current, "x", "up")).toBeNull();
  });
});

describe("duplicateBlock", () => {
  it("puts a deep copy with fresh ids right behind the original", () => {
    const doc = program([repeat("r", [say("a"), ifElse("i", [], [say("b")])]), say("z")]);
    const next = duplicateBlock(doc, "r");
    expect(sketchDoc(next)).toBe("r(a i(|b)) repeat-1(say-1 if_else-1(|say-2)) z");
    expect(duplicateBlock(doc, "missing")).toBe(doc);
  });

  it("copies inside a branch stay in that branch", () => {
    const doc = program([ifElse("i", [], [say("b")])]);
    expect(sketchDoc(duplicateBlock(doc, "b"))).toBe("i(|b say-1)");
  });
});

describe("updateBlock", () => {
  const doc = program([say("a"), repeat("r", [say("b", "alt")])]);

  it("changes one block, keeps its id and shares everything else", () => {
    const next = updateBlock(doc, "b", () => say("other-id", "neu"));
    expect(findBlockPath(next, "b")?.block).toEqual(say("b", "neu"));
    expect(next.fibers[0]!.blocks[0]).toBe(doc.fibers[0]!.blocks[0]);
    expect(findBlockPath(doc, "b")?.block).toEqual(say("b", "alt"));
  });

  it("returns the same document when nothing changes", () => {
    expect(updateBlock(doc, "b", (block) => block)).toBe(doc);
    expect(updateBlock(doc, "missing", () => say("x"))).toBe(doc);
  });
});

describe("ensureUniqueBlockIds", () => {
  it("repairs shared ids deterministically and leaves clean documents alone", () => {
    const broken = program([say("a"), repeat("a", [say("a"), say("say-1")])], [say("a")]);
    const fixed = ensureUniqueBlockIds(broken);
    expect(sketchDoc(fixed)).toBe("a repeat-1(say-2 say-1) / say-3");
    expect(ensureUniqueBlockIds(broken)).toEqual(fixed);
    expect(ensureUniqueBlockIds(fixed)).toBe(fixed);
    for (const preset of BLOCKS_PRESETS) {
      expect(ensureUniqueBlockIds(preset.document)).toBe(preset.document);
    }
  });
});

/** Small deterministic generator (mulberry32), so failures can be replayed by their seed. */
function createRandom(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
}

/** Describes blocks without their ids: what the pupil has built, in any order. */
function listContents(doc: BlockProgramDocument): string[] {
  return flattenBlockIds(doc)
    .map((id) => {
      const { id: _id, ...block } = findBlockPath(doc, id)!.block as BlockNode &
        Record<string, unknown>;
      return JSON.stringify({ ...block, body: undefined, thenBody: undefined, elseBody: undefined });
    })
    .sort();
}

describe("properties under random editing", () => {
  it.each(Array.from({ length: 30 }, (_, seed) => seed))(
    "ids stay unique, nothing gets lost, inputs stay untouched (seed %i)",
    (seed) => {
      const random = createRandom(seed);
      const items = getPaletteItems(seed % 2 === 0 ? "turtle" : "grid");
      let doc: BlockProgramDocument = {
        ...program([], []),
        mode: seed % 2 === 0 ? "turtle" : "grid",
      };

      for (let step = 0; step < 60; step += 1) {
        const before = JSON.stringify(doc);
        const contents = listContents(doc);
        const ids = flattenBlockIds(doc);
        const points = listInsertionPoints(doc);
        const point = points[random(points.length)]!;
        const id = ids[random(Math.max(1, ids.length))] ?? "missing";
        const subtree = new Set(
          ids.includes(id) ? flattenBlockIds(program([findBlockPath(doc, id)!.block])) : [],
        );
        let next: BlockProgramDocument;

        switch (ids.length > 60 ? 2 : random(4)) {
          case 0: {
            const { block } = items[random(items.length)]!;
            next = insertAt(doc, point, block);
            expect(flattenBlockIds(next)).toHaveLength(ids.length + 1);
            expect(getBlocksAt(next, point)?.[point.index]?.kind).toBe(block.kind);
            break;
          }
          case 1: {
            next = moveBlock(doc, id, point);
            expect(listContents(next)).toEqual(contents);
            const isIntoItself =
              point.containerBlockId !== undefined && subtree.has(point.containerBlockId);
            const isSamePlace = [getPointBefore(doc, id), getPointAfter(doc, id)].some(
              (own) => JSON.stringify(own) === JSON.stringify(point),
            );
            expect(next === doc).toBe(ids.length === 0 || isIntoItself || isSamePlace);
            break;
          }
          case 2: {
            next = removeById(doc, id);
            expect(flattenBlockIds(next)).toEqual(ids.filter((other) => !subtree.has(other)));
            break;
          }
          default: {
            next = duplicateBlock(doc, id);
            expect(flattenBlockIds(next)).toHaveLength(ids.length + subtree.size);
            expect(ids.every((other) => findBlockPath(next, other) !== null)).toBe(true);
          }
        }

        const nextIds = flattenBlockIds(next);
        expect(new Set(nextIds).size).toBe(nextIds.length);
        expect(JSON.stringify(doc)).toBe(before);
        expect(parseBlockProgram(serializeBlockProgram(next))).toEqual(next);
        doc = next;
      }
    },
  );
});

describe("wrapRange", () => {
  const doc = program([say("a"), repeat("r", [say("b"), say("c"), say("d")])], [say("z")]);

  it.each([
    [["a"], repeat("n"), "n(a) r(b c d) / z"],
    [["a", "r"], repeat("n"), "n(a r(b c d)) / z"],
    [["b", "c"], repeat("n"), "a r(n(b c) d) / z"],
    [["c", "d"], ifElse("n"), "a r(b n(c d|)) / z"],
    [["z"], ifElse("n"), "a r(b c d) / n(z|)"],
  ])("puts neighbours into the new bracket: %j", (ids, wrapper, want) => {
    expect(sketchDoc(wrapRange(doc, ids, wrapper))).toBe(want);
  });

  it("gives the bracket a free id and leaves the wrapped blocks alone", () => {
    const next = wrapRange(doc, ["b", "c"], repeat("r"));
    expect(sketchDoc(next)).toBe("a r(repeat-1(b c) d) / z");
    expect(findBlockPath(next, "b")!.block).toBe(findBlockPath(doc, "b")!.block);
  });

  it("returns the same document if the blocks are no neighbours or the block is no bracket", () => {
    for (const ids of [[], ["missing"], ["b", "d"], ["a", "b"], ["d", "z"]]) {
      expect(wrapRange(doc, ids, repeat("n"))).toBe(doc);
    }
    expect(wrapRange(doc, ["a"], say("n"))).toBe(doc);
  });
});

describe("paused blocks", () => {
  it("are marked in the file only while they are paused, and survive moving and copying", () => {
    const doc = program([say("a"), repeat("r", [say("b")])]);
    const paused = toggleDisabled(doc, "r");
    expect(findBlockPath(paused, "r")!.block.disabled).toBe(true);
    const moved = moveBlock(paused, "r", top(0));
    expect(sketchDoc(withoutDisabledBlocks(moved))).toBe("a");
    expect(sketchDoc(withoutDisabledBlocks(duplicateBlock(moved, "r")))).toBe("a");
    expect(serializeBlockProgram(toggleDisabled(paused, "r"))).toBe(serializeBlockProgram(doc));
  });

  it("are left out together with their content, at any depth and in every script", () => {
    const doc = program(
      [toggled(repeat("r", [say("x")])), ifElse("i", [toggled(say("y")), say("b")], [toggled(say("z"))])],
      [toggled(say("c"))],
    );
    expect(sketchDoc(withoutDisabledBlocks(doc))).toBe("i(b|) / ");
  });

  it("cost nothing if there are none", () => {
    const doc = program([say("a"), repeat("r", [say("b")])]);
    expect(withoutDisabledBlocks(doc)).toBe(doc);
  });
});

describe("custom procedure operations (#154 / #169)", () => {
  it("creates, renames, edits parameters, edits bodies, and deletes procedures immutably", () => {
    const base = program([say("a")]);
    const procDef = createProcedureDefinition(base, "Haus");
    expect(procDef).not.toBeNull();
    let doc = addProcedure(base, procDef!);
    expect(doc.schema).toBe(BLOCKS_SCHEMA_VERSION_V2);
    expect(doc.procedures).toHaveLength(1);
    const procId = doc.procedures![0]!.id;

    // Insert blocks inside procedure body and call from main
    doc = insertAt(doc, { fiberId: procId, branch: "blocks", index: 0 }, say("in-proc"));
    doc = insertAt(doc, top(1), createProcedureCallBlock(doc.procedures![0]!, "call-haus"));
    expect(countProcedureCalls(doc, procId)).toBe(1);
    expect(doc.procedures![0]!.body.map((b) => b.id)).toEqual(["in-proc"]);

    // Move, duplicate, pause, wrap inside procedure body
    doc = duplicateBlock(doc, "in-proc");
    expect(doc.procedures![0]!.body).toHaveLength(2);
    doc = wrapRange(doc, doc.procedures![0]!.body.map((b) => b.id), repeat("wrap-proc"));
    expect(doc.procedures![0]!.body[0]!.kind).toBe("repeat");
    doc = toggleDisabled(doc, "wrap-proc");
    expect(withoutDisabledBlocks(doc).procedures![0]!.body).toEqual([]);
    doc = toggleDisabled(doc, "wrap-proc");

    // Rename procedure -> call_procedure keeps stable procedureId
    const renamed = updateProcedure(doc, procId, {
      name: "Doppelhaus",
      params: doc.procedures![0]!.params,
    });
    expect(renamed.procedures![0]!.name).toBe("Doppelhaus");
    const callAfterRename = findBlockPath(renamed, "call-haus")!.block;
    expect(callAfterRename.kind === "call_procedure" && callAfterRename.procedureId).toBe(procId);

    // Add typed params -> call_procedure gets default args automatically
    let withParams = updateProcedure(renamed, procId, {
      name: "Doppelhaus",
      params: [
        { id: "p-len", name: "laenge", type: "number" },
        { id: "p-flag", name: "malen", type: "boolean" },
      ],
    });
    const callWithArgs = findBlockPath(withParams, "call-haus")!.block;
    expect(callWithArgs.kind === "call_procedure" && callWithArgs.args).toEqual({
      "p-len": { kind: "number", value: 0 },
      "p-flag": { kind: "boolean", value: false },
    });

    // Use param_ref inside procedure body & set custom call arg
    withParams = updateBlock(withParams, "in-proc", () => ({
      id: "in-proc",
      kind: "say",
      text: { kind: "param_ref", paramId: "p-len" },
    }));
    withParams = updateBlock(withParams, "call-haus", (block) =>
      block.kind === "call_procedure"
        ? { ...block, args: { ...block.args, "p-len": { kind: "number", value: 75 } } }
        : block,
    );

    // Rename param -> param_ref & args keep stable paramId and value 75!
    const paramRenamed = updateProcedure(withParams, procId, {
      name: "Doppelhaus",
      params: [
        { id: "p-len", name: "breite", type: "number" },
        { id: "p-flag", name: "malen", type: "boolean" },
      ],
    });
    expect(paramRenamed.procedures![0]!.params[0]!.name).toBe("breite");
    const callAfterParamRename = findBlockPath(paramRenamed, "call-haus")!.block;
    expect(
      callAfterParamRename.kind === "call_procedure" && callAfterParamRename.args["p-len"],
    ).toEqual({ kind: "number", value: 75 });

    // Change param type number -> string resets incompatible literal arg to ""
    const retyped = updateProcedure(paramRenamed, procId, {
      name: "Doppelhaus",
      params: [
        { id: "p-len", name: "breite", type: "string" },
        { id: "p-flag", name: "malen", type: "boolean" },
      ],
    });
    const callRetyped = findBlockPath(retyped, "call-haus")!.block;
    expect(callRetyped.kind === "call_procedure" && callRetyped.args["p-len"]).toEqual({
      kind: "string",
      value: "",
    });

    // Remove param -> strips arg from call AND replaces dangling param_ref with default literal
    const paramRemoved = updateProcedure(retyped, procId, {
      name: "Doppelhaus",
      params: [{ id: "p-flag", name: "malen", type: "boolean" }],
    });
    const callParamRemoved = findBlockPath(paramRemoved, "call-haus")!.block;
    expect(callParamRemoved.kind === "call_procedure" && Object.keys(callParamRemoved.args)).toEqual([
      "p-flag",
    ]);
    const sayAfterRemove = findBlockPath(paramRemoved, "in-proc")!.block;
    expect(sayAfterRemove.kind === "say" && sayAfterRemove.text).toEqual({
      kind: "string",
      value: "",
    });

    // updateProcedure is a no-op (same identity) when nothing changed
    expect(
      updateProcedure(paramRemoved, procId, {
        name: paramRemoved.procedures![0]!.name,
        params: paramRemoved.procedures![0]!.params,
      }),
    ).toBe(paramRemoved);

    // Remove procedure -> removes definition, calls, and returns pure v1 doc
    const removed = removeProcedure(paramRemoved, procId);
    expect(removed.procedures).toBeUndefined();
    expect(removed.schema).toBe(BLOCKS_SCHEMA_VERSION);
    expect(countProcedureCalls(removed, procId)).toBe(0);
    expect(removed.fibers[0]!.blocks.map((b) => b.id)).toEqual(["a"]);
    expect(parseBlockProgram(serializeBlockProgram(removed))).toEqual(removed);
  });

  it("keeps another procedure's param_ref intact when two procedures share the same local param.id", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      procedures: [
        {
          id: "proc-a",
          name: "A",
          params: [{ id: "p-1", name: "seite", type: "number" }],
          body: [
            {
              id: "fwd-a",
              kind: "turtle_forward",
              steps: { kind: "param_ref", paramId: "p-1" },
            },
          ],
        },
        {
          id: "proc-b",
          name: "B",
          params: [{ id: "p-1", name: "strecke", type: "number" }],
          body: [
            {
              id: "fwd-b",
              kind: "turtle_forward",
              steps: { kind: "param_ref", paramId: "p-1" },
            },
          ],
        },
      ],
    };

    // Removing p-1 from proc-a replaces param_ref inside proc-a, but leaves proc-b untouched.
    const afterParamRemoval = updateProcedure(doc, "proc-a", { name: "A", params: [] });
    expect(findBlockPath(afterParamRemoval, "fwd-a")!.block).toEqual({
      id: "fwd-a",
      kind: "turtle_forward",
      steps: { kind: "number", value: 0 },
    });
    expect(findBlockPath(afterParamRemoval, "fwd-b")!.block).toEqual({
      id: "fwd-b",
      kind: "turtle_forward",
      steps: { kind: "param_ref", paramId: "p-1" },
    });

    // Deleting proc-a leaves proc-b's param_ref("p-1") untouched too.
    const afterProcRemoval = removeProcedure(doc, "proc-a");
    expect(findBlockPath(afterProcRemoval, "fwd-b")!.block).toEqual({
      id: "fwd-b",
      kind: "turtle_forward",
      steps: { kind: "param_ref", paramId: "p-1" },
    });
  });

  it("rejects duplicate parameter ids in addProcedure even when they only differ by whitespace", () => {
    const base: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };
    const result = addProcedure(base, {
      id: "proc-dup",
      name: "Doppelt",
      params: [
        { id: "p-1", name: "eins", type: "number" },
        { id: " p-1 ", name: "zwei", type: "number" },
      ],
      body: [],
    });
    expect(result).toBe(base);
    expect(result.procedures).toBeUndefined();
  });

  it("repairs duplicate block ids across fibers and procedure bodies", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [say("dup")] }],
      procedures: [{ id: "proc-1", name: "Test", params: [], body: [say("dup")] }],
    };
    const fixed = ensureUniqueBlockIds(doc);
    expect(flattenBlockIds(fixed)).toEqual(["dup", "say-1"]);
  });
});
