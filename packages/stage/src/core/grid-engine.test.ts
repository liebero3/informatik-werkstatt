import { describe, expect, it } from "vitest";
import { StageOpCode } from "@oide/contracts/stage-protocol";
import { HeadlessStage } from "../headless/headless-stage.js";
import { decodeCommandBatch } from "./command-encoder.js";
import {
  GridWorldEngine,
  GridWorldValidationError,
  parseGridWorldV1,
  type GridWorldDocument,
} from "./grid-engine.js";

const SAMPLE_MAZE_DOC = {
  schema: "oide.gridworld.v1" as const,
  title: "Corridor to Goal",
  cols: 5,
  rows: 3,
  theme: "meadow" as const,
  cells: [
    "#####",
    "#S.*G",
    "#####",
  ],
  actors: [{ id: "bot", x: 1, y: 1, dir: "east" as const, skin: "robot" }],
  variants: [
    {
      id: "hidden-longer-corridor",
      title: "Secret Longer Corridor",
      hidden: true,
      cols: 7,
      rows: 3,
      cells: [
        "#######",
        "#S....G",
        "#######",
      ],
      actors: [{ id: "bot", x: 1, y: 1, dir: "east" as const, skin: "robot" }],
    },
  ],
};

describe("GridWorldEngine & parseGridWorldV1", () => {
  it("validates oide.gridworld.v1 and rejects invalid dimensions, out-of-bounds actors, and bad tiles", () => {
    const parsed = parseGridWorldV1(SAMPLE_MAZE_DOC);
    expect(parsed.cols).toBe(5);
    expect(parsed.rows).toBe(3);
    expect(parsed.cells).toHaveLength(15);

    expect(() =>
      parseGridWorldV1({ ...SAMPLE_MAZE_DOC, cols: 129 }),
    ).toThrow(GridWorldValidationError);

    expect(() =>
      parseGridWorldV1({
        ...SAMPLE_MAZE_DOC,
        actors: [{ id: "bot", x: 99, y: 1, dir: "east" }],
      }),
    ).toThrow(GridWorldValidationError);

    expect(() =>
      parseGridWorldV1({
        ...SAMPLE_MAZE_DOC,
        actors: [{ id: "bot", x: 0, y: 0, dir: "east" }], // on wall '#'
      }),
    ).toThrow(GridWorldValidationError);

    expect(() =>
      parseGridWorldV1({
        ...SAMPLE_MAZE_DOC,
        cells: ["#####", "#S.?G", "#####"],
      }),
    ).toThrow(GridWorldValidationError);

    // Malformed JSON string must throw GridWorldValidationError (not raw SyntaxError)
    expect(() => parseGridWorldV1("{not valid json")).toThrow(GridWorldValidationError);

    // Prototype-chain keys must be rejected as invalid tile names
    for (const badTile of ["__proto__", "constructor", "toString"]) {
      expect(() =>
        parseGridWorldV1({
          schema: "oide.gridworld.v1",
          cols: 1,
          rows: 1,
          theme: "clean",
          cells: [{ tile: badTile }],
          actors: [],
        }),
      ).toThrow(GridWorldValidationError);
    }
  });

  it("emits initial GridItemChange drops for multi-item stacks and items on goal/start tiles", () => {
    const world = new GridWorldEngine({
      schema: "oide.gridworld.v1",
      cols: 2,
      rows: 1,
      theme: "clean",
      cells: [
        { tile: "floor", items: 3 },
        { tile: "goal", items: 2 },
      ],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
    });

    const drops = world
      .getPackets()
      .flatMap((p) => Array.from(decodeCommandBatch(p)))
      .filter((c) => c.op === StageOpCode.GridItemChange);
    // Floor cell gets 1 item from GridInit + 2 extra drops; Goal cell gets 2 drops -> 4 total
    expect(drops).toHaveLength(4);
  });

  it("navigates with sensors (GridSensorPing), handles wall collisions (GridCollision), and pick/drop/mark", () => {
    const world = new GridWorldEngine(SAMPLE_MAZE_DOC);
    const bot = world.robot();

    // Wall to the left (north) -> sensor ping false
    expect(bot.isLeftClear()).toBe(false);
    expect(bot.isFrontClear()).toBe(true);

    // Move to (2, 1), mark, move to (3, 1) with item, pick up, move to (4, 1) goal
    expect(bot.move()).toBe(true);
    bot.mark();
    expect(bot.isMarked()).toBe(true);
    bot.unmark();
    expect(bot.isMarked()).toBe(false);

    expect(bot.move()).toBe(true);
    expect(bot.isOnItem()).toBe(true);
    expect(bot.pickUp()).toBe(true);
    expect(bot.inventory).toBe(1);
    expect(bot.isOnItem()).toBe(false);
    expect(bot.putDown()).toBe(true);
    expect(bot.isOnItem()).toBe(true);
    expect(bot.pickUp()).toBe(true);

    expect(bot.move()).toBe(true);
    expect(bot.isOnGoal()).toBe(true);

    // Attempt to walk out of bounds east -> emits GridCollision without crashing
    expect(bot.move()).toBe(false);
    expect(bot.collisions).toBe(1);
    expect(world.totalCollisions).toBe(1);
    expect(world.sensorPings).toBeGreaterThanOrEqual(7);

    // Verify binary packets contain both GridSensorPing and GridCollision
    const packets = world.getPackets();
    const ops = packets.flatMap((p) => Array.from(decodeCommandBatch(p)).map((c) => c.op));
    expect(ops).toContain(StageOpCode.GridSensorPing);
    expect(ops).toContain(StageOpCode.GridCollision);
  });

  it("supports Q1/Q2 Cell/Algorithm mode (neighbors4, setTile, setHeat, setLabel, setArrow, commitGeneration)", () => {
    const world = new GridWorldEngine(SAMPLE_MAZE_DOC);
    const neighbors = world.neighbors4(2, 1);
    expect(neighbors).toEqual([
      { x: 3, y: 1 },
      { x: 1, y: 1 },
    ]);

    world.setTile(2, 1, "visited");
    world.setHeat(2, 1, 0.6);
    world.setLabel(2, 1, "1");
    world.setArrow(2, 1, "west");
    const gen = world.commitGeneration();

    expect(gen).toBe(1);
    expect(world.getCell(2, 1)).toMatchObject({
      tile: "visited",
      heat: 0.6,
      label: "1",
      arrow: "west",
    });
  });

  it("catches hardcoded solutions via HeadlessStage.runGridSuite without leaking hidden map layouts", () => {
    // Hardcoded student solution: always takes 3 steps (works on main, fails on hidden 5-step variant!)
    const hardcodedReport = HeadlessStage.runGridSuite(SAMPLE_MAZE_DOC, (_world, bot) => {
      bot.move();
      bot.move();
      bot.move();
    });

    expect(hardcodedReport.allPassed).toBe(false);
    expect(hardcodedReport.passedCount).toBe(1);
    expect(hardcodedReport.totalCount).toBe(2);

    const hiddenResult = hardcodedReport.results[1]!;
    expect(hiddenResult.hidden).toBe(true);
    expect(hiddenResult.passed).toBe(false);
    // Must NOT leak coordinates or map dimensions in hidden error message
    expect(hiddenResult.errorMessage).not.toContain("(4, 1)");
    expect(hiddenResult.errorMessage).not.toContain("7");
    expect(hiddenResult.errorMessage).not.toContain("#######");

    // General sensor-based student solution passes BOTH main and hidden variants
    const generalReport = HeadlessStage.runGridSuite(SAMPLE_MAZE_DOC, (_world, bot) => {
      let guard = 0;
      while (!bot.isOnGoal() && bot.isFrontClear() && guard++ < 50) {
        bot.move();
      }
    });

    expect(generalReport.allPassed).toBe(true);
    expect(generalReport.passedCount).toBe(2);
  });

  it("exposes exact currentSeq matching CommandBatchEncoder.lastSeq including overlays, sensors, no-ops, and collisions", () => {
    const world = new GridWorldEngine({
      schema: "oide.gridworld.v1",
      cols: 3,
      rows: 2,
      theme: "clean",
      cells: [
        { tile: "start", marked: true },
        { tile: "floor", items: 2 },
        { tile: "wall" },
        { tile: "floor" },
        { tile: "floor" },
        { tile: "goal" },
      ],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
    });

    // InitStage(1) + GridInit(2) + marker(3) + extra item(4) + actor spawn(5)
    expect(world.currentSeq).toBe(5);
    const bot = world.robot();

    // No-op pickUp on empty cell emits nothing -> seq unchanged
    expect(bot.pickUp()).toBe(false);
    expect(world.currentSeq).toBe(5);

    // Sensor ping emits GridSensorPing
    expect(bot.isFrontClear()).toBe(true);
    expect(world.currentSeq).toBe(6);

    // Move + pickUp emit one command each
    expect(bot.move()).toBe(true);
    expect(world.currentSeq).toBe(7);
    expect(bot.pickUp()).toBe(true);
    expect(world.currentSeq).toBe(8);

    // Wall collision emits GridCollision
    expect(bot.move()).toBe(false);
    expect(world.currentSeq).toBe(9);

    const decoded = world.getPackets().flatMap((p) => [...decodeCommandBatch(p)]);
    expect(decoded[decoded.length - 1]!.seq).toBe(world.currentSeq);
  });
});
