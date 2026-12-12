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
    });

const DEFAULT_MAX_BATCH_COMMANDS = 2048;
const DEFAULT_MAX_TOTAL_COMMANDS = 250_000;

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
  private anchorIndexMap = new Map<string, number>();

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
   */
  setSourceAnchor(anchor: Omit<SourceAnchor, "sourceId"> & { readonly sourceId?: number } | null): void {
    if (anchor === null) {
      this.currentSourceId = -1;
      return;
    }
    const key = `${anchor.file}|${anchor.line}|${anchor.col ?? ""}|${anchor.blockId ?? ""}`;
    const existing = this.anchorIndexMap.get(key);
    if (existing !== undefined) {
      this.currentSourceId = existing;
      return;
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
    this.anchorIndexMap.set(key, assignedId);
    this.currentSourceId = assignedId;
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
      throw new Error(
        `Stage command limit exceeded (${this.maxTotalCommands}). Check for infinite loops.`,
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
      usedInputsMask: this.usedInputsMask,
    };

    this.opsBuf.length = 0;
    this.floatsBuf.length = 0;
    this.stringsPool.length = 0;
    this.stringIndexMap.clear();
    // Keep anchor lookup reset per batch so every flushed packet is self-contained.
    // Re-register active anchor on next command if needed.
    const activeAnchor =
      this.currentSourceId >= 0
        ? this.anchorsPool.find((a) => a.sourceId === this.currentSourceId)
        : undefined;
    this.anchorsPool.length = 0;
    this.anchorIndexMap.clear();
    if (activeAnchor !== undefined) {
      const key = `${activeAnchor.file}|${activeAnchor.line}|${activeAnchor.col ?? ""}|${activeAnchor.blockId ?? ""}`;
      this.anchorsPool.push(activeAnchor);
      this.anchorIndexMap.set(key, activeAnchor.sourceId);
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
        const width = floats[floatIdx++]!;
        const height = floats[floatIdx++]!;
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
        const x = floats[floatIdx++]!;
        const y = floats[floatIdx++]!;
        const zoom = floats[floatIdx++]!;
        const shakeAmp = floats[floatIdx++]!;
        const shakeSec = floats[floatIdx++]!;
        yield { ...base, op: StageOpCode.SetCamera, x, y, zoom, shakeAmp, shakeSec };
        break;
      }
      case StageOpCode.PlaySound: {
        requireIntArgs(argLen, 2, opCode, seq);
        requireFloats(3, opCode, seq);
        const presetId = ops[argStart]!;
        const waveKind = ops[argStart + 1]!;
        const freqHz = floats[floatIdx++]!;
        const durationMs = floats[floatIdx++]!;
        const volume = floats[floatIdx++]!;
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
