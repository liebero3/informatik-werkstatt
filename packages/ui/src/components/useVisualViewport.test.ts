import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { measureVisualViewport } from "./useVisualViewport.js";

describe("measureVisualViewport", () => {
  it("reports the keyboard inset and the native pan offset", () => {
    expect(measureVisualViewport(844, { height: 508, offsetTop: 0, scale: 1 })).toEqual({
      viewportHeight: 508,
      viewportOffsetTop: 0,
      keyboardInsetPx: 336,
      keyboardOverlapPx: 0,
      isKeyboardOpen: true,
    });
  });

  it.each([100, 236, 336])("keeps the keyboard open when panned by %i px", (offsetTop) => {
    expect(measureVisualViewport(844, { height: 508, offsetTop, scale: 1 })).toEqual({
      viewportHeight: 508,
      viewportOffsetTop: offsetTop,
      keyboardInsetPx: 336 - offsetTop,
      keyboardOverlapPx: 0,
      isKeyboardOpen: true,
    });
  });

  it("does not mistake pinch-zoom for a keyboard, even when panned", () => {
    expect(
      measureVisualViewport(768, { height: 768 / 1.8, offsetTop: 200, scale: 1.8 }),
    ).toEqual({
      viewportHeight: 768,
      viewportOffsetTop: 0,
      keyboardInsetPx: 0,
      keyboardOverlapPx: 0,
      isKeyboardOpen: false,
    });
  });

  it.each([
    // The visible area is 400px high; the workbench may move down by at most the keyboard height.
    { offsetTop: 0, viewportOffsetTop: 0, keyboardInsetPx: 444, keyboardOverlapPx: 100 },
    { offsetTop: 300, viewportOffsetTop: 300, keyboardInsetPx: 144, keyboardOverlapPx: 100 },
    { offsetTop: 444, viewportOffsetTop: 344, keyboardInsetPx: 0, keyboardOverlapPx: 0 },
  ])(
    "follows keyboard, zoom and a pan of $offsetTop px at the same time",
    ({ offsetTop, ...expected }) => {
      expect(measureVisualViewport(844, { height: 400, offsetTop, scale: 1.25 })).toEqual({
        viewportHeight: 500,
        isKeyboardOpen: true,
        ...expected,
      });
    },
  );

  it("does not mistake a browser toolbar for a keyboard", () => {
    expect(
      measureVisualViewport(844, { height: 730, offsetTop: 0, scale: 1 }),
    ).toMatchObject({ viewportHeight: 730, isKeyboardOpen: false });
  });

  it("never makes the workbench higher than the window through rounding while zoomed", () => {
    expect(
      measureVisualViewport(844, { height: 470, offsetTop: 0, scale: 1.8 }),
    ).toMatchObject({ viewportHeight: 844, isKeyboardOpen: false });
  });

  it("stays inside the window when both height and pan end in half a pixel", () => {
    expect(
      measureVisualViewport(844, { height: 507.5, offsetTop: 336.5, scale: 1 }),
    ).toMatchObject({ viewportHeight: 508, viewportOffsetTop: 336, keyboardOverlapPx: 0 });
  });

  it("fills the larger visible area while the browser hides its toolbars", () => {
    expect(
      measureVisualViewport(664, { height: 745, offsetTop: 0, scale: 1 }),
    ).toMatchObject({ viewportHeight: 745, isKeyboardOpen: false });
  });

  it("ignores the negative offset of an iOS overscroll", () => {
    expect(
      measureVisualViewport(844, { height: 508, offsetTop: -40, scale: 1 }),
    ).toMatchObject({ viewportHeight: 508, viewportOffsetTop: 0, isKeyboardOpen: true });
  });

  it("falls back to the layout height without visualViewport support", () => {
    expect(measureVisualViewport(768, null)).toMatchObject({
      viewportHeight: 768,
      isKeyboardOpen: false,
    });
  });
});

describe("visual viewport variables in tokens.css", () => {
  it("are declared on :root only, so no theme block overrides the measured values", () => {
    const css = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");
    for (const name of ["--oide-vvh", "--oide-vvt", "--oide-kb-inset", "--oide-kb-overlap"]) {
      const declarations = [...css.matchAll(new RegExp(`${name}:`, "g"))];
      expect(declarations, name).toHaveLength(1);
      const before = css.slice(0, declarations[0]!.index);
      const selector = before.slice(0, before.lastIndexOf("{")).split(/[{}]|\*\//).at(-1)?.trim();
      expect(selector, name).toBe(":root");
    }
  });
});
