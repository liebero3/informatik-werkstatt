import { describe, expect, it } from "vitest";
import { StageMode, StageOpCode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  compileAndRunJavaWithStdlib,
  type StageGridPort,
  type StagePixelPort,
  type StagePlotPort,
} from "@oide/java-engine";
import {
  GridWorldEngine,
  PixelCanvasEngine,
  PlotEngine,
  StagePrng,
  TurtleEngine,
  computePixelDiff,
  decodeCommandBatch,
  directionNameToCode,
  parseGridWorldV1,
  type DecodedStageCommand,
  type GridTileName,
  type GridWorldDocument,
  type TurtleSegment,
} from "@oide/stage/core";
import { HeadlessStage } from "@oide/stage/headless";
import { STAGE_API_SPEC_V1 } from "@oide/stage/spec";
import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  type BinaryOp,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureDefinition,
  type SensorKind,
} from "../blocks/ast.js";
import { BLOCKS_PRESETS } from "../blocks/examples.js";
import {
  MAX_CALL_DEPTH,
  runBlocksProgram,
  type BlockValue,
  type BlocksRunResult,
} from "../blocks/vm.js";
import {
  createLevelFiles,
  emitBlocksToPython,
  sanitizePythonIdentifier,
  type XRayEmissionResult,
} from "../blocks/xray.js";
import { parsePython, type PyExpr } from "../python/parser.js";
import { runPython, type PythonRunResult } from "../python/vm.js";

const EPSILON = 1e-3;

function applyPacketsToStage(packets: readonly CommandBatchPacket[]): HeadlessStage {
  const stage = new HeadlessStage();
  for (const packet of packets) {
    stage.applyBatch(packet);
  }
  return stage;
}

function runJavaTurtle(source: string): {
  readonly stage: HeadlessStage;
  readonly engine: TurtleEngine;
  readonly stdout: string;
} {
  const stage = new HeadlessStage();
  const engine = new TurtleEngine({
    onBatch: (packet) => stage.applyBatch(packet),
  });
  const res = compileAndRunJavaWithStdlib(source, { turtlePort: engine });
  engine.flush();
  expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
  expect(res.exitStatus, res.trap?.message).toBe("ok");
  return { stage, engine, stdout: res.stdout };
}

function runJavaGrid(
  source: string,
  mapDoc: GridWorldDocument,
): {
  readonly stage: HeadlessStage;
  readonly world: GridWorldEngine;
  readonly packets: readonly CommandBatchPacket[];
  readonly stdout: string;
} {
  const stage = new HeadlessStage();
  const packets: CommandBatchPacket[] = [];
  const world = new GridWorldEngine(mapDoc, {
    onBatch: (packet) => {
      packets.push(packet);
      stage.applyBatch(packet);
    },
  });
  const bot = world.robot();
  const gridPort: StageGridPort = {
    move: () => bot.move(),
    turnLeft: () => bot.turnLeft(),
    turnRight: () => bot.turnRight(),
    pickUp: () => bot.pickUp(),
    putDown: () => bot.putDown(),
    setMarker: () => bot.mark(),
    clearMarker: () => bot.unmark(),
    isFrontClear: () => bot.isFrontClear(),
    isLeftClear: () => bot.isLeftClear(),
    isRightClear: () => bot.isRightClear(),
    isOnItem: () => bot.isOnItem(),
    isOnGoal: () => bot.isOnGoal(),
    getX: () => bot.x,
    getY: () => bot.y,
    getHeading: () => directionNameToCode(bot.dir),
    setTile: (x, y, kind) => world.setTile(x, y, kind as GridTileName),
    setLabel: (x, y, label) => world.setLabel(x, y, label),
  };
  const res = compileAndRunJavaWithStdlib(source, { gridPort });
  world.flush();
  expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
  expect(res.exitStatus, res.trap?.message).toBe("ok");
  return { stage, world, packets, stdout: res.stdout };
}

function runJavaPixel(source: string): {
  readonly stage: HeadlessStage;
  readonly engines: readonly PixelCanvasEngine[];
  readonly stdout: string;
} {
  const stage = new HeadlessStage();
  const engines: PixelCanvasEngine[] = [];
  const pixelPort: StagePixelPort = {
    create(width, height) {
      const id = engines.length;
      engines.push(
        new PixelCanvasEngine(width, height, {
          onBatch: (packet) => stage.applyBatch(packet),
        }),
      );
      return id;
    },
    getWidth: (id) => engines[id]?.width ?? 0,
    getHeight: (id) => engines[id]?.height ?? 0,
    getRed: (id, x, y) => engines[id]?.getPixel(x, y).r ?? 0,
    getGreen: (id, x, y) => engines[id]?.getPixel(x, y).g ?? 0,
    getBlue: (id, x, y) => engines[id]?.getPixel(x, y).b ?? 0,
    setPixel: (id, x, y, r, g, b) => engines[id]?.setPixel(x, y, r, g, b),
    fill: (id, r, g, b) => engines[id]?.fill(r, g, b),
    fillRect: (id, x, y, w, h, r, g, b) => engines[id]?.fillRect(x, y, w, h, r, g, b),
    drawLine: (id, x0, y0, x1, y1, r, g, b) => engines[id]?.drawLine(x0, y0, x1, y1, r, g, b),
    flush: (id) => engines[id]?.flush(),
  };
  const res = compileAndRunJavaWithStdlib(source, { pixelPort });
  expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
  expect(res.exitStatus, res.trap?.message).toBe("ok");
  return { stage, engines, stdout: res.stdout };
}

function runJavaPlot(source: string): {
  readonly stage: HeadlessStage;
  readonly engines: readonly PlotEngine[];
  readonly stdout: string;
} {
  const stage = new HeadlessStage();
  const engines: PlotEngine[] = [];
  const plotPort: StagePlotPort = {
    create(title, xLabel, yLabel) {
      const id = engines.length;
      engines.push(
        new PlotEngine({
          title,
          xLabel,
          yLabel,
          onBatch: (packet) => stage.applyBatch(packet),
        }),
      );
      return id;
    },
    addLine: (id, xs, ys, label, color) =>
      engines[id]?.line(xs, ys, {
        label,
        ...(color !== undefined ? { color } : {}),
      }),
    addScatter: (id, xs, ys, label, color) =>
      engines[id]?.scatter(xs, ys, {
        label,
        ...(color !== undefined ? { color } : {}),
      }),
    addBar: (id, xs, ys, label, color) =>
      engines[id]?.bar(xs, ys, {
        label,
        ...(color !== undefined ? { color } : {}),
      }),
    show: (id) => engines[id]?.commit(),
  };
  const res = compileAndRunJavaWithStdlib(source, { plotPort });
  expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
  expect(res.exitStatus, res.trap?.message).toBe("ok");
  return { stage, engines, stdout: res.stdout };
}

function computeTotalPathLength(segments: readonly TurtleSegment[]): number {
  let total = 0;
  for (const s of segments) {
    total += Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  }
  return total;
}

function expectSegmentsParity(
  actual: readonly TurtleSegment[],
  expected: readonly TurtleSegment[],
  label: string,
): void {
  expect(actual.length, `${label}: segment count`).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    expect(Math.abs(a.x1 - e.x1), `${label}[${i}].x1`).toBeLessThan(EPSILON);
    expect(Math.abs(a.y1 - e.y1), `${label}[${i}].y1`).toBeLessThan(EPSILON);
    expect(Math.abs(a.x2 - e.x2), `${label}[${i}].x2`).toBeLessThan(EPSILON);
    expect(Math.abs(a.y2 - e.y2), `${label}[${i}].y2`).toBeLessThan(EPSILON);
  }
}

describe("Cross-Language @oide/stage Conformance Gate (Java 21 · Python 3 · Kl. 6 Blocks)", () => {
  it("Scenario 1 — Regular Hexagon (6x forward(60), right(60)): millimeter-exact parity across Java, Python, and Blocks", () => {
    const javaRun = runJavaTurtle(`
      public class Main {
        public static void main(String[] args) {
          Turtle t = new Turtle();
          for (int i = 0; i < 6; i++) {
            t.forward(60.0);
            t.right(60.0);
          }
        }
      }
    `);

    const pyRun = runPython(`
from werkstatt import Turtle
t = Turtle()
for _ in range(6):
    t.forward(60)
    t.right(60)
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);

    const blocksDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "hex-loop",
              kind: "repeat",
              times: { kind: "number", value: 6 },
              body: [
                { id: "hex-fwd", kind: "turtle_forward", steps: { kind: "number", value: 60 } },
                { id: "hex-right", kind: "turtle_turn_right", deg: { kind: "number", value: 60 } },
              ],
            },
          ],
        },
      ],
    };
    const blocksRun = runBlocksProgram(blocksDoc);
    expect(blocksRun.terminatedReason).toBe("completed");
    const blocksStage = applyPacketsToStage(blocksRun.packets);

    // Segment count & closed polygon across all 3 engines
    expect(javaRun.stage.drawnSegments).toHaveLength(6);
    expect(pyStage.drawnSegments).toHaveLength(6);
    expect(blocksStage.drawnSegments).toHaveLength(6);

    expect(javaRun.stage.isClosedPolygon(EPSILON)).toBe(true);
    expect(pyStage.isClosedPolygon(EPSILON)).toBe(true);
    expect(blocksStage.isClosedPolygon(EPSILON)).toBe(true);

    // Millimeter-exact segment endpoint parity
    expectSegmentsParity(pyStage.drawnSegments, javaRun.stage.drawnSegments, "Python vs Java Hexagon");
    expectSegmentsParity(blocksStage.drawnSegments, javaRun.stage.drawnSegments, "Blocks vs Java Hexagon");

    // Identical bounding box
    const jBox = javaRun.stage.boundingBox!;
    const pBox = pyStage.boundingBox!;
    const bBox = blocksStage.boundingBox!;
    expect(jBox).not.toBeNull();
    for (const [name, box] of [
      ["Python", pBox],
      ["Blocks", bBox],
    ] as const) {
      expect(Math.abs(box.minX - jBox.minX), `${name}.minX`).toBeLessThan(EPSILON);
      expect(Math.abs(box.minY - jBox.minY), `${name}.minY`).toBeLessThan(EPSILON);
      expect(Math.abs(box.maxX - jBox.maxX), `${name}.maxX`).toBeLessThan(EPSILON);
      expect(Math.abs(box.maxY - jBox.maxY), `${name}.maxY`).toBeLessThan(EPSILON);
      expect(Math.abs(box.width - jBox.width), `${name}.width`).toBeLessThan(EPSILON);
      expect(Math.abs(box.height - jBox.height), `${name}.height`).toBeLessThan(EPSILON);
    }
  });

  it("Scenario 2 — Growing Spiral (8x forward(20 + i*10), right(90)): identical 8 segments, final (x, y), and path length", () => {
    const javaRun = runJavaTurtle(`
      public class Main {
        public static void main(String[] args) {
          Turtle t = new Turtle();
          for (int i = 0; i < 8; i++) {
            t.forward(20.0 + i * 10.0);
            t.right(90.0);
          }
        }
      }
    `);

    const pyRun = runPython(`
from werkstatt import Turtle
t = Turtle()
for i in range(8):
    t.forward(20 + i * 10)
    t.right(90)
print(f"{t.x:.6f},{t.y:.6f}")
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);

    const blocksDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "sp-init", kind: "set_var", name: "len", value: { kind: "number", value: 20 } },
            {
              id: "sp-loop",
              kind: "repeat",
              times: { kind: "number", value: 8 },
              body: [
                { id: "sp-fwd", kind: "turtle_forward", steps: { kind: "var", name: "len" } },
                { id: "sp-right", kind: "turtle_turn_right", deg: { kind: "number", value: 90 } },
                { id: "sp-inc", kind: "change_var", name: "len", delta: { kind: "number", value: 10 } },
              ],
            },
          ],
        },
      ],
    };
    const blocksRun = runBlocksProgram(blocksDoc);
    expect(blocksRun.terminatedReason).toBe("completed");
    const blocksStage = applyPacketsToStage(blocksRun.packets);

    expect(javaRun.stage.drawnSegments).toHaveLength(8);
    expectSegmentsParity(pyStage.drawnSegments, javaRun.stage.drawnSegments, "Python vs Java Spiral");
    expectSegmentsParity(blocksStage.drawnSegments, javaRun.stage.drawnSegments, "Blocks vs Java Spiral");

    // Expected total path length: 20+30+40+50+60+70+80+90 = 440
    const expectedLen = 440;
    expect(Math.abs(computeTotalPathLength(javaRun.stage.drawnSegments) - expectedLen)).toBeLessThan(EPSILON);
    expect(Math.abs(computeTotalPathLength(pyStage.drawnSegments) - expectedLen)).toBeLessThan(EPSILON);
    expect(Math.abs(computeTotalPathLength(blocksStage.drawnSegments) - expectedLen)).toBeLessThan(EPSILON);

    // Final (x, y) coordinates match across all 3 engines
    const [pyXStr, pyYStr] = pyRun.stdout.trim().split(",");
    const pyFinalX = Number.parseFloat(pyXStr!);
    const pyFinalY = Number.parseFloat(pyYStr!);
    expect(Math.abs(pyFinalX - javaRun.engine.x)).toBeLessThan(EPSILON);
    expect(Math.abs(pyFinalY - javaRun.engine.y)).toBeLessThan(EPSILON);
    expect(Math.abs(blocksRun.turtleState!.x - javaRun.engine.x)).toBeLessThan(EPSILON);
    expect(Math.abs(blocksRun.turtleState!.y - javaRun.engine.y)).toBeLessThan(EPSILON);
  });

  it("Scenario 3 — Pen-Up Jump + Filled Triangle: identical visible drawn segments, filled polygon, and final heading", () => {
    const javaRun = runJavaTurtle(`
      public class Main {
        public static void main(String[] args) {
          Turtle t = new Turtle();
          t.penUp();
          t.forward(40.0);
          t.penDown();
          t.beginFill();
          for (int i = 0; i < 3; i++) {
            t.forward(80.0);
            t.left(120.0);
          }
          t.endFill();
        }
      }
    `);

    const pyRun = runPython(`
from werkstatt import Turtle
t = Turtle()
t.pen_up()
t.forward(40)
t.pen_down()
t.begin_fill()
for _ in range(3):
    t.forward(80)
    t.left(120)
t.end_fill()
print(f"{t.heading:.6f}")
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);

    const blocksDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "tri-up", kind: "turtle_pen", down: false },
            { id: "tri-jump", kind: "turtle_forward", steps: { kind: "number", value: 40 } },
            { id: "tri-down", kind: "turtle_pen", down: true },
            {
              id: "tri-fill",
              kind: "turtle_fill",
              color: "#0072B2",
              body: [
                {
                  id: "tri-loop",
                  kind: "repeat",
                  times: { kind: "number", value: 3 },
                  body: [
                    { id: "tri-fwd", kind: "turtle_forward", steps: { kind: "number", value: 80 } },
                    { id: "tri-left", kind: "turtle_turn_left", deg: { kind: "number", value: 120 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const blocksRun = runBlocksProgram(blocksDoc);
    expect(blocksRun.terminatedReason).toBe("completed");
    const blocksStage = applyPacketsToStage(blocksRun.packets);

    // Pen-up forward(40) draws 0 segments; triangle draws 3 segments starting at (40, 0)
    expect(javaRun.stage.drawnSegments).toHaveLength(3);
    expect(Math.abs(javaRun.stage.drawnSegments[0]!.x1 - 40)).toBeLessThan(EPSILON);
    expect(Math.abs(javaRun.stage.drawnSegments[0]!.y1 - 0)).toBeLessThan(EPSILON);

    expectSegmentsParity(pyStage.drawnSegments, javaRun.stage.drawnSegments, "Python vs Java Triangle");
    expectSegmentsParity(blocksStage.drawnSegments, javaRun.stage.drawnSegments, "Blocks vs Java Triangle");

    // All 3 engines emit 1 filled polygon and return to heading 0 deg
    expect(javaRun.stage.filledPolygons).toHaveLength(1);
    expect(pyStage.filledPolygons).toHaveLength(1);
    expect(blocksStage.filledPolygons).toHaveLength(1);

    const pyHeading = Number.parseFloat(pyRun.stdout.trim());
    expect(Math.abs(javaRun.engine.heading - 0)).toBeLessThan(EPSILON);
    expect(Math.abs(pyHeading - 0)).toBeLessThan(EPSILON);
    expect(Math.abs(blocksRun.turtleState!.heading - 0)).toBeLessThan(EPSILON);
  });

  it("Scenario 4 — GridWorld Corridor Walk: identical final (x, y), heading, collected items, and goal reached across Java 21, Python, and Blocks", () => {
    // 5x2 corridor: row 0 open (S....), row 1 walled except goal at (4,1) (####G)
    const corridorMap = parseGridWorldV1({
      schema: "oide.gridworld.v1",
      title: "Corridor Walk",
      cols: 5,
      rows: 2,
      theme: "clean",
      cells: [
        "S....",
        "####G",
      ],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
    });

    const javaRun = runJavaGrid(
      `
        public class Main {
          public static void main(String[] args) {
            GridRobot bot = GridWorld.robot();
            int collected = 0;
            while (bot.isFrontClear()) {
              bot.move();
              if (bot.isOnItem()) {
                bot.pickUp();
                collected++;
              }
            }
            bot.turnRight();
            while (bot.isFrontClear()) {
              bot.move();
              if (bot.isOnItem()) {
                bot.pickUp();
                collected++;
              }
            }
            System.out.println(
              bot.getX() + "," + bot.getY() + "," + bot.getHeading() + "," + collected + "," + bot.isOnGoal()
            );
          }
        }
      `,
      corridorMap,
    );
    expect(javaRun.stage.mode).toBe(StageMode.GridWorld);

    const pyRun = runPython(`
from werkstatt import GridWorld

w = GridWorld(5, 2)
w.set_tile(0, 1, "wall")
w.set_tile(1, 1, "wall")
w.set_tile(2, 1, "wall")
w.set_tile(3, 1, "wall")

bot = w.robot()
collected = 0
while bot.is_front_clear():
    bot.move()
    if bot.is_on_item():
        if bot.pick_up():
            collected += 1
bot.turn_right()
while bot.is_front_clear():
    bot.move()
    if bot.is_on_item():
        if bot.pick_up():
            collected += 1

print(f"{bot.x},{bot.y},{bot.dir},{collected},{bot.is_on_goal()}")
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);
    expect(pyStage.mode).toBe(StageMode.GridWorld);

    const blocksDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "grid",
      gridMap: corridorMap,
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "walk-east",
              kind: "while_do",
              cond: { kind: "sensor", sensor: "grid_front_clear" },
              body: [
                { id: "m1", kind: "grid_move" },
                {
                  id: "p1-if",
                  kind: "if_else",
                  cond: { kind: "sensor", sensor: "grid_on_item" },
                  thenBody: [{ id: "p1", kind: "grid_pick_up" }],
                  elseBody: [],
                },
              ],
            },
            { id: "turn-south", kind: "grid_turn_right" },
            {
              id: "walk-south",
              kind: "while_do",
              cond: { kind: "sensor", sensor: "grid_front_clear" },
              body: [
                { id: "m2", kind: "grid_move" },
                {
                  id: "p2-if",
                  kind: "if_else",
                  cond: { kind: "sensor", sensor: "grid_on_item" },
                  thenBody: [{ id: "p2", kind: "grid_pick_up" }],
                  elseBody: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const blocksRun = runBlocksProgram(blocksDoc);
    expect(blocksRun.terminatedReason).toBe("completed");
    const blocksStage = applyPacketsToStage(blocksRun.packets);
    expect(blocksStage.mode).toBe(StageMode.GridWorld);

    // Verify identical final robot state across all 3 engines (Java 21, Python, Blocks)
    const [pyX, pyY, pyDir, pyCollected, pyOnGoal] = pyRun.stdout.trim().split(",");
    expect(Number.parseInt(pyX!, 10)).toBe(4);
    expect(Number.parseInt(pyY!, 10)).toBe(1);
    expect(pyDir).toBe("south");
    expect(Number.parseInt(pyCollected!, 10)).toBe(0);
    expect(pyOnGoal).toBe("True");

    const javaBot = javaRun.world.robot();
    expect(javaBot.x).toBe(Number.parseInt(pyX!, 10));
    expect(javaBot.y).toBe(Number.parseInt(pyY!, 10));
    expect(javaBot.dir).toBe(pyDir);
    expect(javaBot.inventory).toBe(Number.parseInt(pyCollected!, 10));
    expect(javaBot.isOnGoal()).toBe(true);
    expect(javaRun.stdout.trim()).toBe("4,1,2,0,true");

    expect(blocksRun.gridState!.robotX).toBe(Number.parseInt(pyX!, 10));
    expect(blocksRun.gridState!.robotY).toBe(Number.parseInt(pyY!, 10));
    expect(blocksRun.gridState!.robotDir).toBe(pyDir);
    expect(blocksRun.gridState!.inventory).toBe(Number.parseInt(pyCollected!, 10));
    expect(blocksRun.gridState!.isOnGoal).toBe(true);

    expect(javaRun.stage.collisions).toBe(0);
    expect(pyStage.collisions).toBe(0);
    expect(blocksStage.collisions).toBe(0);

    // Verify identical GridActorMove command count (4 east moves + 1 right turn + 1 south move = 6)
    const javaMoves = javaRun.packets
      .flatMap((pkt) => Array.from(decodeCommandBatch(pkt)))
      .filter((cmd) => cmd.op === StageOpCode.GridActorMove);
    const pyMoves = pyRun.stagePackets
      .flatMap((pkt) => Array.from(decodeCommandBatch(pkt)))
      .filter((cmd) => cmd.op === StageOpCode.GridActorMove);
    const blocksMoves = blocksRun.packets
      .flatMap((pkt) => Array.from(decodeCommandBatch(pkt)))
      .filter((cmd) => cmd.op === StageOpCode.GridActorMove);
    expect(javaMoves).toHaveLength(6);
    expect(pyMoves).toHaveLength(6);
    expect(blocksMoves).toHaveLength(6);
  });

  it("Scenario 5 — PixelCanvas 8x8 Gradient + Grayscale Filter: exact bit-for-bit parity (matchRatio=1.0, maxChannelDiff=0) across Java 21 and Python", () => {
    const javaRun = runJavaPixel(`
      public class Main {
        public static void main(String[] args) {
          PixelCanvas img = new PixelCanvas(8, 8);
          for (int y = 0; y < img.getHeight(); y++) {
            for (int x = 0; x < img.getWidth(); x++) {
              img.setPixel(x, y, x * 32, y * 32, (x + y) * 16);
            }
          }
          for (int y = 0; y < img.getHeight(); y++) {
            for (int x = 0; x < img.getWidth(); x++) {
              int r = img.getRed(x, y);
              int g = img.getGreen(x, y);
              int b = img.getBlue(x, y);
              int gray = (r * 299 + g * 587 + b * 114) / 1000;
              img.setPixel(x, y, gray, gray, gray);
            }
          }
          img.flush();
        }
      }
    `);
    expect(javaRun.stage.mode).toBe(StageMode.PixelCanvas);
    expect(javaRun.engines).toHaveLength(1);
    const javaCanvas = javaRun.engines[0]!;

    const pyRun = runPython(`
from werkstatt import PixelCanvas

img = PixelCanvas(8, 8)
for y in range(img.height):
    for x in range(img.width):
        img.set_pixel(x, y, x * 32, y * 32, (x + y) * 16)

for y in range(img.height):
    for x in range(img.width):
        r, g, b, _ = img.get_pixel(x, y)
        gray = (r * 299 + g * 587 + b * 114) // 1000
        img.set_pixel(x, y, gray, gray, gray)

img.flush()
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);
    expect(pyStage.mode).toBe(StageMode.PixelCanvas);

    const pyRasterPacket = pyRun.stagePackets.find(
      (pkt) => pkt.rasters !== undefined && pkt.rasters.length > 0,
    );
    expect(pyRasterPacket).toBeDefined();
    const pyRgba = new Uint8ClampedArray(pyRasterPacket!.rasters![0]!);

    const diff = computePixelDiff(javaCanvas, { width: 8, height: 8, data: pyRgba });
    expect(diff.totalPixels).toBe(64);
    expect(diff.matchRatio).toBe(1.0);
    expect(diff.maxChannelDiff).toBe(0);
    expect(diff.rmse).toBe(0);
  });

  it("Scenario 6 — Multi-Point Line Plot: identical series data and nice axis bounds across Java 21 and Python", () => {
    const javaRun = runJavaPlot(`
      public class Main {
        public static void main(String[] args) {
          double[] xs = { 0.0, 1.0, 2.0, 3.0, 4.0, 5.0 };
          double[] ys = { 0.0, 1.0, 4.0, 9.0, 16.0, 25.0 };
          Plot p = new Plot("Parabel", "x", "f(x)");
          p.line(xs, ys, "x^2");
          p.show();
        }
      }
    `);
    expect(javaRun.stage.mode).toBe(StageMode.Plot);
    expect(javaRun.stage.lastPlotScene).not.toBeNull();

    const pyRun = runPython(`
from werkstatt import Plot

xs = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0]
ys = [0.0, 1.0, 4.0, 9.0, 16.0, 25.0]
p = Plot(title="Parabel", x_label="x", y_label="f(x)")
p.line(xs, ys, label="x^2")
p.show()
`);
    expect(pyRun.exitStatus).toBe("ok");
    const pyStage = applyPacketsToStage(pyRun.stagePackets);
    expect(pyStage.mode).toBe(StageMode.Plot);
    expect(pyStage.lastPlotScene).not.toBeNull();

    const javaScene = javaRun.stage.lastPlotScene!;
    const pyScene = pyStage.lastPlotScene!;
    expect(javaScene.title).toBe(pyScene.title);
    expect(javaScene.xLabel).toBe(pyScene.xLabel);
    expect(javaScene.yLabel).toBe(pyScene.yLabel);
    expect(javaScene.xAxis).toEqual(pyScene.xAxis);
    expect(javaScene.yAxis).toEqual(pyScene.yAxis);
    expect(javaScene.series).toEqual(pyScene.series);
  });
});

// --- Blocks -> Python equivalence (see the contract on `emitBlocksToPython`) ---

const num = (value: number): ExprNode => ({ kind: "number", value });
const text = (value: string): ExprNode => ({ kind: "string", value });
const bool = (value: boolean): ExprNode => ({ kind: "boolean", value });
const ref = (name: string): ExprNode => ({ kind: "var", name });
const paramRef = (paramId: string): ExprNode => ({ kind: "param_ref", paramId });
const sensor = (name: SensorKind): ExprNode => ({ kind: "sensor", sensor: name });
const not = (arg: ExprNode): ExprNode => ({ kind: "unary", op: "not", arg });
const neg = (arg: ExprNode): ExprNode => ({ kind: "unary", op: "-", arg });
const bin = (left: ExprNode, op: BinaryOp, right: ExprNode): ExprNode => ({
  kind: "binary",
  op,
  left,
  right,
});

type BlockWithoutId = BlockNode extends infer B ? (B extends BlockNode ? Omit<B, "id"> : never) : never;

let nextBlockId = 0;
function block(node: BlockWithoutId): BlockNode {
  nextBlockId += 1;
  return { ...node, id: `b${nextBlockId}` } as BlockNode;
}
const say = (value: ExprNode): BlockNode => block({ kind: "say", text: value });
const set = (name: string, value: ExprNode): BlockNode => block({ kind: "set_var", name, value });
const change = (name: string, delta: ExprNode): BlockNode =>
  block({ kind: "change_var", name, delta });
const broadcast = (eventName: string): BlockNode => block({ kind: "broadcast", eventName });
const forward = (steps: ExprNode): BlockNode => block({ kind: "turtle_forward", steps });
const repeat = (times: ExprNode, body: readonly BlockNode[]): BlockNode =>
  block({ kind: "repeat", times, body });
const callProc = (
  procedureId: string,
  args: Readonly<Record<string, ExprNode>> = {},
): BlockNode => block({ kind: "call_procedure", procedureId, args });

const onStart = (blocks: readonly BlockNode[], id = "main"): BlockFiber => ({
  id,
  trigger: "on_start",
  blocks,
});
const onBroadcast = (eventName: string, blocks: readonly BlockNode[], id = eventName): BlockFiber => ({
  id,
  trigger: "on_broadcast",
  eventName,
  blocks,
});

function program(
  mode: "turtle" | "grid",
  fibers: readonly BlockFiber[],
  gridMap?: GridWorldDocument,
  procedures?: readonly ProcedureDefinition[],
): BlockProgramDocument {
  return {
    schema:
      procedures !== undefined && procedures.length > 0
        ? BLOCKS_SCHEMA_VERSION_V2
        : BLOCKS_SCHEMA_VERSION,
    mode,
    ...(gridMap !== undefined ? { gridMap } : {}),
    ...(procedures !== undefined ? { procedures } : {}),
    fibers,
  };
}

interface BothRuns {
  readonly blocks: BlocksRunResult;
  readonly emission: XRayEmissionResult;
  readonly python: PythonRunResult;
}

function runBoth(doc: BlockProgramDocument): BothRuns {
  const emission = emitBlocksToPython(doc);
  return {
    blocks: runBlocksProgram(doc),
    emission,
    python: runPython(emission.code, { files: createLevelFiles(doc) }),
  };
}

function decodeAll(packets: readonly CommandBatchPacket[]): readonly DecodedStageCommand[] {
  return packets.flatMap((packet) => Array.from(decodeCommandBatch(packet)));
}

/** Stage commands without their source anchors (block id there, Python line here). */
function commandsWithoutAnchors(packets: readonly CommandBatchPacket[]): readonly object[] {
  return decodeAll(packets).map(
    ({ anchor: _anchor, sourceId: _sourceId, ...command }) => command,
  );
}

/**
 * Contract: numbers print as `2` / `3.333` in Blocks and `2.0` / `3.3333333333333335` in Python,
 * truth values as `true` and `True`. Everything else has to match character by character.
 */
function normalizeOutput(output: string): string {
  return output
    .replace(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g, (match) =>
      String(Math.round(Number(match) * 1000) / 1000 || 0),
    )
    .replaceAll("True", "true")
    .replaceAll("False", "false");
}

function expectSameVariable(repr: string | undefined, expected: BlockValue, label: string): void {
  if (typeof expected === "number") {
    expect(Number(repr), label).toBe(expected || 0);
  } else if (typeof expected === "boolean") {
    expect(repr, label).toBe(expected ? "True" : "False");
  } else {
    expect(repr, label).toMatch(/^'.*'$/s);
    const unquoted = repr!.slice(1, -1).replace(/\\([\\'])/g, "$1");
    expect(normalizeOutput(unquoted), label).toBe(normalizeOutput(expected));
  }
}

const PYTHON_ONLY_NAMES = new Set(["t", "world", "bot", "_"]);

function expectEquivalent(doc: BlockProgramDocument, label = "program"): BothRuns {
  const runs = runBoth(doc);
  const { blocks, emission, python } = runs;
  const context = `${label}\n${emission.code}`;

  expect(blocks.terminatedReason, context).toBe("completed");
  expect(python.diagnostics, context).toEqual([]);
  expect(python.exitStatus, context).toBe("ok");
  expect(commandsWithoutAnchors(python.stagePackets), context).toEqual(
    commandsWithoutAnchors(blocks.packets),
  );
  expect(normalizeOutput(python.stdout), context).toBe(
    normalizeOutput(blocks.stdout.map((line) => `${line}\n`).join("")),
  );

  const pythonNames = new Set<string>();
  for (const [name, value] of Object.entries(blocks.finalVars)) {
    const pythonName = sanitizePythonIdentifier(name);
    pythonNames.add(pythonName);
    expectSameVariable(python.finalLocals[pythonName], value, `${context}\n${name}`);
  }
  // Contract: a variable that Blocks never assigned reads as 0, so Python may only add zeros.
  for (const [name, value] of Object.entries(python.finalLocals)) {
    if (!pythonNames.has(name) && !PYTHON_ONLY_NAMES.has(name)) {
      expect(value, `${context}\n${name}`).toBe("0");
    }
  }

  // Every stage command has to lead back to the block that caused it.
  const pythonBlockIds = decodeAll(python.stagePackets).map((command) =>
    command.anchor === undefined ? undefined : emission.lineToBlockId[command.anchor.line],
  );
  const blockIds = decodeAll(blocks.packets).map((command) => command.anchor?.blockId);
  expect(pythonBlockIds, context).toEqual(blockIds);
  return runs;
}

const TEST_LEVEL = parseGridWorldV1({
  schema: "oide.gridworld.v1",
  title: "Testfeld",
  cols: 5,
  rows: 4,
  theme: "clean",
  cells: ["S.*.#", ".#.~.", "*.M..", "..#.G"],
  actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot", inventory: 1 }],
});

const ALL_BLOCK_KINDS: Readonly<Record<BlockNode["kind"], true>> = {
  repeat: true,
  if_else: true,
  while_do: true,
  set_var: true,
  change_var: true,
  say: true,
  broadcast: true,
  turtle_forward: true,
  turtle_backward: true,
  turtle_turn_right: true,
  turtle_turn_left: true,
  turtle_pen: true,
  turtle_color: true,
  turtle_width: true,
  turtle_fill: true,
  grid_move: true,
  grid_turn_left: true,
  grid_turn_right: true,
  grid_pick_up: true,
  grid_put_down: true,
  grid_mark: true,
  grid_unmark: true,
  call_procedure: true,
};

const ALL_SENSORS: Readonly<Record<SensorKind, true>> = {
  grid_front_clear: true,
  grid_left_clear: true,
  grid_right_clear: true,
  grid_on_item: true,
  grid_on_goal: true,
  grid_is_marked: true,
  turtle_x: true,
  turtle_y: true,
  turtle_heading: true,
};

const ALL_BINARY_OPS: Readonly<Record<BinaryOp, true>> = {
  "+": true,
  "-": true,
  "*": true,
  "/": true,
  "%": true,
  "==": true,
  "!=": true,
  "<": true,
  "<=": true,
  ">": true,
  ">=": true,
  and: true,
  or: true,
};

/** Collects every block kind, expression kind, operator and sensor used in a JSON-like AST. */
function collectFeatures(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectFeatures(item, found);
  } else if (typeof node === "object" && node !== null) {
    const record = node as Readonly<Record<string, unknown>>;
    if (typeof record["kind"] === "string") found.add(record["kind"]);
    if (record["disabled"] === true) {
      const inside = new Set<string>();
      collectFeatures({ ...record, disabled: false }, inside);
      for (const feature of inside) found.add(`disabled ${feature}`);
    }
    if (record["kind"] === "sensor") found.add(`sensor:${String(record["sensor"])}`);
    if (record["kind"] === "binary" || record["kind"] === "unary") found.add(`op:${String(record["op"])}`);
    for (const value of Object.values(record)) collectFeatures(value, found);
  }
}

/**
 * Generates small, always terminating programs inside the documented contract: truth values stay in
 * their own variable, divisors are not 0, and a broadcast is the last step of its script, or its
 * receivers have a single step each. Everything else is free, including blocks that belong to the
 * other stage, variables that are first set in a loop, branch or receiver, a variable that holds
 * numbers as well as texts, and paused blocks at any depth.
 *
 * A text with a number in it is never used as a number again, because of the number format.
 */
class ProgramGenerator {
  private readonly rng: StagePrng;
  private readonly mode: "turtle" | "grid";
  private counters = 0;

  constructor(seed: number) {
    this.rng = new StagePrng(seed);
    this.mode = this.rng.nextBool() ? "turtle" : "grid";
  }

  private pick<T>(items: readonly T[]): T {
    return this.rng.pick(items)!;
  }

  generate(): BlockProgramDocument {
    const main = [
      set("ok", bool(this.rng.nextBool())),
      ...(this.rng.nextBool() ? [set("Gruß", text("Hallo"))] : []),
      ...this.blocks(2),
    ];
    const fibers: BlockFiber[] = [];
    if (this.rng.nextBool(0.3)) {
      const relay = this.rng.nextBool(0.3);
      fibers.push(onBroadcast("Los geht's", [...this.blocks(1), ...(relay ? [broadcast("weiter")] : [])]));
      if (relay) fibers.push(onBroadcast("weiter", this.blocks(1)));
      main.push(broadcast("Los geht's"));
    }
    if (this.rng.nextBool(0.3)) {
      fibers.push(onBroadcast("beide", [this.data()], "erster"));
      if (this.rng.nextBool()) fibers.push(onBroadcast("beide", [this.data()], "zweiter"));
      main.splice(Math.max(1, this.rng.nextInt(1, main.length - 1)), 0, broadcast("beide"), ...this.blocks(1));
    }
    if (this.rng.nextBool(0.2)) {
      fibers.push({ id: "taste", trigger: "on_key_pressed", key: "ArrowUp", blocks: this.blocks(1) });
    }
    fibers.splice(this.rng.nextInt(0, fibers.length), 0, onStart(main));
    const procedures: ProcedureDefinition[] = [];
    if (this.rng.nextBool(0.35)) {
      const hasParam = this.rng.nextBool();
      const procId = "proc-gen";
      const paramId = "p-gen";
      procedures.push({
        id: procId,
        name: hasParam ? "Schritt" : "Baustein",
        params: hasParam ? [{ id: paramId, name: "n", type: "number" }] : [],
        body: [
          ...(hasParam ? [say(paramRef(paramId))] : []),
          ...(this.mode === "turtle"
            ? [forward(hasParam ? paramRef(paramId) : num(10))]
            : [block({ kind: "grid_mark" })]),
        ],
      });
      const callNode = callProc(procId, hasParam ? { [paramId]: num(this.rng.nextInt(1, 5)) } : {});
      // Insert before any trailing broadcast so the broadcast stays the final step of `main`.
      main.unshift(this.rng.nextBool(0.2) ? { ...callNode, disabled: true } : callNode);
    }
    return program(
      this.mode,
      fibers,
      this.rng.nextBool(0.8) ? TEST_LEVEL : undefined,
      procedures.length > 0 ? procedures : undefined,
    );
  }

  expression(): ExprNode {
    return this.rng.nextBool() ? this.condition(4) : bin(this.number(4), "+", this.label());
  }

  private blocks(depth: number): BlockNode[] {
    return Array.from({ length: this.rng.nextInt(0, 4) }, () => this.block(depth))
      .flat()
      .map((node) => (this.rng.nextBool(0.1) ? { ...node, disabled: true } : node));
  }

  private block(depth: number): BlockNode | BlockNode[] {
    if (depth > 0 && this.rng.nextBool(0.35)) return this.compound(depth - 1);
    if (this.rng.nextBool(0.4)) return this.data();
    const turtle = this.rng.nextBool(0.05) ? this.mode !== "turtle" : this.mode === "turtle";
    return turtle ? this.turtle() : block({ kind: this.pick(GRID_COMMANDS) });
  }

  private compound(depth: number): BlockNode | BlockNode[] {
    switch (this.rng.nextInt(0, 3)) {
      case 0:
        return repeat(
          this.pick([num(this.rng.nextInt(-1, 3)), num(2.5), bin(num(5), "/", num(2)), bin(this.nonNegative(), "%", num(3))]),
          this.blocks(depth),
        );
      case 1:
        return block({
          kind: "if_else",
          cond: this.rng.nextBool(0.7) ? this.condition(2) : this.pick([this.number(1), ref(MIXED_VAR)]),
          thenBody: this.blocks(depth),
          elseBody: this.blocks(depth),
        });
      case 2: {
        this.counters += 1;
        const counter = `runde${this.counters}`;
        const inRange = bin(ref(counter), "<", num(this.rng.nextInt(1, 3)));
        return [
          set(counter, num(0)),
          block({
            kind: "while_do",
            cond: this.rng.nextBool() ? inRange : bin(inRange, "and", this.condition(1)),
            body: [...this.blocks(depth), change(counter, num(1))],
          }),
        ];
      }
      default:
        return block({ kind: "turtle_fill", color: this.pick(COLORS), body: this.blocks(depth) });
    }
  }

  private data(): BlockNode {
    switch (this.rng.nextInt(0, 8)) {
      case 5:
      case 6:
        return set(
          MIXED_VAR,
          this.pick([num(this.rng.nextInt(-3, 9)), text(this.pick(NUMBER_TEXTS)), bin(text("1"), "+", num(2))]),
        );
      case 7:
        return change(MIXED_VAR, num(this.rng.nextInt(-3, 3)));
      case 0:
        return set(this.pick(NUMBER_VARS), this.number(2));
      case 1:
        return change(this.pick(NUMBER_VARS), this.number(2));
      case 2:
        return set("Gruß", this.label());
      case 3:
        return set("ok", this.condition(2));
      case 4:
        return broadcast("ungehört");
      default:
        return say(this.pick([this.number(2), this.text(), this.condition(1), this.mixedSum()]));
    }
  }

  private turtle(): BlockNode {
    switch (this.rng.nextInt(0, 7)) {
      case 7:
        return forward(ref(MIXED_VAR));
      case 0:
        return forward(this.number(2));
      case 1:
        return block({ kind: "turtle_backward", steps: this.number(1) });
      case 2:
        return block({ kind: "turtle_turn_right", deg: this.number(1) });
      case 3:
        return block({ kind: "turtle_turn_left", deg: this.number(1) });
      case 4:
        return block({ kind: "turtle_pen", down: this.rng.nextBool() });
      case 5:
        return block({ kind: "turtle_color", color: this.pick(COLORS) });
      default:
        return block({ kind: "turtle_width", width: this.number(1) });
    }
  }

  private nonNegative(): ExprNode {
    return this.pick([num(this.rng.nextInt(0, 40)), num(7.5), sensor("turtle_heading")]);
  }

  private number(depth: number): ExprNode {
    if (depth === 0 || this.rng.nextBool(0.4)) {
      return this.pick([
        num(this.rng.nextInt(-20, 60)),
        num(this.rng.nextInt(-40, 40) / 4),
        ref(this.pick(NUMBER_VARS)),
        sensor(this.pick(["turtle_x", "turtle_y", "turtle_heading"])),
        bin(this.pick([ref(MIXED_VAR), this.mixedSum()]), this.pick(["-", "*", "/"]), num(2)),
        neg(ref(MIXED_VAR)),
      ]);
    }
    const left = this.number(depth - 1);
    switch (this.rng.nextInt(0, 5)) {
      case 0:
        return bin(left, "+", this.number(depth - 1));
      case 1:
        return bin(left, "-", this.number(depth - 1));
      case 2:
        return bin(left, "*", num(this.rng.nextInt(-3, 3)));
      case 3:
        return bin(left, "/", num(this.pick([2, 3, -4, 0.5])));
      case 4:
        return bin(this.nonNegative(), "%", num(this.pick([2, 7, 0.4, 90])));
      default:
        return neg(left);
    }
  }

  /** Joins or adds, depending on what the variable holds. */
  private mixedSum(): ExprNode {
    return bin(ref(MIXED_VAR), "+", num(this.rng.nextInt(0, 9)));
  }

  /**
   * Text without variables, so that repeated assignments cannot grow it without bound. It does not
   * end with a number, because `45` and `45.0` followed by a 6 would become different numbers.
   */
  private label(): ExprNode {
    return this.pick([
      text(this.pick(TEXTS)),
      bin(bin(text("Weg: "), "+", this.number(1)), "+", text("!")),
      bin(this.number(1), "+", text(" Schritte")),
      bin(bin(text("a "), "+", this.number(1)), "+", text(" b")),
    ]);
  }

  private text(): ExprNode {
    return this.pick([
      this.label(),
      bin(text("Weg: "), "+", this.number(1)),
      ref("Gruß"),
      ref(MIXED_VAR),
      bin(text("Es ist "), "+", ref(MIXED_VAR)),
      bin(ref("Gruß"), "+", this.number(1)),
      bin(ref("Gruß"), "+", text(" Welt")),
      bin(text("Text: "), "+", ref("Gruß")),
      bin(text("Wahr? "), "+", this.condition(1)),
    ]);
  }

  private condition(depth: number): ExprNode {
    if (depth === 0 || this.rng.nextBool(0.3)) {
      const sensors = Object.keys(ALL_SENSORS).filter((name) => name.startsWith("grid_"));
      return this.pick([bool(this.rng.nextBool()), ref("ok"), sensor(this.pick(sensors) as SensorKind)]);
    }
    switch (this.rng.nextInt(0, 7)) {
      case 5:
        return not(ref(MIXED_VAR));
      case 6:
        return bin(ref(MIXED_VAR), this.pick(["==", "!="]), this.pick([num(5), text("5"), text("")]));
      case 7:
        return bin(ref(MIXED_VAR), this.pick(["<", "<=", ">", ">="]), this.pick([this.number(1), text("3")]));
      case 0:
        return not(this.condition(depth - 1));
      case 1:
        return bin(this.condition(depth - 1), this.pick(["and", "or"]), this.condition(depth - 1));
      case 2:
        return bin(ref("Gruß"), this.pick(["==", "!="]), text("Hallo"));
      case 3:
        return bin(this.condition(depth - 1), this.pick(["==", "!="]), this.condition(depth - 1));
      default:
        return bin(this.number(1), this.pick(["==", "!=", "<", "<=", ">", ">="]), this.number(1));
    }
  }
}

/** Operands of a chain like `a and (b and c)`; the grouping does not change its value. */
function chainOperands(expr: ExprNode, op: BinaryOp): readonly ExprNode[] {
  return expr.kind === "binary" && expr.op === op
    ? [...chainOperands(expr.left, op), ...chainOperands(expr.right, op)]
    : [expr];
}

/** Writes an expression with every pair of parentheses, for comparing with `describePython`. */
function describeBlocks(expr: ExprNode): string {
  switch (expr.kind) {
    case "unary":
      return `(${expr.op} ${describeBlocks(expr.arg)})`;
    case "binary":
      return expr.op === "and" || expr.op === "or"
        ? `(${chainOperands(expr, expr.op).map(describeBlocks).join(` ${expr.op} `)})`
        : `(${describeBlocks(expr.left)} ${expr.op} ${describeBlocks(expr.right)})`;
    case "number":
      return expr.value < 0 ? `(- ${-expr.value})` : String(expr.value);
    case "string":
      return JSON.stringify(expr.value);
    default:
      return "operand";
  }
}

/** The same notation for parsed Python. Conversions are part of the contract for texts, not of the structure. */
function describePython(expr: PyExpr): string {
  switch (expr.kind) {
    case "UnaryExpr":
      return `(${expr.op} ${describePython(expr.operand)})`;
    case "BinaryExpr":
      return `(${describePython(expr.left)} ${expr.op} ${describePython(expr.right)})`;
    case "BoolOpExpr":
      return `(${expr.values.map(describePython).join(` ${expr.op} `)})`;
    case "CompareExpr":
      return `(${[expr.left, ...expr.comparators].map(describePython).join(` ${expr.ops.join(",")} `)})`;
    case "NumberLit":
      return String(expr.value);
    case "StringLit":
      return JSON.stringify(expr.value);
    case "CallExpr": {
      const name = expr.callee.kind === "NameExpr" ? expr.callee.name : "";
      const args = expr.args.map((arg) => describePython(arg.value));
      if (name === "add") return `(${args.join(" + ")})`;
      return ["str", "to_number", "is_true"].includes(name) ? args[0]! : "operand";
    }
    default:
      return "operand";
  }
}

/** All variants of the code with one pair of grouping parentheses (not of a call) removed. */
function withoutOnePair(code: string): readonly string[] {
  const variants: string[] = [];
  const open: number[] = [];
  for (const { 0: found, index } of code.matchAll(/"(?:\\.|[^"\\])*"|[()]/g)) {
    if (found === "(") {
      open.push(index);
    } else if (found === ")") {
      const start = open.pop()!;
      if (!/\w$/.test(code.slice(0, start))) {
        variants.push(`${code.slice(0, start)}${code.slice(start + 1, index)}${code.slice(index + 1)}`);
      }
    }
  }
  return variants;
}

const MIXED_VAR = "Allerlei";
const NUMBER_TEXTS = ["5", "-2.5", " 7 ", "abc", "", "0", "false"] as const;
const NUMBER_VARS = ["länge", "x", "Punkte 1"] as const;
const COLORS = ["#D55E00", "blue", "gibt es nicht"] as const;
const TEXTS = ["Hallo", 'mit "Zitat" und \\', "Tab\tund\nZeile", "Größe 5 €", "Trenner\u2028\u0007", ""] as const;
const GRID_COMMANDS = [
  "grid_move",
  "grid_move",
  "grid_turn_left",
  "grid_turn_right",
  "grid_pick_up",
  "grid_put_down",
  "grid_mark",
  "grid_unmark",
] as const;

const REFERENCE_PROGRAMS: Readonly<Record<string, BlockProgramDocument>> = {
  ...Object.fromEntries(BLOCKS_PRESETS.map((preset) => [preset.id, preset.document])),
  "default pen and stage size": program("turtle", [onStart([forward(num(50))])]),
  "nested fill, colour and width": program("turtle", [
    onStart([
      block({ kind: "turtle_color", color: "#D55E00" }),
      block({
        kind: "turtle_fill",
        color: "#56B4E9",
        body: [
          repeat(num(3), [forward(num(40)), block({ kind: "turtle_turn_left", deg: num(120) })]),
          block({ kind: "turtle_fill", color: "#F0E442", body: [] }),
          block({ kind: "turtle_backward", steps: num(10) }),
        ],
      }),
      block({ kind: "turtle_pen", down: false }),
      block({ kind: "turtle_width", width: num(-1) }),
      forward(sensor("turtle_x")),
      block({ kind: "turtle_pen", down: true }),
      forward(num(10)),
      block({ kind: "turtle_turn_right", deg: sensor("turtle_heading") }),
      say(sensor("turtle_y")),
    ]),
  ]),
  "all robot blocks and sensors on the built-in level": program("grid", [
    onStart([
      block({ kind: "grid_put_down" }),
      ...GRID_COMMANDS.map((kind) => block({ kind })),
      ...Object.keys(ALL_SENSORS).map((name) => say(sensor(name as SensorKind))),
    ]),
  ]),
  "asks for a mark before setting it, after setting it and after removing it": program("grid", [
    onStart([
      say(sensor("grid_is_marked")),
      block({ kind: "grid_mark" }),
      say(sensor("grid_is_marked")),
      block({
        kind: "if_else",
        cond: not(sensor("grid_is_marked")),
        thenBody: [block({ kind: "grid_turn_left" })],
        elseBody: [block({ kind: "grid_unmark" })],
      }),
      say(sensor("grid_is_marked")),
      block({ kind: "grid_unmark" }),
    ]),
  ]),
  "robot on its own level": program(
    "grid",
    [
      onStart([
        block({
          kind: "while_do",
          cond: sensor("grid_front_clear"),
          body: [block({ kind: "grid_move" }), block({ kind: "grid_pick_up" }), block({ kind: "grid_mark" })],
        }),
        block({ kind: "grid_turn_right" }),
        block({ kind: "grid_move" }),
        block({ kind: "grid_put_down" }),
      ]),
    ],
    TEST_LEVEL,
  ),
};

describe("Blocks → Python equivalence", () => {
  for (const [name, doc] of Object.entries(REFERENCE_PROGRAMS)) {
    it(`runs the same directly and as generated Python: ${name}`, () => {
      expectEquivalent(doc, name);
    });
  }

  it("agrees on 400 generated programs that together use every block, operator and sensor", () => {
    const found = new Set<string>();
    const conversions = new Set<string>();
    const usedNames = { t: new Set<string>(), bot: new Set<string>() };
    for (let seed = 1; seed <= 400; seed += 1) {
      const doc = new ProgramGenerator(seed).generate();
      const { emission } = expectEquivalent(doc, `seed ${seed}`);
      collectFeatures({ fibers: doc.fibers, procedures: doc.procedures }, found);
      for (const [, name] of emission.code.matchAll(/\b(add|is_true|str|to_number)\(/g)) conversions.add(name!);
      for (const [, object, name] of emission.code.matchAll(/\b(t|bot)\.(\w+)/g)) {
        usedNames[object as keyof typeof usedNames].add(name!);
      }
    }
    expect([...conversions].sort()).toEqual(["add", "is_true", "str", "to_number"]);
    const { turtle, gridWorld } = STAGE_API_SPEC_V1.layers;
    const namesOf = (members: readonly { readonly pythonName: string }[]): readonly string[] =>
      members.map((member) => member.pythonName);
    expect(namesOf([...turtle.methods, ...turtle.properties])).toEqual(expect.arrayContaining([...usedNames.t]));
    // Blocks offer the whole robot, no more and no less.
    expect([...usedNames.bot].sort()).toEqual([...namesOf(gridWorld.actorMethods)].sort());
    expect(gridWorld.actorMethods.map((method) => method.blocklyId).sort()).toEqual(
      Object.keys({ ...ALL_BLOCK_KINDS, ...ALL_SENSORS }).filter((name) => name.startsWith("grid_")).sort(),
    );
    // Everything the editor can build also appears paused somewhere.
    const paused = [...found].flatMap((name) => /^disabled (\w+|sensor:\w+)$/.exec(name)?.[1] ?? []);
    expect(paused).toEqual(
      expect.arrayContaining([
        ...Object.keys(ALL_BLOCK_KINDS),
        ...Object.keys(ALL_SENSORS).map((name) => `sensor:${name}`),
      ]),
    );
    expect([...found].filter((name) => !name.startsWith("disabled ")).sort()).toEqual(
      [
        ...Object.keys(ALL_BLOCK_KINDS),
        ...["number", "string", "boolean", "var", "param_ref", "sensor", "unary", "binary"],
        ...["op:not", "op:-"],
        ...Object.keys(ALL_BINARY_OPS).filter((op) => op !== "-").map((op) => `op:${op}`),
        ...Object.keys(ALL_SENSORS).map((name) => `sensor:${name}`),
      ].sort(),
    );
  }, 30_000);

  it("keeps the structure of 2000 generated expressions, with no parentheses to spare", () => {
    // Values can agree by chance (1 * 2 + 0), so this compares what the parser reads.
    const read = (code: string): string => {
      const stmt = parsePython(code).body[0]!;
      return stmt.kind === "ExprStmt" ? describePython(stmt.expr) : stmt.kind;
    };
    let removable = 0;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const value = new ProgramGenerator(seed).expression();
      const { code } = emitBlocksToPython(program("turtle", [onStart([say(value)])]));
      const line = code.trimEnd().split("\n").at(-1)!.slice("print(".length, -1);
      const expected = describeBlocks(value);
      expect(read(line), line).toBe(expected);
      for (const without of withoutOnePair(line)) {
        if (without.includes("--")) continue; // `-(-3)` is easier to read than `--3`.
        removable += 1;
        let meaning = "syntax error";
        try {
          meaning = read(without);
        } catch {
          // Needed: without the pair this is no longer Python.
        }
        expect(meaning, `${line}\n${without}`).not.toBe(expected);
      }
    }
    expect(removable).toBeGreaterThan(500);
  }, 30_000);

  describe("contract: made equal by the generated code", () => {
    const codeOf = (doc: BlockProgramDocument): readonly string[] =>
      expectEquivalent(doc).emission.code.trimEnd().split("\n");

    it("sets stage size and pen width, unless the program picks its own width first", () => {
      expect(codeOf(program("turtle", [onStart([forward(num(5))])]))).toEqual([
        "from werkstatt import Turtle",
        "",
        "t = Turtle(width=600, height=460)",
        "t.set_width(3)",
        "",
        "t.forward(5)",
      ]);
      const ownWidth = block({ kind: "turtle_width", width: num(8) });
      expect(codeOf(program("turtle", [onStart([ownWidth, forward(num(5))])]))).not.toContain(
        "t.set_width(3)",
      );
      expect(codeOf(program("turtle", [onStart([forward(num(5)), ownWidth])]))).toContain(
        "t.set_width(3)",
      );
    });

    it("joins text and numbers with str()", () => {
      const code = codeOf(
        program("turtle", [
          onStart([
            set("Punkte", num(4)),
            set("Name", text("Ada")),
            say(bin(bin(ref("Name"), "+", text(": ")), "+", ref("Punkte"))),
            say(bin(bin(ref("Punkte"), "+", num(1)), "+", text(" Punkte"))),
            say(bin(ref("Name"), "+", ref("Name"))),
          ]),
        ]),
      );
      expect(code.slice(-3)).toEqual([
        'print(Name + ": " + str(Punkte))',
        'print(str(Punkte + 1) + " Punkte")',
        "print(Name + Name)",
      ]);
    });

    describe("texts that are first set in a loop, branch or receiver", () => {
      const s = () => ref("s");
      const setText = () => set("s", text("Schritt "));
      const sayNext = () => say(bin(s(), "+", ref("n")));
      const cases: Readonly<Record<string, { doc: BlockProgramDocument; line: string }>> = {
        while_do: {
          doc: program("turtle", [
            onStart([
              set("n", num(0)),
              block({
                kind: "while_do",
                cond: bin(ref("n"), "<", num(2)),
                body: [change("n", num(1)), setText(), sayNext()],
              }),
              say(s()),
            ]),
          ]),
          line: "    print(s + str(n))",
        },
        repeat: {
          doc: program("turtle", [
            onStart([set("n", num(2)), repeat(ref("n"), [setText(), sayNext()]), say(s())]),
          ]),
          line: "    print(s + str(n))",
        },
        if_else: {
          doc: program("turtle", [
            onStart([
              set("n", num(2)),
              block({ kind: "if_else", cond: bool(true), thenBody: [setText(), sayNext()], elseBody: [] }),
              say(s()),
            ]),
          ]),
          line: "    print(s + str(n))",
        },
        broadcast: {
          doc: program("turtle", [
            onStart([set("n", num(2)), broadcast("setup"), sayNext()]),
            onBroadcast("setup", [setText()]),
          ]),
          line: "print(s + str(n))",
        },
      };
      for (const [name, { doc, line }] of Object.entries(cases)) {
        it(name, () => {
          const { emission, python } = expectEquivalent(doc);
          expect(python.stdout).toContain("Schritt 2\n");
          expect(emission.code.split("\n")).toContain(line);
        });
      }

      it("does not start a variable at 0 that a receiver always sets", () => {
        expect(codeOf(cases["broadcast"]!.doc)).not.toContain("s = 0");
      });

      it("keeps the type of a variable that a receiver does not touch", () => {
        const code = codeOf(
          program("turtle", [
            onStart([say(s()), broadcast("zeichne"), setText(), broadcast("zeichne"), say(bin(s(), "+", num(1)))]),
            onBroadcast("zeichne", [forward(num(5))]),
          ]),
        );
        expect(code.at(-1)).toBe("print(s + str(1))");
      });

      it("follows a message that is passed on, and key handlers in any order", () => {
        const passedOn = emitBlocksToPython(
          program("turtle", [
            onStart([set("s", num(5)), broadcast("a"), say(bin(s(), "+", num(1)))]),
            onBroadcast("a", [broadcast("b")]),
            onBroadcast("b", [setText()]),
          ]),
        );
        expect(passedOn.code).toContain("print(s + str(1))");

        const onKey = (key: string, blocks: readonly BlockNode[]): BlockFiber => ({
          id: key,
          trigger: "on_key_pressed",
          key,
          blocks,
        });
        const keys = emitBlocksToPython(
          program("turtle", [
            onStart([set("s", num(5))]),
            onKey("a", [say(bin(s(), "+", num(1)))]),
            onKey("b", [setText()]),
          ]),
        );
        expect(keys.code).toContain("print(add(s, 1))");
      });

      it("handles receivers that call themselves", () => {
        const code = codeOf(
          program("turtle", [
            onStart([set("n", num(3)), broadcast("weiter")]),
            onBroadcast("weiter", [
              change("n", num(-1)),
              block({
                kind: "if_else",
                cond: bin(ref("n"), ">", num(0)),
                thenBody: [broadcast("weiter")],
                elseBody: [set("s", text("Ende ")), sayNext()],
              }),
            ]),
          ]),
        );
        expect(code).toContain("        print(s + str(n))");

        // Never ends, but still has to become readable code.
        const endless = emitBlocksToPython(
          program("turtle", [
            onStart([broadcast("los"), setText(), sayNext()]),
            onBroadcast("los", [broadcast("los")]),
          ]),
        );
        expect(endless.code).toContain("print(s + str(n))");
      });
    });

    it("converts variables that hold a number at one time and a text at another", () => {
      const x = ref("x");
      const swap = (first: ExprNode, second: ExprNode, uses: readonly BlockNode[]): BlockProgramDocument =>
        program("turtle", [
          onStart([set("x", first), repeat(num(2), [...uses, set("x", second)]), ...uses]),
        ]);
      const uses = (): readonly BlockNode[] => [
        say(x),
        say(bin(x, "+", num(1))),
        say(bin(x, "+", x)),
        say(bin(text("x: "), "+", x)),
        say(bin(x, "-", num(1))),
        say(bin(num(2), "*", x)),
        say(neg(x)),
        say(bin(x, "<", num(3))),
        say(bin(x, "==", num(5))),
        say(bin(x, "==", text("5"))),
        say(not(x)),
        say(bin(not(x), "or", bin(x, ">", num(4)))),
        block({ kind: "if_else", cond: x, thenBody: [say(text("ja"))], elseBody: [say(text("nein"))] }),
        set("y", x),
        change("y", x),
        say(ref("y")),
        forward(x),
        repeat(x, [say(text("mal"))]),
        block({ kind: "turtle_width", width: x }),
      ];
      for (const content of ["5", "-2.5", " 7 ", "abc", "", "0", "false", "0x10", "1e1", "Infinity"]) {
        expectEquivalent(swap(num(5), text(content), uses()), `number, then "${content}"`);
        expectEquivalent(swap(text(content), num(5), uses()), `"${content}", then number`);
        expectEquivalent(program("turtle", [onStart([set("x", text(content)), ...uses()])]), `only "${content}"`);
      }
    });

    it("converts only where a value can really be a text", () => {
      const x = () => ref("x");
      const lineOf = (setup: readonly BlockNode[], last: BlockNode): string =>
        codeOf(program("turtle", [onStart([...setup, last])])).at(-1)!;
      const sometimesText = () => [
        block({ kind: "if_else", cond: bool(true), thenBody: [set("x", text("5"))], elseBody: [] }),
      ];
      expect(lineOf([], say(bin(x(), "+", num(1))))).toBe("print(x + 1)");
      expect(lineOf([set("x", text("5"))], say(bin(x(), "+", num(1))))).toBe("print(x + str(1))");
      expect(lineOf(sometimesText(), say(bin(x(), "+", num(1))))).toBe("print(add(x, 1))");
      expect(lineOf(sometimesText(), say(bin(bin(x(), "+", num(1)), "*", num(2))))).toBe(
        "print(to_number(add(x, 1)) * 2)",
      );
      expect(lineOf(sometimesText(), change("x", num(1)))).toBe("x = to_number(x) + 1");
      expect(lineOf([...sometimesText(), change("x", num(1))], change("x", num(1)))).toBe("x += 1");
      expect(lineOf(sometimesText(), say(not(x())))).toBe("print(not is_true(x))");
      expect(codeOf(program("turtle", [onStart([...sometimesText(), forward(x()), say(not(x()))])]))[0]).toBe(
        "from werkstatt import Turtle, is_true, to_number",
      );
      // A variable must not hide one of the functions.
      const { python } = runBoth(
        program("turtle", [onStart([...sometimesText(), set("add", num(3)), say(bin(x(), "+", ref("add")))])]),
      );
      expect(python.stdout).toBe("53\n");
    });

    it("starts variables at 0 exactly when they may be read before they are set", () => {
      const startsAtZero = (blocks: readonly BlockNode[]): boolean =>
        codeOf(program("turtle", [onStart(blocks)])).includes("x = 0");
      const ifElse = (thenBody: readonly BlockNode[], elseBody: readonly BlockNode[]): BlockNode =>
        block({ kind: "if_else", cond: bool(false), thenBody, elseBody });

      expect(startsAtZero([say(ref("x"))])).toBe(true);
      expect(startsAtZero([change("x", num(5))])).toBe(true);
      expect(startsAtZero([ifElse([set("x", num(1))], []), say(ref("x"))])).toBe(true);
      expect(startsAtZero([repeat(ref("y"), [set("x", num(1))]), say(ref("x"))])).toBe(true);
      expect(startsAtZero([set("x", bin(ref("x"), "+", num(1)))])).toBe(true);

      expect(startsAtZero([set("x", num(1)), change("x", num(5))])).toBe(false);
      expect(startsAtZero([ifElse([set("x", num(1))], [set("x", num(2))]), say(ref("x"))])).toBe(false);
      expect(startsAtZero([repeat(num(2), [set("x", num(1))]), say(ref("x"))])).toBe(false);
    });

    it("starts a variable at 0 if only one of two broadcasts comes after setting it", () => {
      const startsAtZero = (first: readonly BlockNode[], second: readonly BlockNode[]): boolean =>
        codeOf(
          program("turtle", [
            onStart([
              block({
                kind: "if_else",
                cond: bool(false),
                thenBody: [...first, broadcast("zeige")],
                elseBody: [...second, broadcast("zeige")],
              }),
            ]),
            onBroadcast("zeige", [say(ref("x"))]),
          ]),
        ).includes("x = 0");
      const setX = () => [set("x", num(1))];
      expect(startsAtZero([], setX())).toBe(true);
      expect(startsAtZero(setX(), [])).toBe(true);
      const setY = () => [set("y", num(1))];
      expect(startsAtZero(setX(), setY())).toBe(true);
      expect(startsAtZero(setY(), setX())).toBe(true);
      expect(startsAtZero(setX(), setX())).toBe(false);
    });

    it("writes only the parentheses that are needed", () => {
      const codeFor = (value: ExprNode): string =>
        codeOf(program("turtle", [onStart([set("a", num(7)), say(value)])])).at(-1)!;
      const a = ref("a");
      const sum = bin(a, "+", num(1));
      const isOne = bin(a, "==", num(1));
      const examples: readonly (readonly [ExprNode, string])[] = [
        [bin(bin(a, "*", num(2)), "+", num(1)), "a * 2 + 1"],
        [bin(sum, "*", num(2)), "(a + 1) * 2"],
        [bin(a, "-", bin(num(5), "-", num(1))), "a - (5 - 1)"],
        [bin(a, "/", bin(num(4), "*", num(2))), "a / (4 * 2)"],
        [bin(bin(a, "%", num(2)), "==", num(0)), "a % 2 == 0"],
        [bin(isOne, "or", bin(sum, "<", num(9))), "a == 1 or a + 1 < 9"],
        [bin(bin(isOne, "or", isOne), "and", isOne), "(a == 1 or a == 1) and a == 1"],
        [bin(isOne, "and", bin(isOne, "and", isOne)), "a == 1 and a == 1 and a == 1"],
        // Without parentheses Python would read a chain: a == 1 and 1 == True.
        [bin(isOne, "==", bool(true)), "(a == 1) == True"],
        [bin(bool(true), "!=", isOne), "True != (a == 1)"],
        [not(isOne), "not a == 1"],
        [bin(not(isOne), "==", isOne), "(not a == 1) == (a == 1)"],
        [not(bin(isOne, "and", isOne)), "not (a == 1 and a == 1)"],
        [bin(not(isOne), "and", isOne), "not a == 1 and a == 1"],
        [neg(sum), "-(a + 1)"],
        [neg(neg(num(-3))), "-(-(-3))"],
        [bin(neg(a), "*", num(-2)), "-a * -2"],
        [bin(text("a: "), "+", bin(a, "*", num(2))), '"a: " + str(a * 2)'],
      ];
      for (const [value, expected] of examples) expect(codeFor(value)).toBe(`print(${expected})`);
      const even = block({
        kind: "if_else",
        cond: bin(bin(a, "%", num(2)), "==", num(0)),
        thenBody: [],
        elseBody: [],
      });
      expect(codeOf(program("turtle", [onStart([set("a", num(7)), even])]))).toContain("if a % 2 == 0:");
    });

    it("restores the pen colour after a filled area", () => {
      const code = codeOf(
        program("turtle", [
          onStart([
            block({ kind: "turtle_color", color: "#D55E00" }),
            block({ kind: "turtle_fill", color: "#56B4E9", body: [forward(num(20))] }),
            forward(num(20)),
          ]),
        ]),
      );
      expect(code.slice(-4)).toEqual([
        't.set_color("#D55E00")',
        'with t.fill("#56B4E9"):',
        "    t.forward(20)",
        "t.forward(20)",
      ]);
    });

    it("calls every receiver of a broadcast and lets them change shared variables", () => {
      const code = codeOf(
        program("turtle", [
          onStart([set("n", num(1)), broadcast("Los!")]),
          onBroadcast("Los!", [change("n", num(41))], "eins"),
          onBroadcast("Los!", [say(text("zwei"))], "zwei"),
          onBroadcast("Los?", [say(text("nie"))], "drei"),
        ]),
      );
      expect(code.slice(4)).toEqual([
        "",
        "def on_event_Los_():",
        "    global n",
        "    n += 41",
        "",
        "def on_event_Los__2():",
        '    print("zwei")',
        "",
        "def on_event_Los__3():",
        '    print("nie")',
        "",
        "n = 1",
        "on_event_Los_()",
        "on_event_Los__2()",
      ]);
    });

    it("does nothing for a broadcast without receivers and for blocks of the other stage", () => {
      const code = codeOf(
        program("grid", [
          onStart([
            broadcast("Hallo"),
            block({ kind: "turtle_fill", color: "red", body: [say(text("nie"))] }),
            say(sensor("turtle_x")),
          ]),
        ]),
      );
      expect(code.slice(-3)).toEqual([
        "pass  # Nachricht „Hallo“: kein Skript reagiert darauf",
        "pass  # Turtle-Baustein: wirkt in der Gitterwelt nicht",
        "print(0)",
      ]);
    });

    it("turns paused blocks into comments that change nothing else", () => {
      const paused = (node: BlockNode): BlockNode => ({ ...node, disabled: true });
      const code = codeOf(
        program("turtle", [
          onStart([
            paused(block({ kind: "turtle_color", color: "red" })),
            block({ kind: "turtle_width", width: num(5) }),
            paused(set("x", text("eins\nimport os"))),
            repeat(num(2), [
              paused(
                block({
                  kind: "if_else",
                  cond: bool(true),
                  thenBody: [forward(num(10))],
                  elseBody: [broadcast("Los"), paused(say(text("b")))],
                }),
              ),
            ]),
            say(bin(ref("x"), "+", num(1))),
            broadcast("Los"),
          ]),
          onBroadcast("Los", [paused(change("y", num(1)))]),
        ]),
      );
      // `x` is never a text and `y` never changes: no `add`, no `str`, no `global`, no pen width.
      expect(code).toEqual([
        "from werkstatt import Turtle",
        "",
        "t = Turtle(width=600, height=460)",
        "x = 0",
        "",
        "def on_event_Los():",
        "    # (deaktiviert) Ändere y um 1",
        "    pass",
        "",
        "# (deaktiviert) Stiftfarbe Eigene Farbe (red)",
        "t.set_width(5)",
        "# (deaktiviert) Setze x auf eins import os",
        "for _ in range(2):",
        "    # (deaktiviert) Wenn wahr dann",
        "    #     Gehe 10 vor",
        "    # Sonst",
        "    #     Sende Signal Los",
        "    #     Sage b",
        "    pass",
        "print(x + 1)",
        "on_event_Los()",
      ]);
    });

    it("keeps variables apart that would share a name with each other or with the turtle", () => {
      const doc = program("turtle", [
        onStart([
          set("t", num(1)),
          set("länge", num(2)),
          set("laenge", num(3)),
          set("print", num(4)),
          forward(bin(ref("länge"), "+", ref("laenge"))),
          say(ref("t")),
        ]),
      ]);
      const { blocks, python } = runBoth(doc);
      expect(python.exitStatus).toBe("ok");
      expect(commandsWithoutAnchors(python.stagePackets)).toEqual(commandsWithoutAnchors(blocks.packets));
      expect(python.stdout).toBe("1\n");
      expect(python.finalLocals).toMatchObject({ t_var: "1", laenge: "2", laenge_2: "3", print_var: "4" });
    });

    describe("custom procedures (`oide.blocks.v2`, #154 & #169)", () => {
      it("runs parameterless procedures (Haus / Häuserstraße) identically in Blocks and Python", () => {
        const hausProc: ProcedureDefinition = {
          id: "proc-haus",
          name: "Haus",
          params: [],
          body: [
            repeat(num(4), [forward(num(40)), block({ kind: "turtle_turn_left", deg: num(90) })]),
            block({ kind: "turtle_turn_left", deg: num(90) }),
            forward(num(40)),
            block({ kind: "turtle_turn_right", deg: num(30) }),
            forward(num(40)),
            block({ kind: "turtle_turn_right", deg: num(120) }),
            forward(num(40)),
            block({ kind: "turtle_turn_right", deg: num(30) }),
            forward(num(40)),
            block({ kind: "turtle_turn_left", deg: num(90) }),
          ],
        };
        const strasseProc: ProcedureDefinition = {
          id: "proc-strasse",
          name: "Häuserstraße",
          params: [],
          body: [
            repeat(num(3), [
              callProc("proc-haus"),
              block({ kind: "turtle_pen", down: false }),
              forward(num(55)),
              block({ kind: "turtle_pen", down: true }),
            ]),
          ],
        };
        const doc = program(
          "turtle",
          [onStart([callProc("proc-strasse"), say(text("Straße fertig!"))])],
          undefined,
          [hausProc, strasseProc],
        );
        const { emission } = expectEquivalent(doc, "Häuserstraße");
        expect(emission.code).toContain("def Haus():");
        expect(emission.code).toContain("def Haeuserstrasse():");
        expect(emission.code.indexOf("def Haus():")).toBeLessThan(
          emission.code.indexOf("Haeuserstrasse()"),
        );
      });

      it("runs parameterized Turtle Vieleck(seiten, laenge) identically in Blocks and Python", () => {
        const vieleckProc: ProcedureDefinition = {
          id: "proc-vieleck",
          name: "Vieleck",
          params: [
            { id: "p-seiten", name: "seiten", type: "number" },
            { id: "p-laenge", name: "laenge", type: "number" },
          ],
          body: [
            repeat(paramRef("p-seiten"), [
              forward(paramRef("p-laenge")),
              block({
                kind: "turtle_turn_left",
                deg: bin(num(360), "/", paramRef("p-seiten")),
              }),
            ]),
          ],
        };
        const doc = program(
          "turtle",
          [
            onStart([
              callProc("proc-vieleck", { "p-seiten": num(3), "p-laenge": num(60) }),
              callProc("proc-vieleck", { "p-seiten": num(4), "p-laenge": num(50) }),
              callProc("proc-vieleck", { "p-seiten": num(6), "p-laenge": num(40) }),
            ]),
          ],
          undefined,
          [vieleckProc],
        );
        const { emission } = expectEquivalent(doc, "Vieleck(seiten, laenge)");
        expect(emission.code).toContain("def Vieleck(seiten, laenge):");
        expect(emission.code).toContain("    for _ in range(seiten):");
        expect(emission.code).toContain("Vieleck(6, 40)");
      });

      it("runs parameterized GridWorld procedures with number & boolean params identically", () => {
        const schrittFolgeProc: ProcedureDefinition = {
          id: "proc-folge",
          name: "SchrittFolge",
          params: [
            { id: "p-anzahl", name: "anzahl", type: "number" },
            { id: "p-markieren", name: "markieren", type: "boolean" },
          ],
          body: [
            repeat(paramRef("p-anzahl"), [
              block({
                kind: "if_else",
                cond: paramRef("p-markieren"),
                thenBody: [block({ kind: "grid_mark" })],
                elseBody: [],
              }),
              block({
                kind: "if_else",
                cond: sensor("grid_front_clear"),
                thenBody: [block({ kind: "grid_move" })],
                elseBody: [block({ kind: "grid_turn_right" })],
              }),
            ]),
          ],
        };
        const doc = program(
          "grid",
          [
            onStart([
              callProc("proc-folge", { "p-anzahl": num(2), "p-markieren": bool(true) }),
              callProc("proc-folge", { "p-anzahl": num(1), "p-markieren": bool(false) }),
              say(sensor("grid_is_marked")),
            ]),
          ],
          TEST_LEVEL,
          [schrittFolgeProc],
        );
        const { emission } = expectEquivalent(doc, "GridWorld SchrittFolge");
        expect(emission.code).toContain("def SchrittFolge(anzahl, markieren):");
        expect(emission.code).toContain("SchrittFolge(2, True)");
        expect(emission.code).toContain("SchrittFolge(1, False)");
      });

      it("keeps local parameter scope, recursion, global mutations, and empty bodies equivalent", () => {
        const emptyProc: ProcedureDefinition = {
          id: "proc-leer",
          name: "Leer",
          params: [],
          body: [],
        };
        const recProc: ProcedureDefinition = {
          id: "proc-rec",
          name: "Countdown",
          params: [
            { id: "p-n", name: "n", type: "number" },
            { id: "p-t", name: "t", type: "string" },
          ],
          body: [
            change("n", num(1)), // mutates global `n` even though parameter is also named `n`!
            say(bin(paramRef("p-t"), "+", paramRef("p-n"))),
            forward(bin(paramRef("p-n"), "*", num(10))),
            block({
              kind: "if_else",
              cond: bin(paramRef("p-n"), ">", num(1)),
              thenBody: [
                callProc("proc-rec", {
                  "p-n": bin(paramRef("p-n"), "-", num(1)),
                  "p-t": paramRef("p-t"),
                }),
              ],
              elseBody: [],
            }),
            say(paramRef("p-n")),
          ],
        };
        const doc = program(
          "turtle",
          [
            onStart([
              set("n", num(10)),
              callProc("proc-leer"),
              callProc("proc-rec", { "p-n": num(3), "p-t": text("Tiefe: ") }),
              say(ref("n")),
            ]),
          ],
          undefined,
          [emptyProc, recProc],
        );
        const { emission, blocks } = expectEquivalent(doc, "recursion + shadowing + empty");
        expect(blocks.stdout).toEqual(["Tiefe: 3", "Tiefe: 2", "Tiefe: 1", "1", "2", "3", "13"]);
        expect(emission.code).toContain("def Leer():\n    pass");
        // Parameter `n` and `t` are disambiguated so neither clashes with `global n` or Turtle `t`!
        expect(emission.code).toContain("def Countdown(n_param, t_param):");
        expect(emission.code).toContain("    global n");
      });

      it("keeps colon-containing procedure and parameter ids isolated in Python scope analysis", () => {
        // Without nested maps, `${proc.id}:${param.id}` would collide on "a:b:c"!
        const procA: ProcedureDefinition = {
          id: "a",
          name: "Erste",
          params: [{ id: "b:c", name: "zahl", type: "number" }],
          body: [forward(paramRef("b:c")), say(bin(paramRef("b:c"), "+", num(1)))],
        };
        const procAB: ProcedureDefinition = {
          id: "a:b",
          name: "Zweite",
          params: [{ id: "c", name: "wort", type: "string" }],
          body: [say(bin(paramRef("c"), "+", num(2)))],
        };
        const doc = program(
          "turtle",
          [
            onStart([
              callProc("a", { "b:c": num(15) }),
              callProc("a:b", { c: text("Nr ") }),
            ]),
          ],
          undefined,
          [procA, procAB],
        );
        const { emission } = expectEquivalent(doc, "colon ids");
        expect(emission.code).toContain("def Erste(zahl):");
        expect(emission.code).toContain("    print(zahl + 1)");
        expect(emission.code).toContain("def Zweite(wort):");
        expect(emission.code).toContain("    print(wort + str(2))");
      });
    });
  });

  // These are the documented differences. If one of them disappears, update the contract on
  // `emitBlocksToPython` together with the test.
  describe("contract: deliberately different", () => {
    const sayBoth = (value: ExprNode) => {
      const { blocks, python } = runBoth(program("turtle", [onStart([say(value)])]));
      return {
        blocks: blocks.stdout.join("\n"),
        python: python.exitStatus === "ok" ? python.stdout.trimEnd() : python.diagnostics[0]!.messageDe,
      };
    };

    it("prints numbers and truth values the way each language does", () => {
      expect(sayBoth(bin(num(6), "/", num(3)))).toEqual({ blocks: "2", python: "2.0" });
      expect(sayBoth(bin(num(10), "/", num(3)))).toEqual({
        blocks: "3.333",
        python: "3.3333333333333335",
      });
      expect(sayBoth(bin(num(1), "<", num(2)))).toEqual({ blocks: "true", python: "True" });
    });

    it("stops Python at the block that divides by 0, while Blocks goes on with 0", () => {
      for (const op of ["/", "%"] as const) {
        const division = set("x", bin(num(5), op, num(0)));
        const { blocks, emission, python } = runBoth(
          program("turtle", [onStart([division, say(ref("x"))])]),
        );
        expect(blocks.terminatedReason).toBe("completed");
        expect(blocks.stdout).toEqual(["0"]);
        expect(python.exitStatus).toBe("runtime_error");
        expect(python.diagnostics[0]!.messageDe).toContain("durch Null");
        expect(emission.lineToBlockId[python.diagnostics[0]!.line]).toBe(division.id);
      }
    });

    it("gives the remainder of negative numbers the sign each language uses", () => {
      expect(sayBoth(bin(num(-7), "%", num(3)))).toEqual({ blocks: "-1", python: "2" });
      expect(sayBoth(bin(num(7), "%", num(3)))).toEqual({ blocks: "1", python: "1" });
    });

    it("treats truth values as numbers only in Python", () => {
      expect(sayBoth(bin(bool(true), "==", num(1)))).toEqual({ blocks: "false", python: "True" });
      expect(sayBoth(bin(num(3), "and", num(5)))).toEqual({ blocks: "true", python: "5" });
      // A variable that was never set is 0, which is not "false" in Blocks.
      expect(sayBoth(bin(ref("nie"), "==", bool(false)))).toEqual({ blocks: "false", python: "True" });
    });

    it("runs scripts one after the other instead of interleaved", () => {
      const count = (name: string): readonly BlockNode[] =>
        [1, 2].map((n) => say(text(`${name}${n}`)));
      const twoStarts = runBoth(
        program("turtle", [onStart(count("a"), "a"), onStart(count("b"), "b")]),
      );
      expect(twoStarts.blocks.stdout).toEqual(["a1", "b1", "a2", "b2"]);
      expect(twoStarts.python.stdout).toBe("a1\na2\nb1\nb2\n");

      const sender = runBoth(
        program("turtle", [
          onStart([broadcast("los"), ...count("Sender ")]),
          onBroadcast("los", count("Empfänger ")),
        ]),
      );
      expect(sender.blocks.stdout).toEqual(["Empfänger 1", "Sender 1", "Empfänger 2", "Sender 2"]);
      expect(sender.python.stdout).toBe("Empfänger 1\nEmpfänger 2\nSender 1\nSender 2\n");

      const twoReceivers = runBoth(
        program("turtle", [
          onStart([broadcast("los")]),
          onBroadcast("los", count("a"), "a"),
          onBroadcast("los", count("b"), "b"),
        ]),
      );
      expect(twoReceivers.blocks.stdout).toEqual(["a1", "b1", "a2", "b2"]);
      expect(twoReceivers.python.stdout).toBe("a1\na2\nb1\nb2\n");
    });

    it("defines key handlers without calling them", () => {
      const { emission } = expectEquivalent(
        program("turtle", [
          { id: "hoch", trigger: "on_key_pressed", key: "ArrowUp", blocks: [change("n", num(1))] },
          onStart([forward(num(5))]),
        ]),
      );
      expect(emission.code).toContain("def on_key_ArrowUp():\n    global n\n    n += 1\n");
    });

    it("stops Blocks recursion cleanly at MAX_CALL_DEPTH = 32 while Python uses its own recursion limit", () => {
      const doc = program(
        "turtle",
        [onStart([callProc("proc-inf")])],
        undefined,
        [
          {
            id: "proc-inf",
            name: "Endlos",
            params: [],
            body: [callProc("proc-inf")],
          },
        ],
      );
      const { blocks, python } = runBoth(doc);
      expect(blocks.terminatedReason).toBe("error");
      expect(blocks.error).toContain(String(MAX_CALL_DEPTH));
      expect(python.exitStatus).toBe("call_depth_exceeded");
    });
  });
});
