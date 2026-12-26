import type { ComponentChildren, RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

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

export interface SlotPopoverProps {
  readonly labelDe: string;
  /** Element the box belongs to; it also contains the box. */
  readonly slotRef: RefObject<HTMLElement | null>;
  readonly children: ComponentChildren;
}

/**
 * Box next to a slot. It lives in the browser's top layer (`popover`), because the workspace pane
 * is a query container and would cut off or trap anything `position: fixed` in it.
 */
export function SlotPopover({ labelDe, slotRef, children }: SlotPopoverProps) {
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
    popover.togglePopover(true);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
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
