import { describe, expect, it } from "vitest";
import { StageMode, StageOpCode } from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, packRgba, parseColor, rgbaToHex, unpackRgba } from "./color.js";
import {
  CommandBatchEncoder,
  GridDirection,
  GridItemActionCode,
  GridSensorKindCode,
  GridTileCode,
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
});
