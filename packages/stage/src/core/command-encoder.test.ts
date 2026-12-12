import { describe, expect, it } from "vitest";
import { StageMode, StageOpCode } from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, packRgba, parseColor, rgbaToHex, unpackRgba } from "./color.js";
import {
  CommandBatchEncoder,
  GridDirection,
  GridItemActionCode,
  GridSensorKindCode,
  GridTileCode,
  HudKindCode,
  SoundWaveKindCode,
  SpriteHitboxShapeCode,
  StageOriginKind,
  TurtleHeadingModeCode,
  decodeCommandBatch,
  getTransferables,
} from "./command-encoder.js";
import { StagePrng } from "./prng.js";

describe("color & prng utilities", () => {
  it("packs and unpacks 32-bit RGBA integers and parses Okabe-Ito named/hex/rgb colors", () => {
    const blue = parseColor(OKABE_ITO_PALETTE.BLUE);
    expect(unpackRgba(blue)).toEqual({ r: 0, g: 114, b: 178, a: 255 });
    expect(rgbaToHex(blue)).toBe("#0072b2");
    expect(parseColor("blue")).toBe(blue);
    expect(parseColor("sky-blue")).toBe(parseColor("#56B4E9"));
    expect(parseColor("#f0a")).toBe(packRgba(255, 0, 170, 255));
    expect(parseColor("rgba(10, 20, 30, 0.5)")).toBe(packRgba(10, 20, 30, 128));

    // Prototype-chain keys must safely fall back rather than resolving Object.prototype methods
    const fallback = packRgba(1, 2, 3, 255);
    expect(parseColor("__proto__", fallback)).toBe(fallback);
    expect(parseColor("constructor", fallback)).toBe(fallback);
    expect(parseColor("toString", fallback)).toBe(fallback);
  });

  it("produces 100% deterministic PRNG streams for identical seeds", () => {
    const a = new StagePrng(123456);
    const b = new StagePrng(123456);
    const seqA = Array.from({ length: 16 }, () => a.nextUint32());
    const seqB = Array.from({ length: 16 }, () => b.nextUint32());
    expect(seqA).toEqual(seqB);

    const saved = a.getState();
    const next1 = a.nextFloat();
    a.setState(saved);
    expect(a.nextFloat()).toBe(next1);
  });
});

describe("CommandBatchEncoder & decodeCommandBatch", () => {
  it("round-trips Turtle opcodes with string deduplication, source anchors, and zero-copy transferables", () => {
    const encoder = new CommandBatchEncoder({ runId: 42, mode: StageMode.Turtle });
    const rgba = parseColor(OKABE_ITO_PALETTE.VERMILION);

    encoder.setSourceAnchor({ file: "main.py", line: 10, col: 4, blockId: "blk_move_1" });
    encoder.emitInitStage(StageMode.Turtle, 800, 600, StageOriginKind.CenterMath, parseColor("#ffffff"));
    encoder.emitTurtleSpawn(0, 0, 0, 0, TurtleHeadingModeCode.Math);
    encoder.emitTurtleMove(0, 0, 0, 100, 0, true, rgba, 3, 0.9);
    encoder.emitTurtleTurn(0, 0, 90);
    encoder.emitTurtleFillBegin(0, rgba, 0.5);
    encoder.emitTurtleFillEnd(0, rgba, 0.5, [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 50, y: 80 },
    ]);
    encoder.emitTurtleDot(0, 50, 80, 6, rgba, 1);

    // Repeat identical string to verify string-pool deduplication
    encoder.emitTurtleText(0, 10, 20, 14, rgba, 1, "Hallo Welt");
    encoder.emitTurtleText(0, 20, 30, 14, rgba, 1, "Hallo Welt");

    const packet = encoder.flush();
    expect(packet).not.toBeNull();
    expect(packet!.runId).toBe(42);
    expect(packet!.startSeq).toBe(1);
    expect(packet!.endSeq).toBe(9);
    expect(packet!.strings).toEqual(["Hallo Welt"]);
    expect(packet!.anchors).toHaveLength(1);
    expect(packet!.anchors[0]).toMatchObject({
      file: "main.py",
      line: 10,
      col: 4,
      blockId: "blk_move_1",
    });

    const transferables = getTransferables(packet!);
    expect(transferables).toContain(packet!.ops.buffer);
    expect(transferables).toContain(packet!.floats.buffer);

    const decoded = Array.from(decodeCommandBatch(packet!));
    expect(decoded).toHaveLength(9);

    const move = decoded[2]!;
    expect(move.op).toBe(StageOpCode.TurtleMove);
    if (move.op === StageOpCode.TurtleMove) {
      expect(move.x2).toBe(100);
      expect(move.penDown).toBe(true);
      expect(move.rgba).toBe(rgba);
      expect(move.width).toBe(3);
      expect(move.opacity).toBeCloseTo(0.9, 5);
      expect(move.anchor?.blockId).toBe("blk_move_1");
    }

    const fill = decoded[5]!;
    expect(fill.op).toBe(StageOpCode.TurtleFillEnd);
    if (fill.op === StageOpCode.TurtleFillEnd) {
      expect(fill.vertices).toHaveLength(3);
      expect(fill.vertices[2]).toEqual({ x: 50, y: 80 });
    }

    const txt2 = decoded[8]!;
    expect(txt2.op).toBe(StageOpCode.TurtleText);
    if (txt2.op === StageOpCode.TurtleText) {
      expect(txt2.text).toBe("Hallo Welt");
    }
  });

  it("round-trips GridWorld opcodes accurately", () => {
    const encoder = new CommandBatchEncoder({ runId: 7, mode: StageMode.GridWorld });
    encoder.emitGridInit(2, 2, "meadow", [
      GridTileCode.Start,
      GridTileCode.Floor,
      GridTileCode.Wall,
      GridTileCode.Goal,
    ]);
    encoder.emitGridActorSpawn(0, 0, 0, GridDirection.East, "robot");
    encoder.emitGridSensorPing(0, 1, 0, true, GridSensorKindCode.FrontClear);
    encoder.emitGridActorMove(0, 0, 0, 1, 0, GridDirection.East);
    encoder.emitGridSetCell(1, 0, GridTileCode.Visited, 0.75, "d=1", GridDirection.South);
    encoder.emitGridItemChange(1, 0, "star", GridItemActionCode.Pick);
    encoder.emitGridCollision(0, 0, 1, "wall");

    const packet = encoder.flush()!;
    const decoded = Array.from(decodeCommandBatch(packet));
    expect(decoded).toHaveLength(7);

    const setCell = decoded[4]!;
    expect(setCell.op).toBe(StageOpCode.GridSetCell);
    if (setCell.op === StageOpCode.GridSetCell) {
      expect(setCell.heat).toBeCloseTo(0.75, 5);
      expect(setCell.label).toBe("d=1");
      expect(setCell.arrowDir).toBe(GridDirection.South);
    }

    const collision = decoded[6]!;
    expect(collision.op).toBe(StageOpCode.GridCollision);
    if (collision.op === StageOpCode.GridCollision) {
      expect(collision.targetX).toBe(0);
      expect(collision.targetY).toBe(1);
      expect(collision.reason).toBe("wall");
    }
  });

  it("preserves monotonic non-colliding sourceIds across multiple flushes", () => {
    const encoder = new CommandBatchEncoder({ runId: 9, mode: StageMode.Turtle });
    encoder.setSourceAnchor({ file: "a.py", line: 1, blockId: "blk_1" });
    encoder.emitTurtleTurn(0, 0, 90);
    const p1 = encoder.flush()!;

    // Active anchor carries over; adding a second anchor after flush must get a distinct sourceId
    encoder.emitTurtleTurn(0, 90, 180);
    encoder.setSourceAnchor({ file: "a.py", line: 2, blockId: "blk_2" });
    encoder.emitTurtleTurn(0, 180, 270);
    const p2 = encoder.flush()!;

    const d1 = Array.from(decodeCommandBatch(p1));
    const d2 = Array.from(decodeCommandBatch(p2));
    expect(d1[0]!.anchor?.blockId).toBe("blk_1");
    expect(d2[0]!.anchor?.blockId).toBe("blk_1");
    expect(d2[1]!.anchor?.blockId).toBe("blk_2");
    expect(d2[0]!.sourceId).not.toBe(d2[1]!.sourceId);
  });

  it("rejects malformed, truncated, or overflow-count CommandBatchPackets", () => {
    const basePacket = {
      kind: "stage:batch" as const,
      runId: 1,
      mode: StageMode.Turtle,
      startSeq: 1,
      endSeq: 1,
      strings: [] as string[],
      anchors: [],
      usedInputsMask: 0,
    };

    // 1–3 trailing truncated ints
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.Clear, 1, -1, 1, 0, 99]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/trailing truncated/);

    // Too few int args for TurtleMove (requires 3)
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.TurtleMove, 1, -1, 1, 0]),
          floats: new Float32Array([0, 0, 10, 10, 2, 1]),
        }),
      ),
    ).toThrow(/requires at least 3 int args/);

    // Too few floats for TurtleMove (requires 6)
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.TurtleMove, 1, -1, 3, 0, 1, 0]),
          floats: new Float32Array([0, 0]),
        }),
      ),
    ).toThrow(/requires 6 floats/);

    // Huge/overflow vertexCount in TurtleFillEnd
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.TurtleFillEnd, 1, -1, 3, 0, 0, 0x7fffffff]),
          floats: new Float32Array([1, 0, 0]),
        }),
      ),
    ).toThrow(/vertexCount/);

    // Negative vertexCount in TurtleFillEnd
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.TurtleFillEnd, 1, -1, 3, 0, 0, -5]),
          floats: new Float32Array([1]),
        }),
      ),
    ).toThrow(/negative vertexCount/);

    // Out-of-bounds cellCount in GridInit
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.GridInit, 1, -1, 4, 2, 2, -1, 100]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/invalid dims\/cellCount/);
  });

  it("round-trips all Layer C & D opcodes including PixelBlitRect rasters and PlotCommit JSON", () => {
    const encoder = new CommandBatchEncoder({ runId: 17, mode: StageMode.SpriteStage });
    const rgba = parseColor(OKABE_ITO_PALETTE.ORANGE);

    encoder.emitSetCamera(120, 80, 1.5, 4, 0.25);
    encoder.emitPlaySound(2, 440, 180, 0.7, SoundWaveKindCode.Triangle);
    encoder.emitSpriteFrameBatch([
      { id: 1, assetIdx: 0, frame: 2, x: 50, y: 60, rot: 45, sx: 1.5, sy: 1.5, alpha: 0.9, z: 3, flags: 1 },
    ]);
    encoder.emitSpriteHitboxDbg([
      { id: 1, shapeKind: SpriteHitboxShapeCode.Obb, x: 50, y: 60, w: 32, h: 24, rot: 45 },
    ]);
    encoder.emitSpriteSpeech(1, "Los geht's!", 2.5);
    encoder.emitParticleBurst(50, 60, 1, rgba, 16, 123456);
    encoder.emitHudUpdate(10, HudKindCode.Text, 12, 16, 0, 0, rgba, "Score: 42");
    encoder.emitHudUpdate(11, HudKindCode.Bar, 12, 40, 75, 100, rgba);
    encoder.emitHudUpdate(11, HudKindCode.Remove, 0, 0, 0, 0, 0);

    const raster = new ArrayBuffer(2 * 2 * 4);
    new Uint8ClampedArray(raster).set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
    encoder.emitPixelBlitRect(4, 8, 2, 2, raster);

    const plotJson = JSON.stringify({
      schema: "oide.plot-scene.v1",
      width: 800,
      height: 600,
      title: "Test",
      xLabel: "x",
      yLabel: "y",
      grid: true,
      legend: false,
      xAxis: { min: 0, max: 10, step: 2, ticks: [0, 2, 4, 6, 8, 10] },
      yAxis: { min: 0, max: 10, step: 2, ticks: [0, 2, 4, 6, 8, 10] },
      series: [],
    });
    encoder.emitPlotCommit(plotJson);

    const packet = encoder.flush()!;
    expect(packet.rasters).toHaveLength(1);
    expect(getTransferables(packet)).toContain(raster);

    const decoded = Array.from(decodeCommandBatch(packet));
    expect(decoded).toHaveLength(11);

    const cam = decoded[0]!;
    expect(cam.op).toBe(StageOpCode.SetCamera);
    if (cam.op === StageOpCode.SetCamera) {
      expect(cam.x).toBe(120);
      expect(cam.zoom).toBeCloseTo(1.5, 5);
    }

    const sfx = decoded[1]!;
    expect(sfx.op).toBe(StageOpCode.PlaySound);
    if (sfx.op === StageOpCode.PlaySound) {
      expect(sfx.presetId).toBe(2);
      expect(sfx.waveKind).toBe(SoundWaveKindCode.Triangle);
      expect(sfx.freqHz).toBe(440);
    }

    const batch = decoded[2]!;
    expect(batch.op).toBe(StageOpCode.SpriteFrameBatch);
    if (batch.op === StageOpCode.SpriteFrameBatch) {
      expect(batch.count).toBe(1);
      expect(batch.sprites[0]!.rot).toBe(45);
      expect(batch.sprites[0]!.alpha).toBeCloseTo(0.9, 5);
    }

    const hb = decoded[3]!;
    expect(hb.op).toBe(StageOpCode.SpriteHitboxDbg);
    if (hb.op === StageOpCode.SpriteHitboxDbg) {
      expect(hb.hitboxes[0]!.shapeKind).toBe(SpriteHitboxShapeCode.Obb);
    }

    const sp = decoded[4]!;
    expect(sp.op).toBe(StageOpCode.SpriteSpeech);
    if (sp.op === StageOpCode.SpriteSpeech) {
      expect(sp.text).toBe("Los geht's!");
      expect(sp.ttlSec).toBeCloseTo(2.5, 5);
    }

    const pb = decoded[5]!;
    expect(pb.op).toBe(StageOpCode.ParticleBurst);
    if (pb.op === StageOpCode.ParticleBurst) {
      expect(pb.count).toBe(16);
      expect(pb.seed).toBe(123456);
    }

    const blit = decoded[9]!;
    expect(blit.op).toBe(StageOpCode.PixelBlitRect);
    if (blit.op === StageOpCode.PixelBlitRect) {
      expect(blit.w).toBe(2);
      expect(blit.h).toBe(2);
      expect(blit.rgba[0]).toBe(255);
      expect(blit.rgba[5]).toBe(255);
    }

    const plot = decoded[10]!;
    expect(plot.op).toBe(StageOpCode.PlotCommit);
    if (plot.op === StageOpCode.PlotCommit) {
      expect(plot.json).toBe(plotJson);
    }
  });

  it("rejects adversarial malformed/overflow Layer C & D packets", () => {
    const basePacket = {
      kind: "stage:batch" as const,
      runId: 1,
      mode: StageMode.SpriteStage,
      startSeq: 1,
      endSeq: 1,
      strings: [] as string[],
      anchors: [],
      usedInputsMask: 0,
    };

    // Overflow SpriteFrameBatch count
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.SpriteFrameBatch, 1, -1, 1, 0x7fffffff]),
          floats: new Float32Array(11),
        }),
      ),
    ).toThrow(/SpriteFrameBatch/);

    // Negative SpriteHitboxDbg count
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.SpriteHitboxDbg, 1, -1, 1, -2]),
          floats: new Float32Array(7),
        }),
      ),
    ).toThrow(/SpriteHitboxDbg/);

    // Out-of-bounds SpriteSpeech string index
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.SpriteSpeech, 1, -1, 2, 1, 5]),
          floats: new Float32Array([1.0]),
        }),
      ),
    ).toThrow(/textStrIdx=5 out of bounds/);

    // Negative ParticleBurst count
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.ParticleBurst, 1, -1, 4, 0, 0, -10, 1]),
          floats: new Float32Array([10, 20]),
        }),
      ),
    ).toThrow(/out of bounds/);

    // DoS ParticleBurst count = 0x7fffffff
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.ParticleBurst, 1, -1, 4, 0, 0, 0x7fffffff, 1]),
          floats: new Float32Array([10, 20]),
        }),
      ),
    ).toThrow(/out of bounds/);

    // Non-finite float (NaN / Infinity) in SetCamera and SpriteFrameBatch
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.SetCamera, 1, -1, 0]),
          floats: new Float32Array([Number.NaN, 0, 1, 0, 0]),
        }),
      ),
    ).toThrow(/non-finite float/);
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.SpriteFrameBatch, 1, -1, 1, 1]),
          floats: new Float32Array([1, 0, 0, Number.POSITIVE_INFINITY, 0, 0, 1, 1, 1, 0, 0]),
        }),
      ),
    ).toThrow(/non-finite float/);

    // PixelBlitRect missing/out-of-bounds rasterIndex
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.PixelBlitRect, 1, -1, 5, 0, 0, 2, 2, 0]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/rasterIndex=0 out of bounds/);

    // PixelBlitRect dimensions exceeding raster byteLength
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          ops: new Int32Array([StageOpCode.PixelBlitRect, 1, -1, 5, 0, 0, 100, 100, 0]),
          floats: new Float32Array([]),
          rasters: [new ArrayBuffer(16)],
        }),
      ),
    ).toThrow(/exceed raster byteLength/);

    // PlotCommit invalid JSON
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          strings: ["{not-json"],
          ops: new Int32Array([StageOpCode.PlotCommit, 1, -1, 1, 0]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/Invalid JSON/);

    // PlotCommit forbidden __proto__ key
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          strings: [`{"schema":"oide.plot-scene.v1","__proto__":{"polluted":true}}`],
          ops: new Int32Array([StageOpCode.PlotCommit, 1, -1, 1, 0]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/Forbidden JSON key/);

    // PlotCommit malformed subfields (non-array ticks / bad series point)
    expect(() =>
      Array.from(
        decodeCommandBatch({
          ...basePacket,
          strings: [
            JSON.stringify({
              schema: "oide.plot-scene.v1",
              width: 800,
              height: 600,
              title: "Bad",
              xLabel: "x",
              yLabel: "y",
              grid: true,
              legend: false,
              xAxis: { min: 0, max: 1, step: 1, ticks: "not-an-array" },
              yAxis: { min: 0, max: 1, step: 1, ticks: [0, 1] },
              series: [],
            }),
          ],
          ops: new Int32Array([StageOpCode.PlotCommit, 1, -1, 1, 0]),
          floats: new Float32Array([]),
        }),
      ),
    ).toThrow(/xAxis\.ticks/);
  });
});
