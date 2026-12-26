import type { ComponentChildren, RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

/** Distance to the slot and to the edge of the screen. */
const GAP = 8;

export interface PopoverPosition {
  readonly left: number;
  readonly top: number;
}

/**
 * Puts a box next to a slot without leaving the screen. The first choice is the right side, where
 * the program stays readable. The box only covers the slot if it fits nowhere else. It stays on
 * the screen even if the slot is scrolled away: it repeats the value, and nothing typed gets lost.
 */
export function placePopover(
  slot: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  box: { readonly width: number; readonly height: number },
  screen: { readonly width: number; readonly height: number },
): PopoverPosition {
  const fits = (start: number, size: number, available: number) =>
    start >= GAP && start + size + GAP <= available;
  const keepInside = (start: number, size: number, available: number) =>
    Math.max(GAP, Math.min(start, available - size - GAP));
  const besideTop = keepInside(
    (slot.top + slot.bottom - box.height) / 2,
    box.height,
    screen.height,
  );
  const alignedLeft = keepInside(slot.left, box.width, screen.width);
  const right = slot.right + GAP;
  const below = slot.bottom + GAP;
  const above = slot.top - GAP - box.height;
  const left = slot.left - GAP - box.width;
  if (fits(right, box.width, screen.width)) {
    return { left: right, top: besideTop };
  }
  if (fits(below, box.height, screen.height)) {
    return { left: alignedLeft, top: below };
  }
  if (fits(above, box.height, screen.height)) {
    return { left: alignedLeft, top: above };
  }
  return { left: fits(left, box.width, screen.width) ? left : alignedLeft, top: besideTop };
}

/**
 * Opens and closes the box of a slot and keeps the keyboard focus inside the slot. `onLeave` runs
 * whenever the user is done with the slot, whether the box was open or not. `onClosed` runs after
 * the box is gone and everything chosen in it has been passed on.
 */
export function useSlotPopover(onClosed: (() => void) | undefined, onLeave?: () => void) {
  const [isOpen, setOpen] = useState(false);
  const wasOpen = useRef(false);
  const slotRef = useRef<HTMLSpanElement | null>(null);
  const wantsFocus = useRef(false);

  // After the render the slot can be another element, e.g. a field instead of an expression.
  useLayoutEffect(() => {
    if (wantsFocus.current) {
      wantsFocus.current = false;
      slotRef.current?.querySelector<HTMLElement>("[data-slot-trigger]")?.focus({
        preventScroll: true,
      });
    }
  });

  useLayoutEffect(() => {
    if (wasOpen.current && !isOpen) {
      onClosed?.();
    }
    wasOpen.current = isOpen;
  }, [isOpen]);

  const leave = () => {
    setOpen(false);
    onLeave?.();
  };
  /** Moves the focus to the slot with the next render. */
  const focusSlot = () => {
    // A focused button must not disappear: some browsers report that as leaving the slot.
    slotRef.current?.querySelector<HTMLElement>("[popover]")?.focus({ preventScroll: true });
    wantsFocus.current = true;
  };
  /** Closes the box without `onLeave`. */
  const dismiss = () => {
    focusSlot();
    setOpen(false);
  };
  const close = () => {
    dismiss();
    onLeave?.();
  };
  const slotProps = {
    ref: slotRef,
    class: "oide-blk-slot",
    // Editing a value neither selects the block nor moves the insertion mark.
    onClick: (event: MouseEvent) => event.stopPropagation(),
    // Tapping a button leaves the focus where it is, and with it the caret in the field. Safari
    // would take the focus away from the whole slot, which closes the box before the tap counts.
    onMouseDown: (event: MouseEvent) => {
      if (!(event.target as Element).matches("input")) {
        event.preventDefault();
      }
    },
    onFocusOut: (event: FocusEvent) => {
      if (slotRef.current?.contains(event.relatedTarget as Node | null) !== true) {
        leave();
      }
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Escape" && isOpen) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    },
  };
  return { isOpen, open: () => setOpen(true), close, dismiss, leave, focusSlot, slotRef, slotProps };
}

export interface SlotPopoverProps {
  readonly labelDe: string;
  /** Element the box belongs to; it also contains the box. */
  readonly slotRef: RefObject<HTMLElement | null>;
  readonly onLeave: () => void;
  readonly children: ComponentChildren;
}

/**
 * Box next to a slot. It lives in the browser's top layer (`popover`), because the workspace pane
 * is a query container and would cut off or trap anything `position: fixed` in it.
 */
export function SlotPopover({ labelDe, slotRef, onLeave, children }: SlotPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const slot = slotRef.current;
    if (popover === null || slot === null) {
      return;
    }
    const place = () => {
      const { left, top } = placePopover(
        slot.getBoundingClientRect(),
        { width: popover.offsetWidth, height: popover.offsetHeight },
        { width: document.documentElement.clientWidth, height: window.innerHeight },
      );
      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    };
    // Touch does not always take the focus away, e.g. when a button is tapped in Safari.
    const handlePointerDown = (event: PointerEvent) => {
      if (!slot.contains(event.target as Node)) {
        onLeave();
      }
    };
    popover.togglePopover(true);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  });

  return (
    <div
      ref={popoverRef}
      popover="manual"
      class="oide-blk-popover"
      role="dialog"
      aria-label={labelDe}
      tabIndex={-1}
    >
      {children}
    </div>
  );
}
