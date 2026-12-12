/**
 * Pure parser and transaction guard for locked code regions (`CR2-02` K-06).
 *
 * Supports comment prefixes `//`, `#`, `--`, and `<!-- ... -->` with directives:
 * - `@oide:locked-start` .. `@oide:locked-end`
 * - `@lock-start` .. `@lock-end` (alias)
 */

export interface LockedRegionRange {
  /** 1-based inclusive start line number. */
  readonly startLine: number;
  /** 1-based inclusive end line number. */
  readonly endLine: number;
  /** 0-based inclusive start character offset in the document. */
  readonly from: number;
  /** 0-based inclusive end character offset (end of `endLine`, before line break). */
  readonly to: number;
}

const LOCK_START_RE =
  /^\s*(?:\/\/|#|--|<!--)\s*(?:@oide:locked-start|@lock-start)\b.*$/i;
const LOCK_END_RE =
  /^\s*(?:\/\/|#|--|<!--)\s*(?:@oide:locked-end|@lock-end)\b.*$/i;

/**
 * Parses all locked regions from a source document.
 * Unclosed start markers safely lock through the end of the document.
 */
export function parseLockedRegions(text: string): LockedRegionRange[] {
  const ranges: LockedRegionRange[] = [];
  const lineStarts: number[] = [];
  const lineEnds: number[] = [];

  let offset = 0;
  while (offset <= text.length) {
    const nl = text.indexOf("\n", offset);
    if (nl === -1) {
      lineStarts.push(offset);
      lineEnds.push(text.length);
      break;
    }
    const end = nl > offset && text[nl - 1] === "\r" ? nl - 1 : nl;
    lineStarts.push(offset);
    lineEnds.push(end);
    offset = nl + 1;
  }

  let openStartLineIdx: number | null = null;

  for (let i = 0; i < lineStarts.length; i += 1) {
    const start = lineStarts[i] ?? 0;
    const end = lineEnds[i] ?? start;
    const lineText = text.slice(start, end);

    if (openStartLineIdx === null) {
      if (LOCK_START_RE.test(lineText)) {
        openStartLineIdx = i;
      }
    } else if (LOCK_END_RE.test(lineText)) {
      ranges.push({
        startLine: openStartLineIdx + 1,
        endLine: i + 1,
        from: lineStarts[openStartLineIdx] ?? 0,
        to: end,
      });
      openStartLineIdx = null;
    }
  }

  // Fail-closed: unclosed locked block locks through EOF.
  if (openStartLineIdx !== null && lineStarts.length > 0) {
    const lastIdx = lineStarts.length - 1;
    ranges.push({
      startLine: openStartLineIdx + 1,
      endLine: lastIdx + 1,
      from: lineStarts[openStartLineIdx] ?? 0,
      to: lineEnds[lastIdx] ?? text.length,
    });
  }

  return ranges;
}

/**
 * Returns `true` if a proposed document edit spanning `[from, to]` intersects
 * any locked region (including insertions inside or on a locked marker line).
 */
export function isEditIntersectingLockedRegions(
  ranges: readonly LockedRegionRange[],
  from: number,
  to: number,
): boolean {
  const editFrom = Math.min(from, to);
  const editTo = Math.max(from, to);

  for (const range of ranges) {
    if (editFrom === editTo) {
      if (editFrom >= range.from && editFrom <= range.to) {
        return true;
      }
    } else if (editFrom <= range.to && editTo >= range.from) {
      return true;
    }
  }

  return false;
}
