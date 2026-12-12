import type { ComponentChildren } from "preact";
import { useCallback, useRef, useState } from "preact/hooks";

export interface DiagramViewportProps {
  readonly ariaLabel?: string;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly initialScale?: number;
  readonly children: ComponentChildren;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Accessible SVG zoom/pan viewport with keyboard controls (`+`, `-`, `0`, Arrow keys),
 * pointer panning, wheel zooming, and a one-click reset button.
 */
export function DiagramViewport({
  ariaLabel = "Interaktives Diagramm",
  minScale = 0.4,
  maxScale = 3,
  initialScale = 1,
  children,
}: DiagramViewportProps) {
  const [scale, setScale] = useState(initialScale);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragOrigin = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  const zoomBy = useCallback(
    (factor: number) => {
      setScale((prev) => Number(clamp(prev * factor, minScale, maxScale).toFixed(2)));
    },
    [maxScale, minScale],
  );

  const resetView = useCallback(() => {
    setScale(initialScale);
    setOffset({ x: 0, y: 0 });
  }, [initialScale]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const panStep = 24;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomBy(1.15);
      } else if (event.key === "-") {
        event.preventDefault();
        zoomBy(1 / 1.15);
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setOffset((prev) => ({ x: prev.x, y: prev.y + panStep }));
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setOffset((prev) => ({ x: prev.x, y: prev.y - panStep }));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setOffset((prev) => ({ x: prev.x + panStep, y: prev.y }));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setOffset((prev) => ({ x: prev.x - panStep, y: prev.y }));
      }
    },
    [resetView, zoomBy],
  );

  const handleWheel = useCallback(
    (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    },
    [zoomBy],
  );

  const handlePointerDown = useCallback((event: PointerEvent) => {
    const target = event.currentTarget as HTMLDivElement | null;
    dragOrigin.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    if (target !== null && typeof target.setPointerCapture === "function") {
      target.setPointerCapture(event.pointerId);
    }
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent) => {
    const origin = dragOrigin.current;
    if (origin === null || origin.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    dragOrigin.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setOffset((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }, []);

  const endPan = useCallback((event: PointerEvent) => {
    if (dragOrigin.current?.pointerId === event.pointerId) {
      dragOrigin.current = null;
    }
  }, []);

  return (
    <div
      class="oide-diagram-viewport"
      role="region"
      aria-label={ariaLabel}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onLostPointerCapture={endPan}
    >
      <div class="oide-diagram-controls" role="toolbar" aria-label="Diagramm-Steuerung">
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Vergrößern"
          onClick={() => zoomBy(1.2)}
        >
          +
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Verkleinern"
          onClick={() => zoomBy(1 / 1.2)}
        >
          −
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Ansicht zurücksetzen"
          onClick={resetView}
        >
          {Math.round(scale * 100)}% ↺
        </button>
      </div>
      <div
        class="oide-diagram-canvas"
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
        }}
      >
        {children}
      </div>
    </div>
  );
}
