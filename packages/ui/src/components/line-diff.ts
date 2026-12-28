export type LineDiffKind = "equal" | "add" | "remove";

export interface LineDiffEntry {
  readonly kind: LineDiffKind;
  readonly text: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
}

export interface LineDiffResult {
  readonly lines: readonly LineDiffEntry[];
  readonly addedCount: number;
  readonly removedCount: number;
  readonly unchangedCount: number;
  /** True when the LCS cap was exceeded and a safe linear-time fallback diff was emitted. */
  readonly truncated: boolean;
}

/** Maximum combined line budget for exact LCS DP before falling back to linear diff. */
export const MAX_LCS_DIFF_LINES = 2000;
/** Maximum DP cell count (`m * n`) to guarantee bounded memory (< ~2 MB) and < 5 ms runtime. */
const MAX_LCS_DP_CELLS = 400_000;

function splitLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  return text.split(/\r?\n/);
}

/**
 * Pure zero-dependency LCS line diff with prefix/suffix trimming and a strict
 * line/cell cap (`maxLines <= 2000`, `m * n <= 400_000`) so adversarial or very
 * large files fall back cleanly to a linear-time diff without hanging.
 */
export function computeLineDiff(
  before: string,
  after: string,
  maxLines: number = MAX_LCS_DIFF_LINES,
): LineDiffResult {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  if (oldLines.length === 0 && newLines.length === 0) {
    return {
      lines: [],
      addedCount: 0,
      removedCount: 0,
      unchangedCount: 0,
      truncated: false,
    };
  }

  // 1. Trim identical prefix and suffix in O(n) to shrink DP work on real edits.
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const oldMidStart = prefixLen;
  const oldMidEnd = oldLines.length - suffixLen;
  const newMidStart = prefixLen;
  const newMidEnd = newLines.length - suffixLen;

  const m = oldMidEnd - oldMidStart;
  const n = newMidEnd - newMidStart;

  const result: LineDiffEntry[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  for (let i = 0; i < prefixLen; i += 1) {
    result.push({
      kind: "equal",
      text: oldLines[i]!,
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    });
    unchangedCount += 1;
  }

  let truncated = false;

  if (m === 0 && n === 0) {
    // Identical files
  } else if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
    }
  } else if (oldLines.length + newLines.length > maxLines || m * n > MAX_LCS_DP_CELLS) {
    // Safe linear-time fallback when line cap or DP cell budget is exceeded.
    truncated = true;
    for (let i = 0; i < m; i += 1) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
    }
    for (let j = 0; j < n; j += 1) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
    }
  } else {
    // Exact bottom-up LCS DP using flat Int32Array
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i -= 1) {
      const oldLine = oldLines[oldMidStart + i]!;
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldLine === newLines[newMidStart + j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      const oldLine = oldLines[oldMidStart + i]!;
      const newLine = newLines[newMidStart + j]!;
      if (oldLine === newLine) {
        result.push({
          kind: "equal",
          text: oldLine,
          oldLineNumber: oldMidStart + i + 1,
          newLineNumber: newMidStart + j + 1,
        });
        unchangedCount += 1;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        result.push({
          kind: "remove",
          text: oldLine,
          oldLineNumber: oldMidStart + i + 1,
          newLineNumber: null,
        });
        removedCount += 1;
        i += 1;
      } else {
        result.push({
          kind: "add",
          text: newLine,
          oldLineNumber: null,
          newLineNumber: newMidStart + j + 1,
        });
        addedCount += 1;
        j += 1;
      }
    }

    while (i < m) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
      i += 1;
    }

    while (j < n) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
      j += 1;
    }
  }

  for (let s = 0; s < suffixLen; s += 1) {
    const oldIdx = oldMidEnd + s;
    const newIdx = newMidEnd + s;
    result.push({
      kind: "equal",
      text: oldLines[oldIdx]!,
      oldLineNumber: oldIdx + 1,
      newLineNumber: newIdx + 1,
    });
    unchangedCount += 1;
  }

  return {
    lines: result,
    addedCount,
    removedCount,
    unchangedCount,
    truncated,
  };
}
