// Only types may be imported here: the editor uses this file, and the browser would load the
// schemas together with it.
import type { CollabChangeSetJson } from "./realtime.js";

/** A page and the number of the last of its edits of a file that is part of a text. */
export interface TextOrigin {
  readonly clientSessionId: string;
  readonly clientSeq: number;
}

/** More separate changes than this are combined into fewer, larger ones. */
export const MAX_TEXT_CHANGES = 128;
/** Bounds the time and memory for one comparison. */
const MAX_COMPARED_PAIRS = 1_000_000;

type ChangedRange = readonly [fromOld: number, toOld: number, fromNew: number, toNew: number];

/**
 * Longest common subsequence; returns the ranges that differ. If there is too much to compare, it
 * returns one range between the equal start and the equal end.
 */
function findChangedRanges(
  old: readonly string[],
  next: readonly string[],
  maxComparedPairs = MAX_COMPARED_PAIRS,
): readonly ChangedRange[] {
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) {
    start += 1;
  }
  let oldEnd = old.length;
  let nextEnd = next.length;
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) {
    oldEnd -= 1;
    nextEnd -= 1;
  }
  const rows = oldEnd - start;
  const columns = nextEnd - start;
  if (rows === 0 || columns === 0 || rows * columns > maxComparedPairs) {
    return rows + columns === 0 ? [] : [[start, oldEnd, start, nextEnd]];
  }

  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        old[start + i] === next[start + j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }

  const ranges: ChangedRange[] = [];
  let i = 0;
  let j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && old[start + i] === next[start + j]) {
      i += 1;
      j += 1;
      continue;
    }
    const [fromI, fromJ] = [i, j];
    while (
      (i < rows || j < columns) &&
      !(i < rows && j < columns && old[start + i] === next[start + j])
    ) {
      if (j === columns || (i < rows && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
        i += 1;
      } else {
        j += 1;
      }
    }
    ranges.push([start + fromI, start + i, start + fromJ, start + j]);
  }
  return ranges;
}

/** Translates ranges of lines or characters into ranges of the texts they are parts of. */
function toTextRanges(
  ranges: readonly ChangedRange[],
  old: readonly string[],
  next: readonly string[],
  oldStart = 0,
  newStart = 0,
): readonly ChangedRange[] {
  const offsets = (parts: readonly string[], first: number): readonly number[] => {
    const starts = [first];
    for (const part of parts) {
      starts.push(starts.at(-1)! + part.length);
    }
    return starts;
  };
  const oldOffsets = offsets(old, oldStart);
  const newOffsets = offsets(next, newStart);
  return ranges.map(([fromOld, toOld, fromNew, toNew]) => [
    oldOffsets[fromOld]!,
    oldOffsets[toOld]!,
    newOffsets[fromNew]!,
    newOffsets[toNew]!,
  ]);
}

function splitIntoLines(text: string): readonly string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * Describes how `before` becomes `after` in the format of CodeMirror's `ChangeSet.toJSON()`.
 * First finds the changed lines, then the changed characters in them. Unchanged text must not be
 * replaced by itself: if two people did that at the same time, it would be there twice.
 * Both texts must use "\n" as line break.
 */
export function diffTextChanges(before: string, after: string): CollabChangeSetJson {
  const oldLines = splitIntoLines(before);
  const newLines = splitIntoLines(after);
  const lineRanges = toTextRanges(findChangedRanges(oldLines, newLines), oldLines, newLines);

  let comparedPairs = 0;
  const characterRanges = lineRanges.flatMap(([fromOld, toOld, fromNew, toNew]) => {
    // Whole code points, so that no emoji is cut in half.
    const old = [...before.slice(fromOld, toOld)];
    const next = [...after.slice(fromNew, toNew)];
    const ranges = findChangedRanges(old, next, MAX_COMPARED_PAIRS - comparedPairs);
    comparedPairs = Math.min(MAX_COMPARED_PAIRS, comparedPairs + old.length * next.length);
    return toTextRanges(ranges, old, next, fromOld, fromNew);
  });

  const ranges =
    characterRanges.length <= MAX_TEXT_CHANGES
      ? characterRanges
      : lineRanges.length <= MAX_TEXT_CHANGES
        ? lineRanges
        : [
            [
              lineRanges[0]![0],
              lineRanges.at(-1)![1],
              lineRanges[0]![2],
              lineRanges.at(-1)![3],
            ] as const,
          ];

  const changes: CollabChangeSetJson = [];
  let end = 0;
  for (const [fromOld, toOld, fromNew, toNew] of ranges) {
    if (fromOld > end) {
      changes.push(fromOld - end);
    }
    const insert = after.slice(fromNew, toNew);
    changes.push(insert === "" ? [toOld - fromOld] : [toOld - fromOld, ...insert.split("\n")]);
    end = toOld;
  }
  if (before.length > end) {
    changes.push(before.length - end);
  }
  return changes;
}
