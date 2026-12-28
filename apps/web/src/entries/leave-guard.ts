import { useLayoutEffect } from "preact/hooks";

/**
 * Lets the browser ask before the page is closed or reloaded. For text that is only in memory;
 * the save engine asks on its own while files of a workspace are unsaved.
 */
export function useUnloadQuestion(isNeeded: boolean): void {
  // Without delay, so closing the tab right after typing asks as well.
  useLayoutEffect(() => {
    if (!isNeeded) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome and Edge before version 119 only ask when returnValue is set.
      event.returnValue = "unsaved";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isNeeded]);
}
