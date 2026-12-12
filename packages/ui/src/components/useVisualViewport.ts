import { useEffect, useState } from "preact/hooks";

export interface VisualViewportState {
  readonly viewportHeight: number;
  readonly viewportOffsetTop: number;
  readonly keyboardInsetPx: number;
  readonly isKeyboardOpen: boolean;
}

const KEYBOARD_OPEN_THRESHOLD_PX = 120;

/**
 * rAF-throttled `visualViewport` hook updating `:root` CSS custom properties
 * (`--oide-vvh`, `--oide-vvt`, `--oide-kb-inset`) to prevent iOS/iPadOS virtual
 * keyboard body bounce and drive the 44px `<CodeSymbolBar>`.
 */
export function useVisualViewport(): VisualViewportState {
  const [state, setState] = useState<VisualViewportState>(() => {
    if (typeof window === "undefined") {
      return {
        viewportHeight: 800,
        viewportOffsetTop: 0,
        keyboardInsetPx: 0,
        isKeyboardOpen: false,
      };
    }
    const vh = window.visualViewport?.height ?? window.innerHeight;
    return {
      viewportHeight: vh,
      viewportOffsetTop: window.visualViewport?.offsetTop ?? 0,
      keyboardInsetPx: 0,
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
      const layoutHeight = window.innerHeight;
      const vvh = vv ? vv.height : layoutHeight;
      const vvt = vv ? vv.offsetTop : 0;
      const kbInset = Math.max(0, Math.round(layoutHeight - vvh - vvt));

      const rootStyle = document.documentElement.style;
      rootStyle.setProperty("--oide-vvh", `${Math.round(vvh)}px`);
      rootStyle.setProperty("--oide-vvt", `${Math.round(vvt)}px`);
      rootStyle.setProperty("--oide-kb-inset", `${kbInset}px`);

      setState({
        viewportHeight: Math.round(vvh),
        viewportOffsetTop: Math.round(vvt),
        keyboardInsetPx: kbInset,
        isKeyboardOpen: kbInset > KEYBOARD_OPEN_THRESHOLD_PX,
      });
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
