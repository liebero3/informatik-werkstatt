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
  parseBlockProgram,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import { withoutDisabledBlocks } from "./operations.js";

/**
 * 100% isomorphic multi-fiber cooperative AST-VM for Kl. 6 Blocks (`oide.blocks.v1`).
 * Zero DOM, zero Preact, zero `eval`, zero `node:*`.
 */

export const MAX_ACTIVE_FIBERS = 32;
export const MAX_STEPS = 2000;
export const MAX_LOOPS_PER_BLOCK = 2000;
export const MAX_STRING_LENGTH = 8192;

class BlocksRuntimeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlocksRuntimeLimitError";
  }
}

/** Stage and pen a block program starts with. Generated code sets the same values explicitly. */
export const BLOCKS_TURTLE_START = { width: 600, height: 460, penWidth: 3 } as const;

export type BlockValue = number | string | boolean;

export type BlocksDiagnosticCode =
  | "wall_collision"
  | "max_steps"
  | "empty_loop_body"
  | "division_by_zero"
  | "uninitialized_var";

export interface BlocksLoopProgress {
  readonly current: number;
  readonly total?: number;
}

export interface BlocksRuntimeDiagnosticEvent {
  readonly code: BlocksDiagnosticCode;
  readonly blockId: string;
  readonly stepIndex: number;
  readonly detail?: string;
}

export interface BlocksVarDiff {
  readonly name: string;
  readonly previous: BlockValue | undefined;
  readonly current: BlockValue;
  readonly changed: boolean;
  readonly formattedDe: string;
}

export interface BlocksTraceFrame {
  readonly stepIndex: number;
  readonly fiberId: string;
  readonly blockId: string;
  readonly stageSeq: number;
  readonly vars: Readonly<Record<string, BlockValue>>;
  readonly stdout: readonly string[];
  readonly error?: string;
  readonly loopProgress?: BlocksLoopProgress;
  readonly activeLoops?: Readonly<Record<string, BlocksLoopProgress>>;
  readonly branchTaken?: boolean;
  readonly changedVars?: readonly string[];
  readonly prevVars?: Readonly<Record<string, BlockValue>>;
  readonly diagnosticCode?: BlocksDiagnosticCode;
  readonly diagnosticDetail?: string;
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
  /** Sequence number right after stage initialization, before the first block runs (PRIMM start state). */
  readonly initSeq: number;
  readonly packets: readonly CommandBatchPacket[];
  readonly trace: readonly BlocksTraceFrame[];
  readonly finalVars: Readonly<Record<string, BlockValue>>;
  readonly stdout: readonly string[];
  readonly stepsExecuted: number;
  readonly terminatedReason: "completed" | "max_steps" | "error";
  readonly error?: string;
  readonly diagnostics: readonly BlocksRuntimeDiagnosticEvent[];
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

export interface BlocksInitialStageState {
  readonly mode: "turtle" | "grid";
  readonly initSeq: number;
  readonly packets: readonly CommandBatchPacket[];
}

type FiberFrame =
  | { readonly kind: "seq"; readonly blocks: readonly BlockNode[]; index: number }
  | {
      readonly kind: "repeat";
      readonly blockId: string;
      readonly body: readonly BlockNode[];
      readonly total: number;
      current: number;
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

/** Formats a live block value cleanly for German Kl. 6 badges and HUD chips. */
export function formatBlockValueDe(value: BlockValue): string {
  if (typeof value === "boolean") {
    return value ? "wahr" : "falsch";
  }
  if (typeof value === "number") {
    const rounded = Math.round(value * 1000) / 1000;
    const normalized = Object.is(rounded, -0) ? 0 : rounded;
    return String(normalized).replace("-", "−").replace(".", ",");
  }
  return value;
}

/** Formats a single variable value or transition (`44 → 52`) for live chips and tables. */
export function formatVarDiffDe(
  previous: BlockValue | undefined,
  current: BlockValue,
  changed: boolean,
): string {
  if (changed && previous !== undefined) {
    return `${formatBlockValueDe(previous)} → ${formatBlockValueDe(current)}`;
  }
  return formatBlockValueDe(current);
}

/** Computes variable diffs for a single trace frame using its recorded `changedVars` & `prevVars`. */
export function diffFrameVars(frame: BlocksTraceFrame | null): readonly BlocksVarDiff[] {
  if (frame === null) {
    return [];
  }
  const changedSet = new Set(frame.changedVars ?? []);
  const prevVars = frame.prevVars;
  const out: BlocksVarDiff[] = [];
  for (const [name, current] of Object.entries(frame.vars)) {
    const changed = changedSet.has(name);
    const previous =
      prevVars !== undefined && Object.hasOwn(prevVars, name) ? prevVars[name] : undefined;
    out.push({
      name,
      previous,
      current,
      changed,
      formattedDe: formatVarDiffDe(previous, current, changed),
    });
  }
  return out;
}

/** Computes variable diffs at `stepIndex` across a trace (comparing against `stepIndex - 1` when present). */
export function diffTraceFrameVars(
  trace: readonly BlocksTraceFrame[],
  stepIndex: number,
): readonly BlocksVarDiff[] {
  const frame = trace[stepIndex] ?? null;
  if (frame === null) {
    return [];
  }
  const prevFrame = stepIndex > 0 ? (trace[stepIndex - 1] ?? null) : null;
  const changedSet = new Set(frame.changedVars ?? []);
  const out: BlocksVarDiff[] = [];
  for (const [name, current] of Object.entries(frame.vars)) {
    const prevFromFrame =
      frame.prevVars !== undefined && Object.hasOwn(frame.prevVars, name)
        ? frame.prevVars[name]
        : undefined;
    const prevFromPrior =
      prevFrame !== null && Object.hasOwn(prevFrame.vars, name)
        ? prevFrame.vars[name]
        : undefined;
    const previous = prevFromFrame !== undefined ? prevFromFrame : prevFromPrior;
    const changed = changedSet.has(name) || (previous !== undefined && previous !== current);
    out.push({
      name,
      previous,
      current,
      changed,
      formattedDe: formatVarDiffDe(previous, current, changed),
    });
  }
  return out;
}

function snapshotVars(vars: Map<string, BlockValue>): Readonly<Record<string, BlockValue>> {
  const out = Object.create(null) as Record<string, BlockValue>;
  for (const [k, v] of vars.entries()) {
    out[k] = v;
  }
  return out;
}

function createStageEngines(
  doc: Pick<BlockProgramDocument, "mode" | "gridMap">,
  onBatch: (pkt: CommandBatchPacket) => void,
): {
  readonly turtle: TurtleEngine | null;
  readonly grid: GridWorldEngine | null;
  readonly robot: GridRobot | null;
  readonly initSeq: number;
} {
  if (doc.mode === "turtle") {
    const turtle = new TurtleEngine({
      width: BLOCKS_TURTLE_START.width,
      height: BLOCKS_TURTLE_START.height,
      background: OKABE_ITO_PALETTE.WHITE,
      initialColor: OKABE_ITO_PALETTE.BLUE,
      initialWidth: BLOCKS_TURTLE_START.penWidth,
      onBatch,
    });
    return { turtle, grid: null, robot: null, initSeq: turtle.currentSeq };
  }
  const map = doc.gridMap ?? DEFAULT_GRID_MAP;
  const grid = new GridWorldEngine(map, { onBatch });
  const robot = grid.robot();
  return { turtle: null, grid, robot, initSeq: grid.currentSeq };
}

/**
 * Produces only the initialized stage packets (before any block executes) for PRIMM start state
 * without running the VM.
 */
export function createInitialStagePackets(
  doc: Pick<BlockProgramDocument, "mode" | "gridMap">,
): BlocksInitialStageState {
  const packets: CommandBatchPacket[] = [];
  const { turtle, grid, initSeq } = createStageEngines(doc, (pkt) => packets.push(pkt));
  turtle?.flush();
  grid?.flush();
  return { mode: doc.mode, initSeq, packets };
}

function captureActiveLoops(
  stack: readonly FiberFrame[],
  extra?: { readonly blockId: string; readonly progress: BlocksLoopProgress },
): {
  readonly loopProgress: BlocksLoopProgress | undefined;
  readonly activeLoops: Readonly<Record<string, BlocksLoopProgress>> | undefined;
} {
  let innermost: BlocksLoopProgress | undefined;
  let map: Record<string, BlocksLoopProgress> | undefined;
  for (const frame of stack) {
    if (frame.kind === "repeat" && frame.current > 0) {
      const progress: BlocksLoopProgress = { current: frame.current, total: frame.total };
      innermost = progress;
      map ??= Object.create(null) as Record<string, BlocksLoopProgress>;
      map[frame.blockId] = progress;
    } else if (frame.kind === "while" && frame.iterations > 0) {
      const progress: BlocksLoopProgress = { current: frame.iterations };
      innermost = progress;
      map ??= Object.create(null) as Record<string, BlocksLoopProgress>;
      map[frame.blockId] = progress;
    }
  }
  if (extra !== undefined) {
    innermost = extra.progress;
    map ??= Object.create(null) as Record<string, BlocksLoopProgress>;
    map[extra.blockId] = extra.progress;
  }
  return { loopProgress: innermost, activeLoops: map };
}

function findActiveLoopBlockId(fibers: readonly ActiveFiber[]): string | null {
  for (const fiber of fibers) {
    for (let i = fiber.stack.length - 1; i >= 0; i -= 1) {
      const frame = fiber.stack[i]!;
      if (frame.kind === "while" || frame.kind === "repeat") {
        return frame.blockId;
      }
    }
  }
  return null;
}

/**
 * Deterministic Multi-Fiber AST-VM for `oide.blocks.v1`.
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
    const { turtle, grid, robot, initSeq } = createStageEngines(doc, (pkt) => packets.push(pkt));
    const currentStageSeq = (): number => turtle?.currentSeq ?? grid?.currentSeq ?? initSeq;

    const vars = new Map<string, BlockValue>();
    const stdout: string[] = [];
    const trace: BlocksTraceFrame[] = [];
    const diagnostics: BlocksRuntimeDiagnosticEvent[] = [];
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

    let stepsExecuted = 0;
    let currentStepBlockId = "";
    let stepDiagnosticCode: BlocksDiagnosticCode | undefined;
    let stepDiagnosticDetail: string | undefined;

    const recordStepDiagnostic = (code: BlocksDiagnosticCode, detail?: string): void => {
      if (stepDiagnosticCode === undefined) {
        stepDiagnosticCode = code;
        stepDiagnosticDetail = detail;
      }
      diagnostics.push({
        code,
        blockId: currentStepBlockId,
        stepIndex: stepsExecuted,
        ...(detail !== undefined ? { detail } : {}),
      });
    };

    const evalExpr = (expr: ExprNode): BlockValue => {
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
          if (!vars.has(expr.name)) {
            recordStepDiagnostic("uninitialized_var", expr.name);
            return 0;
          }
          return vars.get(expr.name)!;
        case "unary": {
          const val = evalExpr(expr.arg);
          if (expr.op === "-") {
            return -toNumber(val);
          }
          return !toBoolean(val);
        }
        case "binary": {
          if (expr.op === "and") {
            return toBoolean(evalExpr(expr.left)) && toBoolean(evalExpr(expr.right));
          }
          if (expr.op === "or") {
            return toBoolean(evalExpr(expr.left)) || toBoolean(evalExpr(expr.right));
          }
          const left = evalExpr(expr.left);
          const right = evalExpr(expr.right);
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
              if (denom === 0) {
                recordStepDiagnostic("division_by_zero", "Division durch 0");
                return 0;
              }
              return toNumber(left) / denom;
            }
            case "%": {
              const denom = toNumber(right);
              if (denom === 0) {
                recordStepDiagnostic("division_by_zero", "Rest bei Division durch 0");
                return 0;
              }
              return toNumber(left) % denom;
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
              return robot.isFrontClear();
            case "grid_left_clear":
              if (robot === null) return false;
              return robot.isLeftClear();
            case "grid_right_clear":
              if (robot === null) return false;
              return robot.isRightClear();
            case "grid_on_item":
              if (robot === null) return false;
              return robot.isOnItem();
            case "grid_on_goal":
              if (robot === null) return false;
              return robot.isOnGoal();
            case "grid_is_marked":
              if (robot === null) return false;
              return robot.isMarked();
          }
        }
      }
    };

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
      let stepBranchTaken: boolean | undefined;
      let stepChangedVars: string[] | undefined;
      let stepPrevVars: Record<string, BlockValue> | undefined;
      let extraLoopProgress: { readonly blockId: string; readonly progress: BlocksLoopProgress } | undefined;
      stepDiagnosticCode = undefined;
      stepDiagnosticDetail = undefined;

      const recordVarChange = (name: string, prevValue: BlockValue | undefined): void => {
        stepChangedVars ??= [];
        stepChangedVars.push(name);
        if (prevValue !== undefined) {
          stepPrevVars ??= Object.create(null) as Record<string, BlockValue>;
          stepPrevVars[name] = prevValue;
        }
      };

      while (fiber.stack.length > 0 && executedBlockId === null) {
        const top = fiber.stack[fiber.stack.length - 1]!;

        if (top.kind === "fill_end") {
          fiber.stack.pop();
          if (turtle !== null) {
            currentStepBlockId = top.blockId;
            setAnchor(top.blockId);
            turtle.endFill();
            turtle.setColor(top.prevColor);
            executedBlockId = top.blockId;
            break;
          }
          continue;
        }

        if (top.kind === "repeat") {
          if (top.remaining <= 0) {
            fiber.stack.pop();
            continue;
          }
          top.remaining -= 1;
          top.current += 1;
          fiber.stack.push({ kind: "seq", blocks: top.body, index: 0 });
          continue;
        }

        if (top.kind === "while") {
          currentStepBlockId = top.blockId;
          setAnchor(top.blockId);
          if (top.iterations >= MAX_LOOPS_PER_BLOCK) {
            fiber.stack.pop();
            recordStepDiagnostic("max_steps");
            stepError = `Schleifen-Limit erreicht (max. ${MAX_LOOPS_PER_BLOCK} Durchläufe).`;
            executedBlockId = top.blockId;
            break;
          }
          let condVal: boolean;
          try {
            condVal = toBoolean(evalExpr(top.cond));
          } catch (err) {
            fiber.stack.pop();
            stepError = err instanceof Error ? err.message : String(err);
            executedBlockId = top.blockId;
            break;
          }
          stepBranchTaken = condVal;
          if (!condVal) {
            fiber.stack.pop();
            extraLoopProgress = { blockId: top.blockId, progress: { current: top.iterations } };
            executedBlockId = top.blockId;
            break;
          }
          top.iterations += 1;
          if (top.body.length === 0) {
            recordStepDiagnostic("empty_loop_body");
          }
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
        currentStepBlockId = node.id;
        executedBlockId = node.id;
        setAnchor(node.id);

        try {
          switch (node.kind) {
            case "repeat": {
              const rawTimes = Math.floor(toNumber(evalExpr(node.times)));
              const clamped = Math.max(0, Math.min(MAX_LOOPS_PER_BLOCK, rawTimes));
              extraLoopProgress = { blockId: node.id, progress: { current: 0, total: clamped } };
              if (node.body.length === 0) {
                recordStepDiagnostic("empty_loop_body");
              } else if (clamped > 0) {
                fiber.stack.push({
                  kind: "repeat",
                  blockId: node.id,
                  body: node.body,
                  total: clamped,
                  current: 0,
                  remaining: clamped,
                });
              }
              break;
            }
            case "if_else": {
              const cond = toBoolean(evalExpr(node.cond));
              stepBranchTaken = cond;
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
              executedBlockId = null;
              continue;
            }
            case "set_var": {
              const prevValue = vars.get(node.name);
              const nextValue = evalExpr(node.value);
              vars.set(node.name, nextValue);
              recordVarChange(node.name, prevValue);
              break;
            }
            case "change_var": {
              if (!vars.has(node.name)) {
                recordStepDiagnostic("uninitialized_var", node.name);
              }
              const prevValue = vars.get(node.name);
              const prev = toNumber(prevValue ?? 0);
              const delta = toNumber(evalExpr(node.delta));
              vars.set(node.name, prev + delta);
              recordVarChange(node.name, prevValue);
              break;
            }
            case "say": {
              const text = toDisplayString(evalExpr(node.text));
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
            case "turtle_forward": {
              if (turtle !== null) {
                turtle.forward(toNumber(evalExpr(node.steps)));
              }
              break;
            }
            case "turtle_backward": {
              if (turtle !== null) {
                turtle.backward(toNumber(evalExpr(node.steps)));
              }
              break;
            }
            case "turtle_turn_right": {
              if (turtle !== null) {
                turtle.right(toNumber(evalExpr(node.deg)));
              }
              break;
            }
            case "turtle_turn_left": {
              if (turtle !== null) {
                turtle.left(toNumber(evalExpr(node.deg)));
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
              turtle?.setWidth(toNumber(evalExpr(node.width)));
              break;
            }
            case "turtle_fill": {
              if (turtle !== null) {
                const prevColor = turtle.penColor;
                turtle.setColor(node.color);
                turtle.beginFill();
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
                const moved = robot.move();
                if (!moved) {
                  recordStepDiagnostic("wall_collision");
                }
              }
              break;
            }
            case "grid_turn_left": {
              if (robot !== null) {
                robot.turnLeft();
              }
              break;
            }
            case "grid_turn_right": {
              if (robot !== null) {
                robot.turnRight();
              }
              break;
            }
            case "grid_pick_up": {
              if (robot !== null) {
                robot.pickUp();
              }
              break;
            }
            case "grid_put_down": {
              if (robot !== null) {
                robot.putDown();
              }
              break;
            }
            case "grid_mark": {
              if (robot !== null) {
                robot.mark();
              }
              break;
            }
            case "grid_unmark": {
              if (robot !== null) {
                robot.unmark();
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
        const { loopProgress, activeLoops } = captureActiveLoops(fiber.stack, extraLoopProgress);
        trace.push({
          stepIndex: stepsExecuted,
          fiberId: fiber.id,
          blockId: executedBlockId,
          stageSeq: currentStageSeq(),
          vars: snapshotVars(vars),
          stdout: stdout.slice(),
          ...(stepError !== undefined ? { error: stepError } : {}),
          ...(loopProgress !== undefined ? { loopProgress } : {}),
          ...(activeLoops !== undefined ? { activeLoops } : {}),
          ...(stepBranchTaken !== undefined ? { branchTaken: stepBranchTaken } : {}),
          ...(stepChangedVars !== undefined ? { changedVars: stepChangedVars } : {}),
          ...(stepPrevVars !== undefined ? { prevVars: stepPrevVars } : {}),
          ...(stepDiagnosticCode !== undefined ? { diagnosticCode: stepDiagnosticCode } : {}),
          ...(stepDiagnosticDetail !== undefined ? { diagnosticDetail: stepDiagnosticDetail } : {}),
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
      if (stepLimit >= MAX_STEPS && trace.length > 0) {
        const lastIdx = trace.length - 1;
        const lastFrame = trace[lastIdx]!;
        const loopBlockId = findActiveLoopBlockId(activeFibers) ?? lastFrame.blockId;
        diagnostics.push({
          code: "max_steps",
          blockId: loopBlockId,
          stepIndex: lastIdx,
        });
        if (lastFrame.diagnosticCode === undefined) {
          trace[lastIdx] = { ...lastFrame, diagnosticCode: "max_steps" };
        }
      }
    }

    turtle?.flush();
    grid?.flush();

    return {
      mode: doc.mode,
      initSeq,
      packets,
      trace,
      finalVars: snapshotVars(vars),
      stdout,
      stepsExecuted,
      terminatedReason,
      ...(runtimeError !== undefined ? { error: runtimeError } : {}),
      diagnostics,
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
