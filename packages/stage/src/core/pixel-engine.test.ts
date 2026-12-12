import { describe, expect, it } from "vitest";
import { StageOpCode } from "@oide/contracts/stage-protocol";
import { decodeCommandBatch, getTransferables } from "./command-encoder.js";
import {
  MAX_PIXEL_DIM,
  PixelCanvasEngine,
  computePixelDiff,
} from "./pixel-engine.js";
import { HeadlessStage } from "../headless/headless-stage.js";

describe("PixelCanvasEngine & computePixelDiff (Layer D)", () => {
  it("enforces dimension bounds and rejects >1024x1024 to prevent OOM", () => {
    expect(() => new PixelCanvasEngine(0, 10)).toThrow(RangeError);
    expect(() => new PixelCanvasEngine(10, -5)).toThrow(RangeError);
    expect(() => new PixelCanvasEngine(10.5, 10)).toThrow(RangeError);
    expect(() => new PixelCanvasEngine(MAX_PIXEL_DIM + 1, 16)).toThrow(RangeError);
    expect(() => new PixelCanvasEngine(16, MAX_PIXEL_DIM + 1)).toThrow(RangeError);

    const ok = new PixelCanvasEngine(64, 64);
    expect(ok.width).toBe(64);
    expect(ok.height).toBe(64);
  });

  it("clamps channels and ignores out-of-bounds pixel accesses safely", () => {
    const canvas = new PixelCanvasEngine(16, 16);
    canvas.setPixel(2, 3, 300, -10, 128.4, 255);
    expect(canvas.getPixel(2, 3)).toEqual({ r: 255, g: 0, b: 128, a: 255 });

    // Out-of-bounds writes must not alias or throw
    canvas.setPixel(-1, 0, 255, 0, 0);
    canvas.setPixel(16, 0, 255, 0, 0);
    canvas.setPixel(0, 16, 255, 0, 0);
    expect(canvas.getPixel(-1, 0)).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(canvas.getPixel(0, 1)).toEqual({ r: 0, g: 0, b: 0, a: 255 });
  });

  it("emits only the minimal dirty rectangle in PixelBlitRect as a zero-copy transferable", () => {
    const canvas = new PixelCanvasEngine(256, 256);
    // Initial flush sends the full 256x256 background
    const first = canvas.flush()!;
    expect(first.rasters).toHaveLength(1);
    expect(first.rasters![0]!.byteLength).toBe(256 * 256 * 4);

    // Mutate only a 2x2 patch at (100, 120)..(101, 121)
    canvas.setPixel(100, 120, 255, 0, 0, 255);
    canvas.setPixel(101, 121, 0, 255, 0, 255);
    expect(canvas.getDirtyRect()).toEqual({ x: 100, y: 120, w: 2, h: 2 });

    const second = canvas.flush()!;
    expect(second.rasters).toHaveLength(1);
    expect(second.rasters![0]!.byteLength).toBe(2 * 2 * 4); // Only 16 bytes!

    const transferables = getTransferables(second);
    expect(transferables).toContain(second.rasters![0]!);

    const decoded = Array.from(decodeCommandBatch(second));
    expect(decoded).toHaveLength(1);
    const blit = decoded[0]!;
    expect(blit.op).toBe(StageOpCode.PixelBlitRect);
    if (blit.op === StageOpCode.PixelBlitRect) {
      expect(blit.x).toBe(100);
      expect(blit.y).toBe(120);
      expect(blit.w).toBe(2);
      expect(blit.h).toBe(2);
      // Top-left of dirty rect is (255, 0, 0, 255)
      expect([blit.rgba[0], blit.rgba[1], blit.rgba[2], blit.rgba[3]]).toEqual([255, 0, 0, 255]);
      // Bottom-right of dirty rect is (0, 255, 0, 255)
      expect([blit.rgba[12], blit.rgba[13], blit.rgba[14], blit.rgba[15]]).toEqual([0, 255, 0, 255]);
    }

    // Subsequent flush with no mutations returns null
    expect(canvas.flush()).toBeNull();
  });

  it("supports fillRect, Bresenham drawLine, blit, and grayscale filter grading via computePixelDiff", () => {
    const src = new PixelCanvasEngine(8, 8);
    src.fillRect(0, 0, 8, 8, 200, 100, 50, 255);
    src.drawLine(0, 0, 7, 7, 255, 255, 255, 255);

    // Check diagonal pixels drawn by Bresenham
    for (let i = 0; i < 8; i++) {
      expect(src.getPixel(i, i)).toEqual({ r: 255, g: 255, b: 255, a: 255 });
    }

    // Reference grayscale filter
    const expected = new PixelCanvasEngine(8, 8);
    const student = new PixelCanvasEngine(8, 8);
    student.blit(src, 0, 0);

    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const p = src.getPixel(x, y);
        const gray = Math.round(0.299 * p.r + 0.587 * p.g + 0.114 * p.b);
        expected.setPixel(x, y, gray, gray, gray, p.a);
        // Student uses slightly rounded luminance (off by at most 1)
        const studentGray = Math.floor(0.299 * p.r + 0.587 * p.g + 0.114 * p.b);
        student.setPixel(x, y, studentGray, studentGray, studentGray, p.a);
      }
    }

    const diffExact = computePixelDiff(student, expected, 0);
    expect(diffExact.maxChannelDiff).toBeLessThanOrEqual(1);

    const passWithTol = HeadlessStage.assertPixelDiff(student, expected, {
      tolerance: 1,
      minMatchRatio: 1,
      maxChannelDiff: 1,
    });
    expect(passWithTol.passed).toBe(true);
    expect(passWithTol.diff.matchRatio).toBe(1);

    // Corrupt one pixel -> strict assertion fails with clear reason
    student.setPixel(0, 0, 0, 0, 0, 255);
    const failCheck = HeadlessStage.assertPixelDiff(student, expected, {
      tolerance: 1,
      minMatchRatio: 1,
    });
    expect(failCheck.passed).toBe(false);
    expect(failCheck.reason).toContain("match ratio");
  });

  it("clips giant/non-finite drawLine, preserves self-overlapping blit, and rejects mismatched dimensions in computePixelDiff", () => {
    const canvas = new PixelCanvasEngine(16, 16);
    // Non-finite drawLine is safely ignored
    canvas.drawLine(Number.NaN, 0, 10, 10, 255, 0, 0);
    canvas.drawLine(0, Number.POSITIVE_INFINITY, 10, 10, 255, 0, 0);
    // Giant coordinates clipped via Liang-Barsky in O(width) instead of looping 1e12 times
    const t0 = performance.now();
    canvas.drawLine(-1e9, -1e9, 1e9, 1e9, 255, 0, 0);
    expect(performance.now() - t0).toBeLessThan(20);
    expect(canvas.getPixel(0, 0)).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    expect(canvas.getPixel(15, 15)).toEqual({ r: 255, g: 0, b: 0, a: 255 });

    // Self-overlapping blit (+1, 0) must shift cleanly without smearing
    const shift = new PixelCanvasEngine(4, 2);
    shift.setPixel(0, 0, 255, 0, 0, 255);
    shift.setPixel(1, 0, 0, 255, 0, 255);
    shift.blit(shift, 1, 0);
    expect(shift.getPixel(1, 0)).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    expect(shift.getPixel(2, 0)).toEqual({ r: 0, g: 255, b: 0, a: 255 });
    expect(shift.getPixel(3, 0)).toEqual({ r: 0, g: 0, b: 0, a: 255 });

    // Dimension mismatch (8x2 vs 4x4 have identical byte length = 64 bytes, must throw!)
    const wide = new PixelCanvasEngine(8, 2);
    const square = new PixelCanvasEngine(4, 4);
    expect(() => computePixelDiff(wide, square)).toThrow(/dimension mismatch/);
  });
});
