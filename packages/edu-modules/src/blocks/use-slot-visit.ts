import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ExprNode } from "./ast.js";
import { getHistoryShortcut } from "./use-block-editor.js";

/** From turning to a value until leaving it. Everything in between is one undo step. */
interface SlotVisit {
  readonly isOpen: boolean;
  /** Typed text, until the field is left. `null` shows the value of the program. */
  readonly draft: string | null;
  /** The value when the visit began. */
  readonly start: ExprNode;
}

/** Belongs to one revision of the program and means nothing in any other. */
interface SlotState {
  readonly revision: number;
  readonly visit: SlotVisit | null;
  /** An expression this editor cannot build, kept while a simple value takes its place. */
  readonly replaced: ExprNode | null;
}

export interface SlotVisitOptions {
  readonly expr: ExprNode;
  /** Goes up whenever the program changes other than by an edit, see `useBlockEditor`. */
  readonly revision: number;
  /** A value of the wrong kind is not offered again after it was replaced. */
  readonly isRightKind: boolean;
  /** Whether the box of this slot can build a value. */
  readonly isSimple: (expr: ExprNode) => boolean;
  /** Whether the program already contains what the typed text says. */
  readonly isSaved?: (draft: string) => boolean;
  /** What becomes of the typed text on leaving; `null` drops it. */
  readonly complete?: (draft: string) => ExprNode | null;
  readonly onChange: (expr: ExprNode) => void;
  /** The visit is over: whatever comes next is a step of its own. */
  readonly onLeft: (() => void) | undefined;
}

/** The only place that knows what is typed or open in a slot, and the only way to leave it. */
export function useSlotVisit({
  expr,
  revision,
  isRightKind,
  isSimple,
  isSaved,
  complete,
  onChange,
  onLeft,
}: SlotVisitOptions) {
  const fresh: SlotState = { revision, visit: null, replaced: null };
  const [state, setState] = useState(fresh);
  const { visit, replaced } = state.revision === revision ? state : fresh;
  const slotRef = useRef<HTMLSpanElement | null>(null);
  const wantsFocus = useRef(false);
  /** Mirrors the latest draft synchronously so `setDraft(null); close()` never sees a stale draft. */
  const draftRef = useRef<string | null>(null);
  draftRef.current = visit?.draft ?? null;

  // The program changed under the visit: the focused part may go, but the focus stays here.
  if (state.revision !== revision && slotRef.current?.contains(document.activeElement) === true) {
    wantsFocus.current = true;
  }

  // After the render the slot can be another element, e.g. a field instead of an expression.
  useLayoutEffect(() => {
    if (wantsFocus.current) {
      wantsFocus.current = false;
      slotRef.current?.querySelector<HTMLElement>("[data-slot-trigger]")?.focus({
        preventScroll: true,
      });
    }
  });

  const update = (change: (state: SlotState) => Partial<SlotState>) =>
    setState((latest) => {
      const current = latest.revision === revision ? latest : fresh;
      return { ...current, ...change(current) };
    });
  const continueVisit = (change: Partial<SlotVisit>) =>
    update((current) => ({
      visit: { ...(current.visit ?? { isOpen: false, draft: null, start: expr }), ...change },
    }));

  const change = (next: ExprNode) => {
    if (!isSimple(expr) && isSimple(next)) {
      update(() => ({ replaced: isRightKind ? expr : null }));
    }
    onChange(next);
  };

  /** Records an inline edit without opening the popover, so leaving still fires `onLeft` once. */
  const editInline = (next: ExprNode) => {
    continueVisit({});
    change(next);
  };

  /** Ends the visit and writes at most once: `last`, or else what the typed text becomes. */
  const leave = (last: ExprNode | null = null) => {
    if (visit === null) {
      return;
    }
    const activeDraft = draftRef.current;
    draftRef.current = null;
    const completed = last ?? (activeDraft === null ? null : (complete?.(activeDraft) ?? null));
    update(() => ({ visit: null }));
    if (completed !== null) {
      change(completed);
    }
    onLeft?.();
  };

  /** Keeps focus safely inside the popover before swapping out a focused inline input. */
  const focusPopover = () => {
    slotRef.current?.querySelector<HTMLElement>("[popover]")?.focus({ preventScroll: true });
  };

  /** Moves the focus to the slot with the next render. */
  const focusSlot = () => {
    // A focused button must not disappear: some browsers report that as leaving the slot.
    focusPopover();
    wantsFocus.current = true;
  };
  const close = (last: ExprNode | null = null) => {
    focusSlot();
    leave(last);
  };

  // Touch does not always take the focus away, e.g. when a button is tapped in Safari.
  useLayoutEffect(() => {
    if (visit === null) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (slotRef.current?.contains(event.target as Node) !== true) {
        leave();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  });

  /** Typed text that is not in the program yet, in a visit that has changed nothing so far. */
  const hasOnlyDraft = () =>
    visit !== null &&
    visit.draft !== null &&
    isSaved?.(visit.draft) === false &&
    JSON.stringify(visit.start) === JSON.stringify(expr);

  const slotProps = {
    ref: slotRef,
    class: "oide-blk-slot",
    // Editing a value neither selects the block nor moves the insertion mark.
    onClick: (event: MouseEvent) => event.stopPropagation(),
    // Tapping a button leaves the focus where it is, and with it the caret in the field. Safari
    // would take the focus away from the whole slot, which closes the box before the tap counts.
    onMouseDown: (event: MouseEvent) => {
      if (!(event.target as Element).matches("input, select, option")) {
        event.preventDefault();
      }
    },
    onFocusOut: (event: FocusEvent) => {
      if (slotRef.current?.contains(event.relatedTarget as Node | null) !== true) {
        leave();
      }
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Escape" && visit?.isOpen === true) {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (getHistoryShortcut(event) === "undo" && hasOnlyDraft()) {
        event.preventDefault(); // nothing else is undone: the text was the last thing that happened
        draftRef.current = null;
        focusSlot();
        update(() => ({ visit: null }));
      }
    },
  };
  return {
    slotRef,
    slotProps,
    isOpen: visit?.isOpen === true,
    draft: visit?.draft ?? null,
    open: () => continueVisit({ isOpen: true }),
    setDraft: (draft: string | null) => {
      draftRef.current = draft;
      continueVisit({ draft });
    },
    change,
    editInline,
    close,
    focusPopover,
    focusSlot,
    /** Can be put back instead of the simple value that is there now. */
    restorable: isSimple(expr) ? replaced : null,
  };
}
