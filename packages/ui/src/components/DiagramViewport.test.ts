import { describe, expect, it } from "vitest";
import {
  computeFitAvoidingControls,
  computeRevealShift,
  mapViewBoxBoundsToPixels,
  resolveDiagramWheelAction,
  zoomAroundPoint,
  type DiagramFitBounds,
  type DiagramViewportTransform,
} from "./DiagramViewport.js";

function project(bounds: DiagramFitBounds, view: DiagramViewportTransform) {
  const left = bounds.x * view.scale + view.offsetX;
  const top = bounds.y * view.scale + view.offsetY;
  return {
    left,
    top,
    right: left + bounds.width * view.scale,
    bottom: top + bounds.height * view.scale,
  };
}

describe("computeRevealShift", () => {
  it("moves an element only if it is cut off, and then away from the edge", () => {
    expect(computeRevealShift(0, 60, 400, 16)).toBe(0);
    expect(computeRevealShift(340, 400, 400, 16)).toBe(0);
    expect(computeRevealShift(-300, -240, 400, 16)).toBe(316);
    expect(computeRevealShift(380, 440, 400, 16)).toBe(-56);
  });

  it("centers an element that is larger than the viewport", () => {
    expect(computeRevealShift(-100, 700, 400, 16)).toBe(-100);
  });
});

describe("mapViewBoxBoundsToPixels", () => {
  const viewBox = { x: 50, y: 20, width: 400, height: 200 };
  const content = { x: 80, y: 60, width: 300, height: 100 };

  it("applies the scale and centering of an SVG that fills a differently shaped box", () => {
    // 1200x1000 box: 3 pixels per unit, 400 px free height split above and below
    expect(
      mapViewBoxBoundsToPixels(content, viewBox, { x: 0, y: 0, width: 1200, height: 1000 }),
    ).toEqual({ x: 90, y: 320, width: 900, height: 300 });
  });

  it("only removes the viewBox origin for SVGs with a fixed pixel size", () => {
    expect(
      mapViewBoxBoundsToPixels(content, viewBox, { x: 0, y: 0, width: 400, height: 200 }),
    ).toEqual({ x: 30, y: 40, width: 300, height: 100 });
  });
});

describe("computeFitAvoidingControls", () => {
  it("uses the whole viewport when the buttons do not cover the content", () => {
    const content = { x: 0, y: 0, width: 300, height: 120 };
    const controls = { x: 583, y: 8, width: 209, height: 32 };
    expect(computeFitAvoidingControls(800, 600, content, controls)).toEqual({
      scale: 1,
      offsetX: 250,
      offsetY: 240,
    });
  });

  it.each([
    ["phone landscape", 438, 152, { x: 204, y: 8, width: 226, height: 44 }],
    ["small phone", 320, 110, { x: 86, y: 8, width: 226, height: 44 }],
    ["phone portrait", 390, 421, { x: 149, y: 8, width: 233, height: 44 }],
  ])("keeps the content visible and clear of the buttons on a %s", (_name, w, h, controls) => {
    for (const content of [
      { x: 60, y: 10, width: 260, height: 130 },
      { x: 5, y: 5, width: w - 10, height: h - 10 },
    ]) {
      const box = project(content, computeFitAvoidingControls(w, h, content, controls));
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(w);
      expect(box.bottom).toBeLessThanOrEqual(h);
      expect(box.right <= controls.x || box.top >= controls.y + controls.height).toBe(true);
    }
  });
});

describe("zoomAroundPoint", () => {
  it("keeps the content below the anchor in place, also at the scale limits", () => {
    let view: DiagramViewportTransform = { scale: 0.8, offsetX: 40, offsetY: -25 };
    const anchor = { x: 310, y: 190 };
    const contentX = (anchor.x - view.offsetX) / view.scale;
    const contentY = (anchor.y - view.offsetY) / view.scale;
    for (const factor of [1.2, 1.2, 1.004, 9, 0.5, 0.01]) {
      view = zoomAroundPoint(view, factor, anchor, 0.4, 3);
      expect(contentX * view.scale + view.offsetX).toBeCloseTo(anchor.x, 6);
      expect(contentY * view.scale + view.offsetY).toBeCloseTo(anchor.y, 6);
    }
    expect(view.scale).toBe(0.4);
  });
});

describe("resolveDiagramWheelAction", () => {
  const wheel = { deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false };

  it("pans for small, horizontal and diagonal trackpad swipes", () => {
    expect(resolveDiagramWheelAction({ ...wheel, deltaY: 4, wheelDeltaY: -12 })).toEqual({
      kind: "pan",
      dx: -0,
      dy: -4,
    });
    expect(resolveDiagramWheelAction({ ...wheel, deltaX: 6, wheelDeltaY: 0 })).toMatchObject({
      kind: "pan",
      dx: -6,
    });
    expect(
      resolveDiagramWheelAction({ ...wheel, deltaX: 3, deltaY: 40, wheelDeltaY: -120 }),
    ).toMatchObject({ kind: "pan", dx: -3, dy: -40 });
    // A running swipe stays a swipe even if one event looks like a mouse wheel notch
    expect(
      resolveDiagramWheelAction({ ...wheel, deltaY: 40, wheelDeltaY: -120 }, true),
    ).toMatchObject({ kind: "pan", dy: -40 });
  });

  it("zooms one step per mouse wheel notch regardless of the delta unit", () => {
    const zoomIn = { kind: "zoom", factor: 1.1 };
    expect(resolveDiagramWheelAction({ ...wheel, deltaY: -100, wheelDeltaY: 120 })).toEqual(zoomIn);
    // macOS reports a notch as about 4 px, Firefox as 3 lines
    expect(resolveDiagramWheelAction({ ...wheel, deltaY: -4, wheelDeltaY: 120 })).toEqual(zoomIn);
    expect(resolveDiagramWheelAction({ ...wheel, deltaY: -3, deltaMode: 1 })).toEqual(zoomIn);
    expect(resolveDiagramWheelAction({ ...wheel, deltaY: 100, wheelDeltaY: -120 })).toEqual({
      kind: "zoom",
      factor: 1 / 1.1,
    });
  });

  it("zooms in proportion to a trackpad pinch", () => {
    const small = resolveDiagramWheelAction({ ...wheel, ctrlKey: true, deltaY: -1 });
    const large = resolveDiagramWheelAction({ ...wheel, ctrlKey: true, deltaY: -8 });
    expect(small.kind === "zoom" && small.factor).toBeCloseTo(1.01, 3);
    expect(large.kind === "zoom" && large.factor).toBeCloseTo(1.083, 3);
  });

  it("does not mistake Chromium pinch events for mouse wheel notches", () => {
    // Chromium sends wheelDeltaY = ±120 with every pinch event, however small the movement
    const pinch = { ...wheel, ctrlKey: true };
    const zoomIn = resolveDiagramWheelAction({ ...pinch, deltaY: -1.24, wheelDeltaY: 120 });
    const zoomOut = resolveDiagramWheelAction({ ...pinch, deltaY: 1.24, wheelDeltaY: -120 });
    expect(zoomIn.kind === "zoom" && zoomIn.factor).toBeCloseTo(1.0125, 4);
    expect(zoomOut.kind === "zoom" && zoomOut.factor).toBeCloseTo(0.9877, 4);
  });

  it("limits the zoom step of Ctrl or Cmd with a mouse wheel", () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const notch = { ...wheel, ...modifier, deltaY: -100, wheelDeltaY: 120 };
      expect(resolveDiagramWheelAction(notch)).toEqual({ kind: "zoom", factor: 1.25 });
    }
    // Firefox reports lines instead of pixels
    expect(
      resolveDiagramWheelAction({ ...wheel, ctrlKey: true, deltaY: -3, deltaMode: 1 }),
    ).toEqual({ kind: "zoom", factor: 1.1 });
  });
});
