import type { SourceAnchor } from "@oide/contracts/stage-protocol";
import type { BlockNode, ExprNode } from "./ast.js";
import type { BlocksLoopProgress, BlocksRunResult, BlocksTraceFrame } from "./vm.js";

/**
 * Pure timeline & inspection helpers shared by `BlocksWorkspaceView` and unit tests (#151).
 * Zero DOM, zero CSS, zero Preact — safe inside `@oide/edu-modules/blocks/core`.
 */

export type BlocksExecutionMode = "inspect" | "play" | "instant";

export type BlocksPlaybackSpeed = 0.25 | 0.5 | 1;

export const BLOCKS_PLAYBACK_SPEEDS: readonly BlocksPlaybackSpeed[] = [0.25, 0.5, 1];

/** Base interval in ms for 1× playback speed (comfortable to follow spotlight + stage). */
export const BLOCKS_BASE_STEP_MS = 300;

export function playbackIntervalMs(speed: BlocksPlaybackSpeed): number {
  return Math.round(BLOCKS_BASE_STEP_MS / speed);
}

/**
 * Timeline cursor convention:
 * - `0` = PRIMM start state (`initSeq`), before the first block executes (`activeFrame = null`).
 * - `1..trace.length` = state right after `trace[cursor - 1]` executed.
 */
export function clampTimelineCursor(cursor: number, stepCount: number): number {
  if (!Number.isFinite(cursor) || stepCount <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(stepCount, Math.floor(cursor)));
}

export function getFrameAtCursor(
  run: BlocksRunResult | null,
  cursor: number,
): BlocksTraceFrame | null {
  if (run === null) {
    return null;
  }
  const clamped = clampTimelineCursor(cursor, run.trace.length);
  return clamped > 0 ? (run.trace[clamped - 1] ?? null) : null;
}

/** Exact stage sequence number to pass into `<StageViewport seekSeq={...} />`. */
export function getStageSeqForCursor(
  run: BlocksRunResult | null,
  fallbackInitSeq: number,
  cursor: number,
): number {
  if (run === null) {
    return fallbackInitSeq;
  }
  const frame = getFrameAtCursor(run, cursor);
  return frame !== null ? frame.stageSeq : run.initSeq;
}

/**
 * Collects variable names referenced inside a block's expressions (or modified by `set_var` / `change_var`)
 * so inline live chips can display current values directly on the active block.
 */
export function collectBlockVarNames(block: BlockNode): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  };
  const visitExpr = (expr: ExprNode): void => {
    switch (expr.kind) {
      case "var":
        add(expr.name);
        break;
      case "unary":
        visitExpr(expr.arg);
        break;
      case "binary":
        visitExpr(expr.left);
        visitExpr(expr.right);
        break;
      case "number":
      case "string":
      case "boolean":
      case "sensor":
        break;
    }
  };

  switch (block.kind) {
    case "set_var":
      add(block.name);
      visitExpr(block.value);
      break;
    case "change_var":
      add(block.name);
      visitExpr(block.delta);
      break;
    case "repeat":
      visitExpr(block.times);
      break;
    case "if_else":
    case "while_do":
      visitExpr(block.cond);
      break;
    case "say":
      visitExpr(block.text);
      break;
    case "turtle_forward":
    case "turtle_backward":
      visitExpr(block.steps);
      break;
    case "turtle_turn_right":
    case "turtle_turn_left":
      visitExpr(block.deg);
      break;
    case "turtle_width":
      visitExpr(block.width);
      break;
    case "broadcast":
    case "turtle_pen":
    case "turtle_color":
    case "turtle_fill":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
    case "grid_unmark":
      break;
  }

  return out;
}

export interface StageBackJumpMatch {
  readonly stepIndex: number;
  readonly cursor: number;
  readonly blockId: string;
  readonly loopProgress?: BlocksLoopProgress;
}

/**
 * Maps a stage click (`SourceAnchor` + optional exact command `seq`) back to the exact
 * `BlocksTraceFrame` — including the specific loop iteration that drew that segment or visited that cell.
 */
export function findTraceStepForStageHit(
  run: BlocksRunResult,
  anchor: SourceAnchor,
  hitSeq?: number,
  currentCursor?: number,
): StageBackJumpMatch | null {
  const { trace, initSeq } = run;
  if (trace.length === 0) {
    return null;
  }

  // 1. Exact command-sequence match -> finds the exact loop iteration!
  if (hitSeq !== undefined && Number.isFinite(hitSeq)) {
    let fallbackRangeIdx = -1;
    for (let i = 0; i < trace.length; i += 1) {
      const frame = trace[i]!;
      const prevSeq = i === 0 ? initSeq : trace[i - 1]!.stageSeq;
      if (hitSeq > prevSeq && hitSeq <= frame.stageSeq) {
        if (anchor.blockId === undefined || frame.blockId === anchor.blockId) {
          return {
            stepIndex: i,
            cursor: i + 1,
            blockId: frame.blockId,
            ...(frame.loopProgress !== undefined ? { loopProgress: frame.loopProgress } : {}),
          };
        }
        if (fallbackRangeIdx === -1) {
          fallbackRangeIdx = i;
        }
      }
    }
    if (fallbackRangeIdx >= 0) {
      const frame = trace[fallbackRangeIdx]!;
      return {
        stepIndex: fallbackRangeIdx,
        cursor: fallbackRangeIdx + 1,
        blockId: anchor.blockId ?? frame.blockId,
        ...(frame.loopProgress !== undefined ? { loopProgress: frame.loopProgress } : {}),
      };
    }
  }

  // 2. Fallback by blockId: prefer the latest execution at or before `currentCursor`, else last occurrence
  if (anchor.blockId !== undefined) {
    const searchLimit =
      currentCursor !== undefined && currentCursor > 0
        ? Math.min(trace.length - 1, currentCursor - 1)
        : trace.length - 1;
    for (let i = searchLimit; i >= 0; i -= 1) {
      const frame = trace[i]!;
      if (frame.blockId === anchor.blockId) {
        return {
          stepIndex: i,
          cursor: i + 1,
          blockId: frame.blockId,
          ...(frame.loopProgress !== undefined ? { loopProgress: frame.loopProgress } : {}),
        };
      }
    }
    for (let i = trace.length - 1; i >= 0; i -= 1) {
      const frame = trace[i]!;
      if (frame.blockId === anchor.blockId) {
        return {
          stepIndex: i,
          cursor: i + 1,
          blockId: frame.blockId,
          ...(frame.loopProgress !== undefined ? { loopProgress: frame.loopProgress } : {}),
        };
      }
    }
  }

  return null;
}
