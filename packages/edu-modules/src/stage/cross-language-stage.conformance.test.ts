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
  TurtleEngine,
  computePixelDiff,
  decodeCommandBatch,
  directionNameToCode,
  parseGridWorldV1,
  type GridTileName,
  type GridWorldDocument,
  type TurtleSegment,
} from "@oide/stage/core";
import { HeadlessStage } from "@oide/stage/headless";
import { BLOCKS_SCHEMA_VERSION, type BlockProgramDocument } from "../blocks/ast.js";
import { runBlocksProgram } from "../blocks/vm.js";
import { runPython } from "../python/vm.js";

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
