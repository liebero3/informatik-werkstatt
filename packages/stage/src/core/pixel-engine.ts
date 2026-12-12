import {
  StageMode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor, type RgbaComponents } from "./color.js";
import { CommandBatchEncoder, StageOriginKind } from "./command-encoder.js";

export const MAX_PIXEL_DIM = 1024;
export const MAX_PIXEL_COUNT = 1_048_576; // 1024 * 1024

export interface PixelBufferLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface PixelCanvasOptions {
  readonly runId?: number;
  readonly background?: string | number;
  readonly onBatch?: (packet: CommandBatchPacket) => void;
}

export interface DirtyRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PixelDiffResult {
  readonly matchingPixels: number;
  readonly totalPixels: number;
  readonly matchRatio: number;
  readonly maxChannelDiff: number;
  readonly rmse: number;
}

function clampByte(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/**
 * Deterministic, zero-DOM RGBA PixelCanvas engine (Layer D).
 * Matrix coordinate system: `(0, 0)` top-left, hard bounded to `1..1024 x 1..1024` (max 1,048,576 px).
 * Tracks minimal dirty rectangles so `flush()` transfers only modified pixel regions zero-copy.
 */
export class PixelCanvasEngine implements PixelBufferLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  private readonly encoder: CommandBatchEncoder;
  private readonly packets: CommandBatchPacket[] = [];
  private readonly onBatch: ((packet: CommandBatchPacket) => void) | undefined;

  private dirtyMinX = Number.POSITIVE_INFINITY;
  private dirtyMinY = Number.POSITIVE_INFINITY;
  private dirtyMaxX = -1;
  private dirtyMaxY = -1;

  constructor(width: number, height: number, options: PixelCanvasOptions = {}) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > MAX_PIXEL_DIM ||
      height > MAX_PIXEL_DIM ||
      width * height > MAX_PIXEL_COUNT
    ) {
      throw new RangeError(
        `Invalid PixelCanvas dimensions ${width}x${height}: must be integers in 1..${MAX_PIXEL_DIM} with at most ${MAX_PIXEL_COUNT} pixels.`,
      );
    }

    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    this.onBatch = options.onBatch;

    this.encoder = new CommandBatchEncoder({
      runId: options.runId ?? 1,
      mode: StageMode.PixelCanvas,
      onFlush: (packet) => {
        this.packets.push(packet);
        this.onBatch?.(packet);
      },
    });

    const bgRgba = parseColor(options.background ?? OKABE_ITO_PALETTE.BLACK);
    this.encoder.emitInitStage(
      StageMode.PixelCanvas,
      this.width,
      this.height,
      StageOriginKind.TopLeftMatrix,
      bgRgba,
    );

    // Initialize buffer with opaque black (or configured background)
    const r = (bgRgba >>> 24) & 0xff;
    const g = (bgRgba >>> 16) & 0xff;
    const b = (bgRgba >>> 8) & 0xff;
    const a = bgRgba & 0xff;
    this.fill(r, g, b, a);
    // Clear initial dirty flag until user mutates, or keep full frame dirty on first flush?
    // Keep full frame dirty so initial background renders on first flush.
  }

  setSourceAnchor(anchor: Omit<SourceAnchor, "sourceId"> | null): void {
    this.encoder.setSourceAnchor(anchor);
  }

  get hasDirtyRect(): boolean {
    return this.dirtyMaxX >= this.dirtyMinX && this.dirtyMaxY >= this.dirtyMinY;
  }

  getDirtyRect(): DirtyRect | null {
    if (!this.hasDirtyRect) return null;
    return {
      x: this.dirtyMinX,
      y: this.dirtyMinY,
      w: this.dirtyMaxX - this.dirtyMinX + 1,
      h: this.dirtyMaxY - this.dirtyMinY + 1,
    };
  }

  private markDirty(x: number, y: number): void {
    if (x < this.dirtyMinX) this.dirtyMinX = x;
    if (y < this.dirtyMinY) this.dirtyMinY = y;
    if (x > this.dirtyMaxX) this.dirtyMaxX = x;
    if (y > this.dirtyMaxY) this.dirtyMaxY = y;
  }

  private markDirtyRect(minX: number, minY: number, maxX: number, maxY: number): void {
    if (minX > maxX || minY > maxY) return;
    if (minX < this.dirtyMinX) this.dirtyMinX = minX;
    if (minY < this.dirtyMinY) this.dirtyMinY = minY;
    if (maxX > this.dirtyMaxX) this.dirtyMaxX = maxX;
    if (maxY > this.dirtyMaxY) this.dirtyMaxY = maxY;
  }

  private resetDirty(): void {
    this.dirtyMinX = Number.POSITIVE_INFINITY;
    this.dirtyMinY = Number.POSITIVE_INFINITY;
    this.dirtyMaxX = -1;
    this.dirtyMaxY = -1;
  }

  /**
   * Returns RGBA channels `(0..255)` at `(x, y)`, or transparent black if out of bounds.
   */
  getPixel(x: number, y: number): RgbaComponents {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }
    const offset = (iy * this.width + ix) * 4;
    return {
      r: this.data[offset]!,
      g: this.data[offset + 1]!,
      b: this.data[offset + 2]!,
      a: this.data[offset + 3]!,
    };
  }

  /**
   * Sets a single pixel at `(x, y)` with channel clamping `[0, 255]`.
   * Out-of-bounds coordinates are safely ignored.
   */
  setPixel(x: number, y: number, r: number, g: number, b: number, a = 255): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const offset = (iy * this.width + ix) * 4;
    this.data[offset] = clampByte(r);
    this.data[offset + 1] = clampByte(g);
    this.data[offset + 2] = clampByte(b);
    this.data[offset + 3] = clampByte(a);
    this.markDirty(ix, iy);
  }

  /**
   * Fills the entire canvas with a uniform RGBA color.
   */
  fill(r: number, g: number, b: number, a = 255): void {
    const cr = clampByte(r);
    const cg = clampByte(g);
    const cb = clampByte(b);
    const ca = clampByte(a);
    const d = this.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = cr;
      d[i + 1] = cg;
      d[i + 2] = cb;
      d[i + 3] = ca;
    }
    this.markDirtyRect(0, 0, this.width - 1, this.height - 1);
  }

  /**
   * Fills a clipped rectangle `(x, y, w, h)` with a uniform RGBA color.
   */
  fillRect(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    a = 255,
  ): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width - 1, Math.floor(x + w) - 1);
    const y1 = Math.min(this.height - 1, Math.floor(y + h) - 1);
    if (x0 > x1 || y0 > y1) return;

    const cr = clampByte(r);
    const cg = clampByte(g);
    const cb = clampByte(b);
    const ca = clampByte(a);
    const d = this.data;

    for (let py = y0; py <= y1; py++) {
      let offset = (py * this.width + x0) * 4;
      for (let px = x0; px <= x1; px++) {
        d[offset] = cr;
        d[offset + 1] = cg;
        d[offset + 2] = cb;
        d[offset + 3] = ca;
        offset += 4;
      }
    }
    this.markDirtyRect(x0, y0, x1, y1);
  }

  /**
   * Draws an integer Bresenham line from `(x0, y0)` to `(x1, y1)`, clipped via Liang-Barsky
   * to `[0, width - 1] x [0, height - 1]` so giant or non-finite coordinates never stall.
   */
  drawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    r: number,
    g: number,
    b: number,
    a = 255,
  ): void {
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1)
    ) {
      return;
    }

    const clipped = clipLineLiangBarsky(
      x0,
      y0,
      x1,
      y1,
      0,
      0,
      this.width - 1,
      this.height - 1,
    );
    if (clipped === null) return;

    let cx = Math.round(clipped[0]);
    let cy = Math.round(clipped[1]);
    const tx = Math.round(clipped[2]);
    const ty = Math.round(clipped[3]);

    const dx = Math.abs(tx - cx);
    const dy = -Math.abs(ty - cy);
    const sx = cx < tx ? 1 : -1;
    const sy = cy < ty ? 1 : -1;
    let err = dx + dy;

    while (true) {
      this.setPixel(cx, cy, r, g, b, a);
      if (cx === tx && cy === ty) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        cx += sx;
      }
      if (e2 <= dx) {
        err += dx;
        cy += sy;
      }
    }
  }

  /**
   * Copies pixels from `src` onto this canvas at destination top-left `(dx, dy)` with bounds clipping.
   * Safe for self-overlapping blits (`canvas.blit(canvas, +1, 0)`).
   */
  blit(src: PixelBufferLike, dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const destX0 = Math.floor(dx);
    const destY0 = Math.floor(dy);

    const startX = Math.max(0, destX0);
    const startY = Math.max(0, destY0);
    const endX = Math.min(this.width - 1, destX0 + src.width - 1);
    const endY = Math.min(this.height - 1, destY0 + src.height - 1);
    if (startX > endX || startY > endY) return;

    const dst = this.data;
    const sdata =
      src === this || src.data.buffer === dst.buffer
        ? new Uint8ClampedArray(src.data)
        : src.data;
    for (let y = startY; y <= endY; y++) {
      const sy = y - destY0;
      for (let x = startX; x <= endX; x++) {
        const sx = x - destX0;
        const srcOff = (sy * src.width + sx) * 4;
        const dstOff = (y * this.width + x) * 4;
        dst[dstOff] = sdata[srcOff]!;
        dst[dstOff + 1] = sdata[srcOff + 1]!;
        dst[dstOff + 2] = sdata[srcOff + 2]!;
        dst[dstOff + 3] = sdata[srcOff + 3]!;
      }
    }
    this.markDirtyRect(startX, startY, endX, endY);
  }

  /**
   * Returns a detached copy of the full RGBA pixel buffer.
   */
  toRgbaCopy(): Uint8ClampedArray {
    return new Uint8ClampedArray(this.data);
  }

  /**
   * Emits a minimal dirty-rectangle `PixelBlitRect` command with a zero-copy transferable `ArrayBuffer`
   * and flushes a `CommandBatchPacket`.
   */
  flush(): CommandBatchPacket | null {
    if (this.hasDirtyRect) {
      const x = this.dirtyMinX;
      const y = this.dirtyMinY;
      const w = this.dirtyMaxX - x + 1;
      const h = this.dirtyMaxY - y + 1;
      const rectBuf = new ArrayBuffer(w * h * 4);
      const rectView = new Uint8ClampedArray(rectBuf);

      const src = this.data;
      const rowBytes = w * 4;
      for (let row = 0; row < h; row++) {
        const srcStart = ((y + row) * this.width + x) * 4;
        rectView.set(src.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
      }

      this.encoder.emitPixelBlitRect(x, y, w, h, rectBuf);
      this.resetDirty();
    }

    const packet = this.encoder.flush();
    if (packet !== null) {
      this.packets.push(packet);
      this.onBatch?.(packet);
    }
    return packet;
  }

  getPackets(): readonly CommandBatchPacket[] {
    return this.packets;
  }
}

function clipLineLiangBarsky(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): readonly [number, number, number, number] | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;

  const p = [-dx, dx, -dy, dy];
  const q = [x0 - minX, maxX - x0, y0 - minY, maxY - y0];

  for (let i = 0; i < 4; i++) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (pi === 0) {
      if (qi < 0) return null;
    } else {
      const r = qi / pi;
      if (pi < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }

  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

function isPixelBufferLike(
  input: PixelBufferLike | Uint8ClampedArray,
): input is PixelBufferLike {
  return !(input instanceof Uint8ClampedArray);
}

function extractRgbaData(input: PixelBufferLike | Uint8ClampedArray): Uint8ClampedArray {
  return input instanceof Uint8ClampedArray ? input : input.data;
}

/**
 * Pure deterministic pixel-by-pixel RGBA diff for `HeadlessStage` grading
 * (e.g., grayscale filter, edge detection, or procedural image tasks).
 */
export function computePixelDiff(
  a: PixelBufferLike | Uint8ClampedArray,
  b: PixelBufferLike | Uint8ClampedArray,
  tolerance = 0,
): PixelDiffResult {
  if (isPixelBufferLike(a) && isPixelBufferLike(b)) {
    if (a.width !== b.width || a.height !== b.height) {
      throw new Error(
        `Pixel diff dimension mismatch: got ${a.width}x${a.height} vs ${b.width}x${b.height}.`,
      );
    }
  }

  const bufA = extractRgbaData(a);
  const bufB = extractRgbaData(b);

  if (bufA.length !== bufB.length || bufA.length % 4 !== 0) {
    throw new Error(
      `Pixel diff buffer length mismatch: got ${bufA.length} vs ${bufB.length} bytes.`,
    );
  }

  const tol = Math.max(0, tolerance);
  const totalPixels = bufA.length / 4;
  if (totalPixels === 0) {
    return {
      matchingPixels: 0,
      totalPixels: 0,
      matchRatio: 1,
      maxChannelDiff: 0,
      rmse: 0,
    };
  }

  let matchingPixels = 0;
  let maxChannelDiff = 0;
  let sumSqDiff = 0;

  for (let i = 0; i < bufA.length; i += 4) {
    const dr = Math.abs(bufA[i]! - bufB[i]!);
    const dg = Math.abs(bufA[i + 1]! - bufB[i + 1]!);
    const db = Math.abs(bufA[i + 2]! - bufB[i + 2]!);
    const da = Math.abs(bufA[i + 3]! - bufB[i + 3]!);

    const pixelMax = Math.max(dr, dg, db, da);
    if (pixelMax > maxChannelDiff) maxChannelDiff = pixelMax;
    if (pixelMax <= tol) matchingPixels++;

    sumSqDiff += dr * dr + dg * dg + db * db + da * da;
  }

  const rmse = Math.sqrt(sumSqDiff / (totalPixels * 4));
  return {
    matchingPixels,
    totalPixels,
    matchRatio: matchingPixels / totalPixels,
    maxChannelDiff,
    rmse,
  };
}
