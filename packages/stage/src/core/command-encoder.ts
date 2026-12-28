import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
  type SourceAnchor,
  type StageModeValue,
  type StageOpCodeValue,
} from "@oide/contracts/stage-protocol";

/**
 * Origin convention for stage coordinate systems.
 */
export const StageOriginKind = {
  CenterMath: 0,
  TopLeftMatrix: 1,
  BottomLeftStage: 2,
} as const;
export type StageOriginKindValue = (typeof StageOriginKind)[keyof typeof StageOriginKind];

/**
 * Turtle heading convention: Math (`0°` East, CCW) or Compass (`0°` North, CW).
 */
export const TurtleHeadingModeCode = {
  Math: 0,
  Compass: 1,
} as const;
export type TurtleHeadingModeCodeValue =
  (typeof TurtleHeadingModeCode)[keyof typeof TurtleHeadingModeCode];

/**
 * Cardinal direction codes for GridWorld actors and cell arrows.
 */
export const GridDirection = {
  North: 0,
  East: 1,
  South: 2,
  West: 3,
} as const;
export type GridDirectionValue = (typeof GridDirection)[keyof typeof GridDirection];

/**
 * Tile kind codes for compact binary encoding in GridWorld.
 */
export const GridTileCode = {
  Floor: 0,
  Wall: 1,
  Goal: 2,
  Water: 3,
  Item: 4,
  Start: 5,
  Visited: 6,
  Path: 7,
} as const;
export type GridTileCodeValue = (typeof GridTileCode)[keyof typeof GridTileCode];

/**
 * Item/marker mutation action codes for `StageOpCode.GridItemChange`.
 */
export const GridItemActionCode = {
  Pick: 0,
  Drop: 1,
  MarkerSet: 2,
  MarkerClear: 3,
} as const;
export type GridItemActionCodeValue =
  (typeof GridItemActionCode)[keyof typeof GridItemActionCode];

/**
 * Sensor ping kind codes for `StageOpCode.GridSensorPing`.
 */
export const GridSensorKindCode = {
  FrontClear: 0,
  LeftClear: 1,
  RightClear: 2,
  OnItem: 3,
  OnGoal: 4,
  Marked: 5,
} as const;
export type GridSensorKindCodeValue =
  (typeof GridSensorKindCode)[keyof typeof GridSensorKindCode];

/**
 * Packed float stride (11 floats = 44 bytes) per sprite in `StageOpCode.SpriteFrameBatch`.
 * Layout: `[id, assetIdx, frame, x, y, rot, sx, sy, alpha, z, flags]`.
 */
export const SPRITE_FRAME_STRIDE = 11;
export const SPRITE_FRAME_BYTES = SPRITE_FRAME_STRIDE * 4;

/** Hard DoS cap on particles per single `ParticleBurst` command. */
export const MAX_PARTICLES_PER_BURST = 512;

/** Hard DoS caps for `PlotCommit` scene validation. */
export const MAX_PLOT_SERIES = 64;
export const MAX_PLOT_POINTS_PER_SERIES = 16_384;
export const MAX_PLOT_TICKS = 256;

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_PLOT_KINDS = new Set(["line", "scatter", "bar", "function"]);

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function validatePlotAxisObject(axis: unknown, name: string): void {
  if (axis === null || typeof axis !== "object" || Array.isArray(axis)) {
    throw new Error(`Invalid PlotCommit: ${name} must be an object.`);
  }
  const a = axis as Record<string, unknown>;
  if (!isFiniteNumber(a["min"]) || !isFiniteNumber(a["max"]) || !isFiniteNumber(a["step"])) {
    throw new Error(`Invalid PlotCommit: ${name} bounds/step must be finite numbers.`);
  }
  const ticks = a["ticks"];
  if (!Array.isArray(ticks) || ticks.length > MAX_PLOT_TICKS) {
    throw new Error(`Invalid PlotCommit: ${name}.ticks must be an array of at most ${MAX_PLOT_TICKS} items.`);
  }
  for (let i = 0; i < ticks.length; i++) {
    if (!isFiniteNumber(ticks[i])) {
      throw new Error(`Invalid PlotCommit: ${name}.ticks[${i}] must be a finite number.`);
    }
  }
}

/**
 * Parses and deeply validates a `PlotCommit` JSON payload, rejecting prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`), malformed subfields, non-finite numbers, and DoS sizes.
 */
export function parseValidatedPlotSceneJson(json: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json, (key, value: unknown) => {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new Error(`Forbidden JSON key '${key}' in PlotCommit payload.`);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Forbidden JSON key")) {
      throw err;
    }
    throw new Error("Invalid JSON in PlotCommit payload.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid PlotCommit: payload must be a JSON object.");
  }

  const obj = parsed as Record<string, unknown>;
  if (obj["schema"] !== "oide.plot-scene.v1") {
    throw new Error("Invalid PlotCommit: schema must be 'oide.plot-scene.v1'.");
  }
  if (!isFiniteNumber(obj["width"]) || obj["width"] <= 0 || !isFiniteNumber(obj["height"]) || obj["height"] <= 0) {
    throw new Error("Invalid PlotCommit: width and height must be positive finite numbers.");
  }
  if (
    typeof obj["title"] !== "string" ||
    typeof obj["xLabel"] !== "string" ||
    typeof obj["yLabel"] !== "string"
  ) {
    throw new Error("Invalid PlotCommit: title, xLabel, and yLabel must be strings.");
  }
  if (typeof obj["grid"] !== "boolean" || typeof obj["legend"] !== "boolean") {
    throw new Error("Invalid PlotCommit: grid and legend must be booleans.");
  }

  validatePlotAxisObject(obj["xAxis"], "xAxis");
  validatePlotAxisObject(obj["yAxis"], "yAxis");

  const series = obj["series"];
  if (!Array.isArray(series) || series.length > MAX_PLOT_SERIES) {
    throw new Error(`Invalid PlotCommit: series must be an array of at most ${MAX_PLOT_SERIES} entries.`);
  }

  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    if (s === null || typeof s !== "object" || Array.isArray(s)) {
      throw new Error(`Invalid PlotCommit: series[${i}] must be an object.`);
    }
    const so = s as Record<string, unknown>;
    if (typeof so["kind"] !== "string" || !VALID_PLOT_KINDS.has(so["kind"])) {
      throw new Error(`Invalid PlotCommit: series[${i}].kind is invalid.`);
    }
    if (typeof so["label"] !== "string" || typeof so["color"] !== "string") {
      throw new Error(`Invalid PlotCommit: series[${i}].label and color must be strings.`);
    }
    if (!isFiniteNumber(so["lineWidth"]) || !isFiniteNumber(so["pointRadius"])) {
      throw new Error(`Invalid PlotCommit: series[${i}] lineWidth/pointRadius must be finite numbers.`);
    }
    const points = so["points"];
    if (!Array.isArray(points) || points.length > MAX_PLOT_POINTS_PER_SERIES) {
      throw new Error(
        `Invalid PlotCommit: series[${i}].points must be an array of at most ${MAX_PLOT_POINTS_PER_SERIES} items.`,
      );
    }
    for (let j = 0; j < points.length; j++) {
      const pt = points[j];
      if (pt === null || typeof pt !== "object" || Array.isArray(pt)) {
        throw new Error(`Invalid PlotCommit: series[${i}].points[${j}] must be an object.`);
      }
      const pto = pt as Record<string, unknown>;
      if (!isFiniteNumber(pto["x"])) {
        throw new Error(`Invalid PlotCommit: series[${i}].points[${j}].x must be a finite number.`);
      }
      const y = pto["y"];
      if (y !== null && !isFiniteNumber(y)) {
        throw new Error(`Invalid PlotCommit: series[${i}].points[${j}].y must be a finite number or null.`);
      }
    }
  }

  return obj;
}

/**
 * Packed float stride (7 floats = 28 bytes) per hitbox in `StageOpCode.SpriteHitboxDbg`.
 * Layout: `[id, shapeKind, x, y, w, h, rot]`.
 */
export const SPRITE_HITBOX_STRIDE = 7;

/**
 * Hitbox shape codes for `StageOpCode.SpriteHitboxDbg`.
 */
export const SpriteHitboxShapeCode = {
  Aabb: 0,
  Obb: 1,
  Circle: 2,
} as const;
export type SpriteHitboxShapeCodeValue =
  (typeof SpriteHitboxShapeCode)[keyof typeof SpriteHitboxShapeCode];

/**
 * HUD element kind codes for `StageOpCode.HudUpdate`.
 */
export const HudKindCode = {
  Text: 0,
  Bar: 1,
  Remove: 2,
} as const;
export type HudKindCodeValue = (typeof HudKindCode)[keyof typeof HudKindCode];

/**
 * Waveform kind codes for `StageOpCode.PlaySound`.
 */
export const SoundWaveKindCode = {
  Sine: 0,
  Square: 1,
  Triangle: 2,
  Sawtooth: 3,
  Noise: 4,
} as const;
export type SoundWaveKindCodeValue =
  (typeof SoundWaveKindCode)[keyof typeof SoundWaveKindCode];

export interface SpriteFrameRecord {
  readonly id: number;
  readonly assetIdx: number;
  readonly frame: number;
  readonly x: number;
  readonly y: number;
  readonly rot: number;
  readonly sx: number;
  readonly sy: number;
  readonly alpha: number;
  readonly z: number;
  readonly flags: number;
}

export interface SpriteHitboxRecord {
  readonly id: number;
  readonly shapeKind: SpriteHitboxShapeCodeValue;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly rot: number;
}

export interface CommandBatchEncoderOptions {
  readonly runId?: number;
  readonly mode: StageModeValue;
  /** Auto-flush threshold (default 2048 commands per batch). */
  readonly maxBatchCommands?: number;
  /** Hard safety limit on total encoded commands per run (default 250000). */
  readonly maxTotalCommands?: number;
  /** Optional callback invoked automatically when a batch hits `maxBatchCommands`. */
  readonly onFlush?: (packet: CommandBatchPacket) => void;
}

export interface DecodedCommandBase {
  readonly seq: number;
  readonly sourceId: number;
  readonly anchor?: SourceAnchor;
}

export type DecodedStageCommand =
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.InitStage;
      readonly mode: StageModeValue;
      readonly width: number;
      readonly height: number;
      readonly originKind: StageOriginKindValue;
      readonly bgRgba: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.Clear;
      readonly bgRgba: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.SetCamera;
      readonly x: number;
      readonly y: number;
      readonly zoom: number;
      readonly shakeAmp: number;
      readonly shakeSec: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.PlaySound;
      readonly presetId: number;
      readonly waveKind: number;
      readonly freqHz: number;
      readonly durationMs: number;
      readonly volume: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.StageWait;
      readonly durationMs: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleSpawn;
      readonly turtleId: number;
      readonly headingMode: TurtleHeadingModeCodeValue;
      readonly x: number;
      readonly y: number;
      readonly headingDeg: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleMove;
      readonly turtleId: number;
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly penDown: boolean;
      readonly rgba: number;
      readonly width: number;
      readonly opacity: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleTurn;
      readonly turtleId: number;
      readonly fromDeg: number;
      readonly toDeg: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleFillBegin;
      readonly turtleId: number;
      readonly rgba: number;
      readonly opacity: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleFillEnd;
      readonly turtleId: number;
      readonly rgba: number;
      readonly opacity: number;
      readonly vertices: readonly { readonly x: number; readonly y: number }[];
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleDot;
      readonly turtleId: number;
      readonly x: number;
      readonly y: number;
      readonly radius: number;
      readonly rgba: number;
      readonly opacity: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleText;
      readonly turtleId: number;
      readonly x: number;
      readonly y: number;
      readonly fontSize: number;
      readonly rgba: number;
      readonly opacity: number;
      readonly text: string;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.TurtleStyle;
      readonly turtleId: number;
      readonly avatar: string;
      readonly visible: boolean;
      readonly instant: boolean;
      readonly speedHint: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridInit;
      readonly cols: number;
      readonly rows: number;
      readonly theme: string;
      readonly cells: readonly GridTileCodeValue[];
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridSetCell;
      readonly x: number;
      readonly y: number;
      readonly tileKind: GridTileCodeValue;
      readonly heat: number | null;
      readonly label: string | null;
      readonly arrowDir: GridDirectionValue | null;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridActorSpawn;
      readonly actorId: number;
      readonly x: number;
      readonly y: number;
      readonly dir: GridDirectionValue;
      readonly skin: string;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridActorMove;
      readonly actorId: number;
      readonly fromX: number;
      readonly fromY: number;
      readonly toX: number;
      readonly toY: number;
      readonly dir: GridDirectionValue;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridSensorPing;
      readonly actorId: number;
      readonly targetX: number;
      readonly targetY: number;
      readonly result: boolean;
      readonly sensorKind: GridSensorKindCodeValue;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridItemChange;
      readonly x: number;
      readonly y: number;
      readonly itemKind: string;
      readonly action: GridItemActionCodeValue;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.GridCollision;
      readonly actorId: number;
      readonly targetX: number;
      readonly targetY: number;
      readonly reason: string;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.SpriteFrameBatch;
      readonly count: number;
      readonly sprites: readonly SpriteFrameRecord[];
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.SpriteHitboxDbg;
      readonly count: number;
      readonly hitboxes: readonly SpriteHitboxRecord[];
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.SpriteSpeech;
      readonly spriteId: number;
      readonly text: string;
      readonly ttlSec: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.ParticleBurst;
      readonly x: number;
      readonly y: number;
      readonly presetId: number;
      readonly rgba: number;
      readonly count: number;
      readonly seed: number;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.HudUpdate;
      readonly hudId: number;
      readonly kind: HudKindCodeValue;
      readonly x: number;
      readonly y: number;
      readonly value: number;
      readonly max: number;
      readonly rgba: number;
      readonly text: string;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.PixelBlitRect;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly rasterIndex: number;
      readonly rgba: Uint8ClampedArray;
    })
  | (DecodedCommandBase & {
      readonly op: typeof StageOpCode.PlotCommit;
      readonly json: string;
    });

const DEFAULT_MAX_BATCH_COMMANDS = 2048;
const DEFAULT_MAX_TOTAL_COMMANDS = 250_000;

/** The program sent more than `maxTotalCommands`; the message is meant for learners. */
export class StageCommandLimitError extends Error {
  override readonly name = "StageCommandLimitError";
}

/**
 * Encodes stage commands into compact, zero-copy transferable `CommandBatchPacket` buffers.
 * Pure TypeScript with zero DOM or Node dependencies.
 */
export class CommandBatchEncoder {
  readonly runId: number;
  readonly mode: StageModeValue;
  readonly maxBatchCommands: number;
  readonly maxTotalCommands: number;
  private readonly onFlush: ((packet: CommandBatchPacket) => void) | undefined;

  private opsBuf: number[] = [];
  private floatsBuf: number[] = [];
  private stringsPool: string[] = [];
  private stringIndexMap = new Map<string, number>();
  private anchorsPool: SourceAnchor[] = [];
  private anchorIndexMap = new Map<string, SourceAnchor>();
  private rastersPool: ArrayBuffer[] = [];

  private currentSourceId = -1;
  private nextSourceId = 1;
  private nextSeq = 1;
  private batchStartSeq = 1;
  private batchCommandCount = 0;
  private totalCommandCount = 0;
  private usedInputsMask = 0;

  constructor(options: CommandBatchEncoderOptions) {
    this.runId = options.runId ?? 1;
    this.mode = options.mode;
    this.maxBatchCommands = Math.max(1, options.maxBatchCommands ?? DEFAULT_MAX_BATCH_COMMANDS);
    this.maxTotalCommands = Math.max(1, options.maxTotalCommands ?? DEFAULT_MAX_TOTAL_COMMANDS);
    this.onFlush = options.onFlush;
  }

  get pendingCommands(): number {
    return this.batchCommandCount;
  }

  get totalCommands(): number {
    return this.totalCommandCount;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  setUsedInputsMask(mask: number): void {
    this.usedInputsMask = mask | 0;
  }

  addUsedInputsBits(bits: number): void {
    this.usedInputsMask = (this.usedInputsMask | bits) | 0;
  }

  /**
   * Sets the active source anchor attached to all subsequent commands until changed or cleared.
   * Returns it with the id under which it is registered.
   */
  setSourceAnchor(
    anchor: (Omit<SourceAnchor, "sourceId"> & { readonly sourceId?: number }) | null,
  ): SourceAnchor | null {
    if (anchor === null) {
      this.currentSourceId = -1;
      return null;
    }
    const key = `${anchor.file}|${anchor.line}|${anchor.col ?? ""}|${anchor.blockId ?? ""}`;
    const existing = this.anchorIndexMap.get(key);
    if (existing !== undefined) {
      this.currentSourceId = existing.sourceId;
      return existing;
    }
    const assignedId = anchor.sourceId ?? this.nextSourceId;
    this.nextSourceId = Math.max(this.nextSourceId, assignedId + 1);
    const normalized: SourceAnchor = {
      sourceId: assignedId,
      file: anchor.file,
      line: anchor.line,
      ...(anchor.col !== undefined ? { col: anchor.col } : {}),
      ...(anchor.blockId !== undefined ? { blockId: anchor.blockId } : {}),
    };
    this.anchorsPool.push(normalized);
    this.anchorIndexMap.set(key, normalized);
    this.currentSourceId = assignedId;
    return normalized;
  }

  /**
   * Interns a string into the per-batch deduplicated string pool and returns its index.
   */
  internString(value: string): number {
    const existing = this.stringIndexMap.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const idx = this.stringsPool.length;
    this.stringsPool.push(value);
    this.stringIndexMap.set(value, idx);
    return idx;
  }

  private pushOp(
    opCode: StageOpCodeValue,
    intArgs: readonly number[],
    floatArgs: readonly number[],
  ): number {
    if (this.totalCommandCount >= this.maxTotalCommands) {
      throw new StageCommandLimitError(
        `Das Programm hat mehr als ${this.maxTotalCommands.toLocaleString("de-DE")} Befehle für die Bühne ausgeführt. Vielleicht enthält es eine Endlosschleife.`,
      );
    }
    const seq = this.nextSeq++;
    if (this.batchCommandCount === 0) {
      this.batchStartSeq = seq;
    }
    this.opsBuf.push(opCode, seq, this.currentSourceId, intArgs.length);
    for (let i = 0; i < intArgs.length; i++) {
      this.opsBuf.push(intArgs[i]! | 0);
    }
    for (let i = 0; i < floatArgs.length; i++) {
      this.floatsBuf.push(floatArgs[i]!);
    }
    this.batchCommandCount++;
    this.totalCommandCount++;

    if (this.batchCommandCount >= this.maxBatchCommands && this.onFlush !== undefined) {
      const packet = this.flush();
      if (packet !== null) {
        this.onFlush(packet);
      }
    }
    return seq;
  }

  // --- Lifecycle & Timing ---

  emitInitStage(
    mode: StageModeValue,
    width: number,
    height: number,
    originKind: StageOriginKindValue,
    bgRgba: number,
  ): number {
    return this.pushOp(StageOpCode.InitStage, [mode, originKind, bgRgba | 0], [width, height]);
  }

  emitClear(bgRgba = 0): number {
    return this.pushOp(StageOpCode.Clear, [bgRgba | 0], []);
  }

  emitSetCamera(x: number, y: number, zoom: number, shakeAmp = 0, shakeSec = 0): number {
    return this.pushOp(StageOpCode.SetCamera, [], [x, y, zoom, shakeAmp, shakeSec]);
  }

  emitPlaySound(
    presetId: number,
    freqHz: number,
    durationMs: number,
    volume: number,
    waveKind = 0,
  ): number {
    return this.pushOp(
      StageOpCode.PlaySound,
      [presetId, waveKind],
      [freqHz, durationMs, volume],
    );
  }

  emitStageWait(durationMs: number): number {
    return this.pushOp(StageOpCode.StageWait, [], [durationMs]);
  }

  // --- Layer A: Turtle ---

  emitTurtleSpawn(
    turtleId: number,
    x: number,
    y: number,
    headingDeg: number,
    headingMode: TurtleHeadingModeCodeValue = TurtleHeadingModeCode.Math,
  ): number {
    return this.pushOp(
      StageOpCode.TurtleSpawn,
      [turtleId, headingMode],
      [x, y, headingDeg],
    );
  }

  emitTurtleMove(
    turtleId: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    penDown: boolean,
    rgba: number,
    width: number,
    opacity: number,
  ): number {
    return this.pushOp(
      StageOpCode.TurtleMove,
      [turtleId, penDown ? 1 : 0, rgba | 0],
      [x1, y1, x2, y2, width, opacity],
    );
  }

  emitTurtleTurn(turtleId: number, fromDeg: number, toDeg: number): number {
    return this.pushOp(StageOpCode.TurtleTurn, [turtleId], [fromDeg, toDeg]);
  }

  emitTurtleFillBegin(turtleId: number, rgba: number, opacity: number): number {
    return this.pushOp(StageOpCode.TurtleFillBegin, [turtleId, rgba | 0], [opacity]);
  }

  emitTurtleFillEnd(
    turtleId: number,
    rgba: number,
    opacity: number,
    vertices: readonly { readonly x: number; readonly y: number }[],
  ): number {
    const floatArgs: number[] = [opacity];
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]!;
      floatArgs.push(v.x, v.y);
    }
    return this.pushOp(
      StageOpCode.TurtleFillEnd,
      [turtleId, rgba | 0, vertices.length],
      floatArgs,
    );
  }

  emitTurtleDot(
    turtleId: number,
    x: number,
    y: number,
    radius: number,
    rgba: number,
    opacity: number,
  ): number {
    return this.pushOp(
      StageOpCode.TurtleDot,
      [turtleId, rgba | 0],
      [x, y, radius, opacity],
    );
  }

  emitTurtleText(
    turtleId: number,
    x: number,
    y: number,
    fontSize: number,
    rgba: number,
    opacity: number,
    text: string,
  ): number {
    const textStrIdx = this.internString(text);
    return this.pushOp(
      StageOpCode.TurtleText,
      [turtleId, rgba | 0, textStrIdx],
      [x, y, fontSize, opacity],
    );
  }

  emitTurtleStyle(
    turtleId: number,
    avatar: string,
    visible: boolean,
    speedHint: number,
    instant: boolean,
  ): number {
    const avatarStrIdx = this.internString(avatar);
    return this.pushOp(
      StageOpCode.TurtleStyle,
      [turtleId, avatarStrIdx, visible ? 1 : 0, instant ? 1 : 0],
      [speedHint],
    );
  }

  // --- Layer B: GridWorld ---

  emitGridInit(
    cols: number,
    rows: number,
    theme: string,
    cells: readonly GridTileCodeValue[],
  ): number {
    const themeStrIdx = this.internString(theme);
    const intArgs: number[] = [cols, rows, themeStrIdx, cells.length];
    for (let i = 0; i < cells.length; i++) {
      intArgs.push(cells[i]!);
    }
    return this.pushOp(StageOpCode.GridInit, intArgs, []);
  }

  emitGridSetCell(
    x: number,
    y: number,
    tileKind: GridTileCodeValue,
    heat: number | null,
    label: string | null,
    arrowDir: GridDirectionValue | null,
  ): number {
    const labelStrIdx = label !== null ? this.internString(label) : -1;
    return this.pushOp(
      StageOpCode.GridSetCell,
      [x, y, tileKind, labelStrIdx, arrowDir ?? -1],
      [heat ?? -1],
    );
  }

  emitGridActorSpawn(
    actorId: number,
    x: number,
    y: number,
    dir: GridDirectionValue,
    skin: string,
  ): number {
    const skinStrIdx = this.internString(skin);
    return this.pushOp(
      StageOpCode.GridActorSpawn,
      [actorId, x, y, dir, skinStrIdx],
      [],
    );
  }

  emitGridActorMove(
    actorId: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    dir: GridDirectionValue,
  ): number {
    return this.pushOp(
      StageOpCode.GridActorMove,
      [actorId, fromX, fromY, toX, toY, dir],
      [],
    );
  }

  emitGridSensorPing(
    actorId: number,
    targetX: number,
    targetY: number,
    result: boolean,
    sensorKind: GridSensorKindCodeValue,
  ): number {
    return this.pushOp(
      StageOpCode.GridSensorPing,
      [actorId, targetX, targetY, result ? 1 : 0, sensorKind],
      [],
    );
  }

  emitGridItemChange(
    x: number,
    y: number,
    itemKind: string,
    action: GridItemActionCodeValue,
  ): number {
    const itemKindStrIdx = this.internString(itemKind);
    return this.pushOp(
      StageOpCode.GridItemChange,
      [x, y, itemKindStrIdx, action],
      [],
    );
  }

  emitGridCollision(
    actorId: number,
    targetX: number,
    targetY: number,
    reason: string,
  ): number {
    const reasonStrIdx = this.internString(reason);
    return this.pushOp(
      StageOpCode.GridCollision,
      [actorId, targetX, targetY, reasonStrIdx],
      [],
    );
  }

  // --- Layer C: SpriteStage ---

  emitSpriteFrameBatch(sprites: readonly SpriteFrameRecord[]): number {
    const floatArgs = new Array<number>(sprites.length * SPRITE_FRAME_STRIDE);
    let offset = 0;
    for (let i = 0; i < sprites.length; i++) {
      const s = sprites[i]!;
      floatArgs[offset++] = s.id;
      floatArgs[offset++] = s.assetIdx;
      floatArgs[offset++] = s.frame;
      floatArgs[offset++] = s.x;
      floatArgs[offset++] = s.y;
      floatArgs[offset++] = s.rot;
      floatArgs[offset++] = s.sx;
      floatArgs[offset++] = s.sy;
      floatArgs[offset++] = s.alpha;
      floatArgs[offset++] = s.z;
      floatArgs[offset++] = s.flags;
    }
    return this.pushOp(StageOpCode.SpriteFrameBatch, [sprites.length], floatArgs);
  }

  emitSpriteHitboxDbg(hitboxes: readonly SpriteHitboxRecord[]): number {
    const floatArgs = new Array<number>(hitboxes.length * SPRITE_HITBOX_STRIDE);
    let offset = 0;
    for (let i = 0; i < hitboxes.length; i++) {
      const h = hitboxes[i]!;
      floatArgs[offset++] = h.id;
      floatArgs[offset++] = h.shapeKind;
      floatArgs[offset++] = h.x;
      floatArgs[offset++] = h.y;
      floatArgs[offset++] = h.w;
      floatArgs[offset++] = h.h;
      floatArgs[offset++] = h.rot;
    }
    return this.pushOp(StageOpCode.SpriteHitboxDbg, [hitboxes.length], floatArgs);
  }

  emitSpriteSpeech(spriteId: number, text: string, ttlSec: number): number {
    const textStrIdx = this.internString(text);
    return this.pushOp(StageOpCode.SpriteSpeech, [spriteId, textStrIdx], [ttlSec]);
  }

  emitParticleBurst(
    x: number,
    y: number,
    presetId: number,
    rgba: number,
    count: number,
    seed: number,
  ): number {
    const safeCount = Math.max(0, Math.floor(count));
    return this.pushOp(
      StageOpCode.ParticleBurst,
      [presetId, rgba | 0, safeCount, seed | 0],
      [x, y],
    );
  }

  emitHudUpdate(
    hudId: number,
    kind: HudKindCodeValue,
    x: number,
    y: number,
    value: number,
    max: number,
    rgba: number,
    text = "",
  ): number {
    const textStrIdx = text.length > 0 ? this.internString(text) : -1;
    return this.pushOp(
      StageOpCode.HudUpdate,
      [hudId, kind, rgba | 0, textStrIdx],
      [x, y, value, max],
    );
  }

  // --- Layer D: PixelCanvas & Plot ---

  emitPixelBlitRect(
    x: number,
    y: number,
    w: number,
    h: number,
    rgbaBuffer: ArrayBuffer,
  ): number {
    const rasterIndex = this.rastersPool.length;
    this.rastersPool.push(rgbaBuffer);
    return this.pushOp(StageOpCode.PixelBlitRect, [x, y, w, h, rasterIndex], []);
  }

  emitPlotCommit(sceneJson: string): number {
    const jsonStrIdx = this.internString(sceneJson);
    return this.pushOp(StageOpCode.PlotCommit, [jsonStrIdx], []);
  }

  /**
   * Flushes all buffered commands into an immutable `CommandBatchPacket` and resets batch buffers.
   * Returns `null` if no commands are buffered.
   */
  flush(): CommandBatchPacket | null {
    if (this.batchCommandCount === 0) {
      return null;
    }

    const packet: CommandBatchPacket = {
      kind: "stage:batch",
      runId: this.runId,
      mode: this.mode,
      startSeq: this.batchStartSeq,
      endSeq: this.nextSeq - 1,
      ops: Int32Array.from(this.opsBuf),
      floats: Float32Array.from(this.floatsBuf),
      strings: this.stringsPool.slice(),
      anchors: this.anchorsPool.slice(),
      ...(this.rastersPool.length > 0 ? { rasters: this.rastersPool.slice() } : {}),
      usedInputsMask: this.usedInputsMask,
    };

    this.opsBuf.length = 0;
    this.floatsBuf.length = 0;
    this.stringsPool.length = 0;
    this.stringIndexMap.clear();
    this.rastersPool.length = 0;
    // Keep anchor lookup reset per batch so every flushed packet is self-contained.
    // Re-register active anchor on next command if needed.
    const activeAnchor =
      this.currentSourceId >= 0
        ? this.anchorsPool.find((a) => a.sourceId === this.currentSourceId)
        : undefined;
    this.anchorsPool.length = 0;
    this.anchorIndexMap.clear();
    this.rastersPool.length = 0;
    if (activeAnchor !== undefined) {
      const key = `${activeAnchor.file}|${activeAnchor.line}|${activeAnchor.col ?? ""}|${activeAnchor.blockId ?? ""}`;
      this.anchorsPool.push(activeAnchor);
      this.anchorIndexMap.set(key, activeAnchor);
    }

    this.batchCommandCount = 0;
    this.batchStartSeq = this.nextSeq;
    return packet;
  }

  /**
   * Resets all sequence numbers and buffers for a fresh run.
   */
  reset(): void {
    this.opsBuf.length = 0;
    this.floatsBuf.length = 0;
    this.stringsPool.length = 0;
    this.stringIndexMap.clear();
    this.anchorsPool.length = 0;
    this.anchorIndexMap.clear();
    this.rastersPool.length = 0;
    this.currentSourceId = -1;
    this.nextSourceId = 1;
    this.nextSeq = 1;
    this.batchStartSeq = 1;
    this.batchCommandCount = 0;
    this.totalCommandCount = 0;
    this.usedInputsMask = 0;
  }
}

/**
 * Extracts zero-copy Transferable `ArrayBuffer`s from a `CommandBatchPacket`
 * for `Worker.postMessage(packet, getTransferables(packet))`.
 */
export function getTransferables(packet: CommandBatchPacket): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  if (packet.ops.buffer instanceof ArrayBuffer) {
    buffers.add(packet.ops.buffer);
  }
  if (packet.floats.buffer instanceof ArrayBuffer) {
    buffers.add(packet.floats.buffer);
  }
  if (packet.rasters !== undefined) {
    for (const raster of packet.rasters) {
      buffers.add(raster);
    }
  }
  return Array.from(buffers);
}

/**
 * Decodes a binary `CommandBatchPacket` into a stream of typed `DecodedStageCommand` objects.
 * Used identically by the Canvas2D renderer, SVG exporter, and `HeadlessStage`.
 */
export function* decodeCommandBatch(
  packet: CommandBatchPacket,
): IterableIterator<DecodedStageCommand> {
  const { ops, floats, strings, anchors } = packet;
  const anchorById = new Map<number, SourceAnchor>();
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i]!;
    anchorById.set(a.sourceId, a);
  }

  let opIdx = 0;
  let floatIdx = 0;

  const requireIntArgs = (argLen: number, minArgs: number, opCode: number, seq: number): void => {
    if (argLen < minArgs) {
      throw new Error(
        `Malformed CommandBatchPacket: op 0x${opCode.toString(16)} (seq=${seq}) requires at least ${minArgs} int args, got ${argLen}.`,
      );
    }
  };

  const requireFloats = (needed: number, opCode: number, seq: number): void => {
    if (needed < 0 || needed > floats.length - floatIdx) {
      throw new Error(
        `Malformed CommandBatchPacket: op 0x${opCode.toString(16)} (seq=${seq}) requires ${needed} floats, only ${floats.length - floatIdx} remaining.`,
      );
    }
  };

  const readFiniteFloat = (opCode: number, seq: number): number => {
    const v = floats[floatIdx++]!;
    if (!Number.isFinite(v)) {
      throw new Error(
        `Malformed CommandBatchPacket: op 0x${opCode.toString(16)} (seq=${seq}) contains non-finite float (${v}).`,
      );
    }
    return v;
  };

  while (opIdx + 4 <= ops.length) {
    const opCode = ops[opIdx++]! as StageOpCodeValue;
    const seq = ops[opIdx++]!;
    const sourceId = ops[opIdx++]!;
    const argLen = ops[opIdx++]!;
    if (argLen < 0 || argLen > ops.length - opIdx) {
      throw new Error(
        `Malformed CommandBatchPacket at opIdx=${opIdx - 4}: argLen=${argLen} exceeds remaining ops length ${ops.length - opIdx}`,
      );
    }
    const argStart = opIdx;
    opIdx += argLen;

    const anchor = sourceId >= 0 ? anchorById.get(sourceId) : undefined;
    const base: DecodedCommandBase =
      anchor !== undefined ? { seq, sourceId, anchor } : { seq, sourceId };

    switch (opCode) {
      case StageOpCode.InitStage: {
        requireIntArgs(argLen, 3, opCode, seq);
        requireFloats(2, opCode, seq);
        const mode = ops[argStart]! as StageModeValue;
        const originKind = ops[argStart + 1]! as StageOriginKindValue;
        const bgRgba = ops[argStart + 2]! >>> 0;
        const width = readFiniteFloat(opCode, seq);
        const height = readFiniteFloat(opCode, seq);
        yield { ...base, op: StageOpCode.InitStage, mode, width, height, originKind, bgRgba };
        break;
      }
      case StageOpCode.Clear: {
        requireIntArgs(argLen, 1, opCode, seq);
        const bgRgba = ops[argStart]! >>> 0;
        yield { ...base, op: StageOpCode.Clear, bgRgba };
        break;
      }
      case StageOpCode.SetCamera: {
        requireFloats(5, opCode, seq);
        const x = readFiniteFloat(opCode, seq);
        const y = readFiniteFloat(opCode, seq);
        const zoom = readFiniteFloat(opCode, seq);
        const shakeAmp = readFiniteFloat(opCode, seq);
        const shakeSec = readFiniteFloat(opCode, seq);
        yield { ...base, op: StageOpCode.SetCamera, x, y, zoom, shakeAmp, shakeSec };
        break;
      }
      case StageOpCode.PlaySound: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(3, opCode, seq);
        const presetId = ops[argStart]!;
        const waveKind = ops[argStart + 1]!;
        const freqHz = readFiniteFloat(opCode, seq);
        const durationMs = readFiniteFloat(opCode, seq);
        const volume = readFiniteFloat(opCode, seq);
        yield { ...base, op: StageOpCode.PlaySound, presetId, waveKind, freqHz, durationMs, volume };
        break;
      }
      case StageOpCode.StageWait: {
        requireFloats(1, opCode, seq);
        const durationMs = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.StageWait, durationMs };
        break;
      }
      case StageOpCode.TurtleSpawn: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(3, opCode, seq);
        const turtleId = ops[argStart]!;
        const headingMode = ops[argStart + 1]! as TurtleHeadingModeCodeValue;
        const x = floats[floatIdx++]!;
        const y = floats[floatIdx++]!;
        const headingDeg = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.TurtleSpawn, turtleId, headingMode, x, y, headingDeg };
        break;
      }
      case StageOpCode.TurtleMove: {
        requireIntArgs(argLen, 3, opCode, seq);
        requireFloats(6, opCode, seq);
        const turtleId = ops[argStart]!;
        const penDown = ops[argStart + 1]! !== 0;
        const rgba = ops[argStart + 2]! >>> 0;
        const x1 = floats[floatIdx++]!;
        const y1 = floats[floatIdx++]!;
        const x2 = floats[floatIdx++]!;
        const y2 = floats[floatIdx++]!;
        const width = floats[floatIdx++]!;
        const opacity = floats[floatIdx++]!;
        yield {
          ...base,
          op: StageOpCode.TurtleMove,
          turtleId,
          x1,
          y1,
          x2,
          y2,
          penDown,
          rgba,
          width,
          opacity,
        };
        break;
      }
      case StageOpCode.TurtleTurn: {
        requireIntArgs(argLen, 1, opCode, seq);
        requireFloats(2, opCode, seq);
        const turtleId = ops[argStart]!;
        const fromDeg = floats[floatIdx++]!;
        const toDeg = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.TurtleTurn, turtleId, fromDeg, toDeg };
        break;
      }
      case StageOpCode.TurtleFillBegin: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(1, opCode, seq);
        const turtleId = ops[argStart]!;
        const rgba = ops[argStart + 1]! >>> 0;
        const opacity = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.TurtleFillBegin, turtleId, rgba, opacity };
        break;
      }
      case StageOpCode.TurtleFillEnd: {
        requireIntArgs(argLen, 3, opCode, seq);
        const turtleId = ops[argStart]!;
        const rgba = ops[argStart + 1]! >>> 0;
        const vertexCount = ops[argStart + 2]!;
        if (vertexCount < 0) {
          throw new Error(
            `Malformed CommandBatchPacket: TurtleFillEnd (seq=${seq}) has negative vertexCount=${vertexCount}.`,
          );
        }
        requireFloats(1, opCode, seq);
        const remainingForVerts = floats.length - (floatIdx + 1);
        if (vertexCount > Math.floor(remainingForVerts / 2)) {
          throw new Error(
            `Malformed CommandBatchPacket: TurtleFillEnd (seq=${seq}) vertexCount=${vertexCount} exceeds remaining floats (${remainingForVerts}).`,
          );
        }
        const opacity = floats[floatIdx++]!;
        const vertices: { readonly x: number; readonly y: number }[] = [];
        for (let i = 0; i < vertexCount; i++) {
          const x = floats[floatIdx++]!;
          const y = floats[floatIdx++]!;
          vertices.push({ x, y });
        }
        yield { ...base, op: StageOpCode.TurtleFillEnd, turtleId, rgba, opacity, vertices };
        break;
      }
      case StageOpCode.TurtleDot: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(4, opCode, seq);
        const turtleId = ops[argStart]!;
        const rgba = ops[argStart + 1]! >>> 0;
        const x = floats[floatIdx++]!;
        const y = floats[floatIdx++]!;
        const radius = floats[floatIdx++]!;
        const opacity = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.TurtleDot, turtleId, x, y, radius, rgba, opacity };
        break;
      }
      case StageOpCode.TurtleText: {
        requireIntArgs(argLen, 3, opCode, seq);
        requireFloats(4, opCode, seq);
        const turtleId = ops[argStart]!;
        const rgba = ops[argStart + 1]! >>> 0;
        const textStrIdx = ops[argStart + 2]!;
        const x = floats[floatIdx++]!;
        const y = floats[floatIdx++]!;
        const fontSize = floats[floatIdx++]!;
        const opacity = floats[floatIdx++]!;
        const text = textStrIdx >= 0 ? (strings[textStrIdx] ?? "") : "";
        yield { ...base, op: StageOpCode.TurtleText, turtleId, x, y, fontSize, rgba, opacity, text };
        break;
      }
      case StageOpCode.TurtleStyle: {
        requireIntArgs(argLen, 4, opCode, seq);
        requireFloats(1, opCode, seq);
        const turtleId = ops[argStart]!;
        const avatarStrIdx = ops[argStart + 1]!;
        const visible = ops[argStart + 2]! !== 0;
        const instant = ops[argStart + 3]! !== 0;
        const speedHint = floats[floatIdx++]!;
        const avatar = avatarStrIdx >= 0 ? (strings[avatarStrIdx] ?? "turtle") : "turtle";
        yield { ...base, op: StageOpCode.TurtleStyle, turtleId, avatar, visible, instant, speedHint };
        break;
      }
      case StageOpCode.GridInit: {
        requireIntArgs(argLen, 4, opCode, seq);
        const cols = ops[argStart]!;
        const rows = ops[argStart + 1]!;
        const themeStrIdx = ops[argStart + 2]!;
        const cellCount = ops[argStart + 3]!;
        if (cols < 0 || rows < 0 || cellCount < 0 || cellCount > argLen - 4) {
          throw new Error(
            `Malformed CommandBatchPacket: GridInit (seq=${seq}) invalid dims/cellCount (${cols}x${rows}, cellCount=${cellCount}, argLen=${argLen}).`,
          );
        }
        const cells: GridTileCodeValue[] = [];
        for (let i = 0; i < cellCount; i++) {
          cells.push(ops[argStart + 4 + i]! as GridTileCodeValue);
        }
        const theme = themeStrIdx >= 0 ? (strings[themeStrIdx] ?? "clean") : "clean";
        yield { ...base, op: StageOpCode.GridInit, cols, rows, theme, cells };
        break;
      }
      case StageOpCode.GridSetCell: {
        requireIntArgs(argLen, 5, opCode, seq);
        requireFloats(1, opCode, seq);
        const x = ops[argStart]!;
        const y = ops[argStart + 1]!;
        const tileKind = ops[argStart + 2]! as GridTileCodeValue;
        const labelStrIdx = ops[argStart + 3]!;
        const rawArrow = ops[argStart + 4]!;
        const rawHeat = floats[floatIdx++]!;
        yield {
          ...base,
          op: StageOpCode.GridSetCell,
          x,
          y,
          tileKind,
          heat: rawHeat >= 0 ? rawHeat : null,
          label: labelStrIdx >= 0 ? (strings[labelStrIdx] ?? "") : null,
          arrowDir: rawArrow >= 0 ? (rawArrow as GridDirectionValue) : null,
        };
        break;
      }
      case StageOpCode.GridActorSpawn: {
        requireIntArgs(argLen, 5, opCode, seq);
        const actorId = ops[argStart]!;
        const x = ops[argStart + 1]!;
        const y = ops[argStart + 2]!;
        const dir = ops[argStart + 3]! as GridDirectionValue;
        const skinStrIdx = ops[argStart + 4]!;
        const skin = skinStrIdx >= 0 ? (strings[skinStrIdx] ?? "robot") : "robot";
        yield { ...base, op: StageOpCode.GridActorSpawn, actorId, x, y, dir, skin };
        break;
      }
      case StageOpCode.GridActorMove: {
        requireIntArgs(argLen, 6, opCode, seq);
        const actorId = ops[argStart]!;
        const fromX = ops[argStart + 1]!;
        const fromY = ops[argStart + 2]!;
        const toX = ops[argStart + 3]!;
        const toY = ops[argStart + 4]!;
        const dir = ops[argStart + 5]! as GridDirectionValue;
        yield { ...base, op: StageOpCode.GridActorMove, actorId, fromX, fromY, toX, toY, dir };
        break;
      }
      case StageOpCode.GridSensorPing: {
        requireIntArgs(argLen, 5, opCode, seq);
        const actorId = ops[argStart]!;
        const targetX = ops[argStart + 1]!;
        const targetY = ops[argStart + 2]!;
        const result = ops[argStart + 3]! !== 0;
        const sensorKind = ops[argStart + 4]! as GridSensorKindCodeValue;
        yield {
          ...base,
          op: StageOpCode.GridSensorPing,
          actorId,
          targetX,
          targetY,
          result,
          sensorKind,
        };
        break;
      }
      case StageOpCode.GridItemChange: {
        requireIntArgs(argLen, 4, opCode, seq);
        const x = ops[argStart]!;
        const y = ops[argStart + 1]!;
        const itemKindStrIdx = ops[argStart + 2]!;
        const action = ops[argStart + 3]! as GridItemActionCodeValue;
        const itemKind = itemKindStrIdx >= 0 ? (strings[itemKindStrIdx] ?? "item") : "item";
        yield { ...base, op: StageOpCode.GridItemChange, x, y, itemKind, action };
        break;
      }
      case StageOpCode.GridCollision: {
        requireIntArgs(argLen, 4, opCode, seq);
        const actorId = ops[argStart]!;
        const targetX = ops[argStart + 1]!;
        const targetY = ops[argStart + 2]!;
        const reasonStrIdx = ops[argStart + 3]!;
        const reason = reasonStrIdx >= 0 ? (strings[reasonStrIdx] ?? "wall") : "wall";
        yield { ...base, op: StageOpCode.GridCollision, actorId, targetX, targetY, reason };
        break;
      }
      case StageOpCode.SpriteFrameBatch: {
        requireIntArgs(argLen, 1, opCode, seq);
        const count = ops[argStart]!;
        const remainingFloats = floats.length - floatIdx;
        if (count < 0 || count > Math.floor(remainingFloats / SPRITE_FRAME_STRIDE)) {
          throw new Error(
            `Malformed CommandBatchPacket: SpriteFrameBatch (seq=${seq}) count=${count} exceeds remaining floats (${remainingFloats}).`,
          );
        }
        const sprites: SpriteFrameRecord[] = new Array<SpriteFrameRecord>(count);
        for (let i = 0; i < count; i++) {
          sprites[i] = {
            id: readFiniteFloat(opCode, seq),
            assetIdx: readFiniteFloat(opCode, seq),
            frame: readFiniteFloat(opCode, seq),
            x: readFiniteFloat(opCode, seq),
            y: readFiniteFloat(opCode, seq),
            rot: readFiniteFloat(opCode, seq),
            sx: readFiniteFloat(opCode, seq),
            sy: readFiniteFloat(opCode, seq),
            alpha: readFiniteFloat(opCode, seq),
            z: readFiniteFloat(opCode, seq),
            flags: readFiniteFloat(opCode, seq),
          };
        }
        yield { ...base, op: StageOpCode.SpriteFrameBatch, count, sprites };
        break;
      }
      case StageOpCode.SpriteHitboxDbg: {
        requireIntArgs(argLen, 1, opCode, seq);
        const count = ops[argStart]!;
        const remainingFloats = floats.length - floatIdx;
        if (count < 0 || count > Math.floor(remainingFloats / SPRITE_HITBOX_STRIDE)) {
          throw new Error(
            `Malformed CommandBatchPacket: SpriteHitboxDbg (seq=${seq}) count=${count} exceeds remaining floats (${remainingFloats}).`,
          );
        }
        const hitboxes: SpriteHitboxRecord[] = new Array<SpriteHitboxRecord>(count);
        for (let i = 0; i < count; i++) {
          hitboxes[i] = {
            id: readFiniteFloat(opCode, seq),
            shapeKind: readFiniteFloat(opCode, seq) as SpriteHitboxShapeCodeValue,
            x: readFiniteFloat(opCode, seq),
            y: readFiniteFloat(opCode, seq),
            w: readFiniteFloat(opCode, seq),
            h: readFiniteFloat(opCode, seq),
            rot: readFiniteFloat(opCode, seq),
          };
        }
        yield { ...base, op: StageOpCode.SpriteHitboxDbg, count, hitboxes };
        break;
      }
      case StageOpCode.SpriteSpeech: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(1, opCode, seq);
        const spriteId = ops[argStart]!;
        const textStrIdx = ops[argStart + 1]!;
        const ttlSec = readFiniteFloat(opCode, seq);
        if (textStrIdx < -1 || textStrIdx >= strings.length) {
          throw new Error(
            `Malformed CommandBatchPacket: SpriteSpeech (seq=${seq}) textStrIdx=${textStrIdx} out of bounds (strings=${strings.length}).`,
          );
        }
        const text = textStrIdx >= 0 ? strings[textStrIdx]! : "";
        yield { ...base, op: StageOpCode.SpriteSpeech, spriteId, text, ttlSec };
        break;
      }
      case StageOpCode.ParticleBurst: {
        requireIntArgs(argLen, 4, opCode, seq);
        requireFloats(2, opCode, seq);
        const presetId = ops[argStart]!;
        const rgba = ops[argStart + 1]! >>> 0;
        const count = ops[argStart + 2]!;
        const seed = ops[argStart + 3]! >>> 0;
        const x = readFiniteFloat(opCode, seq);
        const y = readFiniteFloat(opCode, seq);
        if (count < 0 || count > MAX_PARTICLES_PER_BURST) {
          throw new Error(
            `Malformed CommandBatchPacket: ParticleBurst (seq=${seq}) count=${count} out of bounds [0..${MAX_PARTICLES_PER_BURST}].`,
          );
        }
        yield { ...base, op: StageOpCode.ParticleBurst, x, y, presetId, rgba, count, seed };
        break;
      }
      case StageOpCode.HudUpdate: {
        requireIntArgs(argLen, 4, opCode, seq);
        requireFloats(4, opCode, seq);
        const hudId = ops[argStart]!;
        const kind = ops[argStart + 1]! as HudKindCodeValue;
        const rgba = ops[argStart + 2]! >>> 0;
        const textStrIdx = ops[argStart + 3]!;
        const x = readFiniteFloat(opCode, seq);
        const y = readFiniteFloat(opCode, seq);
        const value = readFiniteFloat(opCode, seq);
        const max = readFiniteFloat(opCode, seq);
        if (textStrIdx < -1 || textStrIdx >= strings.length) {
          throw new Error(
            `Malformed CommandBatchPacket: HudUpdate (seq=${seq}) textStrIdx=${textStrIdx} out of bounds (strings=${strings.length}).`,
          );
        }
        const text = textStrIdx >= 0 ? strings[textStrIdx]! : "";
        yield { ...base, op: StageOpCode.HudUpdate, hudId, kind, x, y, value, max, rgba, text };
        break;
      }
      case StageOpCode.PixelBlitRect: {
        requireIntArgs(argLen, 5, opCode, seq);
        const x = ops[argStart]!;
        const y = ops[argStart + 1]!;
        const w = ops[argStart + 2]!;
        const h = ops[argStart + 3]!;
        const rasterIndex = ops[argStart + 4]!;
        const rasters = packet.rasters;
        if (rasters === undefined || rasterIndex < 0 || rasterIndex >= rasters.length) {
          throw new Error(
            `Malformed CommandBatchPacket: PixelBlitRect (seq=${seq}) rasterIndex=${rasterIndex} out of bounds (rasters=${rasters?.length ?? 0}).`,
          );
        }
        const raster = rasters[rasterIndex]!;
        if (w <= 0 || h <= 0 || w > Math.floor(raster.byteLength / 4 / h)) {
          throw new Error(
            `Malformed CommandBatchPacket: PixelBlitRect (seq=${seq}) dimensions ${w}x${h} exceed raster byteLength (${raster.byteLength}).`,
          );
        }
        const expectedBytes = w * h * 4;
        yield {
          ...base,
          op: StageOpCode.PixelBlitRect,
          x,
          y,
          w,
          h,
          rasterIndex,
          rgba: new Uint8ClampedArray(raster, 0, expectedBytes),
        };
        break;
      }
      case StageOpCode.PlotCommit: {
        requireIntArgs(argLen, 1, opCode, seq);
        const jsonStrIdx = ops[argStart]!;
        if (jsonStrIdx < 0 || jsonStrIdx >= strings.length) {
          throw new Error(
            `Malformed CommandBatchPacket: PlotCommit (seq=${seq}) jsonStrIdx=${jsonStrIdx} out of bounds (strings=${strings.length}).`,
          );
        }
        const json = strings[jsonStrIdx]!;
        try {
          parseValidatedPlotSceneJson(json);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Malformed CommandBatchPacket: PlotCommit (seq=${seq}): ${msg}`);
        }
        yield { ...base, op: StageOpCode.PlotCommit, json };
        break;
      }
      default:
        throw new Error(`Unsupported StageOpCode in v1 decoder: 0x${(opCode as number).toString(16)}`);
    }
  }

  if (opIdx !== ops.length) {
    throw new Error(
      `Malformed CommandBatchPacket: ${ops.length - opIdx} trailing truncated int(s) at end of ops buffer.`,
    );
  }
}
