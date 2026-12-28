import { useLayoutEffect, useRef } from "preact/hooks";

/**
 * Selector covering all natively keyboard-focusable elements inside a modal dialog.
 */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "audio[controls]",
  "video[controls]",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Returns true when `el` is currently visible, enabled, and reachable by Tab.
 */
export function isElementVisibleFocusable(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled === true) {
    return false;
  }
  if (el.hidden === true) {
    return false;
  }
  if (typeof el.hasAttribute === "function") {
    if (el.hasAttribute("disabled") || el.hasAttribute("hidden") || el.hasAttribute("inert")) {
      return false;
    }
    const rawTabIndex = el.getAttribute("tabindex");
    if (rawTabIndex !== null) {
      const parsed = Number(rawTabIndex);
      if (!Number.isNaN(parsed) && parsed < 0) {
        return false;
      }
    }
  }
  if (typeof el.tabIndex === "number" && el.tabIndex < 0) {
    return false;
  }
  if (typeof el.closest === "function" && el.closest("[hidden], [inert]") !== null) {
    return false;
  }
  if (el.style?.display === "none" || el.style?.visibility === "hidden") {
    return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
    } catch {
      // Ignore synthetic elements in non-DOM test environments
    }
  }
  return true;
}

/**
 * Returns all visible, enabled, tab-focusable elements inside `dialogEl` in DOM order.
 */
export function getFocusableElements(dialogEl: HTMLElement | null): readonly HTMLElement[] {
  if (dialogEl === null || typeof dialogEl.querySelectorAll !== "function") {
    return [];
  }
  const candidates = Array.from(dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => isElementVisibleFocusable(el));
}

/**
 * Handles `Tab` and `Shift+Tab` inside an open modal dialog, wrapping focus
 * cleanly between the last and first focusable element so keyboard focus
 * never escapes into the background page (#113).
 *
 * Returns `true` when focus wrapping was performed and the event was prevented.
 */
export function handleDialogFocusTrapKeyDown(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
  dialogEl: HTMLElement | null,
  activeElementOverride?: HTMLElement | null,
): boolean {
  if (event.key !== "Tab" || dialogEl === null) {
    return false;
  }

  const focusables = getFocusableElements(dialogEl);
  if (focusables.length === 0) {
    event.preventDefault();
    if (typeof dialogEl.focus === "function") {
      dialogEl.focus();
    }
    return true;
  }

  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active =
    activeElementOverride !== undefined
      ? activeElementOverride
      : typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;

  const isInside =
    active !== null &&
    (active === dialogEl ||
      (typeof dialogEl.contains === "function" && dialogEl.contains(active)) ||
      focusables.includes(active));

  if (event.shiftKey) {
    if (!isInside || active === first || active === dialogEl) {
      event.preventDefault();
      last.focus();
      return true;
    }
    return false;
  }

  if (!isInside || active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }

  return false;
}

export interface UseDialogFocusTrapOptions {
  /** Preferred element to receive initial focus when the dialog opens. */
  readonly initialFocusRef?: { readonly current: HTMLElement | null };
  /** Explicit element to restore focus to when the dialog closes (defaults to previously focused element). */
  readonly restoreFocusRef?: { readonly current: HTMLElement | null };
  /** Called when `Escape` is pressed while the dialog is open. */
  readonly onEscape?: () => void;
}

/** Dialogs that are open now, the one opened last at the end. Only that one gets keys and focus. */
const openDialogs: { returnFocusTo: HTMLElement | null }[] = [];

export const hasOpenDialog = (): boolean => openDialogs.length > 0;

/**
 * Zero-dependency Preact hook enforcing modal keyboard focus trapping (`Tab`/`Shift+Tab`),
 * `focusin` containment, `Escape` dismissal, and previous-focus restoration (#113).
 */
export function useDialogFocusTrap(
  open: boolean,
  dialogRef: { readonly current: HTMLElement | null },
  options: UseDialogFocusTrapOptions = {},
): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // Before the browser paints: whoever sees the dialog can already close it with Escape.
  useLayoutEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }
    const entry = {
      returnFocusTo: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    openDialogs.push(entry);
    const isOnTop = () => openDialogs.at(-1) === entry;

    const focusInitial = () => {
      const preferred = optionsRef.current.initialFocusRef?.current;
      if (preferred !== null && preferred !== undefined && isElementVisibleFocusable(preferred)) {
        preferred.focus();
        return;
      }
      const dialogEl = dialogRef.current;
      const focusables = getFocusableElements(dialogEl);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        dialogEl?.focus();
      }
    };

    // At once: until then, keys would still go to the element below the dialog.
    focusInitial();

    const handleKeyDown = (event: KeyboardEvent) => {
      const dialogEl = dialogRef.current;
      if (dialogEl === null || !isOnTop()) {
        return;
      }
      if (event.key === "Escape" && optionsRef.current.onEscape !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        optionsRef.current.onEscape();
        return;
      }
      if (event.key === "Tab") {
        handleDialogFocusTrapKeyDown(event, dialogEl);
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      const dialogEl = dialogRef.current;
      if (dialogEl === null || !isOnTop()) {
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }
      if (dialogEl.contains(target)) {
        return;
      }
      // Do not steal focus if another modal dialog was opened on top.
      if (target.closest('[role="dialog"], [role="alertdialog"]') !== null) {
        return;
      }
      const focusables = getFocusableElements(dialogEl);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        dialogEl.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("focusin", handleFocusIn);

    return () => {
      const above = openDialogs[openDialogs.indexOf(entry) + 1];
      openDialogs.splice(openDialogs.indexOf(entry), 1);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handleFocusIn);

      const restoreTarget = optionsRef.current.restoreFocusRef?.current ?? entry.returnFocusTo;
      if (above !== undefined) {
        // The dialog above keeps the focus. It came out of this one, which is gone when it closes.
        above.returnFocusTo = restoreTarget;
        return;
      }
      if (
        restoreTarget !== null &&
        restoreTarget !== undefined &&
        restoreTarget.isConnected !== false &&
        typeof restoreTarget.focus === "function"
      ) {
        restoreTarget.focus();
      }
    };
  }, [dialogRef, open]);
}
