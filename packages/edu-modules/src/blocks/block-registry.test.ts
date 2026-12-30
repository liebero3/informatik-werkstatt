import { describe, expect, it } from "vitest";
import type { BlockNode, ProcedureDefinition } from "./ast.js";
import {
  describeBlock,
  describeInsertionPointDe,
  formatExprDe,
  getBlockTextDe,
  getFiberTextDe,
  getProcedureTextDe,
  formatNumberDe,
  parseNumberDe,
  stepNumber,
} from "./block-registry.js";
import { getBlocksPreset } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { findBlockPath, flattenBlockIds, getBlockBranches } from "./selection.js";

const maze = getBlocksPreset("maze").document;

describe("block registry", () => {
  it("reads every block as a German sentence", () => {
    const texts = (id: "hexagon" | "spiral" | "maze") => {
      const { document } = getBlocksPreset(id);
      return flattenBlockIds(document).map((b) => getBlockTextDe(findBlockPath(document, b)!.block));
    };
    expect(texts("hexagon")).toEqual([
      "Stiftfarbe Blau",
      "Stiftdicke 3",
      "Wiederhole 6 mal",
      "Gehe 80 vor",
      "Drehe 60° links",
      "Sage Sechseck fertig!",
    ]);
    expect(texts("spiral")).toContain("Ändere laenge um 8");
    expect(texts("maze").slice(0, 2)).toEqual([
      "Solange nicht am Ziel?",
      "Wenn Gegenstand hier? dann",
    ]);
  });

  it("starts every block with words, the part that selects it", () => {
    for (const { block } of [...getPaletteItems("turtle"), ...getPaletteItems("grid")]) {
      expect(describeBlock(block).parts[0]?.type).toBe("text");
    }
  });

  it("palette category and block category agree, and brackets start empty", () => {
    for (const { block, category } of [...getPaletteItems("turtle"), ...getPaletteItems("grid")]) {
      expect(describeBlock(block).category).toBe(category);
      expect(getBlockBranches(block).every(({ blocks }) => blocks.length === 0)).toBe(true);
    }
  });

  it("changes exactly the edited value and keeps loop counts whole", () => {
    const repeat: BlockNode = {
      id: "r",
      kind: "repeat",
      times: { kind: "number", value: 4 },
      body: [{ id: "a", kind: "grid_move" }],
    };
    const slot = describeBlock(repeat).parts.find((part) => part.type === "slot")!;
    expect(slot.type === "slot" && slot.apply({ kind: "number", value: 7.9 })).toEqual({
      ...repeat,
      times: { kind: "number", value: 7 },
    });
    expect(slot.type === "slot" && slot.apply({ kind: "number", value: -3 })).toEqual({
      ...repeat,
      times: { kind: "number", value: 0 },
    });
    expect(slot.type === "slot" && slot.apply({ kind: "var", name: "n" })).toEqual({
      ...repeat,
      times: { kind: "var", name: "n" },
    });
  });

  it("shows colours that are not in the list instead of pretending they are another one", () => {
    const parts = describeBlock({ id: "c", kind: "turtle_color", color: "#123456" }).parts;
    const choice = parts.find((part) => part.type === "choice")!;
    expect(choice.type === "choice" && choice.options[0]).toEqual({
      value: "#123456",
      labelDe: "Eigene Farbe (#123456)",
    });
  });

  it("formats nested expressions readably", () => {
    expect(
      formatExprDe({
        kind: "binary",
        op: "and",
        left: {
          kind: "binary",
          op: "<=",
          left: { kind: "var", name: "x" },
          right: { kind: "number", value: -2.5 },
        },
        right: { kind: "unary", op: "not", arg: { kind: "sensor", sensor: "grid_on_goal" } },
      }),
    ).toBe("(x ≤ −2,5) und nicht am Ziel?");
  });

  it("reads numbers the way they are typed and shown", () => {
    for (const value of [0, 7, -5, 12.5, -0.25, 1234.5]) {
      expect(parseNumberDe(formatNumberDe(value))).toBe(value);
    }
    expect(["12,5", "12.5", " 3 ", "-3", "−3", ",5", "7,", "05"].map(parseNumberDe)).toEqual([
      12.5, 12.5, 3, -3, -3, 0.5, 7, 5,
    ]);
    for (const raw of ["", " ", "-", ",", "-,", "1,2,3", "1-", "--1", "laenge", "1e3", "0x10", "9".repeat(400)]) {
      expect(parseNumberDe(raw), raw).toBeNull();
    }
  });

  it("steps numbers without binary leftovers", () => {
    expect(stepNumber(1.1, -1)).toBe(0.1);
    expect(stepNumber(1.001, -1)).toBe(0.001);
    expect(stepNumber(0.7, -1)).toBe(-0.3);
    expect(stepNumber(-72.5, 1)).toBe(-71.5);
    expect(stepNumber(1234567890123, 1)).toBe(1234567890124);
  });

  it("explains insertion points in words", () => {
    const at = (containerBlockId: string, branch: "body" | "thenBody" | "elseBody", index: number) =>
      describeInsertionPointDe(maze, { fiberId: "main", containerBlockId, branch, index });
    expect(describeInsertionPointDe(maze, { fiberId: "main", branch: "blocks", index: 0 })).toBe(
      "am Anfang des Programms",
    );
    expect(at("maze-loop", "body", 0)).toBe("in „Solange nicht am Ziel?“ ganz oben");
    expect(at("maze-check-item", "elseBody", 0)).toBe(
      "im Sonst-Teil von „Wenn Gegenstand hier? dann“ ganz oben",
    );
    expect(at("maze-check-front", "thenBody", 1)).toBe("nach „Schritt vor“");
    expect(
      getFiberTextDe({ id: "s", trigger: "on_broadcast", eventName: "los", blocks: [] }),
    ).toBe("Wenn Signal „los“ kommt");
  });

  it("describes custom procedure definitions, calls, parameters, and palette items", () => {
    const poly = getBlocksPreset("polygon").document;
    const proc: ProcedureDefinition = poly.procedures![0]!;
    expect(getProcedureTextDe(proc)).toBe("Definiere Vieleck (seiten, laenge)");
    expect(getProcedureTextDe({ ...proc, params: [] })).toBe("Definiere Vieleck");

    const call = findBlockPath(poly, "poly-call-6")!.block;
    expect(describeBlock(call, poly.procedures).category).toBe("procedures");
    expect(getBlockTextDe(call, poly)).toBe("Vieleck seiten: 6 laenge: 70");

    const fwd = findBlockPath(poly, "poly-fwd")!.block;
    expect(getBlockTextDe(fwd, poly)).toBe("Gehe laenge vor");
    expect(formatExprDe({ kind: "param_ref", paramId: "p-seiten" }, proc.params)).toBe("seiten");
    expect(
      describeInsertionPointDe(poly, { fiberId: proc.id, branch: "blocks", index: 0 }),
    ).toBe("am Anfang von „Definiere Vieleck“");

    const palette = getPaletteItems("turtle", poly.procedures);
    const procItem = palette.find((item) => item.procedureId === proc.id)!;
    expect(procItem.category).toBe("procedures");
    expect(procItem.labelDe).toBe("Vieleck (seiten, laenge)");
    expect(describeBlock(procItem.block, poly.procedures).parts[0]?.type).toBe("text");
  });
});
