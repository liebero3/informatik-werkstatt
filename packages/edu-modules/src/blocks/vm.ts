import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  GridWorldEngine,
  OKABE_ITO_PALETTE,
  TurtleEngine,
  type GridDirectionName,
  type GridRobot,
  type GridWorldDocument,
  type TurtleSnapshot,
} from "@oide/stage/core";
import {
  defaultExprForParamType,
  parseBlockProgram,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureDefinition,
} from "./ast.js";
import { withoutDisabledBlocks } from "./operations.js";

/**
 * 100% isomorphic multi-fiber cooperative AST-VM for Blocks (`oide.blocks.v1` / `oide.blocks.v2`).
 * Zero DOM, zero Preact, zero `eval`, zero `node:*`.
 */

export const MAX_ACTIVE_FIBERS = 32;
export const MAX_STEPS = 2000;
export const MAX_LOOPS_PER_BLOCK = 2000;
export const MAX_STRING_LENGTH = 8192;
export const MAX_CALL_DEPTH = 32;

class BlocksRuntimeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlocksRuntimeLimitError";
  }
}

/** Stage and pen a block program starts with. Generated code sets the same values explicitly. */
export const BLOCKS_TURTLE_START = { width: 600, height: 460, penWidth: 3 } as const;

export type BlockValue = number | string | boolean;

export interface BlocksCallStackEntry {
  readonly procedureId: string;
  readonly procedureName: string;
  readonly callBlockId: string;
  readonly locals: Readonly<Record<string, BlockValue>>;
}

export interface BlocksTraceFrame {
  readonly stepIndex: number;
  readonly fiberId: string;
  readonly blockId: string;
  readonly stageSeq: number;
  readonly vars: Readonly<Record<string, BlockValue>>;
  readonly callStack: readonly BlocksCallStackEntry[];
  readonly activeFrameLocals: Readonly<Record<string, BlockValue>>;
  readonly stdout: readonly string[];
  readonly error?: string;
}

export interface BlocksVmOptions {
  /** Maximum execution steps (capped at `MAX_STEPS = 2000`). Useful for deterministic time-travel replay. */
  readonly maxSteps?: number;
  /** Optional simulated keys pressed at startup to trigger `on_key_pressed` fibers. */
  readonly pressedKeys?: readonly string[];
  /** Optional filename used in `SourceAnchor.file`. @default "program.blocks.json" */
  readonly sourceFile?: string;
}

export interface BlocksRunResult {
  readonly mode: "turtle" | "grid";
  readonly packets: readonly CommandBatchPacket[];
  readonly trace: readonly BlocksTraceFrame[];
  readonly finalVars: Readonly<Record<string, BlockValue>>;
  readonly stdout: readonly string[];
  readonly stepsExecuted: number;
  readonly terminatedReason: "completed" | "max_steps" | "error";
  readonly error?: string;
  readonly turtleSnapshot?: TurtleSnapshot;
  readonly turtleState?: {
    readonly x: number;
    readonly y: number;
    readonly heading: number;
    readonly isPenDown: boolean;
  };
  readonly gridState?: {
    readonly robotX: number;
    readonly robotY: number;
    readonly robotDir: GridDirectionName;
    readonly inventory: number;
    readonly isOnGoal: boolean;
    readonly steps: number;
    readonly collisions: number;
  };
}

type FiberFrame =
  | { readonly kind: "seq"; readonly blocks: readonly BlockNode[]; index: number }
  | {
      readonly kind: "repeat";
      readonly blockId: string;
      readonly body: readonly BlockNode[];
      remaining: number;
    }
  | {
      readonly kind: "while";
      readonly blockId: string;
      readonly cond: ExprNode;
      readonly body: readonly BlockNode[];
      iterations: number;
    }
  | {
      readonly kind: "fill_end";
      readonly blockId: string;
      readonly prevColor: number;
    }
  | {
      readonly kind: "call";
      readonly callBlockId: string;
      readonly procedureId: string;
      readonly procedureName: string;
      readonly locals: ReadonlyMap<string, BlockValue>;
      readonly localsByDisplayName: Readonly<Record<string, BlockValue>>;
    };

interface ActiveFiber {
  readonly id: string;
  readonly stack: FiberFrame[];
}

/** Level used by grid programs that do not bring their own `gridMap`. */
export const DEFAULT_GRID_MAP: GridWorldDocument = {
  schema: "oide.gridworld.v1",
  title: "Standard-Gitter",
  cols: 6,
  rows: 6,
  theme: "clean",
  cells: [
    "S....G",
    "......",
    "......",
    "......",
    "......",
    "......",
  ].flatMap((row) =>
    [...row].map((ch) =>
      ch === "S"
        ? { tile: "start" as const }
        : ch === "G"
          ? { tile: "goal" as const }
          : { tile: "floor" as const },
    ),
  ),
  actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
};

function toNumber(value: BlockValue): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toBoolean(value: BlockValue): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0 && !Number.isNaN(value);
  }
  return value.length > 0 && value !== "false" && value !== "0";
}

function toDisplayString(value: BlockValue): string {
  if (typeof value === "number") {
    const rounded = Math.round(value * 1000) / 1000;
    return Object.is(rounded, -0) ? "0" : String(rounded);
  }
  return String(value);
}

function snapshotVars(vars: Map<string, BlockValue>): Readonly<Record<string, BlockValue>> {
  const out = Object.create(null) as Record<string, BlockValue>;
  for (const [k, v] of vars.entries()) {
    out[k] = v;
  }
  return out;
}

const EMPTY_LOCALS: Readonly<Record<string, BlockValue>> = Object.freeze(
  Object.create(null) as Record<string, BlockValue>,
);

function getActiveCallFrame(
  stack: readonly FiberFrame[],
): Extract<FiberFrame, { readonly kind: "call" }> | null {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const frame = stack[i]!;
    if (frame.kind === "call") {
      return frame;
    }
  }
  return null;
}

function countCallDepth(stack: readonly FiberFrame[]): number {
  let depth = 0;
  for (const frame of stack) {
    if (frame.kind === "call") {
      depth += 1;
    }
  }
  return depth;
}

function snapshotCallStack(stack: readonly FiberFrame[]): {
  readonly callStack: readonly BlocksCallStackEntry[];
  readonly activeFrameLocals: Readonly<Record<string, BlockValue>>;
} {
  const callStack: BlocksCallStackEntry[] = [];
  for (const frame of stack) {
    if (frame.kind === "call") {
      callStack.push({
        procedureId: frame.procedureId,
        procedureName: frame.procedureName,
        callBlockId: frame.callBlockId,
        locals: frame.localsByDisplayName,
      });
    }
  }
  return {
    callStack,
    activeFrameLocals: callStack.length > 0 ? callStack[callStack.length - 1]!.locals : EMPTY_LOCALS,
  };
}

/**
 * Deterministic Multi-Fiber AST-VM for `oide.blocks.v1` and `oide.blocks.v2`.
 */
export class BlocksVm {
  run(input: BlockProgramDocument | string, options: BlocksVmOptions = {}): BlocksRunResult {
    const doc = withoutDisabledBlocks(parseBlockProgram(input));
    const stepLimit =
      options.maxSteps !== undefined && Number.isFinite(options.maxSteps)
        ? Math.max(0, Math.min(MAX_STEPS, Math.floor(options.maxSteps)))
        : MAX_STEPS;
    const sourceFile = options.sourceFile ?? "program.blocks.json";

    const packets: CommandBatchPacket[] = [];
    let turtle: TurtleEngine | null = null;
    let grid: GridWorldEngine | null = null;
    let robot: GridRobot | null = null;
    let stageSeq = 0;

    if (doc.mode === "turtle") {
      turtle = new TurtleEngine({
        width: BLOCKS_TURTLE_START.width,
        height: BLOCKS_TURTLE_START.height,
        background: OKABE_ITO_PALETTE.WHITE,
        initialColor: OKABE_ITO_PALETTE.BLUE,
        initialWidth: BLOCKS_TURTLE_START.penWidth,
        onBatch: (pkt) => packets.push(pkt),
      });
      stageSeq = 2; // InitStage + TurtleSpawn
    } else {
      const map = doc.gridMap ?? DEFAULT_GRID_MAP;
      grid = new GridWorldEngine(map, {
        onBatch: (pkt) => packets.push(pkt),
      });
      robot = grid.robot();
      stageSeq = 2 + map.actors.length; // InitStage + GridInit + actor spawns
    }

    const vars = new Map<string, BlockValue>();
    const proceduresById = new Map<string, ProcedureDefinition>(
      (doc.procedures ?? []).map((proc) => [proc.id, proc]),
    );
    const stdout: string[] = [];
    const trace: BlocksTraceFrame[] = [];
    const activeFibers: ActiveFiber[] = [];
    let fiberSpawnCounter = 0;
    let nextSourceId = 1;

    const spawnFiber = (fiber: BlockFiber): void => {
      if (activeFibers.length >= MAX_ACTIVE_FIBERS) {
        return;
      }
      fiberSpawnCounter += 1;
      const runtimeId = fiberSpawnCounter === 1 ? fiber.id : `${fiber.id}#${fiberSpawnCounter}`;
      activeFibers.push({
        id: runtimeId,
        stack: [{ kind: "seq", blocks: fiber.blocks, index: 0 }],
      });
    };

    const pressedSet = new Set(options.pressedKeys ?? []);
    for (const fiber of doc.fibers) {
      if (fiber.trigger === "on_start") {
        spawnFiber(fiber);
      } else if (
        fiber.trigger === "on_key_pressed" &&
        fiber.key !== undefined &&
        pressedSet.has(fiber.key)
      ) {
        spawnFiber(fiber);
      }
    }

    const setAnchor = (blockId: string): void => {
      const anchor: SourceAnchor = {
        sourceId: nextSourceId++,
        file: sourceFile,
        line: 0,
        blockId,
      };
      turtle?.setSourceAnchor(anchor);
      grid?.setSourceAnchor(anchor);
    };

    const evalExpr = (expr: ExprNode, fiberStack: readonly FiberFrame[]): BlockValue => {
      switch (expr.kind) {
        case "number":
          return expr.value;
        case "string":
          if (expr.value.length > MAX_STRING_LENGTH) {
            throw new BlocksRuntimeLimitError(
              `Maximale Zeichenkettenlänge überschritten (max. ${MAX_STRING_LENGTH} Zeichen).`,
            );
          }
          return expr.value;
        case "boolean":
          return expr.value;
        case "var":
          return vars.get(expr.name) ?? 0;
        case "param_ref": {
          const activeCall = getActiveCallFrame(fiberStack);
          if (activeCall === null) {
            throw new BlocksRuntimeLimitError(
              "Parameter kann nur innerhalb eines eigenen Bausteins verwendet werden.",
            );
          }
          if (!activeCall.locals.has(expr.paramId)) {
            throw new BlocksRuntimeLimitError(
              `Parameter „${expr.paramId}“ gehört nicht zum Baustein „${activeCall.procedureName}“.`,
            );
          }
          return activeCall.locals.get(expr.paramId)!;
        }
        case "unary": {
          const val = evalExpr(expr.arg, fiberStack);
          if (expr.op === "-") {
            return -toNumber(val);
          }
          return !toBoolean(val);
        }
        case "binary": {
          if (expr.op === "and") {
            return (
              toBoolean(evalExpr(expr.left, fiberStack)) &&
              toBoolean(evalExpr(expr.right, fiberStack))
            );
          }
          if (expr.op === "or") {
            return (
              toBoolean(evalExpr(expr.left, fiberStack)) ||
              toBoolean(evalExpr(expr.right, fiberStack))
            );
          }
          const left = evalExpr(expr.left, fiberStack);
          const right = evalExpr(expr.right, fiberStack);
          switch (expr.op) {
            case "+":
              if (typeof left === "string" || typeof right === "string") {
                const leftStr = toDisplayString(left);
                const rightStr = toDisplayString(right);
                if (leftStr.length + rightStr.length > MAX_STRING_LENGTH) {
                  throw new BlocksRuntimeLimitError(
                    `Maximale Zeichenkettenlänge überschritten (max. ${MAX_STRING_LENGTH} Zeichen).`,
                  );
                }
                return `${leftStr}${rightStr}`;
              }
              return toNumber(left) + toNumber(right);
            case "-":
              return toNumber(left) - toNumber(right);
            case "*":
              return toNumber(left) * toNumber(right);
            case "/": {
              const denom = toNumber(right);
              return denom === 0 ? 0 : toNumber(left) / denom;
            }
            case "%": {
              const denom = toNumber(right);
              return denom === 0 ? 0 : toNumber(left) % denom;
            }
            case "==":
              return left === right || (typeof left === "number" && typeof right === "number" && left === right);
            case "!=":
              return left !== right;
            case "<":
              return toNumber(left) < toNumber(right);
            case "<=":
              return toNumber(left) <= toNumber(right);
            case ">":
              return toNumber(left) > toNumber(right);
            case ">=":
              return toNumber(left) >= toNumber(right);
          }
          return 0;
        }
        case "sensor": {
          switch (expr.sensor) {
            case "turtle_x":
              return turtle ? Math.round(turtle.x * 1000) / 1000 : 0;
            case "turtle_y":
              return turtle ? Math.round(turtle.y * 1000) / 1000 : 0;
            case "turtle_heading":
              return turtle ? Math.round(turtle.heading * 1000) / 1000 : 0;
            case "grid_front_clear":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isFrontClear();
            case "grid_left_clear":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isLeftClear();
            case "grid_right_clear":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isRightClear();
            case "grid_on_item":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isOnItem();
            case "grid_on_goal":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isOnGoal();
            case "grid_is_marked":
              if (robot === null) return false;
              stageSeq += 1;
              return robot.isMarked();
          }
        }
      }
    };

    let stepsExecuted = 0;
    let rrCursor = 0;
    let terminatedReason: "completed" | "max_steps" | "error" = "completed";
    let runtimeError: string | undefined;

    while (activeFibers.length > 0 && stepsExecuted < stepLimit) {
      if (rrCursor >= activeFibers.length) {
        rrCursor = 0;
      }
      const fiber = activeFibers[rrCursor]!;

      // Pop completed frames until we find an executable step or finish the fiber
      let executedBlockId: string | null = null;
      let stepError: string | undefined;

      while (fiber.stack.length > 0 && executedBlockId === null) {
        const top = fiber.stack[fiber.stack.length - 1]!;

        if (top.kind === "call") {
          fiber.stack.pop();
          continue;
        }

        if (top.kind === "fill_end") {
          fiber.stack.pop();
          if (turtle !== null) {
            setAnchor(top.blockId);
            turtle.endFill();
            turtle.setColor(top.prevColor);
            stageSeq += 1;
          }
          continue;
        }

        if (top.kind === "repeat") {
          if (top.remaining <= 0) {
            fiber.stack.pop();
            continue;
          }
          top.remaining -= 1;
          fiber.stack.push({ kind: "seq", blocks: top.body, index: 0 });
          continue;
        }

        if (top.kind === "while") {
          setAnchor(top.blockId);
          if (top.iterations >= MAX_LOOPS_PER_BLOCK) {
            fiber.stack.pop();
            stepError = `Schleifen-Limit erreicht (max. ${MAX_LOOPS_PER_BLOCK} Durchläufe).`;
            executedBlockId = top.blockId;
            break;
          }
          let condVal: boolean;
          try {
            condVal = toBoolean(evalExpr(top.cond, fiber.stack));
          } catch (err) {
            fiber.stack.pop();
            stepError = err instanceof Error ? err.message : String(err);
            executedBlockId = top.blockId;
            break;
          }
          if (!condVal) {
            fiber.stack.pop();
            executedBlockId = top.blockId;
            break;
          }
          top.iterations += 1;
          fiber.stack.push({ kind: "seq", blocks: top.body, index: 0 });
          executedBlockId = top.blockId;
          break;
        }

        // top.kind === "seq"
        if (top.index >= top.blocks.length) {
          fiber.stack.pop();
          continue;
        }

        const node = top.blocks[top.index]!;
        top.index += 1;
        executedBlockId = node.id;
        setAnchor(node.id);

        try {
        switch (node.kind) {
          case "repeat": {
            const rawTimes = Math.floor(toNumber(evalExpr(node.times, fiber.stack)));
            const clamped = Math.max(0, Math.min(MAX_LOOPS_PER_BLOCK, rawTimes));
            if (clamped > 0 && node.body.length > 0) {
              fiber.stack.push({
                kind: "repeat",
                blockId: node.id,
                body: node.body,
                remaining: clamped,
              });
            }
            break;
          }
          case "if_else": {
            const cond = toBoolean(evalExpr(node.cond, fiber.stack));
            const branch = cond ? node.thenBody : node.elseBody;
            if (branch.length > 0) {
              fiber.stack.push({ kind: "seq", blocks: branch, index: 0 });
            }
            break;
          }
          case "while_do": {
            fiber.stack.push({
              kind: "while",
              blockId: node.id,
              cond: node.cond,
              body: node.body,
              iterations: 0,
            });
            break;
          }
          case "set_var": {
            vars.set(node.name, evalExpr(node.value, fiber.stack));
            break;
          }
          case "change_var": {
            const prev = toNumber(vars.get(node.name) ?? 0);
            const delta = toNumber(evalExpr(node.delta, fiber.stack));
            vars.set(node.name, prev + delta);
            break;
          }
          case "say": {
            const text = toDisplayString(evalExpr(node.text, fiber.stack));
            stdout.push(text);
            break;
          }
          case "broadcast": {
            for (const candidate of doc.fibers) {
              if (
                candidate.trigger === "on_broadcast" &&
                candidate.eventName === node.eventName
              ) {
                spawnFiber(candidate);
              }
            }
            break;
          }
          case "call_procedure": {
            const proc = proceduresById.get(node.procedureId);
            if (proc === undefined) {
              throw new BlocksRuntimeLimitError(
                `Eigener Baustein „${node.procedureId}“ wurde nicht gefunden.`,
              );
            }
            if (countCallDepth(fiber.stack) >= MAX_CALL_DEPTH) {
              throw new BlocksRuntimeLimitError(
                `Maximale Aufruftiefe (${MAX_CALL_DEPTH}) erreicht — prüfe auf Endlosrekursion in „${proc.name}“.`,
              );
            }
            const locals = new Map<string, BlockValue>();
            const localsByDisplayName = Object.create(null) as Record<string, BlockValue>;
            for (const param of proc.params) {
              const argExpr = Object.hasOwn(node.args, param.id)
                ? node.args[param.id]!
                : defaultExprForParamType(param.type);
              const val = evalExpr(argExpr, fiber.stack);
              locals.set(param.id, val);
              const displayKey = Object.hasOwn(localsByDisplayName, param.name)
                ? `${param.name} (${param.id})`
                : param.name;
              localsByDisplayName[displayKey] = val;
            }
            fiber.stack.push({
              kind: "call",
              callBlockId: node.id,
              procedureId: proc.id,
              procedureName: proc.name,
              locals,
              localsByDisplayName,
            });
            if (proc.body.length > 0) {
              fiber.stack.push({ kind: "seq", blocks: proc.body, index: 0 });
            }
            break;
          }
          case "turtle_forward": {
            if (turtle !== null) {
              turtle.forward(toNumber(evalExpr(node.steps, fiber.stack)));
              stageSeq += 1;
            }
            break;
          }
          case "turtle_backward": {
            if (turtle !== null) {
              turtle.backward(toNumber(evalExpr(node.steps, fiber.stack)));
              stageSeq += 1;
            }
            break;
          }
          case "turtle_turn_right": {
            if (turtle !== null) {
              turtle.right(toNumber(evalExpr(node.deg, fiber.stack)));
              stageSeq += 1;
            }
            break;
          }
          case "turtle_turn_left": {
            if (turtle !== null) {
              turtle.left(toNumber(evalExpr(node.deg, fiber.stack)));
              stageSeq += 1;
            }
            break;
          }
          case "turtle_pen": {
            if (turtle !== null) {
              if (node.down) {
                turtle.penDown();
              } else {
                turtle.penUp();
              }
            }
            break;
          }
          case "turtle_color": {
            turtle?.setColor(node.color);
            break;
          }
          case "turtle_width": {
            turtle?.setWidth(toNumber(evalExpr(node.width, fiber.stack)));
            break;
          }
          case "turtle_fill": {
            if (turtle !== null) {
              const prevColor = turtle.penColor;
              turtle.setColor(node.color);
              turtle.beginFill();
              stageSeq += 1;
              fiber.stack.push({
                kind: "fill_end",
                blockId: node.id,
                prevColor,
              });
              if (node.body.length > 0) {
                fiber.stack.push({ kind: "seq", blocks: node.body, index: 0 });
              }
            }
            break;
          }
          case "grid_move": {
            if (robot !== null) {
              robot.move();
              stageSeq += 1;
            }
            break;
          }
          case "grid_turn_left": {
            if (robot !== null) {
              robot.turnLeft();
              stageSeq += 1;
            }
            break;
          }
          case "grid_turn_right": {
            if (robot !== null) {
              robot.turnRight();
              stageSeq += 1;
            }
            break;
          }
          case "grid_pick_up": {
            if (robot !== null) {
              if (robot.pickUp()) {
                stageSeq += 1;
              }
            }
            break;
          }
          case "grid_put_down": {
            if (robot !== null) {
              if (robot.putDown()) {
                stageSeq += 1;
              }
            }
            break;
          }
          case "grid_mark": {
            if (robot !== null) {
              robot.mark();
              stageSeq += 1;
            }
            break;
          }
          case "grid_unmark": {
            if (robot !== null) {
              robot.unmark();
              stageSeq += 1;
            }
            break;
          }
        }
        } catch (err) {
          stepError = err instanceof Error ? err.message : String(err);
          break;
        }
      }

      if (executedBlockId !== null) {
        const { callStack, activeFrameLocals } = snapshotCallStack(fiber.stack);
        trace.push({
          stepIndex: stepsExecuted,
          fiberId: fiber.id,
          blockId: executedBlockId,
          stageSeq,
          vars: snapshotVars(vars),
          callStack,
          activeFrameLocals,
          stdout: stdout.slice(),
          ...(stepError !== undefined ? { error: stepError } : {}),
        });
        stepsExecuted += 1;
        if (stepError !== undefined) {
          runtimeError = stepError;
          terminatedReason = "error";
          break;
        }
      }

      if (fiber.stack.length === 0) {
        activeFibers.splice(rrCursor, 1);
      } else {
        rrCursor = (rrCursor + 1) % activeFibers.length;
      }
    }

    if (terminatedReason === "completed" && activeFibers.length > 0 && stepsExecuted >= stepLimit) {
      terminatedReason = "max_steps";
    }

    turtle?.flush();
    grid?.flush();

    return {
      mode: doc.mode,
      packets,
      trace,
      finalVars: snapshotVars(vars),
      stdout,
      stepsExecuted,
      terminatedReason,
      ...(runtimeError !== undefined ? { error: runtimeError } : {}),
      ...(turtle !== null
        ? {
            turtleSnapshot: turtle.snapshot(),
            turtleState: {
              x: turtle.x,
              y: turtle.y,
              heading: turtle.heading,
              isPenDown: turtle.isPenDown,
            },
          }
        : {}),
      ...(robot !== null && grid !== null
        ? {
            gridState: {
              robotX: robot.x,
              robotY: robot.y,
              robotDir: robot.dir,
              inventory: robot.inventory,
              isOnGoal: grid.getCell(robot.x, robot.y).tile === "goal",
              steps: robot.steps,
              collisions: robot.collisions,
            },
          }
        : {}),
    };
  }
}

/**
 * Convenience wrapper around `BlocksVm.run`.
 */
export function runBlocksProgram(
  input: BlockProgramDocument | string,
  options?: BlocksVmOptions,
): BlocksRunResult {
  return new BlocksVm().run(input, options);
}
