import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
  type SourceAnchor,
  type StageModeValue,
  type StagePort,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor, rgbaToCss } from "../core/color.js";
import {
  GridDirection,
  GridItemActionCode,
  GridTileCode,
  StageOriginKind,
  TurtleHeadingModeCode,
  decodeCommandBatch,
  type DecodedStageCommand,
  type GridDirectionValue,
  type GridTileCodeValue,
  type StageOriginKindValue,
  type TurtleHeadingModeCodeValue,
} from "../core/command-encoder.js";
import {
  findSegmentAtPoint,
  type TurtleDot,
  type TurtlePolygon,
  type TurtleSegment,
  type TurtleTextItem,
} from "../core/turtle-engine.js";

/**
 * Maximum HiDPI devicePixelRatio cap to prevent excessive GPU backing stores on 4x+ displays.
 */
export const MAX_STAGE_DPR = 3;

export function clampDpr(dpr: number): number {
  if (!Number.isFinite(dpr) || dpr <= 1) return 1;
  return Math.min(MAX_STAGE_DPR, dpr);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 1;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export interface LetterboxViewport {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly originKind: StageOriginKindValue;
}

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface WorldPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Computes an aspect-fit letterboxed viewport mapping logical world units into CSS pixels.
 */
export function computeLetterboxViewport(
  cssWidth: number,
  cssHeight: number,
  worldWidth: number,
  worldHeight: number,
  originKind: StageOriginKindValue = StageOriginKind.CenterMath,
): LetterboxViewport {
  const safeCssW = Math.max(1, cssWidth);
  const safeCssH = Math.max(1, cssHeight);
  const safeWorldW = Math.max(1, worldWidth);
  const safeWorldH = Math.max(1, worldHeight);

  const scale = Math.min(safeCssW / safeWorldW, safeCssH / safeWorldH);
  const drawnW = safeWorldW * scale;
  const drawnH = safeWorldH * scale;
  const offsetX = (safeCssW - drawnW) * 0.5;
  const offsetY = (safeCssH - drawnH) * 0.5;

  return {
    cssWidth: safeCssW,
    cssHeight: safeCssH,
    worldWidth: safeWorldW,
    worldHeight: safeWorldH,
    scale,
    offsetX,
    offsetY,
    originKind,
  };
}

/**
 * Projects a logical world coordinate `(wx, wy)` into CSS pixel space.
 */
export function worldToScreen(
  wx: number,
  wy: number,
  vp: LetterboxViewport,
): ScreenPoint {
  switch (vp.originKind) {
    case StageOriginKind.CenterMath:
      return {
        x: vp.offsetX + (wx + vp.worldWidth * 0.5) * vp.scale,
        y: vp.offsetY + (vp.worldHeight * 0.5 - wy) * vp.scale,
      };
    case StageOriginKind.BottomLeftStage:
      return {
        x: vp.offsetX + wx * vp.scale,
        y: vp.offsetY + (vp.worldHeight - wy) * vp.scale,
      };
    case StageOriginKind.TopLeftMatrix:
    default:
      return {
        x: vp.offsetX + wx * vp.scale,
        y: vp.offsetY + wy * vp.scale,
      };
  }
}

/**
 * Inverse projection from CSS pixel coordinates `(sx, sy)` back into logical world coordinates.
 */
export function screenToWorld(
  sx: number,
  sy: number,
  vp: LetterboxViewport,
): WorldPoint {
  switch (vp.originKind) {
    case StageOriginKind.CenterMath:
      return {
        x: (sx - vp.offsetX) / vp.scale - vp.worldWidth * 0.5,
        y: vp.worldHeight * 0.5 - (sy - vp.offsetY) / vp.scale,
      };
    case StageOriginKind.BottomLeftStage:
      return {
        x: (sx - vp.offsetX) / vp.scale,
        y: vp.worldHeight - (sy - vp.offsetY) / vp.scale,
      };
    case StageOriginKind.TopLeftMatrix:
    default:
      return {
        x: (sx - vp.offsetX) / vp.scale,
        y: (sy - vp.offsetY) / vp.scale,
      };
  }
}

// --- Render State & O(1) Checkpointed TimelineHistory ---

export interface TurtleAvatarState {
  x: number;
  y: number;
  headingDeg: number;
  headingMode: TurtleHeadingModeCodeValue;
  visible: boolean;
  avatar: string;
}

export interface GridRenderCell {
  tileKind: GridTileCodeValue;
  items: number;
  marked: boolean;
  heat: number | null;
  label: string | null;
  arrowDir: GridDirectionValue | null;
}

export interface GridRenderActor {
  readonly actorId: number;
  x: number;
  y: number;
  dir: GridDirectionValue;
  skin: string;
}

export interface GridPingVisual {
  readonly targetX: number;
  readonly targetY: number;
  readonly result: boolean;
}

export interface GridCollisionVisual {
  readonly targetX: number;
  readonly targetY: number;
  readonly reason: string;
}

export interface StageRenderState {
  mode: StageModeValue;
  worldWidth: number;
  worldHeight: number;
  originKind: StageOriginKindValue;
  bgRgba: number;
  seq: number;

  // Layer A: Turtle
  turtles: Map<number, TurtleAvatarState>;
  segments: TurtleSegment[];
  polygons: TurtlePolygon[];
  dots: TurtleDot[];
  texts: TurtleTextItem[];

  // Layer B: GridWorld
  gridCols: number;
  gridRows: number;
  gridTheme: string;
  gridCells: GridRenderCell[];
  gridActors: Map<number, GridRenderActor>;
  lastPing: GridPingVisual | null;
  lastCollision: GridCollisionVisual | null;
}

function createInitialRenderState(): StageRenderState {
  return {
    mode: StageMode.Turtle,
    worldWidth: 800,
    worldHeight: 600,
    originKind: StageOriginKind.CenterMath,
    bgRgba: parseColor(OKABE_ITO_PALETTE.WHITE),
    seq: 0,
    turtles: new Map(),
    segments: [],
    polygons: [],
    dots: [],
    texts: [],
    gridCols: 0,
    gridRows: 0,
    gridTheme: "clean",
    gridCells: [],
    gridActors: new Map(),
    lastPing: null,
    lastCollision: null,
  };
}

function cloneRenderState(state: StageRenderState): StageRenderState {
  const turtles = new Map<number, TurtleAvatarState>();
  for (const [id, t] of state.turtles) {
    turtles.set(id, { ...t });
  }
  const gridActors = new Map<number, GridRenderActor>();
  for (const [id, a] of state.gridActors) {
    gridActors.set(id, { ...a });
  }
  return {
    mode: state.mode,
    worldWidth: state.worldWidth,
    worldHeight: state.worldHeight,
    originKind: state.originKind,
    bgRgba: state.bgRgba,
    seq: state.seq,
    turtles,
    segments: state.segments.slice(),
    polygons: state.polygons.slice(),
    dots: state.dots.slice(),
    texts: state.texts.slice(),
    gridCols: state.gridCols,
    gridRows: state.gridRows,
    gridTheme: state.gridTheme,
    gridCells: state.gridCells.map((c) => ({ ...c })),
    gridActors,
    lastPing: state.lastPing !== null ? { ...state.lastPing } : null,
    lastCollision: state.lastCollision !== null ? { ...state.lastCollision } : null,
  };
}

function applyCommandToRenderState(state: StageRenderState, cmd: DecodedStageCommand): void {
  state.seq = cmd.seq;
  switch (cmd.op) {
    case StageOpCode.InitStage:
      state.mode = cmd.mode;
      state.worldWidth = cmd.width;
      state.worldHeight = cmd.height;
      state.originKind = cmd.originKind;
      state.bgRgba = cmd.bgRgba;
      break;
    case StageOpCode.Clear:
      state.segments.length = 0;
      state.polygons.length = 0;
      state.dots.length = 0;
      state.texts.length = 0;
      if (cmd.bgRgba !== 0) state.bgRgba = cmd.bgRgba;
      break;
    case StageOpCode.TurtleSpawn:
      state.turtles.set(cmd.turtleId, {
        x: cmd.x,
        y: cmd.y,
        headingDeg: cmd.headingDeg,
        headingMode: cmd.headingMode,
        visible: true,
        avatar: "turtle",
      });
      break;
    case StageOpCode.TurtleMove: {
      const t = state.turtles.get(cmd.turtleId);
      if (t !== undefined) {
        t.x = cmd.x2;
        t.y = cmd.y2;
      }
      if (cmd.penDown) {
        state.segments.push({
          seq: cmd.seq,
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
    }
    case StageOpCode.TurtleTurn: {
      const t = state.turtles.get(cmd.turtleId);
      if (t !== undefined) {
        t.headingDeg = cmd.toDeg;
      }
      break;
    }
    case StageOpCode.TurtleFillEnd:
      if (cmd.vertices.length >= 3) {
        state.polygons.push({
          seq: cmd.seq,
          vertices: cmd.vertices,
          rgba: cmd.rgba,
          opacity: cmd.opacity,
          ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
        });
      }
      break;
    case StageOpCode.TurtleDot:
      state.dots.push({
        seq: cmd.seq,
        x: cmd.x,
        y: cmd.y,
        radius: cmd.radius,
        rgba: cmd.rgba,
        opacity: cmd.opacity,
        ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
      });
      break;
    case StageOpCode.TurtleText:
      state.texts.push({
        seq: cmd.seq,
        x: cmd.x,
        y: cmd.y,
        text: cmd.text,
        fontSize: cmd.fontSize,
        rgba: cmd.rgba,
        opacity: cmd.opacity,
        ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
      });
      break;
    case StageOpCode.TurtleStyle: {
      const t = state.turtles.get(cmd.turtleId);
      if (t !== undefined) {
        t.visible = cmd.visible;
        t.avatar = cmd.avatar;
      }
      break;
    }
    case StageOpCode.GridInit:
      state.gridCols = cmd.cols;
      state.gridRows = cmd.rows;
      state.gridTheme = cmd.theme;
      state.gridCells = cmd.cells.map((tileKind) => ({
        tileKind: tileKind === GridTileCode.Item ? GridTileCode.Floor : tileKind,
        items: tileKind === GridTileCode.Item ? 1 : 0,
        marked: false,
        heat: null,
        label: null,
        arrowDir: null,
      }));
      state.gridActors.clear();
      state.lastPing = null;
      state.lastCollision = null;
      break;
    case StageOpCode.GridSetCell: {
      if (cmd.x < 0 || cmd.x >= state.gridCols || cmd.y < 0 || cmd.y >= state.gridRows) {
        break;
      }
      const idx = cmd.y * state.gridCols + cmd.x;
      const cell = state.gridCells[idx];
      if (cell !== undefined) {
        cell.tileKind = cmd.tileKind;
        cell.heat = cmd.heat;
        cell.label = cmd.label;
        cell.arrowDir = cmd.arrowDir;
      }
      break;
    }
    case StageOpCode.GridActorSpawn:
      state.gridActors.set(cmd.actorId, {
        actorId: cmd.actorId,
        x: cmd.x,
        y: cmd.y,
        dir: cmd.dir,
        skin: cmd.skin,
      });
      break;
    case StageOpCode.GridActorMove: {
      const actor = state.gridActors.get(cmd.actorId);
      if (actor !== undefined) {
        actor.x = cmd.toX;
        actor.y = cmd.toY;
        actor.dir = cmd.dir;
      }
      state.lastCollision = null;
      break;
    }
    case StageOpCode.GridSensorPing:
      state.lastPing = {
        targetX: cmd.targetX,
        targetY: cmd.targetY,
        result: cmd.result,
      };
      break;
    case StageOpCode.GridItemChange: {
      if (cmd.x < 0 || cmd.x >= state.gridCols || cmd.y < 0 || cmd.y >= state.gridRows) {
        break;
      }
      const idx = cmd.y * state.gridCols + cmd.x;
      const cell = state.gridCells[idx];
      if (cell !== undefined) {
        if (cmd.action === GridItemActionCode.Pick) {
          cell.items = Math.max(0, cell.items - 1);
        } else if (cmd.action === GridItemActionCode.Drop) {
          cell.items++;
        } else if (cmd.action === GridItemActionCode.MarkerSet) {
          cell.marked = true;
        } else if (cmd.action === GridItemActionCode.MarkerClear) {
          cell.marked = false;
        }
      }
      break;
    }
    case StageOpCode.GridCollision:
      state.lastCollision = {
        targetX: cmd.targetX,
        targetY: cmd.targetY,
        reason: cmd.reason,
      };
      break;
    default:
      break;
  }
}

interface TimelineCheckpoint {
  readonly commandIndex: number;
  readonly seq: number;
  readonly state: StageRenderState;
}

/**
 * Checkpointed command timeline enabling `< 2 ms` O(1) scrubbing forward and backward
 * across thousands of Stage commands.
 */
export class TimelineHistory {
  readonly checkpointInterval: number;
  private commands: DecodedStageCommand[] = [];
  private checkpoints: TimelineCheckpoint[] = [];
  private latestState: StageRenderState = createInitialRenderState();

  constructor(checkpointInterval = 500) {
    this.checkpointInterval = Math.max(1, checkpointInterval);
  }

  get commandCount(): number {
    return this.commands.length;
  }

  get checkpointCount(): number {
    return this.checkpoints.length;
  }

  get maxSeq(): number {
    return this.commands.length > 0 ? this.commands[this.commands.length - 1]!.seq : 0;
  }

  get currentLatestState(): Readonly<StageRenderState> {
    return this.latestState;
  }

  appendBatch(packet: CommandBatchPacket): void {
    for (const cmd of decodeCommandBatch(packet)) {
      this.commands.push(cmd);
      applyCommandToRenderState(this.latestState, cmd);
      if (this.commands.length % this.checkpointInterval === 0) {
        this.checkpoints.push({
          commandIndex: this.commands.length - 1,
          seq: cmd.seq,
          state: cloneRenderState(this.latestState),
        });
      }
    }
  }

  /**
   * Reconstructs exact `StageRenderState` at `targetSeq` in O(checkpointInterval) time.
   */
  seekToSeq(targetSeq: number): StageRenderState {
    if (!Number.isFinite(targetSeq) || this.commands.length === 0 || targetSeq <= 0) {
      return createInitialRenderState();
    }
    if (targetSeq >= this.maxSeq) {
      return cloneRenderState(this.latestState);
    }

    // Binary search for the latest checkpoint with seq <= targetSeq
    let lo = 0;
    let hi = this.checkpoints.length - 1;
    let bestCpIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.checkpoints[mid]!.seq <= targetSeq) {
        bestCpIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    let state: StageRenderState;
    let startIdx: number;
    if (bestCpIdx >= 0) {
      const cp = this.checkpoints[bestCpIdx]!;
      state = cloneRenderState(cp.state);
      startIdx = cp.commandIndex + 1;
    } else {
      state = createInitialRenderState();
      startIdx = 0;
    }

    for (let i = startIdx; i < this.commands.length; i++) {
      const cmd = this.commands[i]!;
      if (cmd.seq > targetSeq) break;
      applyCommandToRenderState(state, cmd);
    }
    return state;
  }

  reset(): void {
    this.commands.length = 0;
    this.checkpoints.length = 0;
    this.latestState = createInitialRenderState();
  }
}

// --- Structural Canvas2D Interfaces (0 DOM lib required!) ---

export interface Canvas2DContextLike {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  globalAlpha: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  fill(): void;
  stroke(): void;
  fillText(text: string, x: number, y: number): void;
  setLineDash?(segments: number[]): void;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): Canvas2DContextLike | null;
}

export interface StageRendererOptions {
  readonly cssWidth?: number;
  readonly cssHeight?: number;
  readonly dpr?: number;
  readonly checkpointInterval?: number;
  readonly showGrid?: boolean;
  readonly showProtractor?: boolean;
  readonly showGhostPath?: boolean;
  readonly showTurtleAvatar?: boolean;
}

/**
 * Dependency-free HiDPI Canvas2D renderer implementing `StagePort`.
 * Supports Layer A (Turtle + coordinate grid + protractor + ghost path)
 * and Layer B (GridWorld tiles + heatmaps + labels + arrows + robot + sensor/collision cues),
 * plus O(1) timeline scrubbing and Reverse Source-Mapping `hitTest`.
 */
export class StageCanvas2DRenderer implements StagePort {
  private readonly canvas: CanvasLike;
  private readonly ctx: Canvas2DContextLike;
  readonly history: TimelineHistory;

  private cssWidth: number;
  private cssHeight: number;
  private dpr: number;
  private renderState: StageRenderState = createInitialRenderState();
  private viewport: LetterboxViewport;

  showGrid: boolean;
  showProtractor: boolean;
  showGhostPath: boolean;
  showTurtleAvatar: boolean;

  constructor(canvas: CanvasLike, options: StageRendererOptions = {}) {
    const ctx = canvas.getContext("2d");
    if (ctx === null) {
      throw new Error("Failed to acquire 2D rendering context from canvas.");
    }
    this.canvas = canvas;
    this.ctx = ctx;
    this.history = new TimelineHistory(options.checkpointInterval ?? 500);
    this.cssWidth = options.cssWidth ?? 800;
    this.cssHeight = options.cssHeight ?? 600;
    this.dpr = clampDpr(options.dpr ?? 1);
    this.showGrid = options.showGrid ?? false;
    this.showProtractor = options.showProtractor ?? false;
    this.showGhostPath = options.showGhostPath ?? false;
    this.showTurtleAvatar = options.showTurtleAvatar ?? true;

    this.viewport = computeLetterboxViewport(
      this.cssWidth,
      this.cssHeight,
      this.renderState.worldWidth,
      this.renderState.worldHeight,
      this.renderState.originKind,
    );
    this.syncBackingStore();
  }

  get currentViewport(): LetterboxViewport {
    return this.viewport;
  }

  get currentState(): Readonly<StageRenderState> {
    return this.renderState;
  }

  resize(cssWidth: number, cssHeight: number, dpr?: number): void {
    this.cssWidth = Math.max(1, cssWidth);
    this.cssHeight = Math.max(1, cssHeight);
    if (dpr !== undefined) {
      this.dpr = clampDpr(dpr);
    }
    this.syncBackingStore();
    this.render();
  }

  applyBatch(packet: CommandBatchPacket): void {
    this.history.appendBatch(packet);
    this.renderState = cloneRenderState(this.history.currentLatestState as StageRenderState);
    this.render();
  }

  seekToSeq(seq: number): void {
    this.renderState = this.history.seekToSeq(seq);
    this.render();
  }

  reset(): void {
    this.history.reset();
    this.renderState = createInitialRenderState();
    this.render();
  }

  /**
   * Reverse Source-Mapping click handler: maps CSS pixel coordinates `(screenX, screenY)`
   * to world space and returns the `SourceAnchor` of the clicked Turtle segment, if any.
   */
  hitTest(screenX: number, screenY: number, tolerancePx = 8): SourceAnchor | null {
    if (this.renderState.mode !== StageMode.Turtle) return null;
    const worldPt = screenToWorld(screenX, screenY, this.viewport);
    const worldTolerance = tolerancePx / Math.max(0.01, this.viewport.scale);
    return findSegmentAtPoint(this.renderState.segments, worldPt.x, worldPt.y, worldTolerance);
  }

  render(): void {
    this.viewport = computeLetterboxViewport(
      this.cssWidth,
      this.cssHeight,
      this.renderState.worldWidth,
      this.renderState.worldHeight,
      this.renderState.originKind,
    );

    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Letterbox backdrop
    ctx.fillStyle = "#0F172A";
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    // Stage background inside letterboxed area
    const stageW = this.viewport.worldWidth * this.viewport.scale;
    const stageH = this.viewport.worldHeight * this.viewport.scale;
    ctx.fillStyle = rgbaToCss(this.renderState.bgRgba);
    ctx.fillRect(this.viewport.offsetX, this.viewport.offsetY, stageW, stageH);

    if (this.renderState.mode === StageMode.GridWorld) {
      this.renderGridWorld(ctx);
    } else {
      this.renderTurtle(ctx);
    }

    ctx.restore();
  }

  private syncBackingStore(): void {
    this.canvas.width = Math.round(this.cssWidth * this.dpr);
    this.canvas.height = Math.round(this.cssHeight * this.dpr);
  }

  private renderTurtle(ctx: Canvas2DContextLike): void {
    const vp = this.viewport;

    if (this.showGrid) {
      this.renderCoordinateGrid(ctx, vp);
    }

    // Ghost path (full latest path drawn faintly when scrubbing backward)
    if (
      this.showGhostPath &&
      this.renderState.seq < this.history.maxSeq
    ) {
      const fullSegments = this.history.currentLatestState.segments;
      ctx.save();
      ctx.strokeStyle = "#94A3B8";
      ctx.globalAlpha = 0.25;
      ctx.lineWidth = 1.5;
      ctx.setLineDash?.([4, 4]);
      for (let i = 0; i < fullSegments.length; i++) {
        const s = fullSegments[i]!;
        const p1 = worldToScreen(s.x1, s.y1, vp);
        const p2 = worldToScreen(s.x2, s.y2, vp);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Filled polygons (rgbaToCss already carries rgba alpha; globalAlpha applies opacity once)
    for (const poly of this.renderState.polygons) {
      if (poly.vertices.length < 3) continue;
      ctx.save();
      ctx.fillStyle = rgbaToCss(poly.rgba);
      ctx.globalAlpha = clamp01(poly.opacity);
      ctx.beginPath();
      const first = worldToScreen(poly.vertices[0]!.x, poly.vertices[0]!.y, vp);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < poly.vertices.length; i++) {
        const pt = worldToScreen(poly.vertices[i]!.x, poly.vertices[i]!.y, vp);
        ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    // Segments
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 0; i < this.renderState.segments.length; i++) {
      const s = this.renderState.segments[i]!;
      const p1 = worldToScreen(s.x1, s.y1, vp);
      const p2 = worldToScreen(s.x2, s.y2, vp);
      ctx.save();
      ctx.strokeStyle = rgbaToCss(s.rgba);
      ctx.globalAlpha = clamp01(s.opacity);
      ctx.lineWidth = Math.max(0.5, s.width * vp.scale);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.restore();
    }

    // Dots
    for (const d of this.renderState.dots) {
      const p = worldToScreen(d.x, d.y, vp);
      ctx.save();
      ctx.fillStyle = rgbaToCss(d.rgba);
      ctx.globalAlpha = clamp01(d.opacity);
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1, d.radius * vp.scale), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Texts
    for (const t of this.renderState.texts) {
      const p = worldToScreen(t.x, t.y, vp);
      ctx.save();
      ctx.fillStyle = rgbaToCss(t.rgba);
      ctx.globalAlpha = clamp01(t.opacity);
      ctx.font = `${Math.max(8, t.fontSize * vp.scale)}px sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(t.text, p.x, p.y);
      ctx.restore();
    }

    // Turtle avatars & optional Geodreieck / protractor overlay
    for (const turtle of this.renderState.turtles.values()) {
      if (!turtle.visible) continue;
      const p = worldToScreen(turtle.x, turtle.y, vp);
      const mathRad =
        turtle.headingMode === TurtleHeadingModeCode.Compass
          ? ((90 - turtle.headingDeg) * Math.PI) / 180
          : (turtle.headingDeg * Math.PI) / 180;

      if (this.showProtractor) {
        this.renderProtractor(ctx, p.x, p.y, 44 * vp.scale);
      }

      if (this.showTurtleAvatar) {
        const size = Math.max(8, 12 * vp.scale);
        const dx = Math.cos(mathRad);
        const dy = -Math.sin(mathRad); // canvas +y is down
        const tipX = p.x + dx * size;
        const tipY = p.y + dy * size;
        const leftX = p.x - dx * size * 0.6 - dy * size * 0.55;
        const leftY = p.y - dy * size * 0.6 + dx * size * 0.55;
        const rightX = p.x - dx * size * 0.6 + dy * size * 0.55;
        const rightY = p.y - dy * size * 0.6 - dx * size * 0.55;

        ctx.save();
        ctx.fillStyle = OKABE_ITO_PALETTE.BLUISH_GREEN;
        ctx.strokeStyle = OKABE_ITO_PALETTE.MIDNIGHT;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(leftX, leftY);
        ctx.lineTo(rightX, rightY);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private renderCoordinateGrid(ctx: Canvas2DContextLike, vp: LetterboxViewport): void {
    const step = 50;
    const halfW = vp.worldWidth * 0.5;
    const halfH = vp.worldHeight * 0.5;

    ctx.save();
    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    for (let x = -Math.floor(halfW / step) * step; x <= halfW; x += step) {
      const p1 = worldToScreen(x, -halfH, vp);
      const p2 = worldToScreen(x, halfH, vp);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }
    for (let y = -Math.floor(halfH / step) * step; y <= halfH; y += step) {
      const p1 = worldToScreen(-halfW, y, vp);
      const p2 = worldToScreen(halfW, y, vp);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }

    // Axes
    ctx.strokeStyle = "#94A3B8";
    ctx.lineWidth = 1.5;
    const xAxisA = worldToScreen(-halfW, 0, vp);
    const xAxisB = worldToScreen(halfW, 0, vp);
    ctx.beginPath();
    ctx.moveTo(xAxisA.x, xAxisA.y);
    ctx.lineTo(xAxisB.x, xAxisB.y);
    ctx.stroke();

    const yAxisA = worldToScreen(0, -halfH, vp);
    const yAxisB = worldToScreen(0, halfH, vp);
    ctx.beginPath();
    ctx.moveTo(yAxisA.x, yAxisA.y);
    ctx.lineTo(yAxisB.x, yAxisB.y);
    ctx.stroke();
    ctx.restore();
  }

  private renderProtractor(ctx: Canvas2DContextLike, cx: number, cy: number, radius: number): void {
    ctx.save();
    ctx.strokeStyle = OKABE_ITO_PALETTE.SKY_BLUE;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    for (let deg = 0; deg < 360; deg += 30) {
      const rad = (deg * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * (radius - 5), cy - Math.sin(rad) * (radius - 5));
      ctx.lineTo(cx + Math.cos(rad) * radius, cy - Math.sin(rad) * radius);
      ctx.stroke();
    }
    ctx.restore();
  }

  private renderGridWorld(ctx: Canvas2DContextLike): void {
    const cols = this.renderState.gridCols;
    const rows = this.renderState.gridRows;
    if (cols <= 0 || rows <= 0) return;

    const vp = this.viewport;
    const cellW = (vp.worldWidth / cols) * vp.scale;
    const cellH = (vp.worldHeight / rows) * vp.scale;

    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const cell = this.renderState.gridCells[y * cols + x];
        if (cell === undefined) continue;
        const sx = vp.offsetX + x * cellW;
        const sy = vp.offsetY + y * cellH;

        ctx.fillStyle = tileColor(cell.tileKind);
        ctx.fillRect(sx, sy, cellW, cellH);

        // Heatmap overlay (Okabe-Ito orange/vermilion ramp)
        if (cell.heat !== null) {
          ctx.save();
          ctx.fillStyle = OKABE_ITO_PALETTE.ORANGE;
          ctx.globalAlpha = 0.15 + cell.heat * 0.65;
          ctx.fillRect(sx, sy, cellW, cellH);
          ctx.restore();
        }

        // Marker dot
        if (cell.marked) {
          ctx.save();
          ctx.fillStyle = OKABE_ITO_PALETTE.REDDISH_PURPLE;
          ctx.beginPath();
          ctx.arc(sx + cellW * 0.2, sy + cellH * 0.2, Math.max(2, cellW * 0.1), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }

        // Item badge
        if (cell.items > 0) {
          ctx.save();
          ctx.fillStyle = OKABE_ITO_PALETTE.YELLOW;
          ctx.strokeStyle = OKABE_ITO_PALETTE.MIDNIGHT;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(sx + cellW * 0.5, sy + cellH * 0.5, Math.max(3, cellW * 0.22), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }

        // Algorithm arrow
        if (cell.arrowDir !== null) {
          this.renderGridArrow(ctx, sx + cellW * 0.5, sy + cellH * 0.5, Math.min(cellW, cellH) * 0.28, cell.arrowDir);
        }

        // Algorithm label
        if (cell.label !== null && cell.label.length > 0) {
          ctx.save();
          ctx.fillStyle = OKABE_ITO_PALETTE.MIDNIGHT;
          ctx.font = `${Math.max(9, Math.round(cellH * 0.28))}px monospace`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(cell.label, sx + cellW * 0.5, sy + cellH * 0.5);
          ctx.restore();
        }

        // Grid line
        ctx.strokeStyle = "#CBD5E1";
        ctx.lineWidth = 1;
        ctx.strokeRect(sx, sy, cellW, cellH);
      }
    }

    // Sensor ping highlight
    if (this.renderState.lastPing !== null) {
      const p = this.renderState.lastPing;
      const sx = vp.offsetX + p.targetX * cellW;
      const sy = vp.offsetY + p.targetY * cellH;
      ctx.save();
      ctx.strokeStyle = p.result ? OKABE_ITO_PALETTE.BLUISH_GREEN : OKABE_ITO_PALETTE.VERMILION;
      ctx.lineWidth = 3;
      ctx.strokeRect(sx + 2, sy + 2, cellW - 4, cellH - 4);
      ctx.restore();
    }

    // Collision cue
    if (this.renderState.lastCollision !== null) {
      const c = this.renderState.lastCollision;
      const sx = vp.offsetX + c.targetX * cellW;
      const sy = vp.offsetY + c.targetY * cellH;
      ctx.save();
      ctx.fillStyle = OKABE_ITO_PALETTE.VERMILION;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(sx, sy, cellW, cellH);
      ctx.restore();
    }

    // Actors
    for (const actor of this.renderState.gridActors.values()) {
      const cx = vp.offsetX + (actor.x + 0.5) * cellW;
      const cy = vp.offsetY + (actor.y + 0.5) * cellH;
      const r = Math.min(cellW, cellH) * 0.34;
      ctx.save();
      ctx.fillStyle = OKABE_ITO_PALETTE.BLUE;
      ctx.strokeStyle = OKABE_ITO_PALETTE.WHITE;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Heading pointer
      const [dx, dy] = dirVector(actor.dir);
      ctx.fillStyle = OKABE_ITO_PALETTE.WHITE;
      ctx.beginPath();
      ctx.arc(cx + dx * r * 0.55, cy + dy * r * 0.55, Math.max(2, r * 0.22), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private renderGridArrow(
    ctx: Canvas2DContextLike,
    cx: number,
    cy: number,
    len: number,
    dir: GridDirectionValue,
  ): void {
    const [dx, dy] = dirVector(dir);
    ctx.save();
    ctx.strokeStyle = OKABE_ITO_PALETTE.BLUE;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - dx * len, cy - dy * len);
    ctx.lineTo(cx + dx * len, cy + dy * len);
    ctx.stroke();
    ctx.restore();
  }
}

function dirVector(dir: GridDirectionValue): readonly [number, number] {
  switch (dir) {
    case GridDirection.North:
      return [0, -1];
    case GridDirection.East:
      return [1, 0];
    case GridDirection.South:
      return [0, 1];
    case GridDirection.West:
      return [-1, 0];
  }
}

function tileColor(tile: GridTileCodeValue): string {
  switch (tile) {
    case GridTileCode.Wall:
      return OKABE_ITO_PALETTE.SLATE;
    case GridTileCode.Goal:
      return OKABE_ITO_PALETTE.BLUISH_GREEN;
    case GridTileCode.Water:
      return OKABE_ITO_PALETTE.SKY_BLUE;
    case GridTileCode.Start:
      return "#DBEAFE";
    case GridTileCode.Visited:
      return "#FEF3C7";
    case GridTileCode.Path:
      return "#D1FAE5";
    case GridTileCode.Floor:
    case GridTileCode.Item:
    default:
      return "#F8FAFC";
  }
}
