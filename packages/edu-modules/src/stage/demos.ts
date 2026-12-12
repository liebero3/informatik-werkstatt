import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  GridWorldEngine,
  OKABE_ITO_PALETTE,
  TurtleEngine,
  type GridWorldDocument,
} from "@oide/stage/core";

export type StageDemoId = "koch" | "polygon" | "grid-maze";

export interface StageDemoDescriptor {
  readonly id: StageDemoId;
  readonly labelDe: string;
  readonly run: () => readonly CommandBatchPacket[];
}

function runKochSnowflakeDemo(): readonly CommandBatchPacket[] {
  const packets: CommandBatchPacket[] = [];
  const turtle = new TurtleEngine({
    width: 600,
    height: 460,
    initialColor: OKABE_ITO_PALETTE.BLUE,
    initialWidth: 2,
    onBatch: (packet) => packets.push(packet),
  });

  const koch = (length: number, depth: number): void => {
    if (depth === 0) {
      turtle.setSourceAnchor({ file: "KochSnowflake.java", line: 12 });
      turtle.forward(length);
      return;
    }
    const third = length / 3;
    koch(third, depth - 1);
    turtle.left(60);
    koch(third, depth - 1);
    turtle.right(120);
    koch(third, depth - 1);
    turtle.left(60);
    koch(third, depth - 1);
  };

  turtle.penUp();
  turtle.jumpTo(-150, 86);
  turtle.penDown();

  const colors = [
    OKABE_ITO_PALETTE.BLUE,
    OKABE_ITO_PALETTE.BLUISH_GREEN,
    OKABE_ITO_PALETTE.REDDISH_PURPLE,
  ] as const;

  for (let side = 0; side < 3; side += 1) {
    turtle.setColor(colors[side]!);
    turtle.setSourceAnchor({ file: "KochSnowflake.java", line: 24 + side });
    koch(300, 3);
    turtle.right(120);
  }

  turtle.flush();
  return packets;
}

function runRegularPolygonDemo(): readonly CommandBatchPacket[] {
  const packets: CommandBatchPacket[] = [];
  const turtle = new TurtleEngine({
    width: 600,
    height: 460,
    initialColor: OKABE_ITO_PALETTE.ORANGE,
    initialWidth: 2.5,
    onBatch: (packet) => packets.push(packet),
  });

  const palette = [
    OKABE_ITO_PALETTE.BLUE,
    OKABE_ITO_PALETTE.ORANGE,
    OKABE_ITO_PALETTE.BLUISH_GREEN,
    OKABE_ITO_PALETTE.VERMILION,
    OKABE_ITO_PALETTE.REDDISH_PURPLE,
    OKABE_ITO_PALETTE.SKY_BLUE,
  ] as const;

  const sides = 6;
  const layers = 6;
  for (let layer = 0; layer < layers; layer += 1) {
    const sideLen = 40 + layer * 22;
    turtle.setColor(palette[layer % palette.length]!);
    turtle.penUp();
    turtle.jumpTo(-sideLen / 2, -(sideLen * Math.sqrt(3)) / 2);
    turtle.penDown();
    for (let i = 0; i < sides; i += 1) {
      turtle.setSourceAnchor({ file: "Polygon.java", line: 10 + i });
      turtle.forward(sideLen);
      turtle.left(360 / sides);
    }
  }

  turtle.flush();
  return packets;
}

function runGridMazeDemo(): readonly CommandBatchPacket[] {
  const packets: CommandBatchPacket[] = [];
  const doc: GridWorldDocument = {
    schema: "oide.gridworld.v1",
    title: "Roboter-Labyrinth",
    cols: 8,
    rows: 6,
    theme: "clean",
    cells: [
      { tile: "start" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "wall" }, { tile: "goal" },
      { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" },
      { tile: "floor" }, { tile: "floor", items: 1 }, { tile: "floor" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor", items: 1 }, { tile: "floor" }, { tile: "floor" },
      { tile: "floor" }, { tile: "wall" }, { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "floor" },
      { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" },
      { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" },
    ],
    actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
  };

  const world = new GridWorldEngine(doc, {
    onBatch: (packet) => packets.push(packet),
  });
  const bot = world.robot("bot");

  // Step through the maze toward the goal while marking visited cells with heat & step numbers
  let stepNum = 1;
  const walk = (steps: number): void => {
    for (let i = 0; i < steps; i += 1) {
      world.setHeat(bot.x, bot.y, Math.min(1, stepNum / 14));
      world.setLabel(bot.x, bot.y, String(stepNum));
      stepNum += 1;
      bot.move();
    }
  };

  walk(1); // (1,0)
  bot.turnRight(); // south
  walk(2); // (1,2)
  bot.turnLeft(); // east
  walk(2); // (3,2)
  bot.turnLeft(); // north
  walk(2); // (3,0)
  bot.turnRight(); // east
  walk(2); // (5,0)
  bot.turnRight(); // south
  walk(2); // (5,2)
  bot.turnLeft(); // east
  walk(2); // (7,2)
  bot.turnLeft(); // north
  walk(2); // (7,0) -> Goal!
  world.setLabel(bot.x, bot.y, "★");

  world.flush();
  return packets;
}

export const BUILTIN_STAGE_DEMOS: readonly StageDemoDescriptor[] = [
  {
    id: "koch",
    labelDe: "Turtle: Koch-Schneeflocke",
    run: runKochSnowflakeDemo,
  },
  {
    id: "polygon",
    labelDe: "Turtle: Regelmäßige Vielecke",
    run: runRegularPolygonDemo,
  },
  {
    id: "grid-maze",
    labelDe: "GridWorld: Roboter-Labyrinth",
    run: runGridMazeDemo,
  },
];
