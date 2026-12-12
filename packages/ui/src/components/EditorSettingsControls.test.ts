import { describe, expect, it, vi } from "vitest";
import type { VNode } from "preact";
import {
  DEFAULT_EDITOR_FONT_SIZE_PX,
  DEFAULT_EDITOR_TAB_SIZE,
  EDITOR_FONT_SIZE_STEP_PX,
  EditorSettingsControls,
  MAX_EDITOR_FONT_SIZE_PX,
  MIN_EDITOR_FONT_SIZE_PX,
  clampEditorFontSizePx,
  normalizeEditorTabSize,
  stepEditorFontSizePx,
} from "./EditorSettingsControls.js";

function collectButtons(node: unknown, out: VNode<Record<string, unknown>>[] = []): VNode<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node !== "object") {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectButtons(item, out);
    }
    return out;
  }
  const vnode = node as VNode<Record<string, unknown>>;
  if (vnode.type === "button") {
    out.push(vnode);
  }
  if (vnode.props && "children" in vnode.props) {
    collectButtons(vnode.props["children"], out);
  }
  return out;
}

describe("EditorSettingsControls helpers & VDOM", () => {
  it("clamps editor font size strictly to [12, 24] integer range", () => {
    expect(clampEditorFontSizePx(8)).toBe(MIN_EDITOR_FONT_SIZE_PX);
    expect(clampEditorFontSizePx(12)).toBe(12);
    expect(clampEditorFontSizePx(15.6)).toBe(16);
    expect(clampEditorFontSizePx(24)).toBe(MAX_EDITOR_FONT_SIZE_PX);
    expect(clampEditorFontSizePx(99)).toBe(MAX_EDITOR_FONT_SIZE_PX);
    expect(clampEditorFontSizePx(Number.NaN)).toBe(DEFAULT_EDITOR_FONT_SIZE_PX);
  });

  it("steps editor font size in bounded increments", () => {
    expect(stepEditorFontSizePx(14, EDITOR_FONT_SIZE_STEP_PX)).toBe(16);
    expect(stepEditorFontSizePx(14, -EDITOR_FONT_SIZE_STEP_PX)).toBe(12);
    expect(stepEditorFontSizePx(12, -EDITOR_FONT_SIZE_STEP_PX)).toBe(12);
    expect(stepEditorFontSizePx(24, EDITOR_FONT_SIZE_STEP_PX)).toBe(24);
    expect(stepEditorFontSizePx(18, Number.NaN)).toBe(18);
  });

  it("normalizes tab size strictly to 2 or 4", () => {
    expect(normalizeEditorTabSize(2)).toBe(2);
    expect(normalizeEditorTabSize(4)).toBe(4);
    expect(normalizeEditorTabSize(3)).toBe(DEFAULT_EDITOR_TAB_SIZE);
    expect(normalizeEditorTabSize("4", 4)).toBe(4);
    expect(normalizeEditorTabSize(undefined, 4)).toBe(4);
  });

  it("renders accessible controls and dispatches callbacks for stepper, wrap, and tab width", () => {
    const onFontSizeChange = vi.fn();
    const onWordWrapChange = vi.fn();
    const onTabSizeChange = vi.fn();

    const tree = EditorSettingsControls({
      fontSizePx: 14,
      wordWrap: false,
      tabSize: 2,
      defaultFontSizePx: 14,
      onFontSizeChange,
      onWordWrapChange,
      onTabSizeChange,
    });

    const buttons = collectButtons(tree);
    const decBtn = buttons.find((b) => b.props["aria-label"] === "Schriftgröße verkleinern");
    const resetBtn = buttons.find(
      (b) => b.props["aria-label"] === "Schriftgröße zurücksetzen auf 14 px",
    );
    const incBtn = buttons.find((b) => b.props["aria-label"] === "Schriftgröße vergrößern");
    const wrapBtn = buttons.find((b) => b.props["aria-label"] === "Zeilenumbruch im Editor");
    const tab2Btn = buttons.find((b) => b.props["aria-label"] === "2 Leerzeichen");
    const tab4Btn = buttons.find((b) => b.props["aria-label"] === "4 Leerzeichen");

    expect(decBtn).toBeDefined();
    expect(resetBtn).toBeDefined();
    expect(incBtn).toBeDefined();
    expect(wrapBtn).toBeDefined();
    expect(tab2Btn).toBeDefined();
    expect(tab4Btn).toBeDefined();

    expect(decBtn!.props["disabled"]).toBe(false);
    expect(incBtn!.props["disabled"]).toBe(false);
    expect(wrapBtn!.props["role"]).toBe("switch");
    expect(wrapBtn!.props["aria-checked"]).toBe(false);
    expect(wrapBtn!.props["class"]).toBe("oide-btn");
    expect(tab2Btn!.props["aria-pressed"]).toBe(true);
    expect(tab2Btn!.props["class"]).toBe("oide-btn oide-btn--primary");
    expect(tab4Btn!.props["aria-pressed"]).toBe(false);
    expect(tab4Btn!.props["class"]).toBe("oide-btn");

    (decBtn!.props["onClick"] as () => void)();
    expect(onFontSizeChange).toHaveBeenCalledWith(12);

    (incBtn!.props["onClick"] as () => void)();
    expect(onFontSizeChange).toHaveBeenCalledWith(16);

    (resetBtn!.props["onClick"] as () => void)();
    expect(onFontSizeChange).toHaveBeenCalledWith(14);

    (wrapBtn!.props["onClick"] as () => void)();
    expect(onWordWrapChange).toHaveBeenCalledWith(true);

    (tab4Btn!.props["onClick"] as () => void)();
    expect(onTabSizeChange).toHaveBeenCalledWith(4);
  });

  it("disables A− at 12 px and A+ at 24 px", () => {
    const minTree = EditorSettingsControls({
      fontSizePx: 12,
      wordWrap: true,
      tabSize: 4,
      onFontSizeChange: () => {},
      onWordWrapChange: () => {},
      onTabSizeChange: () => {},
    });
    const minButtons = collectButtons(minTree);
    expect(
      minButtons.find((b) => b.props["aria-label"] === "Schriftgröße verkleinern")
        ?.props["disabled"],
    ).toBe(true);
    expect(
      minButtons.find((b) => b.props["aria-label"] === "Schriftgröße vergrößern")
        ?.props["disabled"],
    ).toBe(false);
    expect(
      minButtons.find((b) => b.props["aria-label"] === "Zeilenumbruch im Editor")
        ?.props["class"],
    ).toBe("oide-btn oide-btn--primary");

    const maxTree = EditorSettingsControls({
      fontSizePx: 24,
      wordWrap: false,
      tabSize: 2,
      onFontSizeChange: () => {},
      onWordWrapChange: () => {},
      onTabSizeChange: () => {},
    });
    const maxButtons = collectButtons(maxTree);
    expect(
      maxButtons.find((b) => b.props["aria-label"] === "Schriftgröße vergrößern")
        ?.props["disabled"],
    ).toBe(true);
  });
});
