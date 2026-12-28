import { describe, expect, it } from "vitest";
import { StageMode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor, rgbaToCss } from "../core/color.js";
import { CommandBatchEncoder, GridTileCode, StageOriginKind } from "../core/command-encoder.js";
import { PixelCanvasEngine } from "../core/pixel-engine.js";
import { TurtleEngine, exportTurtleSvg } from "../core/turtle-engine.js";
import {
  StageCanvas2DRenderer,
  TimelineHistory,
  gridTileColor,
  type Canvas2DContextLike,
  type CanvasLike,
} from "./canvas2d-renderer.js";

interface DrawCall {
  readonly op: string;
  readonly style: string;
  readonly args: readonly unknown[];
  readonly smoothing: boolean | undefined;
}

function createRecordingCanvas(): { canvas: CanvasLike; calls: DrawCall[] } {
  const calls: DrawCall[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    save() {},
    restore() {},
    setTransform() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    setLineDash() {},
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }),
  } as unknown as Canvas2DContextLike;
  const record = (op: string, styleKey: "fillStyle" | "strokeStyle") =>
    (...args: unknown[]) => {
      calls.push({ op, style: ctx[styleKey], args, smoothing: ctx.imageSmoothingEnabled });
    };
  ctx.clearRect = record("clearRect", "fillStyle");
  ctx.fillRect = record("fillRect", "fillStyle");
  ctx.strokeRect = record("strokeRect", "strokeStyle");
  ctx.fill = record("fill", "fillStyle");
  ctx.stroke = record("stroke", "strokeStyle");
  ctx.fillText = record("fillText", "fillStyle");
  ctx.putImageData = record("putImageData", "fillStyle");
  ctx.drawImage = record("drawImage", "fillStyle");
  return { canvas: { width: 0, height: 0, getContext: () => ctx }, calls };
}

const css = (color: string): string => rgbaToCss(parseColor(color));
const BLACK = css("#000000");
const YELLOW = css("#F0E442");
const RED = css("#FF0000");

/** Black line, then a yellow square with its own outline on top, then a red dot and a black text. */
function drawOverlappingScene(t: TurtleEngine): void {
  t.setColor("#000000").setWidth(20);
  t.jumpTo(-200, 0).moveTo(200, 0);
  t.jumpTo(-50, -50).setColor("#F0E442");
  t.beginFill();
  t.moveTo(50, -50).moveTo(50, 50).moveTo(-50, 50).moveTo(-50, -50);
  t.endFill();
  t.setColor("#FF0000").dot(10);
  t.setColor("#000000").moveTo(0, 0).write("Hallo");
}

const EXPECTED_ORDER = [
  ["stroke", BLACK],
  ["fill", YELLOW],
  ["stroke", YELLOW],
  ["stroke", YELLOW],
  ["stroke", YELLOW],
  ["stroke", YELLOW],
  ["fill", RED],
  ["stroke", BLACK],
  ["fillText", BLACK],
];

function drawnShapes(calls: readonly DrawCall[]): string[][] {
  return calls
    .filter((c) => c.op === "stroke" || c.op === "fill" || c.op === "fillText")
    .map((c) => [c.op, c.style]);
}

describe("StageCanvas2DRenderer drawing order", () => {
  it("paints lines, fills, dots and texts in program order", () => {
    const { canvas, calls } = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(canvas, { showTurtleAvatar: false });
    const t = new TurtleEngine();
    drawOverlappingScene(t);
    renderer.applyBatches(t.getPackets());

    calls.length = 0;
    renderer.render();
    expect(drawnShapes(calls)).toEqual(EXPECTED_ORDER);
  });

  it("keeps the order when the fill starts before a timeline checkpoint", () => {
    for (let interval = 1; interval <= 16; interval += 1) {
      const { canvas, calls } = createRecordingCanvas();
      const renderer = new StageCanvas2DRenderer(canvas, {
        showTurtleAvatar: false,
        checkpointInterval: interval,
      });
      const t = new TurtleEngine({ maxBatchCommands: 3 });
      drawOverlappingScene(t);
      // One extra command after the drawing, so the seek below cannot reuse the latest state.
      t.left(90);
      renderer.applyBatches(t.getPackets());

      calls.length = 0;
      renderer.seekToSeq(renderer.history.maxSeq - 1);
      expect(drawnShapes(calls)).toEqual(EXPECTED_ORDER);
    }
  });

  it("paints a second turtle over the first although its sequence numbers start again", () => {
    const { canvas, calls } = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(canvas, { showTurtleAvatar: false });
    const first = new TurtleEngine();
    first.setColor("#000000");
    for (let i = 0; i < 10; i += 1) first.forward(10);
    const second = new TurtleEngine();
    second.setColor("#F0E442").beginFill();
    second.moveTo(50, 0).moveTo(50, 50).endFill();
    renderer.applyBatches([...first.getPackets(), ...second.getPackets()]);

    calls.length = 0;
    renderer.render();
    const expected = [
      ...Array.from({ length: 10 }, () => ["stroke", BLACK]),
      ["fill", YELLOW],
      ["stroke", YELLOW],
      ["stroke", YELLOW],
    ];
    expect(drawnShapes(calls)).toEqual(expected);
  });

  it("exports the SVG in the same order from engine, packets and render state", () => {
    const { canvas } = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(canvas);
    const t = new TurtleEngine();
    drawOverlappingScene(t);
    renderer.applyBatches(t.getPackets());
    const state = renderer.currentState;

    const svg = exportTurtleSvg(t);
    const tags = [...svg.matchAll(/^ {2}<(\w+)/gm)].map((m) => m[1]);
    expect(tags).toEqual(["rect", "line", "polygon", "polyline", "circle", "line", "text"]);
    expect(exportTurtleSvg(t.getPackets())).toBe(svg);
    expect(
      exportTurtleSvg({ ...state, width: state.worldWidth, height: state.worldHeight }),
    ).toBe(svg);
  });
});

describe("StageCanvas2DRenderer with many commands", () => {
  function endlessLoopPackets(moves: number): readonly CommandBatchPacket[] {
    const t = new TurtleEngine({ maxBatchCommands: 512 });
    for (let i = 0; i < moves; i += 1) t.forward(2).left(91);
    return t.getPackets();
  }

  it("paints a whole run once instead of once per packet", () => {
    const { canvas, calls } = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(canvas, { showTurtleAvatar: false });
    const packets = endlessLoopPackets(5000);
    expect(packets.length).toBeGreaterThan(10);

    renderer.applyBatches(packets);
    expect(calls.filter((c) => c.op === "stroke")).toHaveLength(5000);
    expect(renderer.currentState.segments).toHaveLength(5000);

    renderer.resize(800, 600, 1);
    expect(calls.filter((c) => c.op === "stroke")).toHaveLength(5000);
  });

  it("restores the exact drawing from checkpoints, also around a clear", () => {
    const t = new TurtleEngine();
    for (let i = 0; i < 30; i += 1) t.forward(2).dot(3);
    t.clear();
    for (let i = 0; i < 20; i += 1) t.forward(2).write("x");
    const history = new TimelineHistory(7);
    const replay = new TimelineHistory(1_000_000);
    for (const p of t.getPackets()) {
      history.appendBatch(p);
      replay.appendBatch(p);
    }
    expect(history.checkpointCount).toBeGreaterThan(10);
    for (let seq = 0; seq <= history.maxSeq; seq += 1) {
      expect(history.seekToSeq(seq)).toEqual(replay.seekToSeq(seq));
    }
  });
});

describe("StageCanvas2DRenderer pixel images", () => {
  function setup(cssWidth: number, cssHeight: number) {
    const main = createRecordingCanvas();
    const image = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(main.canvas, {
      cssWidth,
      cssHeight,
      dpr: 2,
      createCanvas: () => image.canvas,
    });
    const pixels = new PixelCanvasEngine(64, 48);
    pixels.fillRect(2, 2, 4, 4, 255, 128, 0, 255);
    renderer.applyBatch(pixels.flush()!);
    return { main, image, renderer, pixels };
  }

  it("scales the image with one drawImage and refills it only when pixels changed", () => {
    const { main, image, renderer, pixels } = setup(640, 480);
    expect(image.canvas).toMatchObject({ width: 64, height: 48 });
    expect(image.calls.filter((c) => c.op === "putImageData")).toHaveLength(1);

    main.calls.length = 0;
    renderer.resize(320, 240);
    const drawn = main.calls.filter((c) => c.op === "drawImage");
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.args).toEqual([image.canvas, 0, 0, 320, 240]);
    expect(drawn[0]!.smoothing).toBe(false);
    expect(main.calls.filter((c) => c.op === "fillRect").length).toBeLessThan(3);
    expect(image.calls.filter((c) => c.op === "putImageData")).toHaveLength(1);

    pixels.setPixel(0, 0, 1, 2, 3);
    renderer.applyBatch(pixels.flush()!);
    const puts = image.calls.filter((c) => c.op === "putImageData");
    expect(puts).toHaveLength(2);
    const data = (puts[1]!.args[0] as { data: Uint8ClampedArray }).data;
    expect([...data.slice(0, 4)]).toEqual([1, 2, 3, 255]);
  });

  it("smooths only when the image is shrunk, so thin lines do not vanish", () => {
    const { main } = setup(16, 12);
    const drawn = main.calls.filter((c) => c.op === "drawImage");
    expect(drawn.at(-1)!.smoothing).toBe(true);
  });
});

describe("StageCanvas2DRenderer surroundings and grid themes", () => {
  it("leaves the area around the stage transparent", () => {
    const { canvas, calls } = createRecordingCanvas();
    const renderer = new StageCanvas2DRenderer(canvas, { cssWidth: 1000, cssHeight: 600 });
    calls.length = 0;
    renderer.render();
    expect(calls[0]).toMatchObject({ op: "clearRect", args: [0, 0, 1000, 600] });
    const fills = calls.filter((c) => c.op === "fillRect");
    expect(fills).toHaveLength(1);
    expect(fills[0]!.args).toEqual([100, 0, 800, 600]);
  });

  const THEMES = ["clean", "meadow", "space", "dungeon"];

  it("paints every level theme differently", () => {
    const paintings = THEMES.map((theme) => {
      const { canvas, calls } = createRecordingCanvas();
      const renderer = new StageCanvas2DRenderer(canvas);
      const enc = new CommandBatchEncoder({ runId: 1, mode: StageMode.GridWorld });
      enc.emitInitStage(StageMode.GridWorld, 144, 48, StageOriginKind.TopLeftMatrix, 0xffffffff);
      enc.emitGridInit(3, 1, theme, [GridTileCode.Floor, GridTileCode.Wall, GridTileCode.Water]);
      renderer.applyBatch(enc.flush()!);
      calls.length = 0;
      renderer.render();
      return calls
        .filter((c) => c.op === "fillRect")
        .slice(1)
        .map((c) => c.style)
        .join();
    });
    expect(new Set(paintings).size).toBe(THEMES.length);
  });

  function luminance(color: string): number {
    const rgba = parseColor(color);
    const [r, g, b] = [24, 16, 8].map((shift) => {
      const v = ((rgba >>> shift) & 0xff) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  }

  function contrast(a: string, b: string): number {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  }

  it("separates floor, wall and water by brightness, not only by hue, in every theme", () => {
    for (const theme of THEMES) {
      const floor = gridTileColor(GridTileCode.Floor, theme);
      const wall = gridTileColor(GridTileCode.Wall, theme);
      const water = gridTileColor(GridTileCode.Water, theme);
      expect(contrast(floor, wall)).toBeGreaterThan(4.5);
      expect(contrast(water, wall)).toBeGreaterThan(3);
      expect(contrast(floor, water)).toBeGreaterThan(1.7);
      expect(contrast(floor, OKABE_ITO_PALETTE.MIDNIGHT)).toBeGreaterThan(7);
      expect(contrast(floor, OKABE_ITO_PALETTE.BLUE)).toBeGreaterThan(3);
    }
    expect(gridTileColor(GridTileCode.Wall, "unknown")).toBe(gridTileColor(GridTileCode.Wall, "clean"));
  });
});
