import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
  type SourceAnchor,
  type StageModeValue,
  type StagePort,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, OKABE_ITO_SERIES, parseColor, rgbaToCss } from "../core/color.js";
import {
  GridDirection,
  GridItemActionCode,
  GridTileCode,
  HudKindCode,
  MAX_PARTICLES_PER_BURST,
  SpriteHitboxShapeCode,
  StageOriginKind,
  TurtleHeadingModeCode,
  decodeCommandBatch,
  type DecodedStageCommand,
  type GridDirectionValue,
  type GridTileCodeValue,
  type HudKindCodeValue,
  type SpriteFrameRecord,
  type SpriteHitboxRecord,
  type StageOriginKindValue,
  type TurtleHeadingModeCodeValue,
} from "../core/command-encoder.js";
import type { GridWorldTheme } from "../core/grid-engine.js";
import { parsePlotSceneJson, type PlotScene } from "../core/plot-engine.js";
import { StagePrng } from "../core/prng.js";
import {
  findSegmentHitAtPoint,
  turtleItemsInDrawOrder,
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

export interface CameraRenderState {
  x: number;
  y: number;
  zoom: number;
  shakeAmp: number;
  shakeSec: number;
}

export interface SpriteSpeechVisual {
  readonly spriteId: number;
  readonly text: string;
  readonly ttlSec: number;
}

export interface ParticleBurstVisual {
  readonly x: number;
  readonly y: number;
  readonly presetId: number;
  readonly rgba: number;
  readonly count: number;
  readonly seed: number;
}

export interface HudRenderItem {
  readonly id: number;
  readonly kind: HudKindCodeValue;
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly max: number;
  readonly rgba: number;
  readonly text: string;
}

export interface GridCellAnchorHit {
  readonly anchor: SourceAnchor;
  readonly seq: number;
}

export interface StageHitTestResult {
  readonly anchor: SourceAnchor;
  readonly seq: number;
  readonly gridCell?: { readonly x: number; readonly y: number };
}

export interface StageRenderState {
  mode: StageModeValue;
  worldWidth: number;
  worldHeight: number;
  originKind: StageOriginKindValue;
  bgRgba: number;
  seq: number;

  // Camera
  camera: CameraRenderState;

  // Layer A: Turtle
  turtles: Map<number, TurtleAvatarState>;
  segments: TurtleSegment[];
  polygons: TurtlePolygon[];
  dots: TurtleDot[];
  texts: TurtleTextItem[];
  /** Number of applied commands, used as drawing order across several turtles. */
  drawOrder: number;
  /** Drawing order of the last begun fill per turtle. */
  fillBeginOrders: Map<number, number>;

  // Layer B: GridWorld
  gridCols: number;
  gridRows: number;
  gridTheme: string;
  gridCells: GridRenderCell[];
  gridActors: Map<number, GridRenderActor>;
  gridCellAnchors: Map<number, GridCellAnchorHit>;
  lastPing: GridPingVisual | null;
  lastCollision: GridCollisionVisual | null;

  // Layer C: SpriteStage
  sprites: SpriteFrameRecord[];
  hitboxes: SpriteHitboxRecord[];
  speeches: Map<number, SpriteSpeechVisual>;
  particleBursts: ParticleBurstVisual[];
  hudItems: Map<number, HudRenderItem>;

  // Layer D: PixelCanvas & Plot
  pixelWidth: number;
  pixelHeight: number;
  pixelRgba: Uint8ClampedArray | null;
  plotScene: PlotScene | null;
}

function createInitialRenderState(): StageRenderState {
  return {
    mode: StageMode.Turtle,
    worldWidth: 800,
    worldHeight: 600,
    originKind: StageOriginKind.CenterMath,
    bgRgba: parseColor(OKABE_ITO_PALETTE.WHITE),
    seq: 0,
    camera: { x: 0, y: 0, zoom: 1, shakeAmp: 0, shakeSec: 0 },
    turtles: new Map(),
    segments: [],
    polygons: [],
    dots: [],
    texts: [],
    drawOrder: 0,
    fillBeginOrders: new Map(),
    gridCols: 0,
    gridRows: 0,
    gridTheme: "clean",
    gridCells: [],
    gridActors: new Map(),
    gridCellAnchors: new Map(),
    lastPing: null,
    lastCollision: null,
    sprites: [],
    hitboxes: [],
    speeches: new Map(),
    particleBursts: [],
    hudItems: new Map(),
    pixelWidth: 0,
    pixelHeight: 0,
    pixelRgba: null,
    plotScene: null,
  };
}

/**
 * Clones everything except the turtle drawing, whose lists stay shared with `state`.
 */
function cloneWithSharedDrawing(state: StageRenderState): StageRenderState {
  const turtles = new Map<number, TurtleAvatarState>();
  for (const [id, t] of state.turtles) {
    turtles.set(id, { ...t });
  }
  const gridActors = new Map<number, GridRenderActor>();
  for (const [id, a] of state.gridActors) {
    gridActors.set(id, { ...a });
  }
  const gridCellAnchors = new Map<number, GridCellAnchorHit>();
  for (const [idx, hit] of state.gridCellAnchors) {
    gridCellAnchors.set(idx, hit);
  }
  const speeches = new Map<number, SpriteSpeechVisual>();
  for (const [id, sp] of state.speeches) {
    speeches.set(id, { ...sp });
  }
  const hudItems = new Map<number, HudRenderItem>();
  for (const [id, h] of state.hudItems) {
    hudItems.set(id, { ...h });
  }
  return {
    mode: state.mode,
    worldWidth: state.worldWidth,
    worldHeight: state.worldHeight,
    originKind: state.originKind,
    bgRgba: state.bgRgba,
    seq: state.seq,
    camera: { ...state.camera },
    turtles,
    segments: state.segments,
    polygons: state.polygons,
    dots: state.dots,
    texts: state.texts,
    drawOrder: state.drawOrder,
    fillBeginOrders: new Map(state.fillBeginOrders),
    gridCols: state.gridCols,
    gridRows: state.gridRows,
    gridTheme: state.gridTheme,
    gridCells: state.gridCells.map((c) => ({ ...c })),
    gridActors,
    gridCellAnchors,
    lastPing: state.lastPing !== null ? { ...state.lastPing } : null,
    lastCollision: state.lastCollision !== null ? { ...state.lastCollision } : null,
    sprites: state.sprites.slice(),
    hitboxes: state.hitboxes.slice(),
    speeches,
    particleBursts: state.particleBursts.slice(),
    hudItems,
    pixelWidth: state.pixelWidth,
    pixelHeight: state.pixelHeight,
    pixelRgba: state.pixelRgba !== null ? new Uint8ClampedArray(state.pixelRgba) : null,
    plotScene: state.plotScene,
  };
}

interface DrawingLengths {
  readonly segments: number;
  readonly polygons: number;
  readonly dots: number;
  readonly texts: number;
}

function drawingLengths(state: StageRenderState): DrawingLengths {
  return {
    segments: state.segments.length,
    polygons: state.polygons.length,
    dots: state.dots.length,
    texts: state.texts.length,
  };
}

function cloneRenderState(
  state: StageRenderState,
  lengths: DrawingLengths = drawingLengths(state),
): StageRenderState {
  return {
    ...cloneWithSharedDrawing(state),
    segments: state.segments.slice(0, lengths.segments),
    polygons: state.polygons.slice(0, lengths.polygons),
    dots: state.dots.slice(0, lengths.dots),
    texts: state.texts.slice(0, lengths.texts),
  };
}

function applyCommandToRenderState(state: StageRenderState, cmd: DecodedStageCommand): void {
  state.seq = cmd.seq;
  const order = ++state.drawOrder;
  switch (cmd.op) {
    case StageOpCode.InitStage:
      state.mode = cmd.mode;
      state.worldWidth = cmd.width;
      state.worldHeight = cmd.height;
      state.originKind = cmd.originKind;
      state.bgRgba = cmd.bgRgba;
      state.camera = { x: 0, y: 0, zoom: 1, shakeAmp: 0, shakeSec: 0 };
      state.sprites = [];
      state.hitboxes = [];
      state.speeches.clear();
      state.particleBursts = [];
      state.hudItems.clear();
      state.plotScene = null;
      if (cmd.mode === StageMode.PixelCanvas) {
        const w = Math.max(1, Math.min(1024, Math.floor(cmd.width)));
        const h = Math.max(1, Math.min(1024, Math.floor(cmd.height)));
        state.pixelWidth = w;
        state.pixelHeight = h;
        state.pixelRgba = new Uint8ClampedArray(w * h * 4);
      } else {
        state.pixelWidth = 0;
        state.pixelHeight = 0;
        state.pixelRgba = null;
      }
      break;
    case StageOpCode.Clear:
      // New lists instead of emptied ones: earlier checkpoints still point to the old lists
      state.segments = [];
      state.polygons = [];
      state.dots = [];
      state.texts = [];
      state.particleBursts.length = 0;
      if (cmd.bgRgba !== 0) state.bgRgba = cmd.bgRgba;
      break;
    case StageOpCode.SetCamera:
      state.camera = {
        x: cmd.x,
        y: cmd.y,
        zoom: cmd.zoom > 0 ? cmd.zoom : 1,
        shakeAmp: cmd.shakeAmp,
        shakeSec: cmd.shakeSec,
      };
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
    }
    case StageOpCode.TurtleTurn: {
      const t = state.turtles.get(cmd.turtleId);
      if (t !== undefined) {
        t.headingDeg = cmd.toDeg;
      }
      break;
    }
    case StageOpCode.TurtleFillBegin:
      state.fillBeginOrders.set(cmd.turtleId, order);
      break;
    case StageOpCode.TurtleFillEnd:
      if (cmd.vertices.length >= 3) {
        state.polygons.push({
          seq: cmd.seq,
          order: state.fillBeginOrders.get(cmd.turtleId) ?? order,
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
      state.texts.push({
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
      state.gridCellAnchors.clear();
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
      if (cmd.anchor !== undefined) {
        state.gridCellAnchors.set(idx, { anchor: cmd.anchor, seq: cmd.seq });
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
      if (
        cmd.anchor !== undefined &&
        cmd.toX >= 0 &&
        cmd.toX < state.gridCols &&
        cmd.toY >= 0 &&
        cmd.toY < state.gridRows
      ) {
        state.gridCellAnchors.set(cmd.toY * state.gridCols + cmd.toX, {
          anchor: cmd.anchor,
          seq: cmd.seq,
        });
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
      if (cmd.anchor !== undefined) {
        state.gridCellAnchors.set(idx, { anchor: cmd.anchor, seq: cmd.seq });
      }
      break;
    }
    case StageOpCode.GridCollision:
      state.lastCollision = {
        targetX: cmd.targetX,
        targetY: cmd.targetY,
        reason: cmd.reason,
      };
      if (cmd.anchor !== undefined) {
        if (
          cmd.targetX >= 0 &&
          cmd.targetX < state.gridCols &&
          cmd.targetY >= 0 &&
          cmd.targetY < state.gridRows
        ) {
          state.gridCellAnchors.set(cmd.targetY * state.gridCols + cmd.targetX, {
            anchor: cmd.anchor,
            seq: cmd.seq,
          });
        } else {
          const actor = state.gridActors.get(cmd.actorId);
          if (
            actor !== undefined &&
            actor.x >= 0 &&
            actor.x < state.gridCols &&
            actor.y >= 0 &&
            actor.y < state.gridRows
          ) {
            state.gridCellAnchors.set(actor.y * state.gridCols + actor.x, {
              anchor: cmd.anchor,
              seq: cmd.seq,
            });
          }
        }
      }
      break;
    case StageOpCode.SpriteFrameBatch:
      state.sprites = cmd.sprites.slice();
      state.hitboxes = [];
      state.speeches.clear();
      state.particleBursts = [];
      break;
    case StageOpCode.SpriteHitboxDbg:
      state.hitboxes = cmd.hitboxes.slice();
      break;
    case StageOpCode.SpriteSpeech:
      if (cmd.text.length > 0 && cmd.ttlSec > 0) {
        state.speeches.set(cmd.spriteId, {
          spriteId: cmd.spriteId,
          text: cmd.text,
          ttlSec: cmd.ttlSec,
        });
      } else {
        state.speeches.delete(cmd.spriteId);
      }
      break;
    case StageOpCode.ParticleBurst:
      state.particleBursts.push({
        x: cmd.x,
        y: cmd.y,
        presetId: cmd.presetId,
        rgba: cmd.rgba,
        count: cmd.count,
        seed: cmd.seed,
      });
      break;
    case StageOpCode.HudUpdate:
      if (cmd.kind === HudKindCode.Remove) {
        state.hudItems.delete(cmd.hudId);
      } else {
        state.hudItems.set(cmd.hudId, {
          id: cmd.hudId,
          kind: cmd.kind,
          x: cmd.x,
          y: cmd.y,
          value: cmd.value,
          max: cmd.max,
          rgba: cmd.rgba,
          text: cmd.text,
        });
      }
      break;
    case StageOpCode.PixelBlitRect: {
      if (state.pixelRgba === null || state.pixelWidth <= 0 || state.pixelHeight <= 0) {
        break;
      }
      const dstW = state.pixelWidth;
      const dstH = state.pixelHeight;
      const dst = state.pixelRgba;
      const src = cmd.rgba;
      for (let row = 0; row < cmd.h; row++) {
        const dy = cmd.y + row;
        if (dy < 0 || dy >= dstH) continue;
        for (let col = 0; col < cmd.w; col++) {
          const dx = cmd.x + col;
          if (dx < 0 || dx >= dstW) continue;
          const srcOff = (row * cmd.w + col) * 4;
          const dstOff = (dy * dstW + dx) * 4;
          dst[dstOff] = src[srcOff]!;
          dst[dstOff + 1] = src[srcOff + 1]!;
          dst[dstOff + 2] = src[srcOff + 2]!;
          dst[dstOff + 3] = src[srcOff + 3]!;
        }
      }
      break;
    }
    case StageOpCode.PlotCommit:
      state.plotScene = parsePlotSceneJson(cmd.json);
      break;
    default:
      break;
  }
}

interface TimelineCheckpoint {
  readonly commandIndex: number;
  readonly seq: number;
  /**
   * Shares its drawing lists with later states, because copying them for every checkpoint would
   * need quadratic memory. Only the first `lengths` entries belong to this checkpoint.
   */
  readonly state: StageRenderState;
  readonly lengths: DrawingLengths;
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
          state: cloneWithSharedDrawing(this.latestState),
          lengths: drawingLengths(this.latestState),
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
      state = cloneRenderState(cp.state, cp.lengths);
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

export interface ImageDataLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface Canvas2DContextLike {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  globalAlpha: number;
  imageSmoothingEnabled?: boolean;
  font: string;
  textAlign: string;
  textBaseline: string;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate?(x: number, y: number): void;
  rotate?(angleRad: number): void;
  scale?(x: number, y: number): void;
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
  createImageData?(width: number, height: number): ImageDataLike;
  putImageData?(imageData: ImageDataLike, dx: number, dy: number): void;
  drawImage?(image: CanvasLike, dx: number, dy: number, dw: number, dh: number): void;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): Canvas2DContextLike | null;
}

export interface SpriteAssetVisual {
  readonly width?: number;
  readonly height?: number;
  readonly color?: string;
  readonly label?: string;
  readonly draw?: (ctx: Canvas2DContextLike, sprite: SpriteFrameRecord, vp: LetterboxViewport) => void;
}

export type SpriteAssetResolver = (
  assetIdx: number,
  frame: number,
) => SpriteAssetVisual | null;

export interface StageRendererOptions {
  readonly cssWidth?: number;
  readonly cssHeight?: number;
  readonly dpr?: number;
  readonly checkpointInterval?: number;
  readonly showGrid?: boolean;
  readonly showProtractor?: boolean;
  readonly showGhostPath?: boolean;
  readonly showTurtleAvatar?: boolean;
  readonly assetResolver?: SpriteAssetResolver;
  /** Creates a detached canvas, used to scale pixel images quickly. Without it pixels are painted one by one. */
  readonly createCanvas?: () => CanvasLike;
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
  assetResolver: SpriteAssetResolver | undefined;

  private readonly createCanvas: (() => CanvasLike) | undefined;
  private pixelImage: { readonly canvas: CanvasLike; readonly rgba: Uint8ClampedArray } | null = null;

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
    this.assetResolver = options.assetResolver;
    this.createCanvas = options.createCanvas;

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
    const nextWidth = Math.max(1, cssWidth);
    const nextHeight = Math.max(1, cssHeight);
    const nextDpr = dpr !== undefined ? clampDpr(dpr) : this.dpr;
    // ResizeObserver also reports the initial size; repainting a long drawing for it is wasted time
    if (
      nextWidth === this.cssWidth &&
      nextHeight === this.cssHeight &&
      nextDpr === this.dpr
    ) {
      return;
    }
    this.cssWidth = nextWidth;
    this.cssHeight = nextHeight;
    this.dpr = nextDpr;
    this.syncBackingStore();
    this.render();
  }

  applyBatch(packet: CommandBatchPacket): void {
    this.applyBatches([packet]);
  }

  /** Applies a whole run and paints once, optionally seeking straight to `initialSeq`. */
  applyBatches(packets: readonly CommandBatchPacket[], initialSeq?: number): void {
    for (const packet of packets) {
      this.history.appendBatch(packet);
    }
    this.renderState =
      initialSeq !== undefined
        ? this.history.seekToSeq(initialSeq)
        : cloneRenderState(this.history.currentLatestState as StageRenderState);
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
   * Reverse Source-Mapping click handler returning both `SourceAnchor` and exact command `seq`.
   * Supports both Turtle segments and visited/collided GridWorld cells.
   */
  hitTestDetail(screenX: number, screenY: number, tolerancePx = 8): StageHitTestResult | null {
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
      return null;
    }
    if (this.renderState.mode === StageMode.Turtle) {
      const worldPt = screenToWorld(screenX, screenY, this.viewport);
      const worldTolerance = tolerancePx / Math.max(0.01, this.viewport.scale);
      const direct = findSegmentHitAtPoint(
        this.renderState.segments,
        worldPt.x,
        worldPt.y,
        worldTolerance,
      );
      if (direct !== null) {
        return direct;
      }
      if (this.showGhostPath && this.renderState.seq < this.history.maxSeq) {
        return findSegmentHitAtPoint(
          this.history.currentLatestState.segments,
          worldPt.x,
          worldPt.y,
          worldTolerance,
        );
      }
      return null;
    }
    if (this.renderState.mode === StageMode.GridWorld) {
      const cols = this.renderState.gridCols;
      const rows = this.renderState.gridRows;
      if (cols <= 0 || rows <= 0) {
        return null;
      }
      const vp = this.viewport;
      const cellW = (vp.worldWidth / cols) * vp.scale;
      const cellH = (vp.worldHeight / rows) * vp.scale;
      if (cellW <= 0 || cellH <= 0) {
        return null;
      }
      const gx = Math.floor((screenX - vp.offsetX) / cellW);
      const gy = Math.floor((screenY - vp.offsetY) / cellH);
      if (gx < 0 || gx >= cols || gy < 0 || gy >= rows) {
        return null;
      }
      const hit = this.renderState.gridCellAnchors.get(gy * cols + gx);
      return hit !== undefined
        ? { anchor: hit.anchor, seq: hit.seq, gridCell: { x: gx, y: gy } }
        : null;
    }
    return null;
  }

  /**
   * Reverse Source-Mapping click handler: maps CSS pixel coordinates `(screenX, screenY)`
   * to world space and returns the `SourceAnchor` of the clicked Turtle segment or GridWorld cell.
   */
  hitTest(screenX: number, screenY: number, tolerancePx = 8): SourceAnchor | null {
    return this.hitTestDetail(screenX, screenY, tolerancePx)?.anchor ?? null;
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

    // The area around the stage stays transparent and shows the themed page background
    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);

    // Stage background inside letterboxed area
    const stageW = this.viewport.worldWidth * this.viewport.scale;
    const stageH = this.viewport.worldHeight * this.viewport.scale;
    ctx.fillStyle = rgbaToCss(this.renderState.bgRgba);
    ctx.fillRect(this.viewport.offsetX, this.viewport.offsetY, stageW, stageH);

    if (this.renderState.mode === StageMode.GridWorld) {
      this.renderGridWorld(ctx);
    } else if (this.renderState.mode === StageMode.SpriteStage) {
      this.renderSpriteStage(ctx);
    } else if (this.renderState.mode === StageMode.PixelCanvas) {
      this.renderPixelCanvas(ctx);
    } else if (this.renderState.mode === StageMode.Plot) {
      this.renderPlot(ctx);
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

    // Drawing in program order (rgbaToCss already carries rgba alpha; globalAlpha applies opacity once)
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const item of turtleItemsInDrawOrder(this.renderState)) {
      ctx.save();
      ctx.globalAlpha = clamp01(item.opacity);
      if ("x1" in item) {
        const p1 = worldToScreen(item.x1, item.y1, vp);
        const p2 = worldToScreen(item.x2, item.y2, vp);
        ctx.strokeStyle = rgbaToCss(item.rgba);
        ctx.lineWidth = Math.max(0.5, item.width * vp.scale);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      } else if ("vertices" in item) {
        ctx.fillStyle = rgbaToCss(item.rgba);
        ctx.beginPath();
        const first = worldToScreen(item.vertices[0]!.x, item.vertices[0]!.y, vp);
        ctx.moveTo(first.x, first.y);
        for (let i = 1; i < item.vertices.length; i++) {
          const pt = worldToScreen(item.vertices[i]!.x, item.vertices[i]!.y, vp);
          ctx.lineTo(pt.x, pt.y);
        }
        ctx.closePath();
        ctx.fill();
      } else if ("radius" in item) {
        const p = worldToScreen(item.x, item.y, vp);
        ctx.fillStyle = rgbaToCss(item.rgba);
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(1, item.radius * vp.scale), 0, Math.PI * 2);
        ctx.fill();
      } else {
        const p = worldToScreen(item.x, item.y, vp);
        ctx.fillStyle = rgbaToCss(item.rgba);
        ctx.font = `${Math.max(8, item.fontSize * vp.scale)}px sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(item.text, p.x, p.y);
      }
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

        ctx.fillStyle = gridTileColor(cell.tileKind, this.renderState.gridTheme);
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

  private worldToCameraScreen(wx: number, wy: number, vp: LetterboxViewport): ScreenPoint {
    const cam = this.renderState.camera;
    const zoom = cam.zoom > 0 ? cam.zoom : 1;
    const cx = vp.originKind === StageOriginKind.CenterMath ? 0 : vp.worldWidth * 0.5;
    const cy = vp.originKind === StageOriginKind.CenterMath ? 0 : vp.worldHeight * 0.5;
    const tx = (wx - cam.x - cx) * zoom + cx;
    const ty = (wy - cam.y - cy) * zoom + cy;
    return worldToScreen(tx, ty, vp);
  }

  private renderSpriteStage(ctx: Canvas2DContextLike): void {
    const vp = this.viewport;
    const zoom = this.renderState.camera.zoom > 0 ? this.renderState.camera.zoom : 1;
    const scale = vp.scale * zoom;

    // 1. Render sprites in z-order (already sorted by engine; keep stable order)
    const spritePosById = new Map<number, ScreenPoint>();
    for (let i = 0; i < this.renderState.sprites.length; i++) {
      const s = this.renderState.sprites[i]!;
      const p = this.worldToCameraScreen(s.x, s.y, vp);
      spritePosById.set(s.id, p);

      const resolved = this.assetResolver?.(Math.round(s.assetIdx), Math.round(s.frame)) ?? null;
      ctx.save();
      ctx.globalAlpha = clamp01(s.alpha);

      if (resolved?.draw !== undefined) {
        resolved.draw(ctx, s, vp);
      } else {
        const w = (resolved?.width ?? 32) * Math.abs(s.sx) * scale;
        const h = (resolved?.height ?? 32) * Math.abs(s.sy) * scale;
        const color =
          resolved?.color ??
          OKABE_ITO_SERIES[Math.abs(Math.round(s.assetIdx)) % OKABE_ITO_SERIES.length]!;

        if (ctx.translate !== undefined && ctx.rotate !== undefined) {
          ctx.translate(p.x, p.y);
          ctx.rotate((-s.rot * Math.PI) / 180);
          ctx.fillStyle = color;
          ctx.fillRect(-w * 0.5, -h * 0.5, w, h);
          ctx.strokeStyle = OKABE_ITO_PALETTE.WHITE;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(-w * 0.5, -h * 0.5, w, h);
          if (resolved?.label !== undefined) {
            ctx.fillStyle = OKABE_ITO_PALETTE.WHITE;
            ctx.font = `${Math.max(9, Math.round(11 * scale))}px sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(resolved.label, 0, 0);
          }
        } else {
          ctx.fillStyle = color;
          ctx.fillRect(p.x - w * 0.5, p.y - h * 0.5, w, h);
          ctx.strokeStyle = OKABE_ITO_PALETTE.WHITE;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(p.x - w * 0.5, p.y - h * 0.5, w, h);
        }
      }
      ctx.restore();
    }

    // 2. Deterministic ParticleBursts
    for (let i = 0; i < this.renderState.particleBursts.length; i++) {
      const burst = this.renderState.particleBursts[i]!;
      const safeCount = Math.min(MAX_PARTICLES_PER_BURST, Math.max(0, Math.floor(burst.count)));
      const prng = new StagePrng(burst.seed);
      const origin = this.worldToCameraScreen(burst.x, burst.y, vp);
      ctx.save();
      ctx.fillStyle = rgbaToCss(burst.rgba);
      for (let j = 0; j < safeCount; j++) {
        const angle = prng.nextFloat() * Math.PI * 2;
        const dist = prng.nextRange(4, 28) * scale;
        const rad = Math.max(1.5, prng.nextRange(1.5, 4) * scale);
        ctx.beginPath();
        ctx.arc(
          origin.x + Math.cos(angle) * dist,
          origin.y + Math.sin(angle) * dist,
          rad,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
      ctx.restore();
    }

    // 3. Optional high-contrast dashed Hitbox Debug Overlay
    if (this.renderState.hitboxes.length > 0) {
      ctx.save();
      ctx.strokeStyle = OKABE_ITO_PALETTE.SKY_BLUE;
      ctx.lineWidth = 1.5;
      ctx.setLineDash?.([4, 3]);
      for (let i = 0; i < this.renderState.hitboxes.length; i++) {
        const hb = this.renderState.hitboxes[i]!;
        const p = this.worldToCameraScreen(hb.x, hb.y, vp);
        const w = hb.w * scale;
        const h = hb.h * scale;
        if (hb.shapeKind === SpriteHitboxShapeCode.Circle) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, w * 0.5, 0, Math.PI * 2);
          ctx.stroke();
        } else if (hb.shapeKind === SpriteHitboxShapeCode.Obb && hb.rot !== 0) {
          const rad = (-hb.rot * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const hw = w * 0.5;
          const hh = h * 0.5;
          const corners: ReadonlyArray<readonly [number, number]> = [
            [-hw, -hh],
            [hw, -hh],
            [hw, hh],
            [-hw, hh],
          ];
          ctx.beginPath();
          for (let c = 0; c < corners.length; c++) {
            const [lx, ly] = corners[c]!;
            const rx = p.x + lx * cos - ly * sin;
            const ry = p.y + lx * sin + ly * cos;
            if (c === 0) ctx.moveTo(rx, ry);
            else ctx.lineTo(rx, ry);
          }
          ctx.closePath();
          ctx.stroke();
        } else {
          ctx.strokeRect(p.x - w * 0.5, p.y - h * 0.5, w, h);
        }
      }
      ctx.restore();
    }

    // 4. Sprite Speech Bubbles
    for (const sp of this.renderState.speeches.values()) {
      const pos = spritePosById.get(sp.spriteId);
      if (pos === undefined) continue;
      const bubbleW = Math.max(48, sp.text.length * 7 + 16);
      const bubbleH = 24;
      const bx = pos.x - bubbleW * 0.5;
      const by = pos.y - 42 * scale;
      ctx.save();
      ctx.fillStyle = OKABE_ITO_PALETTE.WHITE;
      ctx.strokeStyle = OKABE_ITO_PALETTE.MIDNIGHT;
      ctx.lineWidth = 1.5;
      ctx.fillRect(bx, by, bubbleW, bubbleH);
      ctx.strokeRect(bx, by, bubbleW, bubbleH);
      ctx.fillStyle = OKABE_ITO_PALETTE.MIDNIGHT;
      ctx.font = "12px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(sp.text, pos.x, by + bubbleH * 0.5);
      ctx.restore();
    }

    // 5. HUD items (screen/stage-anchored, unaffected by camera transform)
    for (const item of this.renderState.hudItems.values()) {
      const hx = vp.offsetX + item.x * vp.scale;
      const hy = vp.offsetY + item.y * vp.scale;
      ctx.save();
      if (item.kind === HudKindCode.Text) {
        ctx.fillStyle = rgbaToCss(item.rgba);
        ctx.font = `600 ${Math.max(11, Math.round(14 * vp.scale))}px sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(item.text, hx, hy);
      } else if (item.kind === HudKindCode.Bar) {
        const barW = 120 * vp.scale;
        const barH = 14 * vp.scale;
        const ratio = clamp01(item.max > 0 ? item.value / item.max : 0);
        ctx.fillStyle = "#1E293B";
        ctx.fillRect(hx, hy, barW, barH);
        ctx.fillStyle = rgbaToCss(item.rgba);
        ctx.fillRect(hx, hy, barW * ratio, barH);
        ctx.strokeStyle = OKABE_ITO_PALETTE.WHITE;
        ctx.lineWidth = 1;
        ctx.strokeRect(hx, hy, barW, barH);
      }
      ctx.restore();
    }
  }

  private renderPixelCanvas(ctx: Canvas2DContextLike): void {
    const rgba = this.renderState.pixelRgba;
    const pw = this.renderState.pixelWidth;
    const ph = this.renderState.pixelHeight;
    if (rgba === null || pw <= 0 || ph <= 0) return;

    const vp = this.viewport;
    const image = this.syncPixelImage(rgba, pw, ph);
    if (image !== null && ctx.drawImage !== undefined) {
      ctx.save();
      // Crisp squares when enlarged; when shrunk, smoothing keeps thin lines from vanishing
      ctx.imageSmoothingEnabled = vp.scale * this.dpr < 1;
      ctx.drawImage(image, vp.offsetX, vp.offsetY, pw * vp.scale, ph * vp.scale);
      ctx.restore();
      return;
    }

    // Nearest-neighbor pixel-grid fallback compatible with minimal Canvas2DContextLike
    const cellW = vp.scale;
    const cellH = vp.scale;
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const off = (y * pw + x) * 4;
        const a = rgba[off + 3]!;
        if (a === 0) continue;
        const r = rgba[off]!;
        const g = rgba[off + 1]!;
        const b = rgba[off + 2]!;
        ctx.fillStyle =
          a === 255
            ? `rgb(${r}, ${g}, ${b})`
            : `rgba(${r}, ${g}, ${b}, ${Math.round((a / 255) * 1000) / 1000})`;
        ctx.fillRect(
          vp.offsetX + x * cellW,
          vp.offsetY + y * cellH,
          Math.ceil(cellW),
          Math.ceil(cellH),
        );
      }
    }
  }

  /**
   * Returns a detached canvas holding the pixel image in its original size, or `null` without
   * canvas support. Every state change brings a new `rgba` buffer, so its identity shows whether
   * the image is still current.
   */
  private syncPixelImage(rgba: Uint8ClampedArray, width: number, height: number): CanvasLike | null {
    if (this.pixelImage?.rgba === rgba) return this.pixelImage.canvas;
    const canvas = this.pixelImage?.canvas ?? this.createCanvas?.();
    if (canvas === undefined) return null;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx?.createImageData === undefined || ctx.putImageData === undefined) return null;
    const imageData = ctx.createImageData(width, height);
    imageData.data.set(rgba);
    ctx.putImageData(imageData, 0, 0);
    this.pixelImage = { canvas, rgba };
    return canvas;
  }

  private renderPlot(ctx: Canvas2DContextLike): void {
    const scene = this.renderState.plotScene;
    if (scene === null) return;

    const vp = this.viewport;
    const stageW = vp.worldWidth * vp.scale;
    const stageH = vp.worldHeight * vp.scale;
    const marginLeft = 64 * vp.scale;
    const marginRight = 20 * vp.scale;
    const marginTop = (scene.title.length > 0 ? 40 : 20) * vp.scale;
    const marginBottom = 48 * vp.scale;
    const plotX = vp.offsetX + marginLeft;
    const plotY = vp.offsetY + marginTop;
    const plotW = Math.max(20, stageW - marginLeft - marginRight);
    const plotH = Math.max(20, stageH - marginTop - marginBottom);

    const xSpan = Math.max(1e-12, scene.xAxis.max - scene.xAxis.min);
    const ySpan = Math.max(1e-12, scene.yAxis.max - scene.yAxis.min);
    const mapX = (x: number): number => plotX + ((x - scene.xAxis.min) / xSpan) * plotW;
    const mapY = (y: number): number => plotY + plotH - ((y - scene.yAxis.min) / ySpan) * plotH;

    // Title
    if (scene.title.length > 0) {
      ctx.save();
      ctx.fillStyle = OKABE_ITO_PALETTE.MIDNIGHT;
      ctx.font = `600 ${Math.max(11, Math.round(15 * vp.scale))}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(scene.title, vp.offsetX + stageW * 0.5, vp.offsetY + 20 * vp.scale);
      ctx.restore();
    }

    // Gridlines & ticks
    ctx.save();
    ctx.font = `${Math.max(9, Math.round(11 * vp.scale))}px sans-serif`;
    for (const tx of scene.xAxis.ticks) {
      const sx = mapX(tx);
      if (scene.grid) {
        ctx.strokeStyle = "#E2E8F0";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(sx, plotY);
        ctx.lineTo(sx, plotY + plotH);
        ctx.stroke();
      }
      ctx.fillStyle = OKABE_ITO_PALETTE.SLATE;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(String(tx), sx, plotY + plotH + 6 * vp.scale);
    }

    for (const ty of scene.yAxis.ticks) {
      const sy = mapY(ty);
      if (scene.grid) {
        ctx.strokeStyle = "#E2E8F0";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(plotX, sy);
        ctx.lineTo(plotX + plotW, sy);
        ctx.stroke();
      }
      ctx.fillStyle = OKABE_ITO_PALETTE.SLATE;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(String(ty), plotX - 6 * vp.scale, sy);
    }

    // Frame border
    ctx.strokeStyle = OKABE_ITO_PALETTE.SLATE;
    ctx.lineWidth = 1.25;
    ctx.strokeRect(plotX, plotY, plotW, plotH);
    ctx.restore();

    // Series
    for (const s of scene.series) {
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      if (s.kind === "line" || s.kind === "function") {
        ctx.lineWidth = Math.max(1, s.lineWidth * vp.scale);
        ctx.beginPath();
        let inSeg = false;
        for (const p of s.points) {
          if (p.y === null || !Number.isFinite(p.y)) {
            inSeg = false;
            continue;
          }
          const sx = mapX(p.x);
          const sy = mapY(p.y);
          if (!inSeg) {
            ctx.moveTo(sx, sy);
            inSeg = true;
          } else {
            ctx.lineTo(sx, sy);
          }
        }
        ctx.stroke();
      } else if (s.kind === "scatter") {
        const r = Math.max(2, s.pointRadius * vp.scale);
        for (const p of s.points) {
          if (p.y === null || !Number.isFinite(p.y)) continue;
          ctx.beginPath();
          ctx.arc(mapX(p.x), mapY(p.y), r, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (s.kind === "bar") {
        const zeroY = mapY(Math.max(scene.yAxis.min, Math.min(scene.yAxis.max, 0)));
        const barW = Math.max(4, Math.min(32 * vp.scale, (plotW / Math.max(1, s.points.length)) * 0.65));
        for (const p of s.points) {
          if (p.y === null || !Number.isFinite(p.y)) continue;
          const cx = mapX(p.x);
          const py = mapY(p.y);
          const top = Math.min(zeroY, py);
          const h = Math.max(1, Math.abs(zeroY - py));
          ctx.fillRect(cx - barW * 0.5, top, barW, h);
        }
      }
      ctx.restore();
    }

    // Legend
    if (scene.legend && scene.series.length > 0) {
      const lx = plotX + 10 * vp.scale;
      const ly = plotY + 10 * vp.scale;
      const rowH = 16 * vp.scale;
      ctx.save();
      ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
      ctx.strokeStyle = "#CBD5E1";
      ctx.lineWidth = 1;
      ctx.fillRect(lx, ly, 130 * vp.scale, scene.series.length * rowH + 8 * vp.scale);
      ctx.strokeRect(lx, ly, 130 * vp.scale, scene.series.length * rowH + 8 * vp.scale);
      ctx.font = `${Math.max(9, Math.round(11 * vp.scale))}px sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (let i = 0; i < scene.series.length; i++) {
        const s = scene.series[i]!;
        const ry = ly + 10 * vp.scale + i * rowH;
        ctx.fillStyle = s.color;
        ctx.fillRect(lx + 6 * vp.scale, ry - 4 * vp.scale, 10 * vp.scale, 8 * vp.scale);
        ctx.fillStyle = OKABE_ITO_PALETTE.MIDNIGHT;
        ctx.fillText(s.label, lx + 22 * vp.scale, ry);
      }
      ctx.restore();
    }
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

interface GridThemeColors {
  readonly floor: string;
  readonly wall: string;
  readonly water: string;
}

/**
 * Colors per level theme. All floors are light, because labels, arrows and robots are drawn on
 * them. Floor, water and wall also differ in brightness, not only in hue.
 */
const GRID_THEME_COLORS: Readonly<Record<GridWorldTheme, GridThemeColors>> = {
  clean: { floor: "#F8FAFC", wall: OKABE_ITO_PALETTE.SLATE, water: OKABE_ITO_PALETTE.SKY_BLUE },
  meadow: { floor: "#DCEFC2", wall: "#4A3218", water: OKABE_ITO_PALETTE.SKY_BLUE },
  space: { floor: "#DCD6F7", wall: "#1B1642", water: "#9A9CF0" },
  dungeon: { floor: "#E8D9BF", wall: "#4B2E2A", water: "#7AA7D0" },
};

/** Tile color for a level theme; goal, start and trail keep their color in every theme. */
export function gridTileColor(tile: GridTileCodeValue, theme: string): string {
  const colors = Object.hasOwn(GRID_THEME_COLORS, theme)
    ? GRID_THEME_COLORS[theme as GridWorldTheme]
    : GRID_THEME_COLORS.clean;
  switch (tile) {
    case GridTileCode.Wall:
      return colors.wall;
    case GridTileCode.Goal:
      return OKABE_ITO_PALETTE.BLUISH_GREEN;
    case GridTileCode.Water:
      return colors.water;
    case GridTileCode.Start:
      return "#DBEAFE";
    case GridTileCode.Visited:
      return "#FEF3C7";
    case GridTileCode.Path:
      return "#D1FAE5";
    case GridTileCode.Floor:
    case GridTileCode.Item:
    default:
      return colors.floor;
  }
}
