import { Type, type Static } from "typebox";

/**
 * Unified `@oide/stage` v1 rendering modes shared across Blockly, Python, JS, and Java.
 * Uses `as const` rather than `const enum` for `verbatimModuleSyntax` and Vite 8 compatibility.
 */
export const StageMode = {
  Turtle: 1,
  GridWorld: 2,
  SpriteStage: 3,
  PixelCanvas: 4,
  Plot: 5,
} as const;
export type StageModeValue = (typeof StageMode)[keyof typeof StageMode];

export const StageModeSchema = Type.Union([
  Type.Literal(StageMode.Turtle),
  Type.Literal(StageMode.GridWorld),
  Type.Literal(StageMode.SpriteStage),
  Type.Literal(StageMode.PixelCanvas),
  Type.Literal(StageMode.Plot),
]);

/**
 * Canonical binary protocol opcodes (`0x01..0x42`) for `@oide/stage` v1 command batches.
 */
export const StageOpCode = {
  // Lifecycle, timing, and audio
  InitStage: 0x01,
  Clear: 0x02,
  SetCamera: 0x03,
  PlaySound: 0x04,
  StageWait: 0x05,

  // Layer A: Turtle
  TurtleSpawn: 0x10,
  TurtleMove: 0x11,
  TurtleTurn: 0x12,
  TurtleFillBegin: 0x13,
  TurtleFillEnd: 0x14,
  TurtleDot: 0x15,
  TurtleText: 0x16,
  TurtleStyle: 0x17,

  // Layer B: GridWorld
  GridInit: 0x20,
  GridSetCell: 0x21,
  GridActorSpawn: 0x22,
  GridActorMove: 0x23,
  GridSensorPing: 0x24,
  GridItemChange: 0x25,
  GridCollision: 0x26,

  // Layer C: SpriteStage
  SpriteFrameBatch: 0x30,
  SpriteHitboxDbg: 0x31,
  SpriteSpeech: 0x32,
  ParticleBurst: 0x33,
  HudUpdate: 0x34,

  // Layer D: PixelCanvas and Plot
  PixelBlitRect: 0x40,
  PlotCommit: 0x41,
  RasterBlit: 0x42,
} as const;
export type StageOpCodeValue = (typeof StageOpCode)[keyof typeof StageOpCode];

/**
 * Source anchor mapping stage drawing/simulation commands back to a code line or Blockly block.
 */
export const SourceAnchorSchema = Type.Object(
  {
    sourceId: Type.Integer({ minimum: 0 }),
    file: Type.String({ minLength: 1 }),
    line: Type.Integer({ minimum: 0 }),
    col: Type.Optional(Type.Integer({ minimum: 0 })),
    blockId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type SourceAnchor = Static<typeof SourceAnchorSchema>;

/**
 * Deterministic per-tick input snapshot for interactive sprite stages and headless replay.
 */
export const InputSnapshotSchema = Type.Object(
  {
    tick: Type.Integer({ minimum: 0 }),
    axisX: Type.Number({ minimum: -1, maximum: 1 }),
    axisY: Type.Number({ minimum: -1, maximum: 1 }),
    keysDown: Type.Array(Type.String({ minLength: 1 })),
    keysPressed: Type.Array(Type.String({ minLength: 1 })),
    pointerX: Type.Optional(Type.Number()),
    pointerY: Type.Optional(Type.Number()),
    pointerDown: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type InputSnapshot = Static<typeof InputSnapshotSchema>;

/**
 * Deterministic replay bundle for stage bug reports and headless grader checks.
 */
export const StageReproBundleSchema = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    mode: StageModeSchema,
    prngSeed: Type.Integer({ minimum: 0, maximum: 0xffffffff }),
    inputs: Type.Array(InputSnapshotSchema),
    finalSeq: Type.Integer({ minimum: 0 }),
    anchors: Type.Optional(Type.Array(SourceAnchorSchema)),
  },
  { additionalProperties: false },
);
export type StageReproBundle = Static<typeof StageReproBundleSchema>;

/**
 * Zero-copy transferable binary batch sent from worker simulation to the HiDPI Canvas2D renderer.
 */
export interface CommandBatchPacket {
  readonly kind: "stage:batch";
  readonly runId: number;
  readonly mode: StageModeValue;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly ops: Int32Array;
  readonly floats: Float32Array;
  readonly strings: readonly string[];
  readonly anchors: readonly SourceAnchor[];
  readonly rasters?: readonly ArrayBuffer[];
  readonly usedInputsMask: number;
}

/**
 * Port implemented by both the live Canvas2D renderer and the headless Node 26 grader stage.
 */
export interface StagePort {
  applyBatch(packet: CommandBatchPacket): void;
  seekToSeq(seq: number): void;
  reset(): void;
  setInputSnapshot?(snapshot: InputSnapshot): void;
  exportReproBundle?(): StageReproBundle;
}
