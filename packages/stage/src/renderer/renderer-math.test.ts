import { describe, expect, it } from "vitest";
import { StageOriginKind } from "../core/command-encoder.js";
import { TurtleEngine } from "../core/turtle-engine.js";
import { STAGE_API_SPEC_V1 } from "../spec/stage-api-spec.js";
import {
  MAX_STAGE_DPR,
  StageCanvas2DRenderer,
  TimelineHistory,
  clampDpr,
  computeLetterboxViewport,
  screenToWorld,
  worldToScreen,
  type Canvas2DContextLike,
  type CanvasLike,
} from "./canvas2d-renderer.js";

function createMockCanvas(): { canvas: CanvasLike; drawCalls: number } {
  const tracker = { drawCalls: 0 };
  const ctx: Canvas2DContextLike = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    fillRect() {
      tracker.drawCalls++;
    },
    strokeRect() {
      tracker.drawCalls++;
    },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fill() {
      tracker.drawCalls++;
    },
    stroke() {
      tracker.drawCalls++;
    },
    fillText() {
      tracker.drawCalls++;
    },
    setLineDash() {},
  };
  const canvas: CanvasLike = {
    width: 0,
    height: 0,
    getContext(id: "2d") {
      return id === "2d" ? ctx : null;
    },
  };
  return {
    canvas,
    get drawCalls() {
      return tracker.drawCalls;
    },
  };
}

describe("Renderer math, DPR capping, TimelineHistory & StageCanvas2DRenderer", () => {
  it("caps devicePixelRatio at MAX_STAGE_DPR (3) and handles invalid values safely", () => {
    expect(MAX_STAGE_DPR).toBe(3);
    expect(clampDpr(1)).toBe(1);
    expect(clampDpr(2)).toBe(2);
    expect(clampDpr(3)).toBe(3);
    expect(clampDpr(4.5)).toBe(3);
    expect(clampDpr(0)).toBe(1);
    expect(clampDpr(-2)).toBe(1);
    expect(clampDpr(Number.NaN)).toBe(1);
  });

  it("maintains exact worldToScreen <-> screenToWorld letterboxing round-trip invariants", () => {
    // Wide container letterboxing a 4:3 (800x600) stage
    const vpMath = computeLetterboxViewport(1200, 600, 800, 600, StageOriginKind.CenterMath);
    expect(vpMath.scale).toBeCloseTo(1, 5);
    expect(vpMath.offsetX).toBeCloseTo(200, 5);
    expect(vpMath.offsetY).toBeCloseTo(0, 5);

    // Center (0,0) maps to (600, 300); +y goes up (smaller screen y)
    const origin = worldToScreen(0, 0, vpMath);
    expect(origin).toEqual({ x: 600, y: 300 });
    const north = worldToScreen(0, 100, vpMath);
    expect(north).toEqual({ x: 600, y: 200 });

    const back = screenToWorld(north.x, north.y, vpMath);
    expect(back.x).toBeCloseTo(0, 6);
    expect(back.y).toBeCloseTo(100, 6);

    // Tall container letterboxing TopLeftMatrix and BottomLeftStage
    for (const originKind of [
      StageOriginKind.CenterMath,
      StageOriginKind.TopLeftMatrix,
      StageOriginKind.BottomLeftStage,
    ]) {
      const vp = computeLetterboxViewport(400, 900, 800, 600, originKind);
      expect(vp.scale).toBeCloseTo(0.5, 5);
      expect(vp.offsetX).toBeCloseTo(0, 5);
      expect(vp.offsetY).toBeCloseTo(300, 5);

      const s = worldToScreen(123.5, -45.25, vp);
      const w = screenToWorld(s.x, s.y, vp);
      expect(w.x).toBeCloseTo(123.5, 5);
      expect(w.y).toBeCloseTo(-45.25, 5);
    }
  });

  it("scrubs TimelineHistory over 2,000+ commands with 500-step checkpoints in < 2 ms", () => {
    const turtle = new TurtleEngine({ maxBatchCommands: 512 });
    for (let i = 0; i < 2000; i++) {
      turtle.forward(2);
      turtle.left(1);
    }
    const packets = turtle.getPackets();

    const history = new TimelineHistory(500);
    for (const p of packets) {
      history.appendBatch(p);
    }

    expect(history.commandCount).toBeGreaterThan(4000);
    expect(history.checkpointCount).toBeGreaterThanOrEqual(8);

    // Warm up JIT once, then measure scrub forward & backward across checkpoints
    history.seekToSeq(1234);

    const targets = [50, 750, 1999, 3450, 2600, 1100, 3900];
    for (const seq of targets) {
      const t0 = performance.now();
      const state = history.seekToSeq(seq);
      const dt = performance.now() - t0;
      expect(state.seq).toBeLessThanOrEqual(seq);
      expect(dt).toBeLessThan(2);
    }

    // Verify exactness at midpoint vs final state
    const half = history.seekToSeq(2002);
    const full = history.seekToSeq(history.maxSeq);
    expect(half.segments.length).toBeLessThan(full.segments.length);
    expect(full.segments.length).toBe(2000);
  });

  it("renders to a CanvasLike target and supports hitTest Reverse Source-Mapping", () => {
    const mock = createMockCanvas();
    const renderer = new StageCanvas2DRenderer(mock.canvas, {
      cssWidth: 800,
      cssHeight: 600,
      dpr: 4, // should clamp to 3
      showGrid: true,
      showProtractor: true,
      showGhostPath: true,
    });

    expect(mock.canvas.width).toBe(2400);
    expect(mock.canvas.height).toBe(1800);

    const turtle = new TurtleEngine({ width: 800, height: 600 });
    turtle.setSourceAnchor({ file: "star.py", line: 12, blockId: "blk_forward_12" });
    turtle.forward(120);

    for (const p of turtle.getPackets()) {
      renderer.applyBatch(p);
    }
    expect(mock.drawCalls).toBeGreaterThan(0);

    // Click at screen coordinates corresponding to world (60, 0) -> screen (460, 300)
    const anchor = renderer.hitTest(460, 300, 8);
    expect(anchor).toMatchObject({
      file: "star.py",
      line: 12,
      blockId: "blk_forward_12",
    });

    // Sanity check STAGE_API_SPEC_V1 export
    expect(STAGE_API_SPEC_V1.schema).toBe("oide.stage-api-spec.v1");
    expect(STAGE_API_SPEC_V1.layers.turtle.methods.length).toBeGreaterThanOrEqual(20);
    expect(STAGE_API_SPEC_V1.layers.gridWorld.actorMethods.length).toBeGreaterThanOrEqual(13);
  });
});
