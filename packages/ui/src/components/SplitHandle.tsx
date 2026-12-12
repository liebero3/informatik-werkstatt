import { useCallback, useRef, useState } from "preact/hooks";

export type SplitOrientation = "horizontal" | "vertical";

export const DEFAULT_SPLIT_PERCENT = 58;

export interface SplitHandleProps {
  /** Current primary pane size percentage (e.g. 25..75). */
  readonly valuePercent: number;
  /**
   * Split layout direction:
   * - `"horizontal"` (default): splits left/right columns along X (`col-resize`, `ArrowLeft`/`ArrowRight`, `aria-orientation="vertical"`).
   * - `"vertical"`: splits top/bottom rows along Y (`row-resize`, `ArrowUp`/`ArrowDown`, `aria-orientation="horizontal"`).
   */
  readonly orientation?: SplitOrientation;
  /** Target percentage applied on double-click reset (defaults to 58). */
  readonly defaultPercent?: number;
  readonly minPercent?: number;
  readonly maxPercent?: number;
  readonly stepPercent?: number;
  readonly ariaLabel?: string;
  readonly onChange: (nextPercent: number) => void;
  /** Called with `true` on drag start and `false` on pointerup/pointercancel/lostpointercapture. */
  readonly onDragStateChange?: (dragging: boolean) => void;
}

/**
 * Clamps a split ratio percentage into `[min, max]`, guarding against NaN/Infinity.
 */
export function clampSplitPercent(value: number, min: number, max: number): number {
  const safeMin = Math.min(min, max);
  const safeMax = Math.max(min, max);
  if (!Number.isFinite(value)) {
    return safeMin;
  }
  return Math.max(safeMin, Math.min(safeMax, value));
}

/**
 * Pure keyboard step calculator for `SplitHandle` (`ArrowLeft`/`ArrowRight` for
 * horizontal splits, `ArrowUp`/`ArrowDown` for vertical splits, `Home`/`End` for
 * bounds, and `Enter` for resetting to `defaultPercent`).
 */
export function computeNextSplitPercentForKey(
  key: string,
  current: number,
  minPercent: number,
  maxPercent: number,
  stepPercent: number,
  orientation: SplitOrientation,
  defaultPercent: number = DEFAULT_SPLIT_PERCENT,
): number | null {
  const decKey = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";
  const incKey = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";

  if (key === decKey) {
    return clampSplitPercent(current - stepPercent, minPercent, maxPercent);
  }
  if (key === incKey) {
    return clampSplitPercent(current + stepPercent, minPercent, maxPercent);
  }
  if (key === "Home") {
    return clampSplitPercent(minPercent, minPercent, maxPercent);
  }
  if (key === "End") {
    return clampSplitPercent(maxPercent, minPercent, maxPercent);
  }
  if (key === "Enter") {
    return clampSplitPercent(defaultPercent, minPercent, maxPercent);
  }
  return null;
}

/**
 * Pointer-capture split handle with 24px+ touch hitbox (`touch-action: none`),
 * bidirectional orientation (`horizontal` | `vertical`), double-click reset to
 * `defaultPercent`, guaranteed cleanup on `pointerup`/`pointercancel`/`lostpointercapture`,
 * and full ARIA `role="separator"` keyboard control.
 */
export function SplitHandle({
  valuePercent,
  orientation = "horizontal",
  defaultPercent = DEFAULT_SPLIT_PERCENT,
  minPercent = 25,
  maxPercent = 75,
  stepPercent = 5,
  ariaLabel = "Größe zwischen Editor und Ausgabe anpassen",
  onChange,
  onDragStateChange,
}: SplitHandleProps) {
  const [dragging, setDragging] = useState(false);
  const activePointerId = useRef<number | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);

  const endDrag = useCallback(
    (target: HTMLDivElement | null, pointerId: number | null) => {
      if (activePointerId.current === null) {
        return;
      }
      if (pointerId !== null && activePointerId.current !== pointerId) {
        return;
      }
      const idToRelease = activePointerId.current;
      activePointerId.current = null;
      if (target !== null && typeof target.hasPointerCapture === "function") {
        try {
          if (target.hasPointerCapture(idToRelease)) {
            target.releasePointerCapture(idToRelease);
          }
        } catch {
          // Pointer capture may already have been released by the browser.
        }
      }
      setDragging(false);
      onDragStateChange?.(false);
    },
    [onDragStateChange],
  );

  const handlePointerDown = useCallback(
    (event: PointerEvent) => {
      const target = handleRef.current;
      if (target === null) {
        return;
      }
      event.preventDefault();
      activePointerId.current = event.pointerId;
      if (typeof target.setPointerCapture === "function") {
        target.setPointerCapture(event.pointerId);
      }
      setDragging(true);
      onDragStateChange?.(true);
    },
    [onDragStateChange],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      if (activePointerId.current !== event.pointerId) {
        return;
      }
      const parent = handleRef.current?.parentElement;
      if (!parent) {
        return;
      }
      const rect = parent.getBoundingClientRect();
      if (orientation === "vertical") {
        if (rect.height <= 0) {
          return;
        }
        const ratio = ((event.clientY - rect.top) / rect.height) * 100;
        onChange(Math.round(clampSplitPercent(ratio, minPercent, maxPercent)));
      } else {
        if (rect.width <= 0) {
          return;
        }
        const ratio = ((event.clientX - rect.left) / rect.width) * 100;
        onChange(Math.round(clampSplitPercent(ratio, minPercent, maxPercent)));
      }
    },
    [maxPercent, minPercent, onChange, orientation],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent) => {
      endDrag(handleRef.current, event.pointerId);
    },
    [endDrag],
  );

  const handlePointerCancel = useCallback(
    (event: PointerEvent) => {
      endDrag(handleRef.current, event.pointerId);
    },
    [endDrag],
  );

  const handleLostPointerCapture = useCallback(
    (event: PointerEvent) => {
      endDrag(handleRef.current, event.pointerId);
    },
    [endDrag],
  );

  const handleDoubleClick = useCallback(() => {
    onChange(Math.round(clampSplitPercent(defaultPercent, minPercent, maxPercent)));
  }, [defaultPercent, maxPercent, minPercent, onChange]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const next = computeNextSplitPercentForKey(
        event.key,
        valuePercent,
        minPercent,
        maxPercent,
        stepPercent,
        orientation,
        defaultPercent,
      );
      if (next !== null) {
        event.preventDefault();
        onChange(next);
      }
    },
    [defaultPercent, maxPercent, minPercent, onChange, orientation, stepPercent, valuePercent],
  );

  const ariaOrientation = orientation === "horizontal" ? "vertical" : "horizontal";

  return (
    <div
      ref={handleRef}
      class="oide-split-handle"
      role="separator"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-orientation={ariaOrientation}
      aria-valuemin={minPercent}
      aria-valuemax={maxPercent}
      aria-valuenow={valuePercent}
      data-orientation={orientation}
      data-dragging={dragging ? "true" : "false"}
      title="Ziehen zum Anpassen · Doppelklick setzt zurück"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onDblClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    />
  );
}
