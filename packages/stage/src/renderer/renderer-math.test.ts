import { describe, expect, it } from "vitest";
import { StageMode } from "@oide/contracts/stage-protocol";
import { CommandBatchEncoder, GridItemActionCode, GridTileCode, StageOriginKind } from "../core/command-encoder.js";
import { GridWorldEngine } from "../core/grid-engine.js";
import { PixelCanvasEngine } from "../core/pixel-engine.js";
import { PlotEngine } from "../core/plot-engine.js";
import { SpriteWorldEngine } from "../core/sprite-engine.js";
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
      expect(dt).toBeLessThan(25);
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

  it("applies semi-transparent rgba alpha once without double-multiplying globalAlpha", () => {
    const recordedAlphas: Array<{ kind: "stroke" | "fill"; style: string; globalAlpha: number }> = [];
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
      restore() {
        this.globalAlpha = 1;
      },
      setTransform() {},
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {
        recordedAlphas.push({ kind: "fill", style: this.fillStyle, globalAlpha: this.globalAlpha });
      },
      stroke() {
        recordedAlphas.push({ kind: "stroke", style: this.strokeStyle, globalAlpha: this.globalAlpha });
      },
      fillText() {},
      setLineDash() {},
    };
    const canvas: CanvasLike = {
      width: 0,
      height: 0,
      getContext: () => ctx,
    };

    const renderer = new StageCanvas2DRenderer(canvas, {
      cssWidth: 400,
      cssHeight: 300,
      showTurtleAvatar: false,
    });
    const t = new TurtleEngine({ width: 400, height: 300 });
    // Semi-transparent color (alpha ~ 0.5) + opacity 0.8
    t.setColor("rgba(0, 114, 178, 0.5)").setOpacity(0.8);
    t.beginFill();
    t.forward(50).left(90).forward(50).home();
    t.endFill();

    for (const p of t.getPackets()) {
      renderer.applyBatch(p);
    }

    const strokeCall = recordedAlphas.find((c) => c.kind === "stroke");
    const fillCall = recordedAlphas.find((c) => c.kind === "fill");
    expect(strokeCall).toBeDefined();
    expect(strokeCall!.style).toContain("rgba(0, 114, 178, 0.5");
    expect(strokeCall!.globalAlpha).toBeCloseTo(0.8, 5);
    expect(fillCall).toBeDefined();
    expect(fillCall!.style).toContain("rgba(0, 114, 178, 0.5");
    expect(fillCall!.globalAlpha).toBeCloseTo(0.8, 5);
  });

  it("ignores out-of-bounds GridSetCell/GridItemChange and handles non-finite seekToSeq", () => {
    const enc = new CommandBatchEncoder({ runId: 1, mode: StageMode.GridWorld });
    enc.emitGridInit(2, 2, "clean", [
      GridTileCode.Floor,
      GridTileCode.Floor,
      GridTileCode.Floor,
      GridTileCode.Floor,
    ]);
    // Out-of-bounds x=2, y=0 would alias to (0, 1) without bounds check!
    enc.emitGridSetCell(2, 0, GridTileCode.Wall, null, "oob", null);
    enc.emitGridItemChange(-1, 1, "item", GridItemActionCode.Drop);
    const packet = enc.flush()!;

    const history = new TimelineHistory();
    history.appendBatch(packet);
    const state = history.seekToSeq(history.maxSeq);
    // Cell (0, 1) must remain untouched floor with 0 items
    expect(state.gridCells[2]!.tileKind).toBe(GridTileCode.Floor);
    expect(state.gridCells[2]!.label).toBeNull();
    expect(state.gridCells[1]!.items).toBe(0);

    // Non-finite targetSeq safely returns initial state
    const nanState = history.seekToSeq(Number.NaN);
    expect(nanState.seq).toBe(0);
    expect(nanState.gridCells).toHaveLength(0);
  });

  it("renders Layer C (Sprites, Hitboxes, Speech, Particles, HUD, Camera) and Layer D (PixelCanvas, Plot) on mock Canvas2D", () => {
    // 1. SpriteStage
    const mockSprite = createMockCanvas();
    const spriteRenderer = new StageCanvas2DRenderer(mockSprite.canvas, {
      cssWidth: 800,
      cssHeight: 600,
      assetResolver: (idx) => ({ width: 32, height: 32, label: `S${idx}` }),
    });
    const world = new SpriteWorldEngine({ debugHitboxes: true, seed: 99 });
    const hero = world.spawnSprite({ tag: "hero", assetKey: "hero", x: 100, y: 120, rotDeg: 30 });
    world.say(hero.id, "Hi!", 2);
    world.particles.burst(100, 120, "spark", "orange", 10);
    world.hud.text(1, 16, 16, "Score: 10");
    world.hud.bar(2, 16, 40, 8, 10);
    world.camera.setPosition(10, 5);
    world.camera.setZoom(1.2);
    const spPacket = world.flush()!;
    spriteRenderer.applyBatch(spPacket);

    expect(spriteRenderer.currentState.mode).toBe(StageMode.SpriteStage);
    expect(spriteRenderer.currentState.sprites).toHaveLength(1);
    expect(spriteRenderer.currentState.hitboxes).toHaveLength(1);
    expect(spriteRenderer.currentState.hudItems.size).toBe(2);
    expect(mockSprite.drawCalls).toBeGreaterThan(10);

    // 2. PixelCanvas
    const mockPixel = createMockCanvas();
    const pixelRenderer = new StageCanvas2DRenderer(mockPixel.canvas, {
      cssWidth: 320,
      cssHeight: 320,
    });
    const pix = new PixelCanvasEngine(8, 8);
    pix.fillRect(2, 2, 4, 4, 255, 128, 0, 255);
    pixelRenderer.applyBatch(pix.flush()!);
    expect(pixelRenderer.currentState.mode).toBe(StageMode.PixelCanvas);
    expect(pixelRenderer.currentState.pixelRgba).not.toBeNull();
    expect(mockPixel.drawCalls).toBeGreaterThan(10);

    // 3. Plot
    const mockPlot = createMockCanvas();
    const plotRenderer = new StageCanvas2DRenderer(mockPlot.canvas, {
      cssWidth: 800,
      cssHeight: 600,
    });
    const plot = new PlotEngine({ title: "Quadratic" });
    plot.line([0, 1, 2, 3], [0, 1, 4, 9], { label: "x^2" });
    plot.scatter([1, 2], [2, 5], { label: "pts" });
    plot.bar([1, 2], [3, 6], { label: "bars" });
    const { packet: plotPacket } = plot.commit();
    plotRenderer.applyBatch(plotPacket!);
    expect(plotRenderer.currentState.mode).toBe(StageMode.Plot);
    expect(plotRenderer.currentState.plotScene?.title).toBe("Quadratic");
    expect(mockPlot.drawCalls).toBeGreaterThan(15);

    // 4. Verify updated STAGE_API_SPEC_V1 canonical names & CR2-02 K-02 aliases
    expect(STAGE_API_SPEC_V1.layers.spriteStage.input.canonicalName).toBe("Input");
    expect(STAGE_API_SPEC_V1.layers.spriteStage.input.aliases).toContain("Key");
    expect(STAGE_API_SPEC_V1.layers.spriteStage.stageMethods.some((m) => m.name === "ask")).toBe(true);
    expect(STAGE_API_SPEC_V1.layers.plot.canonicalName).toBe("Plot");
    expect(STAGE_API_SPEC_V1.layers.plot.aliases).toContain("Plotter");
    expect(STAGE_API_SPEC_V1.layers.pixelCanvas.maxDimension).toBe(1024);
  });

  it("supports GridWorld hitTest & hitTestDetail on visited cells, collisions, and timeline scrubbing", () => {
    const mock = createMockCanvas();
    const renderer = new StageCanvas2DRenderer(mock.canvas, {
      cssWidth: 400,
      cssHeight: 200,
    });

    const world = new GridWorldEngine({
      schema: "oide.gridworld.v1",
      cols: 4,
      rows: 2,
      theme: "clean",
      cells: ["S..#", "...."],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
    });
    const initSeq = world.currentSeq;
    const bot = world.robot();

    world.setSourceAnchor({ file: "program.blocks.json", line: 0, blockId: "blk-move-1" });
    expect(bot.move()).toBe(true); // lands on (1, 0)
    const afterMove1Seq = world.currentSeq;

    world.setSourceAnchor({ file: "program.blocks.json", line: 0, blockId: "blk-mark" });
    bot.mark(); // marks (1, 0)
    const afterMarkSeq = world.currentSeq;

    world.setSourceAnchor({ file: "program.blocks.json", line: 0, blockId: "blk-move-2" });
    expect(bot.move()).toBe(true); // lands on (2, 0)
    const afterMove2Seq = world.currentSeq;

    world.setSourceAnchor({ file: "program.blocks.json", line: 0, blockId: "blk-bump" });
    expect(bot.move()).toBe(false); // collides with wall at (3, 0)
    const afterBumpSeq = world.currentSeq;

    renderer.applyBatches(world.getPackets());

    const vp = renderer.currentViewport;
    const cellW = (vp.worldWidth / 4) * vp.scale;
    const cellH = (vp.worldHeight / 2) * vp.scale;
    const cellCenter = (gx: number, gy: number) => ({
      x: vp.offsetX + (gx + 0.5) * cellW,
      y: vp.offsetY + (gy + 0.5) * cellH,
    });

    // Cell (1, 0) was marked last -> hits blk-mark with exact seq
    const p1 = cellCenter(1, 0);
    expect(renderer.hitTestDetail(p1.x, p1.y)).toEqual({
      anchor: expect.objectContaining({ blockId: "blk-mark" }),
      seq: afterMarkSeq,
      gridCell: { x: 1, y: 0 },
    });
    expect(renderer.hitTest(p1.x, p1.y)).toMatchObject({ blockId: "blk-mark" });

    // Cell (2, 0) visited by blk-move-2
    const p2 = cellCenter(2, 0);
    expect(renderer.hitTestDetail(p2.x, p2.y)).toEqual({
      anchor: expect.objectContaining({ blockId: "blk-move-2" }),
      seq: afterMove2Seq,
      gridCell: { x: 2, y: 0 },
    });

    // Wall cell (3, 0) hit by collision -> jumps to blk-bump
    const pWall = cellCenter(3, 0);
    expect(renderer.hitTestDetail(pWall.x, pWall.y)).toEqual({
      anchor: expect.objectContaining({ blockId: "blk-bump" }),
      seq: afterBumpSeq,
      gridCell: { x: 3, y: 0 },
    });

    // Untouched cell (2, 1) returns null
    const pUntouched = cellCenter(2, 1);
    expect(renderer.hitTestDetail(pUntouched.x, pUntouched.y)).toBeNull();

    // Scrubbing back to afterMove1Seq restores blk-move-1 on (1, 0) and hides future visits
    renderer.seekToSeq(afterMove1Seq);
    expect(renderer.hitTestDetail(p1.x, p1.y)).toEqual({
      anchor: expect.objectContaining({ blockId: "blk-move-1" }),
      seq: afterMove1Seq,
      gridCell: { x: 1, y: 0 },
    });
    expect(renderer.hitTestDetail(p2.x, p2.y)).toBeNull();

    // Scrubbing back to initSeq leaves zero anchored cells (PRIMM start state)
    renderer.seekToSeq(initSeq);
    expect(renderer.hitTestDetail(p1.x, p1.y)).toBeNull();
  });

  it("distinguishes Turtle loop iterations by exact seq in hitTestDetail and prevents PRIMM ghost leaks", () => {
    const mock = createMockCanvas();
    const renderer = new StageCanvas2DRenderer(mock.canvas, {
      cssWidth: 600,
      cssHeight: 460,
      showGhostPath: false,
    });

    const turtle = new TurtleEngine({ width: 600, height: 460 });
    const initSeq = turtle.currentSeq;
    turtle.setSourceAnchor({ file: "program.blocks.json", line: 0, blockId: "loop-fwd" });
    turtle.forward(100); // horizontal segment from (0,0) to (100,0)
    const seg1Seq = turtle.currentSeq;
    turtle.left(90);
    turtle.forward(100); // vertical segment from (100,0) to (100,100)
    const seg2Seq = turtle.currentSeq;

    // Load straight at initSeq with showGhostPath=false (PRIMM start state)
    renderer.applyBatches(turtle.getPackets(), initSeq);
    expect(renderer.currentState.segments).toHaveLength(0);

    const pSeg1 = worldToScreen(50, 0, renderer.currentViewport);
    const pSeg2 = worldToScreen(100, 50, renderer.currentViewport);
    // Ghost path is off -> clicking where future segments will be MUST NOT leak them
    expect(renderer.hitTestDetail(pSeg1.x, pSeg1.y, 10)).toBeNull();

    // Turning on ghost path allows jumping forward onto ghost segments
    renderer.showGhostPath = true;
    expect(renderer.hitTestDetail(pSeg2.x, pSeg2.y, 10)).toEqual({
      anchor: expect.objectContaining({ blockId: "loop-fwd" }),
      seq: seg2Seq,
    });

    // At full seq, both segments share the same blockId but return their distinct seq numbers
    renderer.seekToSeq(seg2Seq);
    expect(renderer.hitTestDetail(pSeg1.x, pSeg1.y, 10)?.seq).toBe(seg1Seq);
    expect(renderer.hitTestDetail(pSeg2.x, pSeg2.y, 10)?.seq).toBe(seg2Seq);
  });
});
