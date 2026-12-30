import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor, rgbaToHex, unpackRgba } from "./color.js";
import {
  CommandBatchEncoder,
  StageOriginKind,
  TurtleHeadingModeCode,
  decodeCommandBatch,
  type DecodedStageCommand,
} from "./command-encoder.js";

export type TurtleHeadingMode = "math" | "compass";

export interface TurtlePoint {
  readonly x: number;
  readonly y: number;
}

/** Position in the drawing across all turtles; higher values lie on top. */
interface TurtleDrawOrder {
  readonly seq: number;
  /**
   * Overrides `seq`. Needed for fills, which lie where they were begun, below their own outline,
   * and for turtles with separate encoders, whose sequence numbers each start again.
   */
  readonly order?: number;
}

export interface TurtleSegment extends TurtleDrawOrder {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly rgba: number;
  readonly width: number;
  readonly opacity: number;
  readonly anchor?: SourceAnchor;
}

export interface TurtlePolygon extends TurtleDrawOrder {
  readonly vertices: readonly TurtlePoint[];
  readonly rgba: number;
  readonly opacity: number;
  readonly anchor?: SourceAnchor;
}

export interface TurtleDot extends TurtleDrawOrder {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly rgba: number;
  readonly opacity: number;
  readonly anchor?: SourceAnchor;
}

export interface TurtleTextItem extends TurtleDrawOrder {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly fontSize: number;
  readonly rgba: number;
  readonly opacity: number;
  readonly anchor?: SourceAnchor;
}

export interface TurtleSnapshot {
  readonly width: number;
  readonly height: number;
  readonly bgRgba: number;
  readonly segments: readonly TurtleSegment[];
  readonly polygons: readonly TurtlePolygon[];
  readonly dots: readonly TurtleDot[];
  readonly texts: readonly TurtleTextItem[];
}

export type TurtleDrawItem = TurtleSegment | TurtlePolygon | TurtleDot | TurtleTextItem;

/** Merges all drawn items into the order in which the program painted them. */
export function turtleItemsInDrawOrder(
  drawing: Pick<TurtleSnapshot, "segments" | "polygons" | "dots" | "texts">,
): TurtleDrawItem[] {
  const items: TurtleDrawItem[] = [];
  return items
    .concat(drawing.polygons, drawing.segments, drawing.dots, drawing.texts)
    .sort((a, b) => (a.order ?? a.seq) - (b.order ?? b.seq));
}

export interface TurtleEngineOptions {
  readonly runId?: number;
  readonly turtleId?: number;
  readonly width?: number;
  readonly height?: number;
  readonly background?: string | number;
  readonly headingMode?: TurtleHeadingMode;
  readonly initialColor?: string | number;
  readonly initialWidth?: number;
  readonly maxBatchCommands?: number;
  readonly maxTotalCommands?: number;
  readonly onBatch?: (packet: CommandBatchPacket) => void;
  /**
   * Encoder shared by several turtles with distinct `turtleId`s, so that their commands stay in
   * program order. Its owner flushes it; the run, batch and `onBatch` options above do not apply.
   */
  readonly encoder?: CommandBatchEncoder;
}

function normalizeDegrees(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m === 0 ? 0 : m;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 1;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Layer A: Deterministic 0-DOM Turtle simulation engine.
 * Coordinates: center `(0, 0)`, `+y` up, `0°` East in `"math"` mode
 * (or `0°` North clockwise in `"compass"` mode).
 */
export class TurtleEngine {
  readonly turtleId: number;
  readonly width: number;
  readonly height: number;
  readonly headingMode: TurtleHeadingMode;

  private readonly encoder: CommandBatchEncoder;
  private readonly flushedPackets: CommandBatchPacket[] = [];
  private readonly onBatchCallback: ((packet: CommandBatchPacket) => void) | undefined;

  private _x = 0;
  private _y = 0;
  private _heading = 0;
  private _penDown = true;
  private _rgba: number;
  private _bgRgba: number;
  private _penWidth: number;
  private _opacity = 1;
  private _speed = 5;
  private _instant = false;
  private _visible = true;
  private _avatar = "turtle";

  private _filling = false;
  private _fillRgba = 0;
  private _fillOpacity = 1;
  private _fillVertices: TurtlePoint[] = [];
  private _fillBeginSeq = 0;

  private _currentAnchor: SourceAnchor | undefined;

  private readonly _segments: TurtleSegment[] = [];
  private readonly _polygons: TurtlePolygon[] = [];
  private readonly _dots: TurtleDot[] = [];
  private readonly _texts: TurtleTextItem[] = [];

  constructor(options: TurtleEngineOptions = {}) {
    this.turtleId = options.turtleId ?? 0;
    this.width = options.width ?? 800;
    this.height = options.height ?? 600;
    this.headingMode = options.headingMode ?? "math";
    this._bgRgba = parseColor(options.background ?? OKABE_ITO_PALETTE.WHITE);
    this._rgba = parseColor(options.initialColor ?? OKABE_ITO_PALETTE.BLUE);
    this._penWidth = options.initialWidth ?? 2;
    this.onBatchCallback = options.onBatch;

    this.encoder = options.encoder ?? new CommandBatchEncoder({
      runId: options.runId ?? 1,
      mode: StageMode.Turtle,
      ...(options.maxBatchCommands !== undefined
        ? { maxBatchCommands: options.maxBatchCommands }
        : {}),
      ...(options.maxTotalCommands !== undefined
        ? { maxTotalCommands: options.maxTotalCommands }
        : {}),
      onFlush: (packet) => {
        this.flushedPackets.push(packet);
        this.onBatchCallback?.(packet);
      },
    });

    this.anchoredEncoder.emitInitStage(
      StageMode.Turtle,
      this.width,
      this.height,
      StageOriginKind.CenterMath,
      this._bgRgba,
    );
    this.anchoredEncoder.emitTurtleSpawn(
      this.turtleId,
      0,
      0,
      0,
      this.headingMode === "compass"
        ? TurtleHeadingModeCode.Compass
        : TurtleHeadingModeCode.Math,
    );
  }

  // --- Synchronous getters (0 ms latency) ---

  get x(): number {
    return this._x;
  }

  get y(): number {
    return this._y;
  }

  get heading(): number {
    return this._heading;
  }

  get isPenDown(): boolean {
    return this._penDown;
  }

  get penColor(): number {
    return this._rgba;
  }

  get penWidth(): number {
    return this._penWidth;
  }

  get penOpacity(): number {
    return this._opacity;
  }

  get speed(): number {
    return this._speed;
  }

  get isInstant(): boolean {
    return this._instant;
  }

  get drawnSegments(): readonly TurtleSegment[] {
    return this._segments;
  }

  get filledPolygons(): readonly TurtlePolygon[] {
    return this._polygons;
  }

  get dots(): readonly TurtleDot[] {
    return this._dots;
  }

  get texts(): readonly TurtleTextItem[] {
    return this._texts;
  }

  /** Sequence number of the most recently encoded stage command. */
  get currentSeq(): number {
    return this.encoder.lastSeq;
  }

  // --- Source-Map tracking ---

  setSourceAnchor(
    anchor: (Omit<SourceAnchor, "sourceId"> & { readonly sourceId?: number }) | null,
  ): this {
    this._currentAnchor = this.encoder.setSourceAnchor(anchor) ?? undefined;
    return this;
  }

  /** The encoder with this turtle's anchor active; another turtle may have set its own since. */
  private get anchoredEncoder(): CommandBatchEncoder {
    this.encoder.setSourceAnchor(this._currentAnchor ?? null);
    return this.encoder;
  }

  // --- Motion & Drawing API ---

  forward(dist: number): this {
    if (!Number.isFinite(dist)) return this;
    const rad = this.headingToMathRadians(this._heading);
    const nx = this._x + Math.cos(rad) * dist;
    const ny = this._y + Math.sin(rad) * dist;
    return this.moveInternal(nx, ny, this._penDown);
  }

  backward(dist: number): this {
    return this.forward(-dist);
  }

  left(deg: number): this {
    if (!Number.isFinite(deg)) return this;
    const prev = this._heading;
    this._heading = normalizeDegrees(
      this.headingMode === "compass" ? this._heading - deg : this._heading + deg,
    );
    this.anchoredEncoder.emitTurtleTurn(this.turtleId, prev, this._heading);
    return this;
  }

  right(deg: number): this {
    return this.left(-deg);
  }

  turnTo(deg: number): this {
    if (!Number.isFinite(deg)) return this;
    const prev = this._heading;
    this._heading = normalizeDegrees(deg);
    this.anchoredEncoder.emitTurtleTurn(this.turtleId, prev, this._heading);
    return this;
  }

  moveTo(x: number, y: number): this {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return this;
    return this.moveInternal(x, y, this._penDown);
  }

  jumpTo(x: number, y: number): this {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return this;
    return this.moveInternal(x, y, false);
  }

  home(): this {
    this.moveInternal(0, 0, this._penDown);
    if (this._heading !== 0) {
      const prev = this._heading;
      this._heading = 0;
      this.anchoredEncoder.emitTurtleTurn(this.turtleId, prev, 0);
    }
    return this;
  }

  penUp(): this {
    this._penDown = false;
    return this;
  }

  penDown(): this {
    this._penDown = true;
    return this;
  }

  setColor(color: string | number): this {
    this._rgba = parseColor(color, this._rgba);
    return this;
  }

  setWidth(px: number): this {
    if (Number.isFinite(px) && px > 0) {
      this._penWidth = px;
    }
    return this;
  }

  setOpacity(alpha: number): this {
    this._opacity = clamp01(alpha);
    return this;
  }

  beginFill(): this {
    this._filling = true;
    this._fillRgba = this._rgba;
    this._fillOpacity = this._opacity;
    this._fillVertices = [{ x: this._x, y: this._y }];
    this._fillBeginSeq = this.anchoredEncoder.emitTurtleFillBegin(
      this.turtleId,
      this._fillRgba,
      this._fillOpacity,
    );
    return this;
  }

  endFill(): this {
    if (!this._filling) return this;
    this._filling = false;
    const vertices = this._fillVertices.slice();
    this._fillVertices = [];
    const seq = this.anchoredEncoder.emitTurtleFillEnd(
      this.turtleId,
      this._fillRgba,
      this._fillOpacity,
      vertices,
    );
    if (vertices.length >= 3) {
      this._polygons.push({
        seq,
        order: this._fillBeginSeq,
        vertices,
        rgba: this._fillRgba,
        opacity: this._fillOpacity,
        ...(this._currentAnchor !== undefined ? { anchor: this._currentAnchor } : {}),
      });
    }
    return this;
  }

  dot(radius = 4): this {
    if (!Number.isFinite(radius) || radius <= 0) return this;
    const seq = this.anchoredEncoder.emitTurtleDot(
      this.turtleId,
      this._x,
      this._y,
      radius,
      this._rgba,
      this._opacity,
    );
    this._dots.push({
      seq,
      x: this._x,
      y: this._y,
      radius,
      rgba: this._rgba,
      opacity: this._opacity,
      ...(this._currentAnchor !== undefined ? { anchor: this._currentAnchor } : {}),
    });
    return this;
  }

  /**
   * Draws a circular arc of `radius` sweeping `angleDeg` degrees.
   * Positive `radius` curves to the turtle's left; negative `radius` curves to the right.
   */
  arc(radius: number, angleDeg: number): this {
    if (!Number.isFinite(radius) || !Number.isFinite(angleDeg) || radius === 0 || angleDeg === 0) {
      return this;
    }
    const steps = Math.max(1, Math.ceil(Math.abs(angleDeg) / 5));
    const stepDeg = angleDeg / steps;
    const mathRad = this.headingToMathRadians(this._heading);
    // Center of curvature is perpendicular to current heading (left for radius > 0)
    const cx = this._x - Math.sin(mathRad) * radius;
    const cy = this._y + Math.cos(mathRad) * radius;
    const startAngle = Math.atan2(this._y - cy, this._x - cx);
    const absR = Math.abs(radius);
    const sweepSign = radius > 0 ? 1 : -1;

    for (let i = 1; i <= steps; i++) {
      const sweepRad = (sweepSign * (stepDeg * i) * Math.PI) / 180;
      const nx = cx + Math.cos(startAngle + sweepRad) * absR;
      const ny = cy + Math.sin(startAngle + sweepRad) * absR;
      this.moveInternal(nx, ny, this._penDown);
    }

    const totalTurnDeg = sweepSign * angleDeg;
    const prev = this._heading;
    this._heading = normalizeDegrees(
      this.headingMode === "compass" ? this._heading - totalTurnDeg : this._heading + totalTurnDeg,
    );
    this.anchoredEncoder.emitTurtleTurn(this.turtleId, prev, this._heading);
    return this;
  }

  circle(radius: number): this {
    return this.arc(radius, 360);
  }

  write(text: string, fontSize = 16): this {
    const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
    const seq = this.anchoredEncoder.emitTurtleText(
      this.turtleId,
      this._x,
      this._y,
      size,
      this._rgba,
      this._opacity,
      String(text),
    );
    this._texts.push({
      seq,
      x: this._x,
      y: this._y,
      text: String(text),
      fontSize: size,
      rgba: this._rgba,
      opacity: this._opacity,
      ...(this._currentAnchor !== undefined ? { anchor: this._currentAnchor } : {}),
    });
    return this;
  }

  setSpeed(n: number): this {
    if (Number.isFinite(n)) {
      this._speed = Math.max(0, Math.min(10, n));
      this.anchoredEncoder.emitTurtleStyle(
        this.turtleId,
        this._avatar,
        this._visible,
        this._speed,
        this._instant,
      );
    }
    return this;
  }

  instant(enabled: boolean): this {
    this._instant = Boolean(enabled);
    this.anchoredEncoder.emitTurtleStyle(
      this.turtleId,
      this._avatar,
      this._visible,
      this._speed,
      this._instant,
    );
    return this;
  }

  clear(background?: string | number): this {
    if (background !== undefined) {
      this._bgRgba = parseColor(background, this._bgRgba);
    }
    this._segments.length = 0;
    this._polygons.length = 0;
    this._dots.length = 0;
    this._texts.length = 0;
    this._filling = false;
    this._fillVertices = [];
    this.anchoredEncoder.emitClear(this._bgRgba);
    return this;
  }

  /**
   * Flushes any pending commands into a `CommandBatchPacket` and returns all packets produced
   * since the last `drainPackets()` call (or returns just the newly flushed packet via `flush()`).
   */
  flush(): CommandBatchPacket | null {
    const packet = this.encoder.flush();
    if (packet !== null) {
      this.flushedPackets.push(packet);
      this.onBatchCallback?.(packet);
    }
    return packet;
  }

  /**
   * Flushes pending commands and returns all accumulated packets in sequence order.
   */
  getPackets(): readonly CommandBatchPacket[] {
    this.flush();
    return this.flushedPackets.slice();
  }

  snapshot(): TurtleSnapshot {
    return {
      width: this.width,
      height: this.height,
      bgRgba: this._bgRgba,
      segments: this._segments.slice(),
      polygons: this._polygons.slice(),
      dots: this._dots.slice(),
      texts: this._texts.slice(),
    };
  }

  private headingToMathRadians(headingDeg: number): number {
    if (this.headingMode === "compass") {
      return ((90 - headingDeg) * Math.PI) / 180;
    }
    return (headingDeg * Math.PI) / 180;
  }

  private moveInternal(nx: number, ny: number, draw: boolean): this {
    const x1 = this._x;
    const y1 = this._y;
    this._x = nx;
    this._y = ny;

    const seq = this.anchoredEncoder.emitTurtleMove(
      this.turtleId,
      x1,
      y1,
      nx,
      ny,
      draw,
      this._rgba,
      this._penWidth,
      this._opacity,
    );

    if (draw) {
      this._segments.push({
        seq,
        x1,
        y1,
        x2: nx,
        y2: ny,
        rgba: this._rgba,
        width: this._penWidth,
        opacity: this._opacity,
        ...(this._currentAnchor !== undefined ? { anchor: this._currentAnchor } : {}),
      });
    }

    if (this._filling) {
      this._fillVertices.push({ x: nx, y: ny });
    }

    return this;
  }
}

/**
 * Computes shortest Euclidean distance from point `(px, py)` to line segment `(x1, y1)-(x2, y2)`.
 */
export function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(px - projX, py - projY);
}

export interface TurtleSegmentHit {
  readonly anchor: SourceAnchor;
  readonly seq: number;
}

/**
 * Reverse Source-Mapping hit-test returning both the `SourceAnchor` and exact command `seq`
 * of the closest matching segment at `(worldX, worldY)`.
 */
export function findSegmentHitAtPoint(
  segments: readonly TurtleSegment[],
  worldX: number,
  worldY: number,
  tolerance = 6,
): TurtleSegmentHit | null {
  if (
    !Number.isFinite(worldX) ||
    !Number.isFinite(worldY) ||
    !Number.isFinite(tolerance) ||
    tolerance < 0
  ) {
    return null;
  }

  let bestHit: TurtleSegmentHit | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.anchor === undefined) continue;
    if (
      !Number.isFinite(seg.x1) ||
      !Number.isFinite(seg.y1) ||
      !Number.isFinite(seg.x2) ||
      !Number.isFinite(seg.y2) ||
      !Number.isFinite(seg.width)
    ) {
      continue;
    }
    const effectiveTol = tolerance + Math.max(0, seg.width) * 0.5;
    const dist = pointToSegmentDistance(worldX, worldY, seg.x1, seg.y1, seg.x2, seg.y2);
    if (dist <= effectiveTol && dist <= bestDist + 1e-6) {
      bestDist = dist;
      bestHit = { anchor: seg.anchor, seq: seg.seq };
    }
  }

  return bestHit;
}

/**
 * Reverse Source-Mapping hit-test: given a world coordinate `(worldX, worldY)` and tolerance,
 * returns the `SourceAnchor` (file + line + optional `blockId`) of the closest matching segment.
 */
export function findSegmentAtPoint(
  segments: readonly TurtleSegment[],
  worldX: number,
  worldY: number,
  tolerance = 6,
): SourceAnchor | null {
  return findSegmentHitAtPoint(segments, worldX, worldY, tolerance)?.anchor ?? null;
}

/**
 * Strict XML escaping for SVG text content and attribute values.
 * Prevents any raw HTML/script injection in exported SVGs.
 */
export function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export interface ExportTurtleSvgOptions {
  readonly width?: number;
  readonly height?: number;
  readonly background?: string;
  readonly precision?: number;
}

function fmtNum(value: number, precision: number): string {
  if (!Number.isFinite(value)) return "0";
  const factor = 10 ** precision;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function isCommandBatchPacket(value: unknown): value is CommandBatchPacket {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value as { kind?: unknown }).kind === "stage:batch"
  );
}

function snapshotFromCommands(commands: Iterable<DecodedStageCommand>): TurtleSnapshot {
  let width = 800;
  let height = 600;
  let bgRgba = parseColor(OKABE_ITO_PALETTE.WHITE);
  const segments: TurtleSegment[] = [];
  const polygons: TurtlePolygon[] = [];
  const dots: TurtleDot[] = [];
  const texts: TurtleTextItem[] = [];
  const fillBeginOrders = new Map<number, number>();
  let order = 0;

  for (const cmd of commands) {
    order++;
    switch (cmd.op) {
      case StageOpCode.InitStage:
        width = cmd.width;
        height = cmd.height;
        bgRgba = cmd.bgRgba;
        break;
      case StageOpCode.Clear:
        segments.length = 0;
        polygons.length = 0;
        dots.length = 0;
        texts.length = 0;
        if (cmd.bgRgba !== 0) bgRgba = cmd.bgRgba;
        break;
      case StageOpCode.TurtleMove:
        if (cmd.penDown) {
          segments.push({
            seq: cmd.seq,
            order,
            x1: cmd.x1,
            y1: cmd.y1,
            x2: cmd.x2,
            y2: cmd.y2,
            rgba: cmd.rgba,
            width: cmd.width,
            opacity: cmd.opacity,
            ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
          });
        }
        break;
      case StageOpCode.TurtleFillBegin:
        fillBeginOrders.set(cmd.turtleId, order);
        break;
      case StageOpCode.TurtleFillEnd:
        if (cmd.vertices.length >= 3) {
          polygons.push({
            seq: cmd.seq,
            order: fillBeginOrders.get(cmd.turtleId) ?? order,
            vertices: cmd.vertices,
            rgba: cmd.rgba,
            opacity: cmd.opacity,
            ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
          });
        }
        break;
      case StageOpCode.TurtleDot:
        dots.push({
          seq: cmd.seq,
          order,
          x: cmd.x,
          y: cmd.y,
          radius: cmd.radius,
          rgba: cmd.rgba,
          opacity: cmd.opacity,
          ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
        });
        break;
      case StageOpCode.TurtleText:
        texts.push({
          seq: cmd.seq,
          order,
          x: cmd.x,
          y: cmd.y,
          text: cmd.text,
          fontSize: cmd.fontSize,
          rgba: cmd.rgba,
          opacity: cmd.opacity,
          ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
        });
        break;
      default:
        break;
    }
  }

  return { width, height, bgRgba, segments, polygons, dots, texts };
}

/** Rejects malformed or non-finite geometry, which must not reach the exported SVG. */
function isDrawable(item: TurtleDrawItem): boolean {
  if ("vertices" in item) {
    return (
      item.vertices.length >= 3 &&
      item.vertices.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y))
    );
  }
  if ("x1" in item) {
    return [item.x1, item.y1, item.x2, item.y2, item.width].every(Number.isFinite) && item.width > 0;
  }
  const size = "radius" in item ? item.radius : item.fontSize;
  return [item.x, item.y, size].every(Number.isFinite) && size > 0;
}

function opacityAttr(paint: "fill" | "stroke", item: TurtleDrawItem): string {
  const alpha = clamp01((unpackRgba(item.rgba).a / 255) * clamp01(item.opacity));
  return alpha < 1 ? ` ${paint}-opacity="${fmtNum(alpha, 3)}"` : "";
}

/**
 * Pure lossless SVG exporter for Layer A (`TurtleEngine`, `TurtleSnapshot`,
 * `CommandBatchPacket`, or decoded commands). Zero DOM dependencies.
 */
export function exportTurtleSvg(
  source:
    | TurtleEngine
    | TurtleSnapshot
    | CommandBatchPacket
    | readonly CommandBatchPacket[]
    | Iterable<DecodedStageCommand>,
  options: ExportTurtleSvgOptions = {},
): string {
  let snap: TurtleSnapshot;
  if (source instanceof TurtleEngine) {
    snap = source.snapshot();
  } else if (isCommandBatchPacket(source)) {
    snap = snapshotFromCommands(decodeCommandBatch(source));
  } else if (Array.isArray(source)) {
    const allCmds: DecodedStageCommand[] = [];
    for (const item of source) {
      if (isCommandBatchPacket(item)) {
        for (const cmd of decodeCommandBatch(item)) {
          allCmds.push(cmd);
        }
      } else {
        allCmds.push(item as DecodedStageCommand);
      }
    }
    snap = snapshotFromCommands(allCmds);
  } else if (Symbol.iterator in source) {
    snap = snapshotFromCommands(source as Iterable<DecodedStageCommand>);
  } else {
    snap = source as TurtleSnapshot;
  }

  const rawWidth = options.width ?? snap.width;
  const rawHeight = options.height ?? snap.height;
  const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 800;
  const height = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 600;
  const rawPrecision = options.precision ?? 2;
  const precision = Number.isFinite(rawPrecision)
    ? Math.max(0, Math.min(6, Math.trunc(rawPrecision)))
    : 2;
  const halfW = width / 2;
  const halfH = height / 2;
  const bgHex =
    options.background !== undefined ? escapeXml(options.background) : rgbaToHex(snap.bgRgba);
  const bgAlpha = clamp01(unpackRgba(snap.bgRgba).a / 255);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fmtNum(width, 0)}" height="${fmtNum(height, 0)}" viewBox="${fmtNum(-halfW, precision)} ${fmtNum(-halfH, precision)} ${fmtNum(width, precision)} ${fmtNum(height, precision)}">`,
  );

  if (options.background !== undefined || bgAlpha > 0) {
    const fillOpacityAttr =
      options.background === undefined && bgAlpha < 1
        ? ` fill-opacity="${fmtNum(bgAlpha, 3)}"`
        : "";
    lines.push(
      `  <rect x="${fmtNum(-halfW, precision)}" y="${fmtNum(-halfH, precision)}" width="${fmtNum(width, precision)}" height="${fmtNum(height, precision)}" fill="${bgHex}"${fillOpacityAttr} />`,
    );
  }

  const items = turtleItemsInDrawOrder(snap).filter(isDrawable);
  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    i++;

    // Filled polygon (world +y up -> SVG -y)
    if ("vertices" in item) {
      const pts = item.vertices
        .map((v) => `${fmtNum(v.x, precision)},${fmtNum(-v.y, precision)}`)
        .join(" ");
      lines.push(
        `  <polygon points="${pts}" fill="${rgbaToHex(item.rgba)}"${opacityAttr("fill", item)} />`,
      );
      continue;
    }

    // Text (strictly XML-escaped!)
    if ("text" in item) {
      lines.push(
        `  <text x="${fmtNum(item.x, precision)}" y="${fmtNum(-item.y, precision)}" font-family="sans-serif" font-size="${fmtNum(item.fontSize, precision)}" fill="${rgbaToHex(item.rgba)}"${opacityAttr("fill", item)}>${escapeXml(item.text)}</text>`,
      );
      continue;
    }

    if ("radius" in item) {
      lines.push(
        `  <circle cx="${fmtNum(item.x, precision)}" cy="${fmtNum(-item.y, precision)}" r="${fmtNum(item.radius, precision)}" fill="${rgbaToHex(item.rgba)}"${opacityAttr("fill", item)} />`,
      );
      continue;
    }

    // Directly following segments form one polyline while they connect and share their stroke style
    const pts: TurtlePoint[] = [
      { x: item.x1, y: item.y1 },
      { x: item.x2, y: item.y2 },
    ];
    let prev = item;
    while (i < items.length) {
      const curr = items[i]!;
      const contiguous =
        "x1" in curr &&
        Math.abs(prev.x2 - curr.x1) < 1e-4 &&
        Math.abs(prev.y2 - curr.y1) < 1e-4 &&
        prev.rgba === curr.rgba &&
        prev.width === curr.width &&
        prev.opacity === curr.opacity;
      if (!contiguous) break;
      pts.push({ x: curr.x2, y: curr.y2 });
      prev = curr;
      i++;
    }

    const strokeHex = rgbaToHex(item.rgba);
    const strokeW = fmtNum(item.width, precision);
    if (pts.length === 2) {
      lines.push(
        `  <line x1="${fmtNum(pts[0]!.x, precision)}" y1="${fmtNum(-pts[0]!.y, precision)}" x2="${fmtNum(pts[1]!.x, precision)}" y2="${fmtNum(-pts[1]!.y, precision)}" stroke="${strokeHex}" stroke-width="${strokeW}" stroke-linecap="round"${opacityAttr("stroke", item)} />`,
      );
    } else {
      const pointStr = pts
        .map((p) => `${fmtNum(p.x, precision)},${fmtNum(-p.y, precision)}`)
        .join(" ");
      lines.push(
        `  <polyline points="${pointStr}" fill="none" stroke="${strokeHex}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round"${opacityAttr("stroke", item)} />`,
      );
    }
  }

  lines.push("</svg>");
  return lines.join("\n");
}
