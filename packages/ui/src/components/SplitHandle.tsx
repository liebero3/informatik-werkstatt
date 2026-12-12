import { useCallback, useRef, useState } from "preact/hooks";

export interface SplitHandleProps {
  /** Current primary pane width percentage (e.g. 20..80). */
  readonly valuePercent: number;
  readonly minPercent?: number;
  readonly maxPercent?: number;
  readonly stepPercent?: number;
  readonly ariaLabel?: string;
  readonly onChange: (nextPercent: number) => void;
  /** Called with `true` on drag start and `false` on pointerup/pointercancel/lostpointercapture. */
  readonly onDragStateChange?: (dragging: boolean) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Pointer-capture split handle with 24px touch hitbox (`touch-action: none`),
 * guaranteed cleanup on `pointerup`, `pointercancel`, and `lostpointercapture`,
 * and full ARIA `role="separator"` keyboard control.
 */
export function SplitHandle({
  valuePercent,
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
      if (rect.width <= 0) {
        return;
      }
      const ratio = ((event.clientX - rect.left) / rect.width) * 100;
      onChange(Math.round(clamp(ratio, minPercent, maxPercent)));
    },
    [maxPercent, minPercent, onChange],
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

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onChange(clamp(valuePercent - stepPercent, minPercent, maxPercent));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onChange(clamp(valuePercent + stepPercent, minPercent, maxPercent));
      } else if (event.key === "Home") {
        event.preventDefault();
        onChange(minPercent);
      } else if (event.key === "End") {
        event.preventDefault();
        onChange(maxPercent);
      }
    },
    [maxPercent, minPercent, onChange, stepPercent, valuePercent],
  );

  return (
    <div
      ref={handleRef}
      class="oide-split-handle"
      role="separator"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-orientation="vertical"
      aria-valuemin={minPercent}
      aria-valuemax={maxPercent}
      aria-valuenow={valuePercent}
      data-dragging={dragging ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onKeyDown={handleKeyDown}
    />
  );
}
