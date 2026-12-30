import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseGridWorldV1 } from "@oide/stage/core";
import {
  BLOCKS_SCHEMA_VERSION,
  parseBlockProgram,
  type BlockProgramDocument,
} from "./ast.js";
import { getBlocksPreset } from "./examples.js";
import {
  evaluateGridVariants,
  listGridMaps,
  materializeGridVariant,
  PRIMARY_GRID_MAP_ID,
} from "./grid-variants.js";

const MULTI_MAP_WITH_HIDDEN = parseGridWorldV1({
  schema: "oide.gridworld.v1",
  title: "Gerader Gang",
  cols: 5,
  rows: 3,
  theme: "clean",
  cells: [
    "#####",
    "#S.G#",
    "#####",
  ],
  actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
  variants: [
    {
      id: "ecke",
      title: "Gang mit Ecke",
      hidden: false,
      cols: 5,
      rows: 4,
      cells: [
        "#####",
        "#S.##",
        "##G##",
        "#####",
      ],
      actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
    },
    {
      id: "geheim",
      title: "Geheime Testkarte",
      hidden: true,
      cols: 6,
      rows: 3,
      cells: [
        "######",
        "#S..G#",
        "######",
      ],
      actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
    },
  ],
});

describe("Kl. 6 GridWorld multi-map evaluation (#153)", () => {
  it("materializes variants inheriting theme and optional dimensions", () => {
    const variant = MULTI_MAP_WITH_HIDDEN.variants![0]!;
    const materialized = materializeGridVariant(MULTI_MAP_WITH_HIDDEN, variant);
    expect(materialized.title).toBe("Gang mit Ecke");
    expect(materialized.theme).toBe("clean");
    expect(materialized.cols).toBe(5);
    expect(materialized.rows).toBe(4);
    expect(materialized.variants).toBeUndefined();
  });

  it("hides hidden:true variants in student mode and exposes them only when includeHidden is true", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: MULTI_MAP_WITH_HIDDEN,
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };

    const visible = listGridMaps(doc, { includeHidden: false });
    expect(visible.map((m) => m.id)).toEqual([PRIMARY_GRID_MAP_ID, "ecke"]);

    const all = listGridMaps(doc, { includeHidden: true });
    expect(all.map((m) => ({ id: m.id, hidden: m.hidden }))).toEqual([
      { id: PRIMARY_GRID_MAP_ID, hidden: false },
      { id: "ecke", hidden: false },
      { id: "geheim", hidden: true },
    ]);
  });

  it("distinguishes hardcoded step sequences from general algorithms on the corridor preset", () => {
    const corridor = getBlocksPreset("corridor").document;
    const starterEval = evaluateGridVariants(corridor, { includeHidden: false });

    expect(starterEval.passed).toBe(false);
    expect(starterEval.totalMaps).toBe(3);
    expect(starterEval.passedMaps).toBe(1);
    expect(starterEval.failedMaps).toBe(2);
    expect(starterEval.maps[0]).toMatchObject({
      title: "Gerader Gang",
      passed: true,
      isOnGoal: true,
      collisions: 0,
    });
    expect(starterEval.maps[1]).toMatchObject({
      title: "Gang mit Ecke",
      passed: false,
      reasonDe: expect.stringContaining("Wand berührt"),
    });
    expect(starterEval.maps[2]).toMatchObject({
      title: "Gang mit Linkskurve",
      passed: false,
      reasonDe: expect.stringContaining("Wand berührt"),
    });
  });

  it("verifies curriculum/kl6-blocks/roboter-parcours solution passes all visible AND hidden test maps", () => {
    const solution = parseBlockProgram(
      readFileSync(
        new URL(
          "../../../../curriculum/kl6-blocks/roboter-parcours/solution/program.blocks.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const hiddenSpec = JSON.parse(
      readFileSync(
        new URL(
          "../../../../curriculum/kl6-blocks/roboter-parcours/tests/hidden/grid-test.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { gridMap: unknown };
    const canonicalMap = parseGridWorldV1(hiddenSpec.gridMap);

    const report = evaluateGridVariants(solution, {
      includeHidden: true,
      gridMapOverride: canonicalMap,
      requireGoal: true,
      forbidCollisions: true,
    });

    expect(report.passed).toBe(true);
    expect(report.totalMaps).toBe(3);
    expect(report.passedMaps).toBe(3);
    expect(report.maps.some((m) => m.hidden)).toBe(true);
  });

  it("reports Ziel nicht erreicht, Wand berührt, mode mismatch, and Endlosschleife clearly and honors gridMapOverride", () => {
    const tamperedDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: parseGridWorldV1({
        schema: "oide.gridworld.v1",
        title: "Manipuliert",
        cols: 3,
        rows: 1,
        theme: "clean",
        cells: ["SG."],
        actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
      }),
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "m1", kind: "grid_move" }],
        },
      ],
    };

    const overridden = evaluateGridVariants(tamperedDoc, {
      includeHidden: true,
      gridMapOverride: MULTI_MAP_WITH_HIDDEN,
    });
    expect(overridden.passed).toBe(false);
    expect(overridden.maps[0]?.title).toBe("Gerader Gang");
    expect(overridden.maps[0]?.reasonDe).toBe("Ziel nicht erreicht");

    // Switching mode to "turtle" also fails every map cleanly
    const wrongMode = evaluateGridVariants(
      { ...tamperedDoc, mode: "turtle" },
      { includeHidden: true, gridMapOverride: MULTI_MAP_WITH_HIDDEN },
    );
    expect(wrongMode.passed).toBe(false);
    expect(wrongMode.maps.every((m) => !m.passed)).toBe(true);
    expect(wrongMode.maps[0]?.reasonDe).toContain("Gitterwelt-Programm");

    const endlessDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: MULTI_MAP_WITH_HIDDEN,
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "inf",
              kind: "while_do",
              cond: { kind: "boolean", value: true },
              body: [{ id: "turn", kind: "grid_turn_left" }],
            },
          ],
        },
      ],
    };
    const endlessEval = evaluateGridVariants(endlessDoc, { maxSteps: 20 });
    expect(endlessEval.passed).toBe(false);
    expect(endlessEval.maps[0]?.terminatedReason).toBe("max_steps");
    expect(endlessEval.maps[0]?.reasonDe).toContain("Endlosschleife");
  });
});
