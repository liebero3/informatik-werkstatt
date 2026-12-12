import { describe, expect, it, vi } from "vitest";
import {
  getFocusableElements,
  handleDialogFocusTrapKeyDown,
  isElementVisibleFocusable,
} from "./focus-trap.js";

interface MockElOptions {
  readonly id: string;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly tabIndex?: number;
  readonly display?: string;
  readonly visibility?: string;
  readonly inertAncestor?: boolean;
}

function createMockElement(opts: MockElOptions) {
  const focus = vi.fn();
  const attrs = new Map<string, string>();
  if (opts.disabled) {
    attrs.set("disabled", "");
  }
  if (opts.hidden) {
    attrs.set("hidden", "");
  }
  if (opts.tabIndex !== undefined) {
    attrs.set("tabindex", String(opts.tabIndex));
  }

  const el = {
    id: opts.id,
    disabled: opts.disabled ?? false,
    hidden: opts.hidden ?? false,
    tabIndex: opts.tabIndex ?? 0,
    style: {
      display: opts.display ?? "",
      visibility: opts.visibility ?? "",
    },
    focus,
    hasAttribute: (name: string) => attrs.has(name),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    closest: (selector: string) => {
      if (opts.inertAncestor && selector.includes("[inert]")) {
        return {};
      }
      if (opts.hidden && selector.includes("[hidden]")) {
        return {};
      }
      return null;
    },
  };

  return el as unknown as HTMLElement & { readonly focus: ReturnType<typeof vi.fn> };
}

function createMockDialog(elements: readonly HTMLElement[]) {
  const focus = vi.fn();
  const dialog = {
    focus,
    querySelectorAll: () => elements,
    contains: (node: Node | null) => elements.includes(node as HTMLElement),
  };
  return dialog as unknown as HTMLElement & { readonly focus: ReturnType<typeof vi.fn> };
}

describe("dialog focus trap helper (#113)", () => {
  it("filters out disabled, hidden, negative tabindex, invisible, and inert elements", () => {
    const visibleInput = createMockElement({ id: "search" });
    const disabledBtn = createMockElement({ id: "disabled", disabled: true });
    const hiddenBtn = createMockElement({ id: "hidden", hidden: true });
    const negTabBtn = createMockElement({ id: "option", tabIndex: -1 });
    const displayNoneBtn = createMockElement({ id: "none", display: "none" });
    const visHiddenBtn = createMockElement({ id: "vis", visibility: "hidden" });
    const inertChild = createMockElement({ id: "inert", inertAncestor: true });
    const closeBtn = createMockElement({ id: "close" });

    expect(isElementVisibleFocusable(visibleInput)).toBe(true);
    expect(isElementVisibleFocusable(disabledBtn)).toBe(false);
    expect(isElementVisibleFocusable(hiddenBtn)).toBe(false);
    expect(isElementVisibleFocusable(negTabBtn)).toBe(false);
    expect(isElementVisibleFocusable(displayNoneBtn)).toBe(false);
    expect(isElementVisibleFocusable(visHiddenBtn)).toBe(false);
    expect(isElementVisibleFocusable(inertChild)).toBe(false);

    const dialog = createMockDialog([
      visibleInput,
      disabledBtn,
      hiddenBtn,
      negTabBtn,
      displayNoneBtn,
      visHiddenBtn,
      inertChild,
      closeBtn,
    ]);

    const focusables = getFocusableElements(dialog);
    expect(focusables).toEqual([visibleInput, closeBtn]);
  });

  it("wraps Tab forward from last focusable element to first", () => {
    const first = createMockElement({ id: "first" });
    const middle = createMockElement({ id: "middle" });
    const last = createMockElement({ id: "last" });
    const dialog = createMockDialog([first, middle, last]);

    const preventDefault = vi.fn();
    const wrapped = handleDialogFocusTrapKeyDown(
      { key: "Tab", shiftKey: false, preventDefault },
      dialog,
      last,
    );

    expect(wrapped).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(1);
    expect(last.focus).not.toHaveBeenCalled();
  });

  it("wraps Shift+Tab backward from first focusable element to last", () => {
    const first = createMockElement({ id: "first" });
    const middle = createMockElement({ id: "middle" });
    const last = createMockElement({ id: "last" });
    const dialog = createMockDialog([first, middle, last]);

    const preventDefault = vi.fn();
    const wrapped = handleDialogFocusTrapKeyDown(
      { key: "Tab", shiftKey: true, preventDefault },
      dialog,
      first,
    );

    expect(wrapped).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(last.focus).toHaveBeenCalledTimes(1);
    expect(first.focus).not.toHaveBeenCalled();
  });

  it("allows native Tab navigation between interior elements", () => {
    const first = createMockElement({ id: "first" });
    const middle = createMockElement({ id: "middle" });
    const last = createMockElement({ id: "last" });
    const dialog = createMockDialog([first, middle, last]);

    const preventDefault = vi.fn();
    expect(
      handleDialogFocusTrapKeyDown({ key: "Tab", shiftKey: false, preventDefault }, dialog, first),
    ).toBe(false);
    expect(
      handleDialogFocusTrapKeyDown({ key: "Tab", shiftKey: false, preventDefault }, dialog, middle),
    ).toBe(false);
    expect(
      handleDialogFocusTrapKeyDown({ key: "Tab", shiftKey: true, preventDefault }, dialog, last),
    ).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("pulls focus back inside the dialog if activeElement escaped to the background", () => {
    const first = createMockElement({ id: "first" });
    const last = createMockElement({ id: "last" });
    const outside = createMockElement({ id: "outside" });
    const dialog = createMockDialog([first, last]);

    const preventDefaultFwd = vi.fn();
    expect(
      handleDialogFocusTrapKeyDown(
        { key: "Tab", shiftKey: false, preventDefault: preventDefaultFwd },
        dialog,
        outside,
      ),
    ).toBe(true);
    expect(preventDefaultFwd).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(1);

    const preventDefaultBack = vi.fn();
    expect(
      handleDialogFocusTrapKeyDown(
        { key: "Tab", shiftKey: true, preventDefault: preventDefaultBack },
        dialog,
        outside,
      ),
    ).toBe(true);
    expect(preventDefaultBack).toHaveBeenCalledTimes(1);
    expect(last.focus).toHaveBeenCalledTimes(1);
  });

  it("falls back to focusing the dialog container when no focusable children exist", () => {
    const dialog = createMockDialog([]);
    const preventDefault = vi.fn();

    expect(
      handleDialogFocusTrapKeyDown({ key: "Tab", shiftKey: false, preventDefault }, dialog, null),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dialog.focus).toHaveBeenCalledTimes(1);
  });

  it("ignores non-Tab keys and null dialog containers", () => {
    const first = createMockElement({ id: "first" });
    const dialog = createMockDialog([first]);
    const preventDefault = vi.fn();

    expect(
      handleDialogFocusTrapKeyDown({ key: "Enter", shiftKey: false, preventDefault }, dialog, first),
    ).toBe(false);
    expect(
      handleDialogFocusTrapKeyDown({ key: "Tab", shiftKey: false, preventDefault }, null, first),
    ).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
