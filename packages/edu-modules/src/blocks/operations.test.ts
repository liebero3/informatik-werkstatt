import { describe, expect, it } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  parseBlockProgram,
  serializeBlockProgram,
  validateBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { BLOCKS_PRESETS } from "./examples.js";
import {
  containsLockedBlock,
  duplicateBlock,
  ensureUniqueBlockIds,
  insertAt,
  isBlockLocked,
  moveBlock,
  removeById,
  toggleDisabled,
  updateBlock,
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

describe("locked blocks (Faded Worked Examples, #152)", () => {
  const locked = <T extends BlockNode>(block: T): T => ({ ...block, locked: true });

  it("validates optional boolean locked field in AST while preserving backwards compatibility", () => {
    const doc = program([locked(repeat("r", [say("b")]))]);
    const roundTripped = parseBlockProgram(serializeBlockProgram(doc));
    expect(roundTripped.fibers[0]!.blocks[0]!.locked).toBe(true);
    expect(isBlockLocked(roundTripped.fibers[0]!.blocks[0]!)).toBe(true);

    const invalid = validateBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [{ ...say("a"), locked: "ja" }] }],
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.issues).toEqual([
      { path: "$.fibers[0].blocks[0].locked", message: "'locked' must be a boolean." },
    ]);
  });

  it("forbids deleting, moving, pausing, editing, duplicating, or wrapping locked blocks", () => {
    const doc = program([
      say("before"),
      locked(repeat("r", [say("inside")])),
      locked(ifElse("cond", [], [])),
    ]);

    expect(removeById(doc, "r")).toBe(doc);
    expect(moveBlock(doc, "r", top(0))).toBe(doc);
    expect(toggleDisabled(doc, "r")).toBe(doc);
    expect(
      updateBlock(doc, "r", (block) =>
        block.kind === "repeat" ? { ...block, times: { kind: "number", value: 99 } } : block,
      ),
    ).toBe(doc);
    expect(duplicateBlock(doc, "r")).toBe(doc);
    expect(wrapRange(doc, ["before", "r"], repeat("wrap"))).toBe(doc);

    // An unlocked container holding a locked child cannot be deleted, moved, paused or wrapped either
    const parentDoc = program([repeat("outer", [locked(say("inner"))]), say("tail")]);
    expect(containsLockedBlock(parentDoc.fibers[0]!.blocks[0]!)).toBe(true);
    expect(removeById(parentDoc, "outer")).toBe(parentDoc);
    expect(moveBlock(parentDoc, "outer", top(2))).toBe(parentDoc);
    expect(toggleDisabled(parentDoc, "outer")).toBe(parentDoc);
    expect(wrapRange(parentDoc, ["outer"], repeat("wrap"))).toBe(parentDoc);
  });

  it("explicitly ALLOWS inserting, editing, moving, pausing and deleting unlocked blocks inside open bodies of locked C-/E-blocks", () => {
    const doc = program([
      locked(repeat("r", [say("inside", "alt")])),
      locked(ifElse("cond", [], [])),
    ]);

    // Insert into locked repeat body, locked if_else thenBody and elseBody
    const insertedBody = insertAt(doc, inside("r", "body", 1), say("added"));
    expect(sketchDoc(insertedBody)).toBe("r(inside added) cond(|)");

    const insertedThen = insertAt(insertedBody, inside("cond", "thenBody", 0), say("t1"));
    const insertedElse = insertAt(insertedThen, inside("cond", "elseBody", 0), say("e1"));
    expect(sketchDoc(insertedElse)).toBe("r(inside added) cond(t1|e1)");

    // Edit unlocked block inside locked repeat
    const edited = updateBlock(insertedElse, "inside", () => say("inside", "neu"));
    expect(findBlockPath(edited, "inside")?.block).toEqual(say("inside", "neu"));
    expect(findBlockPath(edited, "r")?.block.locked).toBe(true);

    // Move unlocked block from locked repeat into locked if_else elseBody
    const moved = moveBlock(edited, "added", inside("cond", "elseBody", 1));
    expect(sketchDoc(moved)).toBe("r(inside) cond(t1|e1 added)");

    // Pause unlocked block inside locked container
    const paused = toggleDisabled(moved, "t1");
    expect(findBlockPath(paused, "t1")?.block.disabled).toBe(true);

    // Delete unlocked block inside locked container
    const deleted = removeById(paused, "e1");
    expect(sketchDoc(deleted)).toBe("r(inside) cond(t1|added)");
  });
});
