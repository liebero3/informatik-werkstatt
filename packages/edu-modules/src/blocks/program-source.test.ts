import { describe, expect, it } from "vitest";
import { setModuleOptOut } from "../meta/index.js";
import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  MAX_DEPTH,
  MAX_NODES,
  MAX_PROCEDURES,
  parseBlockProgram,
  serializeBlockProgram,
  setBlocksOptOut,
  validateBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
} from "./ast.js";
import { BLOCKS_PRESETS, createDefaultBlocksSource, getBlocksPreset } from "./examples.js";
import { duplicateBlock, insertAt, moveBlock, removeById, updateBlock } from "./operations.js";
import { openBlockProgram, prepareBlockEdit } from "./program-source.js";
import { findBlockPath, flattenBlockIds, getPointBelow } from "./selection.js";

const hexagon = getBlocksPreset("hexagon").document;

describe("openBlockProgram", () => {
  it("opens existing oide.blocks.v1 files unchanged", () => {
    for (const { document } of BLOCKS_PRESETS) {
      const opened = openBlockProgram(serializeBlockProgram(document));
      expect(opened).toEqual({ status: "ready", doc: document });
    }
  });

  it.each(["", "  \n", "{}\n", " { } "])(
    "starts new tasks (%j) with an empty, editable program",
    (source) => {
      const opened = openBlockProgram(source);
      expect(opened.status).toBe("ready");
      expect(flattenBlockIds(opened.doc)).toEqual([]);
      const next = insertAt(
        opened.doc,
        { fiberId: "main", branch: "blocks", index: 0 },
        { id: "a", kind: "grid_mark" },
      );
      expect(prepareBlockEdit(opened, next).status).toBe("saved");
    },
  );

  it.each([true, false])("opens a new task after the beamer opt-out was set to %s", (optOut) => {
    const source = setModuleOptOut("blocks", "{}\n", optOut);
    const opened = openBlockProgram(source);
    expect(opened.status).toBe("ready");
    expect(flattenBlockIds(opened.doc)).toEqual([]);

    const next = insertAt(
      opened.doc,
      { fiberId: "main", branch: "blocks", index: 0 },
      { id: "a", kind: "grid_mark" },
    );
    const result = prepareBlockEdit(opened, next);
    const saved = result.status === "saved" ? parseBlockProgram(result.source) : null;
    expect(saved?.fibers[0]!.blocks).toHaveLength(1);
    expect(saved?.meta).toEqual(optOut ? { showcaseOptOut: true } : {});
  });

  it("still refuses objects that hold more than meta, or a broken meta", () => {
    for (const source of ['{"meta":{},"fibres":[]}', '{"meta":"x"}', '{"meta":{"title":5}}']) {
      expect(openBlockProgram(source).status, source).toBe("unreadable");
    }
  });

  it("adds a start script when a program has none, so blocks have a place to go", () => {
    const opened = openBlockProgram(serializeBlockProgram({ ...hexagon, fibers: [] }));
    expect(opened.doc.fibers).toHaveLength(1);
    expect(opened.doc.meta).toEqual(hexagon.meta);
  });

  it("picks a collision-free start fiber id when fibers is empty and a procedure uses id 'main'", () => {
    const source = serializeBlockProgram({
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [],
      procedures: [{ id: "main", name: "StartHelfer", params: [], body: [] }],
    });
    const opened = openBlockProgram(source);
    expect(opened.status).toBe("ready");
    expect(opened.doc.fibers).toHaveLength(1);
    expect(opened.doc.fibers[0]!.id).not.toBe("main");
    expect(validateBlockProgram(opened.doc).valid).toBe(true);

    const next = insertAt(
      opened.doc,
      { fiberId: opened.doc.fibers[0]!.id, branch: "blocks", index: 0 },
      { id: "step-1", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
    );
    const saved = prepareBlockEdit(opened, next);
    expect(saved.status).toBe("saved");
    expect(saved.status === "saved" && validateBlockProgram(saved.source).valid).toBe(true);
  });

  it("gives blocks with a shared id their own id before editing", () => {
    const doc: BlockProgramDocument = {
      ...hexagon,
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "x", kind: "say", text: { kind: "string", value: "eins" } },
            { id: "x", kind: "say", text: { kind: "string", value: "zwei" } },
          ],
        },
      ],
    };
    const opened = openBlockProgram(serializeBlockProgram(doc));
    const [first, second] = flattenBlockIds(opened.doc);
    expect(first).toBe("x");
    expect(removeById(opened.doc, second!).fibers[0]!.blocks).toEqual([doc.fibers[0]!.blocks[0]]);
  });
});

describe("unreadable files are never overwritten", () => {
  const truncated = createDefaultBlocksSource().slice(0, 200);
  const newer = createDefaultBlocksSource().replace(BLOCKS_SCHEMA_VERSION, "oide.blocks.v9");
  const unknownBlock = createDefaultBlocksSource().replace('"kind": "say"', '"kind": "sing"');

  it.each([
    ["truncated JSON", truncated],
    ["newer schema", newer],
    ["unknown block", unknownBlock],
    ["other content", "public class Main {}"],
    ["wrong type", "[]"],
  ])("%s", (_name, source) => {
    const opened = openBlockProgram(source);
    expect(opened.status).toBe("unreadable");
    // The stand-in shows none of the templates: pupils must not mistake it for their own work.
    expect(flattenBlockIds(opened.doc)).toEqual([]);

    const edits = [
      opened.doc,
      hexagon,
      insertAt(
        opened.doc,
        { fiberId: "main", branch: "blocks", index: 0 },
        { id: "a", kind: "grid_mark" },
      ),
    ];
    for (const next of edits) {
      expect(prepareBlockEdit(opened, next).status).toBe("refused");
    }
  });
});

describe("prepareBlockEdit", () => {
  const opened = openBlockProgram(createDefaultBlocksSource());

  it("saves edits as a file that can be opened again", () => {
    const next = duplicateBlock(opened.doc, "hex-repeat");
    const result = prepareBlockEdit(opened, next);
    expect(result.status === "saved" && parseBlockProgram(result.source)).toEqual(next);
    expect(prepareBlockEdit(opened, opened.doc)).toEqual({ status: "unchanged" });
  });

  it("keeps fields it does not know, so files from newer versions survive editing", () => {
    const source = JSON.stringify({
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      future: { a: 1 },
      meta: { title: "T", level: 2 },
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          collapsed: true,
          blocks: [
            {
              id: "loop",
              kind: "repeat",
              locked: true,
              times: { kind: "number", value: 2 },
              body: [{ id: "mark", kind: "grid_mark", disabled: true, note: ["x"] }],
            },
            { id: "last", kind: "grid_move" },
          ],
        },
      ],
    });
    const file = openBlockProgram(source);
    const end = { fiberId: "main", branch: "blocks" as const, index: 2 };
    let next = updateBlock(file.doc, "loop", (block) => ({
      ...block,
      kind: "repeat",
      times: { kind: "number", value: 5 },
      body: block.kind === "repeat" ? block.body : [],
    }));
    next = duplicateBlock(moveBlock(next, "mark", end), "mark");
    const result = prepareBlockEdit(file, next);
    const saved = parseBlockProgram(result.status === "saved" ? result.source : "");

    expect(saved).toMatchObject({
      future: { a: 1 },
      meta: { title: "T", level: 2 },
      fibers: [{ collapsed: true }],
    });
    expect(findBlockPath(saved, "loop")?.block).toMatchObject({ locked: true, body: [] });
    const [, , mark, copy] = saved.fibers[0]!.blocks;
    expect(mark).toEqual({ id: "mark", kind: "grid_mark", disabled: true, note: ["x"] });
    expect(copy).toEqual({ ...mark, id: copy!.id });
  });

  it("refuses programs that would be too big to open again", () => {
    const marks = (count: number): BlockNode[] =>
      Array.from({ length: count }, (_, i) => ({ id: `m${i}`, kind: "grid_mark" }));
    const withBlocks = (blocks: readonly BlockNode[]): BlockProgramDocument => ({
      ...hexagon,
      fibers: [{ id: "main", trigger: "on_start", blocks }],
    });
    const full = openBlockProgram(serializeBlockProgram(withBlocks(marks(MAX_NODES))));
    expect(full.status).toBe("ready");
    expect(prepareBlockEdit(full, duplicateBlock(full.doc, "m0"))).toMatchObject({
      status: "refused",
      reasonDe: expect.stringContaining("voll") as string,
    });

    let deep = withBlocks([]);
    let point = { fiberId: "main", branch: "blocks" as const, index: 0 } as ReturnType<
      typeof getPointBelow
    >;
    let refused = "";
    for (let level = 0; level <= MAX_DEPTH && refused === ""; level += 1) {
      const next = insertAt(deep, point!, {
        id: `level-${level}`,
        kind: "repeat",
        times: { kind: "number", value: 1 },
        body: [],
      });
      const result = prepareBlockEdit({ status: "ready", doc: deep }, next);
      if (result.status === "refused") {
        refused = result.reasonDe;
      } else {
        deep = next;
        point = getPointBelow(deep, `level-${level}`);
      }
    }
    expect(refused).toContain("tief");
    expect(openBlockProgram(serializeBlockProgram(deep)).status).toBe("ready");
  });

  it("refuses programs exceeding MAX_PROCEDURES with a clear German message", () => {
    const tooManyProcs: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      procedures: Array.from({ length: MAX_PROCEDURES + 1 }, (_, i) => ({
        id: `proc-${i + 1}`,
        name: `Block${i + 1}`,
        params: [],
        body: [],
      })),
    };
    expect(prepareBlockEdit(opened, tooManyProcs)).toMatchObject({
      status: "refused",
      reasonDe: expect.stringContaining(String(MAX_PROCEDURES)) as string,
    });
  });

  it("keeps the beamer opt-out on every edit, even when a template is loaded", () => {
    const optedOut = openBlockProgram(setBlocksOptOut(createDefaultBlocksSource(), true));
    const result = prepareBlockEdit(optedOut, getBlocksPreset("maze").document);
    expect(result.status === "saved" && parseBlockProgram(result.source).meta).toEqual({
      title: "Labyrinth-Roboter",
      showcaseOptOut: true,
    });
  });
});
