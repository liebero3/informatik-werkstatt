/**
 * Pure, zero-dependency interaction geometry & state helpers for the 2D Parsons widget.
 * Supports pointer-based vertical reordering, horizontal drag-to-indent, and bounded clamping.
 */

export interface ParsonsIndentableItem {
  readonly indent: number;
}

export interface ParsonsItemRect {
  readonly top: number;
  readonly height: number;
}

/**
 * Default horizontal drag distance (in CSS pixels) required to shift indentation by one level.
 */
export const DEFAULT_PARSONS_INDENT_STEP_PX = 20;

/**
 * Computes a responsive indentation step in pixels matching `clamp(14px, 4cqi, 24px)`.
 */
export function computeIndentStepPx(containerWidthPx: number): number {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return DEFAULT_PARSONS_INDENT_STEP_PX;
  }
  return Math.max(14, Math.min(24, Math.round(containerWidthPx * 0.04)));
}

/**
 * Moves an item from `fromIndex` to `toIndex` without mutating the input array.
 * Out-of-bounds `toIndex` values are clamped to `[0, items.length - 1]`.
 * Invalid `fromIndex` values or no-op moves return the original array reference.
 */
export function reorderParsonsItem<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
): readonly T[] {
  if (items.length <= 1) {
    return items;
  }
  if (
    !Number.isInteger(fromIndex) ||
    fromIndex < 0 ||
    fromIndex >= items.length
  ) {
    return items;
  }
  if (!Number.isFinite(toIndex)) {
    return items;
  }

  const clampedTarget = Math.max(
    0,
    Math.min(items.length - 1, Math.trunc(toIndex)),
  );
  if (fromIndex === clampedTarget) {
    return items;
  }

  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) {
    return items;
  }
  next.splice(clampedTarget, 0, moved);
  return next;
}

/**
 * Adjusts the indentation of `items[index]` by `delta`, clamped to `[0, maxIndent]`.
 * Returns the original array reference when the index is invalid or the indent does not change.
 */
export function adjustParsonsIndent<T extends ParsonsIndentableItem>(
  items: readonly T[],
  index: number,
  delta: number,
  maxIndent: number,
): readonly T[] {
  if (!Number.isInteger(index) || index < 0 || index >= items.length) {
    return items;
  }
  if (!Number.isFinite(delta)) {
    return items;
  }

  const safeMax =
    Number.isFinite(maxIndent) && maxIndent >= 0 ? Math.trunc(maxIndent) : 0;
  const current = items[index];
  if (current === undefined) {
    return items;
  }

  const baseIndent = Number.isFinite(current.indent)
    ? Math.trunc(current.indent)
    : 0;
  const clamped = Math.max(0, Math.min(safeMax, baseIndent + Math.trunc(delta)));
  const nextIndent = clamped === 0 ? 0 : clamped;

  if (nextIndent === current.indent) {
    return items;
  }

  return items.map((item, i) =>
    i === index ? { ...item, indent: nextIndent } : item,
  );
}

/**
 * Maps a horizontal pointer displacement (`deltaX`) from `startIndent` to a discrete
 * indentation level clamped to `[0, maxIndent]`.
 */
export function computeIndentFromDeltaX(
  startIndent: number,
  deltaX: number,
  stepPx: number,
  maxIndent: number,
): number {
  const safeMax =
    Number.isFinite(maxIndent) && maxIndent >= 0 ? Math.trunc(maxIndent) : 0;
  const safeStart = Number.isFinite(startIndent)
    ? Math.max(0, Math.min(safeMax, Math.trunc(startIndent)))
    : 0;

  if (!Number.isFinite(deltaX) || !Number.isFinite(stepPx) || stepPx <= 0) {
    return safeStart === 0 ? 0 : safeStart;
  }

  const stepDelta = Math.round(deltaX / stepPx);
  const clamped = Math.max(0, Math.min(safeMax, safeStart + stepDelta));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Computes the target insertion index for a vertically dragged item based on the
 * midpoints of all item bounding rects.
 *
 * Moving upward swaps with an earlier item once `pointerY` crosses above its midpoint.
 * Moving downward swaps with a later item once `pointerY` crosses below its midpoint.
 * This avoids oscillation when adjacent rows have different wrapped heights.
 */
export function computeTargetIndexFromPointerY(
  itemRects: readonly ParsonsItemRect[],
  pointerY: number,
  currentIndex: number,
): number {
  const count = itemRects.length;
  if (count <= 1) {
    return 0;
  }

  const safeCurrent = Number.isInteger(currentIndex)
    ? Math.max(0, Math.min(count - 1, currentIndex))
    : 0;

  if (!Number.isFinite(pointerY)) {
    return safeCurrent;
  }

  // Check upward movement: earliest item before safeCurrent whose midpoint is below pointerY.
  for (let i = 0; i < safeCurrent; i++) {
    const rect = itemRects[i]!;
    const midpoint = rect.top + rect.height / 2;
    if (pointerY < midpoint) {
      return i;
    }
  }

  // Check downward movement: latest item after safeCurrent whose midpoint is above pointerY.
  for (let i = count - 1; i > safeCurrent; i--) {
    const rect = itemRects[i]!;
    const midpoint = rect.top + rect.height / 2;
    if (pointerY > midpoint) {
      return i;
    }
  }

  return safeCurrent;
}
