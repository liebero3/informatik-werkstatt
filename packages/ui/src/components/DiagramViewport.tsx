import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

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
  /** Automatically fits SVG content on mount, resize and content changes until the user zooms/pans manually (#105). */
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
  // On very small areas (phone landscape) a fixed padding would eat most of the space.
  const paddingPx = Math.min(
    Math.max(0, options.paddingPx ?? 24),
    Math.min(viewportWidth, viewportHeight) * 0.1,
  );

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

/**
 * Fits `contentBounds` so that the button bar does not cover it: uses the whole viewport
 * when the buttons stay clear anyway, otherwise the larger of the areas below and beside the bar.
 */
export function computeFitAvoidingControls(
  viewportWidth: number,
  viewportHeight: number,
  contentBounds: DiagramFitBounds,
  controls: DiagramFitBounds | null,
  options: DiagramFitOptions = {},
): DiagramViewportTransform {
  const full = computeFitTransform(viewportWidth, viewportHeight, contentBounds, options);
  if (controls === null || controls.width <= 0 || controls.height <= 0) {
    return full;
  }
  const left = contentBounds.x * full.scale + full.offsetX;
  const top = contentBounds.y * full.scale + full.offsetY;
  const controlsBottom = controls.y + controls.height;
  const isClear =
    top >= controlsBottom ||
    left >= controls.x + controls.width ||
    left + contentBounds.width * full.scale <= controls.x;
  if (isClear) {
    return full;
  }

  let best: DiagramViewportTransform | null = null;
  const areas = [
    { y: controlsBottom, width: viewportWidth, height: viewportHeight - controlsBottom },
    { y: 0, width: controls.x, height: viewportHeight },
  ];
  for (const area of areas) {
    if (area.width <= 0 || area.height <= 0) {
      continue;
    }
    const fit = computeFitTransform(area.width, area.height, contentBounds, options);
    const fitsArea =
      contentBounds.width * fit.scale <= area.width &&
      contentBounds.height * fit.scale <= area.height;
    if (fitsArea && (best === null || fit.scale > best.scale)) {
      best = { ...fit, offsetY: fit.offsetY + area.y };
    }
  }
  return best ?? full;
}

/** Scales by `factor` while the content below the anchor point (viewport pixels) stays in place. */
export function zoomAroundPoint(
  view: DiagramViewportTransform,
  factor: number,
  anchor: { readonly x: number; readonly y: number },
  minScale: number,
  maxScale: number,
): DiagramViewportTransform {
  const scale = clamp(view.scale * factor, minScale, maxScale);
  const ratio = scale / view.scale;
  return {
    scale,
    offsetX: anchor.x - (anchor.x - view.offsetX) * ratio,
    offsetY: anchor.y - (anchor.y - view.offsetY) * ratio,
  };
}

/**
 * Converts bounds in viewBox units to pixels for an SVG laid out in `box`
 * with the default `preserveAspectRatio="xMidYMid meet"`.
 */
export function mapViewBoxBoundsToPixels(
  bounds: DiagramFitBounds,
  viewBox: DiagramFitBounds,
  box: DiagramFitBounds,
): DiagramFitBounds {
  const unit = Math.min(box.width / viewBox.width, box.height / viewBox.height);
  return {
    x: box.x + (box.width - viewBox.width * unit) / 2 + (bounds.x - viewBox.x) * unit,
    y: box.y + (box.height - viewBox.height * unit) / 2 + (bounds.y - viewBox.y) * unit,
    width: bounds.width * unit,
    height: bounds.height * unit,
  };
}

/**
 * How far an element has to move along one axis to be visible in a viewport of `size` pixels:
 * not at all if nothing is cut off, otherwise `margin` pixels away from the edge.
 */
export function computeRevealShift(
  start: number,
  end: number,
  size: number,
  margin: number,
): number {
  if (start >= 0 && end <= size) {
    return 0;
  }
  if (end - start > size - margin * 2) {
    return (size - start - end) / 2;
  }
  return start < 0 ? margin - start : size - margin - end;
}

export type DiagramWheelAction =
  | { readonly kind: "zoom"; readonly factor: number }
  | { readonly kind: "pan"; readonly dx: number; readonly dy: number };

/**
 * Mouse wheels zoom, two-finger swipes on a trackpad pan, and trackpad pinches (reported by
 * browsers as wheel events with `ctrlKey`) zoom in proportion to the finger movement.
 * A mouse wheel is recognized by line-based deltas or by whole notches of 120 `wheelDeltaY` units.
 * A fast swipe can hit such a value by chance, so `isSwiping` keeps a running swipe a swipe.
 * Chromium reports a whole notch for every tiny pinch event too, so pinches are handled first.
 */
export function resolveDiagramWheelAction(
  event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey" | "metaKey"> & {
    readonly wheelDeltaY?: number;
  },
  isSwiping = false,
): DiagramWheelAction {
  // Read deltaMode first: Firefox only reports line-based deltas to pages that check it.
  const isPixelMode = event.deltaMode === 0;
  const { deltaX, deltaY } = event;
  if (isPixelMode && (event.ctrlKey || event.metaKey)) {
    // The clamp limits Ctrl + a real mouse wheel, which reports about 100 px per notch.
    return { kind: "zoom", factor: clamp(Math.exp(-deltaY * 0.01), 0.8, 1.25) };
  }
  const wheelDeltaY = event.wheelDeltaY ?? 0;
  const isMouseWheel =
    !isSwiping &&
    deltaX === 0 &&
    deltaY !== 0 &&
    (!isPixelMode || (wheelDeltaY !== 0 && wheelDeltaY % 120 === 0));
  if (isMouseWheel) {
    return { kind: "zoom", factor: deltaY < 0 ? 1.1 : 1 / 1.1 };
  }
  const pixelsPerUnit = isPixelMode ? 1 : 16;
  return { kind: "pan", dx: -deltaX * pixelsPerUnit, dy: -deltaY * pixelsPerUnit };
}

/** Wheel events of one trackpad swipe follow each other faster than this. */
const SWIPE_EVENT_GAP_MS = 150;

/** Smaller movements (screen pixels) with one pointer may still become a click. */
const PAN_THRESHOLD_PX = 4;

/** Space (screen pixels) between the edge and an element that keyboard focus brings into view. */
const REVEAL_MARGIN_PX = 16;

/** Non-standard WebKit event; `scale` is relative to the start of the gesture. */
interface SafariGestureEvent extends Event {
  readonly scale: number;
  readonly clientX: number;
  readonly clientY: number;
}

interface PointerPosition {
  readonly x: number;
  readonly y: number;
}

/** Center of all active pointers and their mean distance from it (0 for a single pointer). */
function measurePointers(pointers: ReadonlyMap<number, PointerPosition>) {
  const points = [...pointers.values()];
  const x = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const y = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  const spread = points.reduce((sum, p) => sum + Math.hypot(p.x - x, p.y - y), 0) / points.length;
  return { x, y, spread };
}

/** Measures the drawn content in unzoomed canvas pixels. */
function measureSvgContentBounds(canvasEl: HTMLDivElement | null): DiagramFitBounds | null {
  const svg = canvasEl?.querySelector("svg") ?? null;
  if (canvasEl === null || svg === null) {
    return null;
  }
  const canvasRect = canvasEl.getBoundingClientRect();
  const svgRect = svg.getBoundingClientRect();
  // The rects include the current zoom of the canvas, which must not affect the result.
  const zoom = canvasRect.width / canvasEl.offsetWidth;
  if (!(zoom > 0) || svgRect.width <= 0 || svgRect.height <= 0) {
    return null;
  }
  const box: DiagramFitBounds = {
    x: (svgRect.left - canvasRect.left) / zoom,
    y: (svgRect.top - canvasRect.top) / zoom,
    width: svgRect.width / zoom,
    height: svgRect.height / zoom,
  };
  const vb = svg.viewBox?.baseVal;
  const viewBox =
    vb !== undefined && vb !== null && vb.width > 0 && vb.height > 0
      ? vb
      : { x: 0, y: 0, width: box.width, height: box.height };
  try {
    const bbox = svg.getBBox();
    if (bbox.width > 0 && bbox.height > 0) {
      return mapViewBoxBoundsToPixels(bbox, viewBox, box);
    }
  } catch {
    // Fallback to the whole viewBox when the SVG content is not yet laid out.
  }
  return mapViewBoxBoundsToPixels(viewBox, viewBox, box);
}

/** Changes whenever the diagram inside the canvas gets different dimensions. */
function readSvgContentKey(canvasEl: HTMLDivElement | null): string | null {
  const svg = canvasEl?.querySelector("svg") ?? null;
  return svg === null
    ? null
    : ["viewBox", "width", "height"].map((name) => svg.getAttribute(name)).join("|");
}

/**
 * Accessible SVG zoom/pan viewport with keyboard controls (`+`, `-`, `0`, `F`, Arrow keys),
 * pointer panning, pinch and wheel zooming around the pointer, trackpad panning,
 * auto-fit on mount/resize/content change, and one-tap "Einpassen" + reset buttons (#105).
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
  const [view, setView] = useState<DiagramViewportTransform>({
    scale: initialScale,
    offsetX: 0,
    offsetY: 0,
  });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const userInteractedRef = useRef(false);
  const fittedContentKeyRef = useRef<string | null>(null);
  const pointersRef = useRef(new Map<number, PointerPosition>());
  /** True while pointer movement moves the view, false while a diagram element handles it. */
  const isMovingViewRef = useRef(false);
  /** Pointer that went down on the diagram and has hardly moved since. */
  const pressedPointerRef = useRef<number | null>(null);
  const lastSwipeTimeRef = useRef(Number.NEGATIVE_INFINITY);

  const fitToBounds = useCallback((): boolean => {
    const viewportEl = viewportRef.current;
    if (viewportEl === null) {
      return false;
    }
    const viewportW = viewportEl.clientWidth;
    const viewportH = viewportEl.clientHeight;
    const contentBounds = measureSvgContentBounds(canvasRef.current);
    if (viewportW <= 0 || viewportH <= 0 || contentBounds === null) {
      return false;
    }
    const controlsEl = controlsRef.current;
    const controls =
      controlsEl === null
        ? null
        : {
            x: controlsEl.offsetLeft,
            y: controlsEl.offsetTop,
            width: controlsEl.offsetWidth,
            height: controlsEl.offsetHeight,
          };
    setView(
      computeFitAvoidingControls(viewportW, viewportH, contentBounds, controls, {
        minScale,
        maxScale,
        paddingPx: fitPaddingPx,
      }),
    );
    return true;
  }, [fitPaddingPx, maxScale, minScale]);

  const refitChangedContent = useCallback(() => {
    // Not while dragging: the diagram would move away below the pointer.
    if (!autoFit || userInteractedRef.current || pointersRef.current.size > 0) {
      return;
    }
    const key = readSvgContentKey(canvasRef.current);
    if (key !== fittedContentKeyRef.current && fitToBounds()) {
      fittedContentKeyRef.current = key;
    }
  }, [autoFit, fitToBounds]);

  // Runs after every render because `children` carry no information about their size.
  useLayoutEffect(refitChangedContent);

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

  /** Zooms around a point in client coordinates, by default around the center of the viewport. */
  const zoomBy = useCallback(
    (factor: number, clientPoint?: PointerPosition) => {
      const viewportEl = viewportRef.current;
      if (viewportEl === null) {
        return;
      }
      userInteractedRef.current = true;
      const rect = viewportEl.getBoundingClientRect();
      const anchor =
        clientPoint === undefined
          ? { x: rect.width / 2, y: rect.height / 2 }
          : { x: clientPoint.x - rect.left, y: clientPoint.y - rect.top };
      setView((prev) => zoomAroundPoint(prev, factor, anchor, minScale, maxScale));
    },
    [maxScale, minScale],
  );

  const panBy = useCallback((dx: number, dy: number) => {
    if (dx === 0 && dy === 0) {
      return;
    }
    userInteractedRef.current = true;
    setView((prev) => ({ ...prev, offsetX: prev.offsetX + dx, offsetY: prev.offsetY + dy }));
  }, []);

  // Browsers scroll even hidden overflow to show a focused element. Left like that, "Einpassen"
  // and the button bar would be off by this distance, so it becomes part of the view.
  const handleScroll = useCallback(() => {
    const viewportEl = viewportRef.current;
    if (viewportEl === null) {
      return;
    }
    const { scrollLeft, scrollTop } = viewportEl;
    viewportEl.scrollLeft = 0;
    viewportEl.scrollTop = 0;
    panBy(-scrollLeft, -scrollTop);
  }, [panBy]);

  /** Elements beyond the left and top edge are out of reach for scrolling. */
  const handleCanvasFocus = useCallback(
    (event: FocusEvent) => {
      const target = event.target as Element;
      // Not for a mouse or finger: the element would move away below it.
      if (!target.matches(":focus-visible")) {
        return;
      }
      // By then the browser has scrolled as far as it can.
      requestAnimationFrame(() => {
        const viewportEl = viewportRef.current;
        // The element can be deleted by now, or the focus is already on the next one.
        if (viewportEl === null || !target.matches(":focus")) {
          return;
        }
        const area = viewportEl.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        panBy(
          computeRevealShift(
            rect.left - area.left,
            rect.right - area.left,
            area.width,
            REVEAL_MARGIN_PX,
          ),
          computeRevealShift(
            rect.top - area.top,
            rect.bottom - area.top,
            area.height,
            REVEAL_MARGIN_PX,
          ),
        );
      });
    },
    [panBy],
  );

  const resetView = useCallback(() => {
    userInteractedRef.current = true;
    setView({ scale: initialScale, offsetX: 0, offsetY: 0 });
  }, [initialScale]);

  const handleFitClick = useCallback(() => {
    userInteractedRef.current = false;
    if (!fitToBounds()) {
      setView({ scale: initialScale, offsetX: 0, offsetY: 0 });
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
        panBy(0, panStep);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        panBy(0, -panStep);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        panBy(panStep, 0);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        panBy(-panStep, 0);
      }
    },
    [handleFitClick, panBy, resetView, zoomBy],
  );

  const handleWheel = useCallback(
    (event: WheelEvent) => {
      event.preventDefault();
      const isSwiping = event.timeStamp - lastSwipeTimeRef.current < SWIPE_EVENT_GAP_MS;
      const action = resolveDiagramWheelAction(event, isSwiping);
      if (action.kind === "zoom") {
        zoomBy(action.factor, { x: event.clientX, y: event.clientY });
      } else {
        lastSwipeTimeRef.current = event.timeStamp;
        panBy(action.dx, action.dy);
      }
    },
    [panBy, zoomBy],
  );

  // Safari on macOS reports trackpad pinches as its own gesture events instead of wheel events
  // and zooms the page unless they are cancelled. JSX has no props for them.
  useEffect(() => {
    const viewportEl = viewportRef.current;
    if (viewportEl === null) {
      return;
    }
    let previousScale = 1;
    const handleGesture = (event: Event) => {
      event.preventDefault();
      const { scale, clientX, clientY } = event as SafariGestureEvent;
      // On touch screens the same gesture also arrives as pointer events, which already zoom.
      if (event.type === "gesturechange" && pointersRef.current.size === 0) {
        zoomBy(scale / previousScale, { x: clientX, y: clientY });
      }
      previousScale = scale;
    };
    viewportEl.addEventListener("gesturestart", handleGesture);
    viewportEl.addEventListener("gesturechange", handleGesture);
    return () => {
      viewportEl.removeEventListener("gesturestart", handleGesture);
      viewportEl.removeEventListener("gesturechange", handleGesture);
    };
  }, [zoomBy]);

  // Pointers are tracked in the capture phase so that a pinch also works when a finger
  // lands on a diagram element that handles (and stops) pointer events itself.
  const handlePointerDownCapture = useCallback((event: PointerEvent) => {
    if (
      event.button !== 0 || // always 0 for fingers
      controlsRef.current?.contains(event.target as Node | null) === true
    ) {
      return;
    }
    const pointers = pointersRef.current;
    if (event.isPrimary) {
      // A primary pointer starts a new gesture; drop pointers whose release was never seen.
      pointers.clear();
      isMovingViewRef.current = false;
      pressedPointerRef.current = null;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size > 1) {
      pressedPointerRef.current = null;
      isMovingViewRef.current = true;
      event.stopPropagation();
      // An element that is being dragged loses its finger and can break off the drag.
      for (const pointerId of pointers.keys()) {
        viewportRef.current?.setPointerCapture(pointerId);
      }
    }
  }, []);

  const handlePointerDown = useCallback((event: PointerEvent) => {
    if (!pointersRef.current.has(event.pointerId)) {
      return;
    }
    isMovingViewRef.current = true;
    pressedPointerRef.current = event.pointerId;
  }, []);

  /** Several events lead here, because the release itself can stay unseen. */
  const handlePointerEndCapture = useCallback(
    (event: PointerEvent) => {
      if (event.type === "lostpointercapture" && event.target !== event.currentTarget) {
        return; // the viewport has taken the pointer over from a diagram element
      }
      const pointers = pointersRef.current;
      if (pointers.delete(event.pointerId) && pointers.size === 0) {
        isMovingViewRef.current = false;
        refitChangedContent();
      }
    },
    [refitChangedContent],
  );

  const handlePointerMoveCapture = useCallback(
    (event: PointerEvent) => {
      if (event.buttons === 0) {
        handlePointerEndCapture(event);
        return;
      }
      const pointers = pointersRef.current;
      const position = pointers.get(event.pointerId);
      if (position === undefined) {
        return;
      }
      if (pressedPointerRef.current === event.pointerId) {
        if (
          Math.hypot(event.clientX - position.x, event.clientY - position.y) < PAN_THRESHOLD_PX
        ) {
          return;
        }
        pressedPointerRef.current = null;
        // Not before: a captured pointer clicks on the viewport instead of the element below it.
        // Touch pointers are already captured by the element they went down on.
        const target = event.target as Element;
        if (!target.hasPointerCapture(event.pointerId)) {
          viewportRef.current?.setPointerCapture(event.pointerId);
        }
      }
      const before = measurePointers(pointers);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!isMovingViewRef.current) {
        return;
      }
      event.stopPropagation();
      const after = measurePointers(pointers);
      if (before.spread > 0 && after.spread > 0) {
        zoomBy(after.spread / before.spread, before);
      }
      panBy(after.x - before.x, after.y - before.y);
    },
    [handlePointerEndCapture, panBy, zoomBy],
  );

  return (
    <div
      ref={viewportRef}
      class="oide-diagram-viewport"
      role="region"
      aria-label={ariaLabel}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
      onScroll={handleScroll}
      onPointerDownCapture={handlePointerDownCapture}
      onPointerDown={handlePointerDown}
      onPointerMoveCapture={handlePointerMoveCapture}
      onPointerUpCapture={handlePointerEndCapture}
      onPointerCancelCapture={handlePointerEndCapture}
      onLostPointerCaptureCapture={handlePointerEndCapture}
      // Without capture the release outside of the viewport would never be seen
      onPointerLeave={handlePointerEndCapture}
    >
      <div
        ref={controlsRef}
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
          {Math.round(view.scale * 100)}% ↺
        </button>
      </div>
      <div
        ref={canvasRef}
        class="oide-diagram-canvas"
        onFocusCapture={handleCanvasFocus}
        style={{
          transform: `translate(${view.offsetX}px, ${view.offsetY}px) scale(${view.scale})`,
        }}
      >
        {children}
      </div>
    </div>
  );
}
