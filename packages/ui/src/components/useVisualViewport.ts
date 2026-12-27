import { useEffect, useState } from "preact/hooks";

export interface VisualViewportState {
  readonly viewportHeight: number;
  readonly viewportOffsetTop: number;
  /** Distance from the lower edge of the layout viewport to the keyboard; shrinks while panning. */
  readonly keyboardInsetPx: number;
  /** How far the workbench reaches behind the keyboard; 0 unless the page is zoomed. */
  readonly keyboardOverlapPx: number;
  readonly isKeyboardOpen: boolean;
}

const KEYBOARD_OPEN_THRESHOLD_PX = 120;

/**
 * Derives the layout values from `visualViewport` metrics. Zooming (pinch, or the automatic focus
 * zoom of iOS) divides `height` by `scale`, so only `height * scale` tells whether a keyboard is
 * open. The workbench keeps that unzoomed height and follows the pan by at most the keyboard
 * height. The symbol bar in contrast belongs to the lower edge of what is really visible.
 *
 * @param layoutHeight height of the layout viewport, which must not change while zooming
 */
export function measureVisualViewport(
  layoutHeight: number,
  viewport: Pick<VisualViewport, "height" | "offsetTop" | "scale"> | null,
): VisualViewportState {
  const visibleHeight = viewport?.height ?? layoutHeight;
  const visibleTop = viewport?.offsetTop ?? 0;
  const scale = viewport?.scale ?? 1;
  // Rounding while zoomed must not make the page scrollable. Unzoomed, the visible area may really
  // be higher than the layout viewport, e.g. while Safari hides its toolbars.
  const height = Math.round(
    scale > 1 ? Math.min(layoutHeight, visibleHeight * scale) : visibleHeight,
  );
  const keyboardHeight = Math.max(0, layoutHeight - height);
  const offsetTop = Math.max(0, Math.min(visibleTop, keyboardHeight));
  const isKeyboardOpen = keyboardHeight > KEYBOARD_OPEN_THRESHOLD_PX;
  const visibleBottom = visibleTop + visibleHeight;
  return {
    viewportHeight: height,
    viewportOffsetTop: Math.round(offsetTop),
    keyboardInsetPx: isKeyboardOpen ? Math.max(0, Math.round(layoutHeight - visibleBottom)) : 0,
    keyboardOverlapPx: isKeyboardOpen
      ? Math.max(0, Math.floor(offsetTop + height - visibleBottom))
      : 0,
    isKeyboardOpen,
  };
}

/**
 * rAF-throttled `visualViewport` hook updating `:root` CSS custom properties
 * (`--oide-vvh`, `--oide-vvt`, `--oide-kb-inset`, `--oide-kb-overlap`) to prevent
 * iOS/iPadOS virtual keyboard body bounce and drive the 44px `<CodeSymbolBar>`.
 */
export function useVisualViewport(): VisualViewportState {
  const [state, setState] = useState<VisualViewportState>(() => {
    if (typeof window === "undefined") {
      return {
        viewportHeight: 800,
        viewportOffsetTop: 0,
        keyboardInsetPx: 0,
        keyboardOverlapPx: 0,
        isKeyboardOpen: false,
      };
    }
    const vh = window.visualViewport?.height ?? window.innerHeight;
    return {
      viewportHeight: vh,
      viewportOffsetTop: window.visualViewport?.offsetTop ?? 0,
      keyboardInsetPx: 0,
      keyboardOverlapPx: 0,
      isKeyboardOpen: false,
    };
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const vv = window.visualViewport;
    let rafId: number | null = null;

    const applyMeasurements = (): void => {
      rafId = null;
      // Not `innerHeight`: iOS Safari shrinks it while zooming. `clientHeight` stays constant and is
      // the reference for `position: fixed`.
      const next = measureVisualViewport(document.documentElement.clientHeight, vv);

      const rootStyle = document.documentElement.style;
      rootStyle.setProperty("--oide-vvh", `${next.viewportHeight}px`);
      rootStyle.setProperty("--oide-vvt", `${next.viewportOffsetTop}px`);
      rootStyle.setProperty("--oide-kb-inset", `${next.keyboardInsetPx}px`);
      rootStyle.setProperty("--oide-kb-overlap", `${next.keyboardOverlapPx}px`);

      setState(next);
    };

    const schedule = (): void => {
      if (rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(applyMeasurements);
    };

    applyMeasurements();
    window.addEventListener("resize", schedule, { passive: true });
    vv?.addEventListener("resize", schedule, { passive: true });
    vv?.addEventListener("scroll", schedule, { passive: true });

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", schedule);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
    };
  }, []);

  return state;
}
