/**
 * Source-Line Python Debugger & Watch Helpers (Issue #121).
 *
 * Pure clean-room helper functions operating on `PythonTraceFrame[]` from the
 * Diffkurs Python VM. Computes variable diffs for forward and backward steps,
 * breakpoint continuation indices, watch-variable timelines, and mobile source
 * previews. Zero DOM dependencies, zero browser storage.
 */

import type { PythonTraceFrame } from "./vm.js";

export type PythonVarChangeStatus = "created" | "changed" | "unchanged";

export interface PythonVariableDiff {
  readonly name: string;
  readonly previousValue: string | null;
  readonly currentValue: string;
  readonly status: PythonVarChangeStatus;
}

export interface PythonWatchEntry {
  readonly stepNumber: number;
  readonly line: number;
  readonly value: string;
  readonly changed: boolean;
}

export interface PythonSourcePreviewLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly isActive: boolean;
  readonly hasBreakpoint: boolean;
}

/**
 * Computes variable changes at `currentIndex` across `frames`, comparing each
 * variable against its most recent prior value even across function calls.
 */
export function diffPythonTraceAt(
  frames: readonly PythonTraceFrame[],
  currentIndex: number,
): readonly PythonVariableDiff[] {
  if (currentIndex < 0 || currentIndex >= frames.length) {
    return [];
  }
  const currFrame = frames[currentIndex]!;
  if (currentIndex === 0) {
    return Object.entries(currFrame.locals).map(([name, currentValue]) => ({
      name,
      previousValue: null,
      currentValue,
      status: "unchanged" as const,
    }));
  }

  return Object.entries(currFrame.locals).map(([name, currentValue]) => {
    let prevValue: string | null = null;
    for (let i = currentIndex - 1; i >= 0; i -= 1) {
      const f = frames[i]!;
      if (Object.prototype.hasOwnProperty.call(f.locals, name)) {
        prevValue = f.locals[name]!;
        break;
      }
    }
    if (prevValue === null) {
      return {
        name,
        previousValue: null,
        currentValue,
        status: "created" as const,
      };
    }
    if (prevValue !== currentValue) {
      return {
        name,
        previousValue: prevValue,
        currentValue,
        status: "changed" as const,
      };
    }
    return {
      name,
      previousValue: prevValue,
      currentValue,
      status: "unchanged" as const,
    };
  });
}

/**
 * Computes variable changes between `prevFrame` and `currFrame` for synchronized
 * forward & backward step highlighting.
 */
export function diffPythonTraceFrames(
  prevFrame: PythonTraceFrame | null,
  currFrame: PythonTraceFrame | null,
): readonly PythonVariableDiff[] {
  if (currFrame === null) {
    return [];
  }
  const prevLocals = prevFrame?.locals ?? {};
  const entries = Object.entries(currFrame.locals);
  return entries.map(([name, currentValue]) => {
    const hasPrev = Object.prototype.hasOwnProperty.call(prevLocals, name);
    if (!hasPrev) {
      return {
        name,
        previousValue: null,
        currentValue,
        status: prevFrame !== null ? "created" : "unchanged",
      };
    }
    const previousValue = prevLocals[name]!;
    if (previousValue !== currentValue) {
      return {
        name,
        previousValue,
        currentValue,
        status: "changed",
      };
    }
    return {
      name,
      previousValue,
      currentValue,
      status: "unchanged",
    };
  });
}

/**
 * Finds the next trace frame index whose `line` is in `breakpoints`, or falls
 * back to the last frame (`frames.length - 1`) when no breakpoint is hit.
 */
export function findNextPythonBreakpointIndex(
  frames: readonly PythonTraceFrame[],
  currentIndex: number,
  breakpoints: ReadonlySet<number>,
): number {
  if (frames.length === 0) {
    return -1;
  }
  const start = Math.max(0, currentIndex + 1);
  if (breakpoints.size > 0) {
    for (let i = start; i < frames.length; i += 1) {
      if (breakpoints.has(frames[i]!.line)) {
        return i;
      }
    }
  }
  return frames.length - 1;
}

/**
 * Builds the value history of a watched variable up to `currentIndex`.
 */
export function buildPythonWatchTimeline(
  frames: readonly PythonTraceFrame[],
  currentIndex: number,
  watchName: string,
): readonly PythonWatchEntry[] {
  const trimmed = watchName.trim();
  if (trimmed.length === 0 || currentIndex < 0 || frames.length === 0) {
    return [];
  }
  const limit = Math.min(frames.length - 1, currentIndex);
  const result: PythonWatchEntry[] = [];
  let prevValue: string | null = null;

  for (let i = 0; i <= limit; i += 1) {
    const frame = frames[i]!;
    if (!Object.prototype.hasOwnProperty.call(frame.locals, trimmed)) {
      continue;
    }
    const val = frame.locals[trimmed]!;
    const changed = prevValue !== null && prevValue !== val;
    result.push({
      stepNumber: i + 1,
      line: frame.line,
      value: val,
      changed,
    });
    prevValue = val;
  }
  return result;
}

/**
 * Extracts a compact source preview around `activeLine` for mobile step display.
 */
export function extractPythonSourcePreviewLines(
  source: string,
  activeLine: number | null,
  breakpoints: ReadonlySet<number>,
  radius = 1,
): readonly PythonSourcePreviewLine[] {
  if (activeLine === null || activeLine < 1) {
    return [];
  }
  const allLines = source.replace(/\r\n/g, "\n").split("\n");
  if (activeLine > allLines.length) {
    return [];
  }
  const start = Math.max(1, activeLine - radius);
  const end = Math.min(allLines.length, activeLine + radius);
  const lines: PythonSourcePreviewLine[] = [];
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    lines.push({
      lineNumber: lineNo,
      text: allLines[lineNo - 1] ?? "",
      isActive: lineNo === activeLine,
      hasBreakpoint: breakpoints.has(lineNo),
    });
  }
  return lines;
}
