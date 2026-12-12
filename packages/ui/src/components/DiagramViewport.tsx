import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";

export interface DiagramFitBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DiagramViewportTransform {
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

export interface DiagramFitOptions {
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly paddingPx?: number;
}

export interface DiagramViewportProps {
  readonly ariaLabel?: string;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly initialScale?: number;
  /** Automatically fits SVG content into the viewport on mount and resize until the user zooms/pans manually (#105). */
  readonly autoFit?: boolean;
  /** Padding around fitted SVG content in pixels (default 24). */
  readonly fitPaddingPx?: number;
  readonly children: ComponentChildren;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Returns true when a keyboard event should not trigger DiagramViewport shortcuts
 * (e.g. browser `Ctrl/Cmd+F`, `Alt+...`, IME composition, or typing inside an editable control).
 */
export function shouldIgnoreDiagramShortcut(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "target"> & {
    readonly isComposing?: boolean;
  },
): boolean {
  if (event.isComposing === true || event.ctrlKey || event.metaKey || event.altKey) {
    return true;
  }
  const target = event.target;
  if (target === null || typeof target !== "object") {
    return false;
  }
  const el = target as {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
    readonly closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  if (typeof el.closest === "function" && el.closest(".cm-content") !== null) {
    return true;
  }
  return false;
}

/**
 * Pure helper computing a centered scale + translate transform that fits
 * `contentBounds` inside a viewport of `viewportWidth × viewportHeight` with padding (#105).
 */
export function computeFitTransform(
  viewportWidth: number,
  viewportHeight: number,
  contentBounds: DiagramFitBounds,
  options: DiagramFitOptions = {},
): DiagramViewportTransform {
  const minScale = options.minScale ?? 0.4;
  const maxScale = options.maxScale ?? 3;
  const paddingPx = Math.max(0, options.paddingPx ?? 24);

  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(contentBounds.x) ||
    !Number.isFinite(contentBounds.y) ||
    !Number.isFinite(contentBounds.width) ||
    !Number.isFinite(contentBounds.height) ||
    !Number.isFinite(minScale) ||
    !Number.isFinite(maxScale) ||
    !Number.isFinite(paddingPx) ||
    minScale <= 0 ||
    maxScale < minScale ||
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    contentBounds.width <= 0 ||
    contentBounds.height <= 0
  ) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }

  const availW = Math.max(1, viewportWidth - paddingPx * 2);
  const availH = Math.max(1, viewportHeight - paddingPx * 2);
  const fitCap = Math.min(maxScale, 1);
  const rawScale = Math.min(availW / contentBounds.width, availH / contentBounds.height, fitCap);
  const scale = Number(clamp(rawScale, minScale, maxScale).toFixed(2));
  const scaledW = contentBounds.width * scale;
  const scaledH = contentBounds.height * scale;
  const offsetX = Math.round((viewportWidth - scaledW) / 2 - contentBounds.x * scale);
  const offsetY = Math.round((viewportHeight - scaledH) / 2 - contentBounds.y * scale);

  return { scale, offsetX, offsetY };
}

function measureSvgContentBounds(canvasEl: HTMLDivElement | null): DiagramFitBounds | null {
  if (canvasEl === null) {
    return null;
  }
  const svg = canvasEl.querySelector("svg");
  if (svg === null) {
    return null;
  }
  if (typeof svg.getBBox === "function") {
    try {
      const bbox = svg.getBBox();
      if (bbox.width > 0 && bbox.height > 0) {
        return {
          x: bbox.x,
          y: bbox.y,
          width: bbox.width,
          height: bbox.height,
        };
      }
    } catch {
      // Fallback to viewBox / explicit width & height when SVG is not yet laid out.
    }
  }
  const vb = svg.viewBox?.baseVal;
  if (vb !== undefined && vb !== null && vb.width > 0 && vb.height > 0) {
    return { x: vb.x, y: vb.y, width: vb.width, height: vb.height };
  }
  const attrW = Number(svg.getAttribute("width"));
  const attrH = Number(svg.getAttribute("height"));
  if (Number.isFinite(attrW) && Number.isFinite(attrH) && attrW > 0 && attrH > 0) {
    return { x: 0, y: 0, width: attrW, height: attrH };
  }
  return null;
}

/**
 * Accessible SVG zoom/pan viewport with keyboard controls (`+`, `-`, `0`, `F`, Arrow keys),
 * pointer panning, wheel zooming, auto-fit on mount/resize, and one-tap "Einpassen" + reset buttons (#105).
 */
export function DiagramViewport({
  ariaLabel = "Interaktives Diagramm",
  minScale = 0.4,
  maxScale = 3,
  initialScale = 1,
  autoFit = true,
  fitPaddingPx = 24,
  children,
}: DiagramViewportProps) {
  const [scale, setScale] = useState(initialScale);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const userInteractedRef = useRef(false);
  const dragOrigin = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  const fitToBounds = useCallback(
    (bounds?: DiagramFitBounds): boolean => {
      const viewportEl = viewportRef.current;
      if (viewportEl === null) {
        return false;
      }
      const viewportW = viewportEl.clientWidth;
      const viewportH = viewportEl.clientHeight;
      const contentBounds = bounds ?? measureSvgContentBounds(canvasRef.current);
      if (viewportW <= 0 || viewportH <= 0 || contentBounds === null) {
        return false;
      }
      const next = computeFitTransform(viewportW, viewportH, contentBounds, {
        minScale,
        maxScale,
        paddingPx: fitPaddingPx,
      });
      setScale(next.scale);
      setOffset({ x: next.offsetX, y: next.offsetY });
      return true;
    },
    [fitPaddingPx, maxScale, minScale],
  );

  useEffect(() => {
    if (!autoFit) {
      return;
    }
    const runFit = () => {
      if (!userInteractedRef.current) {
        fitToBounds();
      }
    };
    const frame =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(runFit) : null;
    if (frame === null) {
      runFit();
    }
    const viewportEl = viewportRef.current;
    let observer: ResizeObserver | null = null;
    if (viewportEl !== null && typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => {
        runFit();
      });
      observer.observe(viewportEl);
    }
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame);
      }
      observer?.disconnect();
    };
  }, [autoFit, fitToBounds]);

  const zoomBy = useCallback(
    (factor: number) => {
      userInteractedRef.current = true;
      setScale((prev) => Number(clamp(prev * factor, minScale, maxScale).toFixed(2)));
    },
    [maxScale, minScale],
  );

  const resetView = useCallback(() => {
    userInteractedRef.current = true;
    setScale(initialScale);
    setOffset({ x: 0, y: 0 });
  }, [initialScale]);

  const handleFitClick = useCallback(() => {
    userInteractedRef.current = false;
    if (!fitToBounds()) {
      setScale(initialScale);
      setOffset({ x: 0, y: 0 });
    }
  }, [fitToBounds, initialScale]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (shouldIgnoreDiagramShortcut(event)) {
        return;
      }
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
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        handleFitClick();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        userInteractedRef.current = true;
        setOffset((prev) => ({ x: prev.x, y: prev.y + panStep }));
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        userInteractedRef.current = true;
        setOffset((prev) => ({ x: prev.x, y: prev.y - panStep }));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        userInteractedRef.current = true;
        setOffset((prev) => ({ x: prev.x + panStep, y: prev.y }));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        userInteractedRef.current = true;
        setOffset((prev) => ({ x: prev.x - panStep, y: prev.y }));
      }
    },
    [handleFitClick, resetView, zoomBy],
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
    if (dx !== 0 || dy !== 0) {
      userInteractedRef.current = true;
    }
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
      ref={viewportRef}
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
      <div
        class="oide-diagram-controls"
        role="toolbar"
        aria-label="Diagramm-Steuerung"
        onPointerDown={(event) => event.stopPropagation()}
      >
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
          aria-label="Diagramm einpassen"
          title="Alles zeigen (F)"
          onClick={handleFitClick}
        >
          Einpassen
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
        ref={canvasRef}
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
