import {
  StageMode,
  type CommandBatchPacket,
  type InputSnapshot,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor } from "./color.js";
import {
  CommandBatchEncoder,
  HudKindCode,
  SoundWaveKindCode,
  SpriteHitboxShapeCode,
  StageOriginKind,
  type HudKindCodeValue,
  type SoundWaveKindCodeValue,
  type SpriteFrameRecord,
  type SpriteHitboxRecord,
  type SpriteHitboxShapeCodeValue,
  type StageOriginKindValue,
} from "./command-encoder.js";
import {
  NO_COLLISION,
  SpatialHash,
  computeShapeBroadPhaseAabb,
  testShapes,
  type CollisionInfo,
  type CollisionShape,
} from "./collision.js";
import { StagePrng } from "./prng.js";

// --- Engine Constants ---

export const FIXED_DT = 1 / 60;
export const MAX_FRAME_DT = 0.05;
export const MAX_SUB_STEPS = 3;
export const MAX_SPRITES = 512;
export const MAX_CLONES = 64;
export const MAX_TIMERS = 64;
export const TIME_TRAVEL_CAPACITY = 600;
export const TIME_TRAVEL_KEYFRAME_INTERVAL = 30;

/** Bitmask flags for `CommandBatchPacket.usedInputsMask` (Auto Virtual D-Pad on iPad). */
export const UsedInputsBit = {
  DPad: 1 << 0,
  ButtonA: 1 << 1,
  ButtonB: 1 << 2,
} as const;

export const PARTICLE_PRESETS = {
  spark: 0,
  confetti: 1,
  smoke: 2,
  stars: 3,
  explosion: 4,
  splash: 5,
} as const;
export type ParticlePresetName = keyof typeof PARTICLE_PRESETS;

export const SOUND_PRESETS = {
  beep: 0,
  jump: 1,
  coin: 2,
  laser: 3,
  hit: 4,
  explosion: 5,
  powerup: 6,
  click: 7,
  win: 8,
  lose: 9,
  pop: 10,
  boing: 11,
} as const;
export type SoundPresetName = keyof typeof SOUND_PRESETS;

export type SpriteOriginOption = "bottom-left" | "center" | "top-left";
export type SpriteHitboxKind = "aabb" | "circle" | "obb";

export interface SpriteHitboxConfig {
  kind: SpriteHitboxKind;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  radius: number;
}

export interface SpriteState {
  readonly id: number;
  tag: string;
  assetKey: string;
  assetIdx: number;
  frame: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  width: number;
  height: number;
  rotDeg: number;
  sx: number;
  sy: number;
  alpha: number;
  z: number;
  visible: boolean;
  solid: boolean;
  readonly isClone: boolean;
  speechText: string | null;
  speechTtlSec: number;
  hitbox: SpriteHitboxConfig;
}

export interface SpawnSpriteOptions {
  readonly tag?: string;
  readonly assetKey?: string;
  readonly frame?: number;
  readonly x?: number;
  readonly y?: number;
  readonly vx?: number;
  readonly vy?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rotDeg?: number;
  readonly sx?: number;
  readonly sy?: number;
  readonly alpha?: number;
  readonly z?: number;
  readonly visible?: boolean;
  readonly solid?: boolean;
  readonly hitbox?: Partial<SpriteHitboxConfig>;
}

export interface SpriteCollisionEvent {
  readonly spriteA: number;
  readonly spriteB: number;
  readonly tagA: string;
  readonly tagB: string;
  readonly info: CollisionInfo;
}

export interface MoveResult {
  readonly x: number;
  readonly y: number;
  readonly collided: boolean;
  readonly collidedX: boolean;
  readonly collidedY: boolean;
  readonly collidedIds: readonly number[];
  readonly normalX: number;
  readonly normalY: number;
}

export interface PointerState {
  readonly x: number;
  readonly y: number;
  readonly down: boolean;
  readonly tapped: boolean;
}

export interface CameraSnapshot {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly followSpriteId: number | null;
  readonly followLerp: number;
  readonly shakeAmp: number;
  readonly shakeSec: number;
  readonly shakeOffsetX: number;
  readonly shakeOffsetY: number;
}

export interface HudItemState {
  readonly id: number;
  readonly kind: HudKindCodeValue;
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly max: number;
  readonly rgba: number;
  readonly text: string;
}

export interface SpriteWorldOptions {
  readonly runId?: number;
  readonly width?: number;
  readonly height?: number;
  readonly originKind?: SpriteOriginOption;
  readonly background?: string | number;
  readonly seed?: number;
  readonly cellSize?: number;
  readonly debugHitboxes?: boolean;
  readonly maxBatchCommands?: number;
  readonly onBatch?: (packet: CommandBatchPacket) => void;
}

interface RecurringTimer {
  readonly id: number;
  readonly intervalTicks: number;
  elapsedTicks: number;
  readonly callback: (tick: number) => void;
}

interface TimerSnapshot {
  readonly id: number;
  readonly intervalTicks: number;
  readonly elapsedTicks: number;
  readonly active: boolean;
}

interface QueuedParticleBurst {
  readonly x: number;
  readonly y: number;
  readonly presetId: number;
  readonly rgba: number;
  readonly count: number;
  readonly seed: number;
}

interface QueuedSound {
  readonly presetId: number;
  readonly freqHz: number;
  readonly durationMs: number;
  readonly volume: number;
  readonly waveKind: SoundWaveKindCodeValue;
}

interface QueuedHudUpdate {
  readonly hudId: number;
  readonly kind: HudKindCodeValue;
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly max: number;
  readonly rgba: number;
  readonly text: string;
}

interface WorldFullSnapshot {
  readonly tick: number;
  readonly nextSpriteId: number;
  readonly nextTimerId: number;
  readonly prngState: number;
  readonly score: number;
  readonly usedInputsMask: number;
  readonly camera: CameraSnapshot;
  readonly sprites: readonly SpriteState[];
  readonly hud: readonly HudItemState[];
  readonly timers: readonly TimerSnapshot[];
}

interface TickHistoryEntry {
  readonly tick: number;
  readonly input: InputSnapshot;
  readonly snapshot: WorldFullSnapshot | null;
  readonly spriteDiff: readonly SpriteState[] | null;
  readonly removedSpriteIds: readonly number[];
  readonly hudSnapshot: readonly HudItemState[];
  readonly timersSnapshot: readonly TimerSnapshot[];
  readonly camera: CameraSnapshot;
  readonly prngState: number;
  readonly score: number;
  readonly usedInputsMask: number;
  readonly nextSpriteId: number;
  readonly nextTimerId: number;
}

const DPAD_KEYS = new Set([
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "w",
  "a",
  "s",
  "d",
  "up",
  "down",
  "left",
  "right",
]);

const BTN_A_KEYS = new Set([" ", "space", "enter", "a"]);
const BTN_B_KEYS = new Set(["shift", "shiftleft", "shiftright", "b", "x"]);

function normalizeKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "spacebar") return "space";
  return lower;
}

function originOptionToCode(origin: SpriteOriginOption): StageOriginKindValue {
  switch (origin) {
    case "center":
      return StageOriginKind.CenterMath;
    case "top-left":
      return StageOriginKind.TopLeftMatrix;
    case "bottom-left":
    default:
      return StageOriginKind.BottomLeftStage;
  }
}

function cloneSprite(s: SpriteState): SpriteState {
  return {
    ...s,
    hitbox: { ...s.hitbox },
  };
}

function spritesEqual(a: SpriteState, b: SpriteState): boolean {
  return (
    a.id === b.id &&
    a.tag === b.tag &&
    a.assetIdx === b.assetIdx &&
    a.frame === b.frame &&
    a.x === b.x &&
    a.y === b.y &&
    a.vx === b.vx &&
    a.vy === b.vy &&
    a.width === b.width &&
    a.height === b.height &&
    a.rotDeg === b.rotDeg &&
    a.sx === b.sx &&
    a.sy === b.sy &&
    a.alpha === b.alpha &&
    a.z === b.z &&
    a.visible === b.visible &&
    a.solid === b.solid &&
    a.speechText === b.speechText &&
    a.speechTtlSec === b.speechTtlSec &&
    a.hitbox.kind === b.hitbox.kind &&
    a.hitbox.offsetX === b.hitbox.offsetX &&
    a.hitbox.offsetY === b.hitbox.offsetY &&
    a.hitbox.width === b.hitbox.width &&
    a.hitbox.height === b.hitbox.height &&
    a.hitbox.radius === b.hitbox.radius
  );
}

/**
 * Deterministic, zero-DOM 60 Hz fixed-timestep 2D SpriteWorld engine (Layer C).
 * Includes SpatialHash + SAT/AABB/Circle collision, Input tracking (`usedInputsMask`),
 * Camera (follow + deterministic shake), recurring timers, Particles, HUD, SFX,
 * and a 600-tick (10 s) Time-Travel ring buffer with 30-tick keyframes.
 */
export class SpriteWorldEngine {
  readonly width: number;
  readonly height: number;
  readonly originOption: SpriteOriginOption;
  readonly originKind: StageOriginKindValue;
  readonly prng: StagePrng;

  private readonly encoder: CommandBatchEncoder;
  private readonly packets: CommandBatchPacket[] = [];
  private readonly onBatch: ((packet: CommandBatchPacket) => void) | undefined;
  private readonly spatialHash: SpatialHash;

  private readonly sprites = new Map<number, SpriteState>();
  private readonly assetKeyToIdx = new Map<string, number>();
  private readonly assetIdxToKey: string[] = [];
  private readonly hudItems = new Map<number, HudItemState>();
  private readonly timers: RecurringTimer[] = [];
  private readonly timerRegistry = new Map<number, RecurringTimer>();

  private nextSpriteId = 1;
  private nextTimerId = 1;
  private _tick = 0;
  private accumulatorSec = 0;
  private _score = 0;
  private _debugHitboxes: boolean;

  // Camera state
  private camX = 0;
  private camY = 0;
  private camZoom = 1;
  private camFollowSpriteId: number | null = null;
  private camFollowLerp = 0.15;
  private camShakeAmp = 0;
  private camShakeSec = 0;
  private camShakeOffsetX = 0;
  private camShakeOffsetY = 0;
  private cameraDirty = false;

  // Input state
  private keysDownSet = new Set<string>();
  private keysPressedSet = new Set<string>();
  private prevKeysDownSet = new Set<string>();
  private inputAxisX = 0;
  private inputAxisY = 0;
  private pointerX = 0;
  private pointerY = 0;
  private pointerDown = false;
  private prevPointerDown = false;
  private pointerTapped = false;
  private _usedInputsMask = 0;

  // Per-tick queued transient commands
  private queuedParticles: QueuedParticleBurst[] = [];
  private queuedSounds: QueuedSound[] = [];
  private queuedHudUpdates: QueuedHudUpdate[] = [];
  private lastCollisions: SpriteCollisionEvent[] = [];

  // 600-tick Time-Travel ring buffer (keyframes every 30 ticks)
  private history: TickHistoryEntry[] = [];
  private prevTickSprites = new Map<number, SpriteState>();

  constructor(options: SpriteWorldOptions = {}) {
    this.width = Math.max(1, options.width ?? 800);
    this.height = Math.max(1, options.height ?? 600);
    this.originOption = options.originKind ?? "bottom-left";
    this.originKind = originOptionToCode(this.originOption);
    this.prng = new StagePrng(options.seed ?? 0x5eed1234);
    this.spatialHash = new SpatialHash(options.cellSize ?? 64);
    this._debugHitboxes = options.debugHitboxes ?? false;
    this.onBatch = options.onBatch;

    this.encoder = new CommandBatchEncoder({
      runId: options.runId ?? 1,
      mode: StageMode.SpriteStage,
      maxBatchCommands: options.maxBatchCommands ?? 2048,
      onFlush: (packet) => {
        this.packets.push(packet);
        this.onBatch?.(packet);
      },
    });

    const bgRgba = parseColor(options.background ?? OKABE_ITO_PALETTE.MIDNIGHT);
    this.encoder.emitInitStage(
      StageMode.SpriteStage,
      this.width,
      this.height,
      this.originKind,
      bgRgba,
    );

    // Record tick 0 keyframe so rewinding to tick 0 is always supported
    this.recordHistoryEntry(this.getInputSnapshot(), true);
  }

  // --- Accessors ---

  get tick(): number {
    return this._tick;
  }

  get score(): number {
    return this._score;
  }

  set score(value: number) {
    this._score = Number.isFinite(value) ? value : 0;
  }

  get usedInputsMask(): number {
    return this._usedInputsMask;
  }

  get debugHitboxes(): boolean {
    return this._debugHitboxes;
  }

  set debugHitboxes(enabled: boolean) {
    this._debugHitboxes = Boolean(enabled);
  }

  get spriteCount(): number {
    return this.sprites.size;
  }

  get cloneCount(): number {
    let count = 0;
    for (const s of this.sprites.values()) {
      if (s.isClone) count++;
    }
    return count;
  }

  get historyLength(): number {
    return this.history.length;
  }

  get latestCollisions(): readonly SpriteCollisionEvent[] {
    return this.lastCollisions;
  }

  setSourceAnchor(anchor: Omit<SourceAnchor, "sourceId"> | null): void {
    this.encoder.setSourceAnchor(anchor);
  }

  getAssetKey(assetIdx: number): string | undefined {
    return this.assetIdxToKey[assetIdx];
  }

  private resolveAssetIdx(assetKey: string): number {
    const existing = this.assetKeyToIdx.get(assetKey);
    if (existing !== undefined) return existing;
    const idx = this.assetIdxToKey.length;
    this.assetIdxToKey.push(assetKey);
    this.assetKeyToIdx.set(assetKey, idx);
    return idx;
  }

  // --- Sprite Lifecycle ---

  spawnSprite(options: SpawnSpriteOptions = {}): SpriteState {
    if (this.sprites.size >= MAX_SPRITES) {
      throw new Error(`Maximum sprite limit reached (${MAX_SPRITES}).`);
    }
    const id = this.nextSpriteId++;
    const assetKey = options.assetKey ?? "default";
    const width = Math.max(1, options.width ?? 32);
    const height = Math.max(1, options.height ?? 32);
    const defaultKind: SpriteHitboxKind =
      options.hitbox?.kind ?? (options.rotDeg !== undefined && options.rotDeg !== 0 ? "obb" : "aabb");

    const sprite: SpriteState = {
      id,
      tag: options.tag ?? "sprite",
      assetKey,
      assetIdx: this.resolveAssetIdx(assetKey),
      frame: options.frame ?? 0,
      x: options.x ?? (this.originOption === "center" ? 0 : this.width * 0.5),
      y: options.y ?? (this.originOption === "center" ? 0 : this.height * 0.5),
      vx: options.vx ?? 0,
      vy: options.vy ?? 0,
      width,
      height,
      rotDeg: options.rotDeg ?? 0,
      sx: options.sx ?? 1,
      sy: options.sy ?? 1,
      alpha: options.alpha ?? 1,
      z: options.z ?? 0,
      visible: options.visible ?? true,
      solid: options.solid ?? false,
      isClone: false,
      speechText: null,
      speechTtlSec: 0,
      hitbox: {
        kind: defaultKind,
        offsetX: options.hitbox?.offsetX ?? 0,
        offsetY: options.hitbox?.offsetY ?? 0,
        width: options.hitbox?.width ?? width,
        height: options.hitbox?.height ?? height,
        radius: options.hitbox?.radius ?? Math.min(width, height) * 0.5,
      },
    };
    this.sprites.set(id, sprite);
    return sprite;
  }

  cloneSprite(sourceId: number, overrides: SpawnSpriteOptions = {}): SpriteState {
    const source = this.sprites.get(sourceId);
    if (source === undefined) {
      throw new Error(`Cannot clone unknown sprite id=${sourceId}.`);
    }
    if (this.cloneCount >= MAX_CLONES) {
      throw new Error(`Maximum clone limit reached (${MAX_CLONES}).`);
    }
    if (this.sprites.size >= MAX_SPRITES) {
      throw new Error(`Maximum sprite limit reached (${MAX_SPRITES}).`);
    }
    const id = this.nextSpriteId++;
    const assetKey = overrides.assetKey ?? source.assetKey;
    const clone: SpriteState = {
      id,
      tag: overrides.tag ?? source.tag,
      assetKey,
      assetIdx: this.resolveAssetIdx(assetKey),
      frame: overrides.frame ?? source.frame,
      x: overrides.x ?? source.x,
      y: overrides.y ?? source.y,
      vx: overrides.vx ?? source.vx,
      vy: overrides.vy ?? source.vy,
      width: overrides.width ?? source.width,
      height: overrides.height ?? source.height,
      rotDeg: overrides.rotDeg ?? source.rotDeg,
      sx: overrides.sx ?? source.sx,
      sy: overrides.sy ?? source.sy,
      alpha: overrides.alpha ?? source.alpha,
      z: overrides.z ?? source.z,
      visible: overrides.visible ?? source.visible,
      solid: overrides.solid ?? source.solid,
      isClone: true,
      speechText: null,
      speechTtlSec: 0,
      hitbox: {
        kind: overrides.hitbox?.kind ?? source.hitbox.kind,
        offsetX: overrides.hitbox?.offsetX ?? source.hitbox.offsetX,
        offsetY: overrides.hitbox?.offsetY ?? source.hitbox.offsetY,
        width: overrides.hitbox?.width ?? source.hitbox.width,
        height: overrides.hitbox?.height ?? source.hitbox.height,
        radius: overrides.hitbox?.radius ?? source.hitbox.radius,
      },
    };
    this.sprites.set(id, clone);
    return clone;
  }

  removeSprite(id: number): boolean {
    if (this.camFollowSpriteId === id) {
      this.camFollowSpriteId = null;
    }
    return this.sprites.delete(id);
  }

  getSprite(id: number): SpriteState | undefined {
    return this.sprites.get(id);
  }

  getSpritesByTag(tag: string): SpriteState[] {
    const result: SpriteState[] = [];
    for (const s of this.sprites.values()) {
      if (s.tag === tag) result.push(s);
    }
    result.sort((a, b) => a.id - b.id);
    return result;
  }

  getAllSprites(): SpriteState[] {
    return Array.from(this.sprites.values()).sort((a, b) => a.id - b.id);
  }

  say(spriteId: number, text: string, ttlSec = 2): void {
    const sprite = this.sprites.get(spriteId);
    if (sprite === undefined) return;
    if (text.length === 0 || ttlSec <= 0) {
      sprite.speechText = null;
      sprite.speechTtlSec = 0;
    } else {
      sprite.speechText = text;
      sprite.speechTtlSec = ttlSec;
    }
  }

  // --- Collision Helpers & Movement ---

  getSpriteCollisionShape(sprite: SpriteState): CollisionShape {
    const absSx = Math.abs(sprite.sx);
    const absSy = Math.abs(sprite.sy);
    const cx = sprite.x + sprite.hitbox.offsetX * sprite.sx;
    const cy = sprite.y + sprite.hitbox.offsetY * sprite.sy;
    const halfW = sprite.hitbox.width * absSx * 0.5;
    const halfH = sprite.hitbox.height * absSy * 0.5;

    if (sprite.hitbox.kind === "circle") {
      const scale = Math.max(absSx, absSy);
      return {
        kind: "circle",
        cx,
        cy,
        radius: sprite.hitbox.radius * scale,
      };
    }

    const normRot = ((sprite.rotDeg % 360) + 360) % 360;
    if (sprite.hitbox.kind === "obb" || normRot !== 0) {
      return {
        kind: "obb",
        cx,
        cy,
        halfW,
        halfH,
        rotRad: (sprite.rotDeg * Math.PI) / 180,
      };
    }

    return {
      kind: "aabb",
      cx,
      cy,
      halfW,
      halfH,
    };
  }

  collidesWith(spriteIdA: number, spriteIdB: number): CollisionInfo {
    if (spriteIdA === spriteIdB) return NO_COLLISION;
    const a = this.sprites.get(spriteIdA);
    const b = this.sprites.get(spriteIdB);
    if (a === undefined || b === undefined || !a.visible || !b.visible) {
      return NO_COLLISION;
    }
    return testShapes(this.getSpriteCollisionShape(a), this.getSpriteCollisionShape(b));
  }

  /**
   * Broad-phase SpatialHash + narrow-phase SAT/AABB/Circle detection across all visible sprites.
   * Returns collisions in deterministic `(minId, maxId)` sorted order.
   */
  detectAllCollisions(): SpriteCollisionEvent[] {
    this.spatialHash.clear();
    const shapes = new Map<number, CollisionShape>();
    for (const s of this.sprites.values()) {
      if (!s.visible) continue;
      const shape = this.getSpriteCollisionShape(s);
      shapes.set(s.id, shape);
      this.spatialHash.insert(s.id, computeShapeBroadPhaseAabb(shape));
    }

    const pairs = this.spatialHash.queryPairs();
    const events: SpriteCollisionEvent[] = [];
    for (let i = 0; i < pairs.length; i++) {
      const [idA, idB] = pairs[i]!;
      const shapeA = shapes.get(idA)!;
      const shapeB = shapes.get(idB)!;
      const info = testShapes(shapeA, shapeB);
      if (info.collided) {
        const sA = this.sprites.get(idA)!;
        const sB = this.sprites.get(idB)!;
        events.push({
          spriteA: idA,
          spriteB: idB,
          tagA: sA.tag,
          tagB: sB.tag,
          info,
        });
      }
    }
    return events;
  }

  private getStageBounds(): { minX: number; maxX: number; minY: number; maxY: number } {
    if (this.originOption === "center") {
      return {
        minX: -this.width * 0.5,
        maxX: this.width * 0.5,
        minY: -this.height * 0.5,
        maxY: this.height * 0.5,
      };
    }
    return {
      minX: 0,
      maxX: this.width,
      minY: 0,
      maxY: this.height,
    };
  }

  /**
   * Moves a sprite by `(dx, dy)` and resolves penetration against all other visible `solid` sprites
   * via separating-axis resolution (X then Y, allowing smooth sliding along walls).
   */
  moveAndSlide(spriteId: number, dx: number, dy: number): MoveResult {
    return this.moveAndSlideInternal(spriteId, dx, dy).result;
  }

  private moveAndSlideInternal(
    spriteId: number,
    dx: number,
    dy: number,
  ): {
    readonly result: MoveResult;
    readonly normalXPass: readonly [number, number] | null;
    readonly normalYPass: readonly [number, number] | null;
  } {
    const sprite = this.sprites.get(spriteId);
    if (sprite === undefined) {
      return {
        result: {
          x: 0,
          y: 0,
          collided: false,
          collidedX: false,
          collidedY: false,
          collidedIds: [],
          normalX: 0,
          normalY: 0,
        },
        normalXPass: null,
        normalYPass: null,
      };
    }

    const safeDx = Number.isFinite(dx) ? dx : 0;
    const safeDy = Number.isFinite(dy) ? dy : 0;

    const solids: SpriteState[] = [];
    for (const other of this.sprites.values()) {
      if (other.id !== spriteId && other.solid && other.visible) {
        solids.push(other);
      }
    }
    solids.sort((a, b) => a.id - b.id);

    const collidedSet = new Set<number>();
    let collidedX = false;
    let collidedY = false;
    let normalXPass: readonly [number, number] | null = null;
    let normalYPass: readonly [number, number] | null = null;
    let lastNx = 0;
    let lastNy = 0;

    // Resolve X axis first
    sprite.x += safeDx;
    for (let i = 0; i < solids.length; i++) {
      const other = solids[i]!;
      const info = testShapes(
        this.getSpriteCollisionShape(sprite),
        this.getSpriteCollisionShape(other),
      );
      if (info.collided) {
        sprite.x += info.normalX * info.depth;
        sprite.y += info.normalY * info.depth;
        collidedSet.add(other.id);
        collidedX = true;
        normalXPass = [info.normalX, info.normalY];
        lastNx = info.normalX;
        lastNy = info.normalY;
      }
    }

    // Resolve Y axis second
    sprite.y += safeDy;
    for (let i = 0; i < solids.length; i++) {
      const other = solids[i]!;
      const info = testShapes(
        this.getSpriteCollisionShape(sprite),
        this.getSpriteCollisionShape(other),
      );
      if (info.collided) {
        sprite.x += info.normalX * info.depth;
        sprite.y += info.normalY * info.depth;
        collidedSet.add(other.id);
        collidedY = true;
        normalYPass = [info.normalX, info.normalY];
        lastNx = info.normalX;
        lastNy = info.normalY;
      }
    }

    return {
      result: {
        x: sprite.x,
        y: sprite.y,
        collided: collidedSet.size > 0,
        collidedX,
        collidedY,
        collidedIds: Array.from(collidedSet).sort((a, b) => a - b),
        normalX: lastNx,
        normalY: lastNy,
      },
      normalXPass,
      normalYPass,
    };
  }

  /**
   * Moves a sprite by `(dx, dy)`, resolves collisions against `solid` sprites,
   * and reflects `(vx, vy)` across each axis collision normal independently (handling inside corners)
   * scaled by `restitution` (default `1`).
   */
  moveAndBounce(
    spriteId: number,
    dx: number,
    dy: number,
    restitution = 1,
  ): MoveResult {
    const { result, normalXPass, normalYPass } = this.moveAndSlideInternal(spriteId, dx, dy);
    if (result.collided) {
      const sprite = this.sprites.get(spriteId);
      if (sprite !== undefined) {
        const factor = 1 + Math.max(0, Number.isFinite(restitution) ? restitution : 1);
        const reflect = (nx: number, ny: number): void => {
          const dot = sprite.vx * nx + sprite.vy * ny;
          if (dot < 0) {
            sprite.vx -= factor * dot * nx;
            sprite.vy -= factor * dot * ny;
          }
        };
        if (normalXPass !== null) {
          reflect(normalXPass[0], normalXPass[1]);
        }
        if (normalYPass !== null) {
          reflect(normalYPass[0], normalYPass[1]);
        }
      }
    }
    return result;
  }

  /**
   * Clamps the sprite inside the visible stage bounds taking its scaled width/height into account.
   */
  clampToStage(spriteId: number): void {
    const sprite = this.sprites.get(spriteId);
    if (sprite === undefined) return;
    const bounds = this.getStageBounds();
    const hw = Math.abs(sprite.width * sprite.sx) * 0.5;
    const hh = Math.abs(sprite.height * sprite.sy) * 0.5;
    const minX = bounds.minX + hw;
    const maxX = bounds.maxX - hw;
    const minY = bounds.minY + hh;
    const maxY = bounds.maxY - hh;

    if (!Number.isFinite(sprite.x)) sprite.x = minX;
    if (!Number.isFinite(sprite.y)) sprite.y = minY;

    if (minX <= maxX) {
      if (sprite.x < minX) sprite.x = minX;
      else if (sprite.x > maxX) sprite.x = maxX;
    }
    if (minY <= maxY) {
      if (sprite.y < minY) sprite.y = minY;
      else if (sprite.y > maxY) sprite.y = maxY;
    }
  }

  /**
   * Wraps the sprite seamlessly across opposite stage edges (Asteroids-style) in O(1) time.
   * Non-finite coordinates are safely reset to the stage minimum bound.
   */
  wrapAroundStage(spriteId: number): void {
    const sprite = this.sprites.get(spriteId);
    if (sprite === undefined) return;
    const bounds = this.getStageBounds();
    const spanX = bounds.maxX - bounds.minX;
    const spanY = bounds.maxY - bounds.minY;

    if (!Number.isFinite(sprite.x) || spanX <= 0) {
      sprite.x = bounds.minX;
    } else {
      sprite.x = ((((sprite.x - bounds.minX) % spanX) + spanX) % spanX) + bounds.minX;
    }

    if (!Number.isFinite(sprite.y) || spanY <= 0) {
      sprite.y = bounds.minY;
    } else {
      sprite.y = ((((sprite.y - bounds.minY) % spanY) + spanY) % spanY) + bounds.minY;
    }
  }

  // --- Input State & Automatic `usedInputsMask` Tracking ---

  setInput(snapshot: Partial<InputSnapshot>): void {
    const nextDown = new Set<string>();
    if (snapshot.keysDown !== undefined) {
      for (let i = 0; i < snapshot.keysDown.length; i++) {
        nextDown.add(normalizeKey(snapshot.keysDown[i]!));
      }
    }

    const nextPressed = new Set<string>();
    if (snapshot.keysPressed !== undefined) {
      for (let i = 0; i < snapshot.keysPressed.length; i++) {
        nextPressed.add(normalizeKey(snapshot.keysPressed[i]!));
      }
    }
    // Also derive edge-triggered presses from keysDown transitions
    for (const k of nextDown) {
      if (!this.prevKeysDownSet.has(k)) {
        nextPressed.add(k);
      }
    }

    this.keysDownSet = nextDown;
    this.keysPressedSet = nextPressed;
    this.prevKeysDownSet = new Set(nextDown);

    if (snapshot.axisX !== undefined) {
      this.inputAxisX = Math.max(-1, Math.min(1, snapshot.axisX));
    } else {
      const left = nextDown.has("arrowleft") || nextDown.has("a") || nextDown.has("left");
      const right = nextDown.has("arrowright") || nextDown.has("d") || nextDown.has("right");
      this.inputAxisX = (right ? 1 : 0) - (left ? 1 : 0);
    }

    if (snapshot.axisY !== undefined) {
      this.inputAxisY = Math.max(-1, Math.min(1, snapshot.axisY));
    } else {
      const up = nextDown.has("arrowup") || nextDown.has("w") || nextDown.has("up");
      const down = nextDown.has("arrowdown") || nextDown.has("s") || nextDown.has("down");
      this.inputAxisY = (up ? 1 : 0) - (down ? 1 : 0);
    }

    if (snapshot.pointerX !== undefined) this.pointerX = snapshot.pointerX;
    if (snapshot.pointerY !== undefined) this.pointerY = snapshot.pointerY;
    const nextPointerDown = snapshot.pointerDown ?? false;
    this.pointerTapped = nextPointerDown && !this.prevPointerDown;
    this.pointerDown = nextPointerDown;
    this.prevPointerDown = nextPointerDown;
  }

  private trackKeyMask(normKey: string): void {
    if (DPAD_KEYS.has(normKey)) {
      this._usedInputsMask |= UsedInputsBit.DPad;
    }
    if (BTN_A_KEYS.has(normKey)) {
      this._usedInputsMask |= UsedInputsBit.ButtonA;
    }
    if (BTN_B_KEYS.has(normKey)) {
      this._usedInputsMask |= UsedInputsBit.ButtonB;
    }
    this.encoder.setUsedInputsMask(this._usedInputsMask);
  }

  getInputSnapshot(): InputSnapshot {
    return {
      tick: this._tick,
      axisX: this.inputAxisX,
      axisY: this.inputAxisY,
      keysDown: Array.from(this.keysDownSet).sort(),
      keysPressed: Array.from(this.keysPressedSet).sort(),
      pointerX: this.pointerX,
      pointerY: this.pointerY,
      pointerDown: this.pointerDown,
    };
  }

  readonly input = {
    axisX: (): number => {
      this._usedInputsMask |= UsedInputsBit.DPad;
      this.encoder.setUsedInputsMask(this._usedInputsMask);
      return this.inputAxisX;
    },
    axisY: (): number => {
      this._usedInputsMask |= UsedInputsBit.DPad;
      this.encoder.setUsedInputsMask(this._usedInputsMask);
      return this.inputAxisY;
    },
    isKeyDown: (key: string): boolean => {
      const norm = normalizeKey(key);
      this.trackKeyMask(norm);
      return this.keysDownSet.has(norm);
    },
    isKeyPressed: (key: string): boolean => {
      const norm = normalizeKey(key);
      this.trackKeyMask(norm);
      return this.keysPressedSet.has(norm);
    },
    pointer: (): PointerState => ({
      x: this.pointerX,
      y: this.pointerY,
      down: this.pointerDown,
      tapped: this.pointerTapped,
    }),
  };

  // --- Camera ---

  readonly camera = {
    getState: (): CameraSnapshot => ({
      x: this.camX,
      y: this.camY,
      zoom: this.camZoom,
      followSpriteId: this.camFollowSpriteId,
      followLerp: this.camFollowLerp,
      shakeAmp: this.camShakeAmp,
      shakeSec: this.camShakeSec,
      shakeOffsetX: this.camShakeOffsetX,
      shakeOffsetY: this.camShakeOffsetY,
    }),
    setPosition: (x: number, y: number): void => {
      this.camX = x;
      this.camY = y;
      this.cameraDirty = true;
    },
    setZoom: (zoom: number): void => {
      this.camZoom = Math.max(0.1, Math.min(10, zoom));
      this.cameraDirty = true;
    },
    follow: (spriteId: number, lerp = 0.15): void => {
      this.camFollowSpriteId = spriteId;
      this.camFollowLerp = Math.max(0.01, Math.min(1, lerp));
    },
    unfollow: (): void => {
      this.camFollowSpriteId = null;
    },
    shake: (amp: number, sec: number): void => {
      this.camShakeAmp = Math.max(0, amp);
      this.camShakeSec = Math.max(0, sec);
      this.cameraDirty = true;
    },
  };

  // --- Recurring Timers ---

  every(intervalSec: number, callback: (tick: number) => void): number {
    if (this.timers.length >= MAX_TIMERS) {
      throw new Error(`Maximum recurring timer limit reached (${MAX_TIMERS}).`);
    }
    const intervalTicks = Math.max(1, Math.round(intervalSec / FIXED_DT));
    const id = this.nextTimerId++;
    const timer: RecurringTimer = { id, intervalTicks, elapsedTicks: 0, callback };
    this.timers.push(timer);
    this.timerRegistry.set(id, timer);
    return id;
  }

  clearTimer(id: number): boolean {
    const idx = this.timers.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.timers.splice(idx, 1);
    return true;
  }

  // --- Particles, HUD & Sound ---

  readonly particles = {
    burst: (
      x: number,
      y: number,
      preset: ParticlePresetName | number = "spark",
      color: string | number = OKABE_ITO_PALETTE.ORANGE,
      count = 16,
    ): void => {
      const presetId =
        typeof preset === "number"
          ? preset
          : (PARTICLE_PRESETS[preset] ?? PARTICLE_PRESETS.spark);
      const rgba = parseColor(color);
      const seed = this.prng.nextUint32();
      this.queuedParticles.push({
        x,
        y,
        presetId,
        rgba,
        count: Math.max(1, Math.min(256, Math.floor(count))),
        seed,
      });
    },
  };

  readonly hud = {
    text: (
      id: number,
      x: number,
      y: number,
      text: string,
      color: string | number = OKABE_ITO_PALETTE.WHITE,
    ): void => {
      const rgba = parseColor(color);
      const item: HudItemState = {
        id,
        kind: HudKindCode.Text,
        x,
        y,
        value: 0,
        max: 0,
        rgba,
        text,
      };
      this.hudItems.set(id, item);
      this.queuedHudUpdates.push({
        hudId: id,
        kind: HudKindCode.Text,
        x,
        y,
        value: 0,
        max: 0,
        rgba,
        text,
      });
    },
    bar: (
      id: number,
      x: number,
      y: number,
      value: number,
      max: number,
      color: string | number = OKABE_ITO_PALETTE.BLUISH_GREEN,
    ): void => {
      const rgba = parseColor(color);
      const item: HudItemState = {
        id,
        kind: HudKindCode.Bar,
        x,
        y,
        value,
        max: Math.max(0.0001, max),
        rgba,
        text: "",
      };
      this.hudItems.set(id, item);
      this.queuedHudUpdates.push({
        hudId: id,
        kind: HudKindCode.Bar,
        x,
        y,
        value,
        max: item.max,
        rgba,
        text: "",
      });
    },
    remove: (id: number): void => {
      this.hudItems.delete(id);
      this.queuedHudUpdates.push({
        hudId: id,
        kind: HudKindCode.Remove,
        x: 0,
        y: 0,
        value: 0,
        max: 0,
        rgba: 0,
        text: "",
      });
    },
    getAll: (): readonly HudItemState[] =>
      Array.from(this.hudItems.values()).sort((a, b) => a.id - b.id),
  };

  readonly sound = {
    play: (
      presetOrFreq: SoundPresetName | number,
      durationMs = 150,
      volume = 0.5,
      wave: SoundWaveKindCodeValue = SoundWaveKindCode.Sine,
    ): void => {
      if (typeof presetOrFreq === "string") {
        const presetId = SOUND_PRESETS[presetOrFreq] ?? SOUND_PRESETS.beep;
        this.queuedSounds.push({
          presetId,
          freqHz: 0,
          durationMs: Math.max(10, durationMs),
          volume: Math.max(0, Math.min(1, volume)),
          waveKind: wave,
        });
      } else {
        this.queuedSounds.push({
          presetId: -1,
          freqHz: Math.max(20, Math.min(20000, presetOrFreq)),
          durationMs: Math.max(10, durationMs),
          volume: Math.max(0, Math.min(1, volume)),
          waveKind: wave,
        });
      }
    },
  };

  // --- Fixed-Timestep Simulation ---

  /**
   * Advances the simulation using a 60 Hz fixed-timestep accumulator.
   * Clamps `frameDtSec` to `MAX_FRAME_DT` (0.05 s) and executes at most `MAX_SUB_STEPS` (3) ticks.
   * Returns the number of fixed ticks executed.
   */
  step(
    frameDtSec: number,
    onTick?: (dt: number, tick: number) => void,
  ): number {
    const safeDt = Number.isFinite(frameDtSec)
      ? Math.max(0, Math.min(MAX_FRAME_DT, frameDtSec))
      : 0;
    this.accumulatorSec += safeDt;

    let executed = 0;
    while (this.accumulatorSec >= FIXED_DT - 1e-9 && executed < MAX_SUB_STEPS) {
      this.stepTick(onTick);
      this.accumulatorSec = Math.max(0, this.accumulatorSec - FIXED_DT);
      executed++;
    }
    return executed;
  }

  /**
   * Executes exactly one deterministic fixed tick (`FIXED_DT = 1/60` s).
   */
  stepTick(onTick?: (dt: number, tick: number) => void): readonly SpriteCollisionEvent[] {
    this._tick++;

    // 1. User tick callback
    if (onTick !== undefined) {
      onTick(FIXED_DT, this._tick);
    }

    // 2. Recurring timers
    for (let i = 0; i < this.timers.length; i++) {
      const timer = this.timers[i]!;
      timer.elapsedTicks++;
      if (timer.elapsedTicks >= timer.intervalTicks) {
        timer.elapsedTicks = 0;
        timer.callback(this._tick);
      }
    }

    // 3. Decrement speech bubble TTLs
    for (const s of this.sprites.values()) {
      if (s.speechTtlSec > 0) {
        s.speechTtlSec = Math.max(0, s.speechTtlSec - FIXED_DT);
        if (s.speechTtlSec === 0) {
          s.speechText = null;
        }
      }
    }

    // 4. Camera follow & deterministic shake decay
    if (this.camFollowSpriteId !== null) {
      const target = this.sprites.get(this.camFollowSpriteId);
      if (target !== undefined) {
        this.camX += (target.x - this.camX) * this.camFollowLerp;
        this.camY += (target.y - this.camY) * this.camFollowLerp;
        this.cameraDirty = true;
      }
    }
    if (this.camShakeSec > 0) {
      this.camShakeSec = Math.max(0, this.camShakeSec - FIXED_DT);
      if (this.camShakeSec > 0) {
        this.camShakeOffsetX = (this.prng.nextFloat() * 2 - 1) * this.camShakeAmp;
        this.camShakeOffsetY = (this.prng.nextFloat() * 2 - 1) * this.camShakeAmp;
      } else {
        this.camShakeAmp = 0;
        this.camShakeOffsetX = 0;
        this.camShakeOffsetY = 0;
      }
      this.cameraDirty = true;
    }

    // 5. SpatialHash + SAT/AABB/Circle collision detection
    this.lastCollisions = this.detectAllCollisions();

    // 6. Record into 600-tick Time-Travel ring buffer (full keyframe every 30 ticks)
    const isKeyframe = this._tick % TIME_TRAVEL_KEYFRAME_INTERVAL === 0;
    this.recordHistoryEntry(this.getInputSnapshot(), isKeyframe);

    // 7. Clear edge-triggered input flags after tick completes
    this.keysPressedSet.clear();
    this.pointerTapped = false;

    return this.lastCollisions;
  }

  // --- 600-Tick Game Time-Travel Ring Buffer ---

  private snapshotTimers(): TimerSnapshot[] {
    return this.timers.map((t) => ({
      id: t.id,
      intervalTicks: t.intervalTicks,
      elapsedTicks: t.elapsedTicks,
      active: true,
    }));
  }

  private captureFullSnapshot(): WorldFullSnapshot {
    const sprites: SpriteState[] = [];
    for (const s of this.sprites.values()) {
      sprites.push(cloneSprite(s));
    }
    sprites.sort((a, b) => a.id - b.id);

    return {
      tick: this._tick,
      nextSpriteId: this.nextSpriteId,
      nextTimerId: this.nextTimerId,
      prngState: this.prng.getState(),
      score: this._score,
      usedInputsMask: this._usedInputsMask,
      camera: this.camera.getState(),
      sprites,
      hud: this.hud.getAll().map((h) => ({ ...h })),
      timers: this.snapshotTimers(),
    };
  }

  private recordHistoryEntry(input: InputSnapshot, forceKeyframe: boolean): void {
    const isKeyframe = forceKeyframe || this.history.length === 0;
    const camera = this.camera.getState();
    const hudSnapshot = this.hud.getAll().map((h) => ({ ...h }));
    const timersSnapshot = this.snapshotTimers();

    let entry: TickHistoryEntry;
    if (isKeyframe) {
      entry = {
        tick: this._tick,
        input,
        snapshot: this.captureFullSnapshot(),
        spriteDiff: null,
        removedSpriteIds: [],
        hudSnapshot,
        timersSnapshot,
        camera,
        prngState: this.prng.getState(),
        score: this._score,
        usedInputsMask: this._usedInputsMask,
        nextSpriteId: this.nextSpriteId,
        nextTimerId: this.nextTimerId,
      };
    } else {
      const changed: SpriteState[] = [];
      for (const s of this.sprites.values()) {
        const prev = this.prevTickSprites.get(s.id);
        if (prev === undefined || !spritesEqual(prev, s)) {
          changed.push(cloneSprite(s));
        }
      }
      const removed: number[] = [];
      for (const prevId of this.prevTickSprites.keys()) {
        if (!this.sprites.has(prevId)) {
          removed.push(prevId);
        }
      }
      entry = {
        tick: this._tick,
        input,
        snapshot: null,
        spriteDiff: changed,
        removedSpriteIds: removed,
        hudSnapshot,
        timersSnapshot,
        camera,
        prngState: this.prng.getState(),
        score: this._score,
        usedInputsMask: this._usedInputsMask,
        nextSpriteId: this.nextSpriteId,
        nextTimerId: this.nextTimerId,
      };
    }

    // Update prevTickSprites baseline
    this.prevTickSprites.clear();
    for (const s of this.sprites.values()) {
      this.prevTickSprites.set(s.id, cloneSprite(s));
    }

    this.history.push(entry);
    if (this.history.length > TIME_TRAVEL_CAPACITY) {
      // Materialize history[1] as a full keyframe BEFORE evicting history[0]
      // so the oldest remaining tick in the 600-tick window is always self-contained!
      if (this.history.length > 1 && this.history[1]!.snapshot === null) {
        const promoted = this.reconstructAtHistoryIndex(1);
        if (promoted !== null) {
          this.history[1] = {
            ...this.history[1]!,
            snapshot: promoted,
            spriteDiff: null,
            removedSpriteIds: [],
          };
        }
      }
      this.history.shift();
    }
  }

  private reconstructAtHistoryIndex(targetIndex: number): WorldFullSnapshot | null {
    if (targetIndex < 0 || targetIndex >= this.history.length) return null;
    // Find nearest keyframe <= targetIndex
    let kfIdx = targetIndex;
    while (kfIdx >= 0 && this.history[kfIdx]!.snapshot === null) {
      kfIdx--;
    }
    if (kfIdx < 0) return null;

    const kf = this.history[kfIdx]!.snapshot!;
    const spriteMap = new Map<number, SpriteState>();
    for (let i = 0; i < kf.sprites.length; i++) {
      const s = kf.sprites[i]!;
      spriteMap.set(s.id, cloneSprite(s));
    }

    let lastEntry = this.history[kfIdx]!;
    for (let i = kfIdx + 1; i <= targetIndex; i++) {
      const e = this.history[i]!;
      if (e.snapshot !== null) {
        spriteMap.clear();
        for (let j = 0; j < e.snapshot.sprites.length; j++) {
          const s = e.snapshot.sprites[j]!;
          spriteMap.set(s.id, cloneSprite(s));
        }
      } else {
        for (let j = 0; j < e.removedSpriteIds.length; j++) {
          spriteMap.delete(e.removedSpriteIds[j]!);
        }
        if (e.spriteDiff !== null) {
          for (let j = 0; j < e.spriteDiff.length; j++) {
            const s = e.spriteDiff[j]!;
            spriteMap.set(s.id, cloneSprite(s));
          }
        }
      }
      lastEntry = e;
    }

    const sprites = Array.from(spriteMap.values()).sort((a, b) => a.id - b.id);
    return {
      tick: lastEntry.tick,
      nextSpriteId: lastEntry.nextSpriteId,
      nextTimerId: lastEntry.nextTimerId,
      prngState: lastEntry.prngState,
      score: lastEntry.score,
      usedInputsMask: lastEntry.usedInputsMask,
      camera: lastEntry.camera,
      sprites,
      hud: lastEntry.hudSnapshot.map((h) => ({ ...h })),
      timers: lastEntry.timersSnapshot.map((t) => ({ ...t })),
    };
  }

  /**
   * Deterministically restores sprites, camera, HUD, timers, PRNG state, and score to `targetTick`
   * from the 600-tick ring buffer in `< 2 ms`. Returns `true` if `targetTick` was found.
   */
  rewindToTick(targetTick: number): boolean {
    if (this.history.length === 0) return false;
    // Binary search for targetTick
    let lo = 0;
    let hi = this.history.length - 1;
    let foundIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const t = this.history[mid]!.tick;
      if (t === targetTick) {
        foundIdx = mid;
        break;
      }
      if (t < targetTick) lo = mid + 1;
      else hi = mid - 1;
    }
    if (foundIdx < 0) return false;

    const restored = this.reconstructAtHistoryIndex(foundIdx);
    if (restored === null) return false;

    this._tick = restored.tick;
    this.nextSpriteId = restored.nextSpriteId;
    this.nextTimerId = restored.nextTimerId;
    this.prng.setState(restored.prngState);
    this._score = restored.score;
    this._usedInputsMask = restored.usedInputsMask;
    this.encoder.setUsedInputsMask(this._usedInputsMask);

    this.camX = restored.camera.x;
    this.camY = restored.camera.y;
    this.camZoom = restored.camera.zoom;
    this.camFollowSpriteId = restored.camera.followSpriteId;
    this.camFollowLerp = restored.camera.followLerp;
    this.camShakeAmp = restored.camera.shakeAmp;
    this.camShakeSec = restored.camera.shakeSec;
    this.camShakeOffsetX = restored.camera.shakeOffsetX;
    this.camShakeOffsetY = restored.camera.shakeOffsetY;
    this.cameraDirty = true;

    this.sprites.clear();
    this.prevTickSprites.clear();
    for (let i = 0; i < restored.sprites.length; i++) {
      const s = cloneSprite(restored.sprites[i]!);
      this.sprites.set(s.id, s);
      this.prevTickSprites.set(s.id, cloneSprite(s));
    }

    this.hudItems.clear();
    for (let i = 0; i < restored.hud.length; i++) {
      const h = restored.hud[i]!;
      this.hudItems.set(h.id, { ...h });
    }

    // Restore recurring timers & elapsed counters cleanly
    this.timers.length = 0;
    for (let i = 0; i < restored.timers.length; i++) {
      const ts = restored.timers[i]!;
      if (!ts.active) continue;
      const registered = this.timerRegistry.get(ts.id);
      if (registered !== undefined) {
        registered.elapsedTicks = ts.elapsedTicks;
        this.timers.push(registered);
      }
    }

    // Clear any post-rewind transient queues and timestep accumulator
    this.queuedParticles.length = 0;
    this.queuedSounds.length = 0;
    this.queuedHudUpdates.length = 0;
    this.accumulatorSec = 0;
    this.lastCollisions = [];

    // Truncate future history entries after rewind point
    this.history.length = foundIdx + 1;
    return true;
  }

  // --- Batch Emission ---

  /**
   * Emits the current frame state (`SpriteFrameBatch`, optional `SpriteHitboxDbg`, active `SpriteSpeech`,
   * `SetCamera`, `ParticleBurst`, `HudUpdate`, `PlaySound`) and flushes a zero-copy `CommandBatchPacket`.
   */
  flush(): CommandBatchPacket | null {
    this.encoder.setUsedInputsMask(this._usedInputsMask);

    // 1. Camera update (if dirty)
    if (this.cameraDirty) {
      this.encoder.emitSetCamera(
        this.camX + this.camShakeOffsetX,
        this.camY + this.camShakeOffsetY,
        this.camZoom,
        this.camShakeAmp,
        this.camShakeSec,
      );
      this.cameraDirty = false;
    }

    // 2. Z-sorted SpriteFrameBatch (44 bytes / 11 floats per visible sprite)
    const visibleSprites: SpriteState[] = [];
    for (const s of this.sprites.values()) {
      if (s.visible) visibleSprites.push(s);
    }
    visibleSprites.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.id - b.id));

    const frameRecords: SpriteFrameRecord[] = new Array<SpriteFrameRecord>(visibleSprites.length);
    for (let i = 0; i < visibleSprites.length; i++) {
      const s = visibleSprites[i]!;
      const flags = (s.solid ? 1 : 0) | (s.isClone ? 2 : 0);
      frameRecords[i] = {
        id: s.id,
        assetIdx: s.assetIdx,
        frame: s.frame,
        x: s.x,
        y: s.y,
        rot: s.rotDeg,
        sx: s.sx,
        sy: s.sy,
        alpha: s.alpha,
        z: s.z,
        flags,
      };
    }
    this.encoder.emitSpriteFrameBatch(frameRecords);

    // 3. Optional SpriteHitboxDbg (only when debugHitboxes === true)
    if (this._debugHitboxes) {
      const hitboxes: SpriteHitboxRecord[] = new Array<SpriteHitboxRecord>(visibleSprites.length);
      for (let i = 0; i < visibleSprites.length; i++) {
        const s = visibleSprites[i]!;
        const shape = this.getSpriteCollisionShape(s);
        let shapeKind: SpriteHitboxShapeCodeValue;
        let w: number;
        let h: number;
        let rot = 0;
        if (shape.kind === "circle") {
          shapeKind = SpriteHitboxShapeCode.Circle;
          w = shape.radius * 2;
          h = shape.radius * 2;
        } else if (shape.kind === "obb") {
          shapeKind = SpriteHitboxShapeCode.Obb;
          w = shape.halfW * 2;
          h = shape.halfH * 2;
          rot = s.rotDeg;
        } else {
          shapeKind = SpriteHitboxShapeCode.Aabb;
          w = shape.halfW * 2;
          h = shape.halfH * 2;
        }
        hitboxes[i] = {
          id: s.id,
          shapeKind,
          x: shape.cx,
          y: shape.cy,
          w,
          h,
          rot,
        };
      }
      this.encoder.emitSpriteHitboxDbg(hitboxes);
    }

    // 4. Active speech bubbles
    for (let i = 0; i < visibleSprites.length; i++) {
      const s = visibleSprites[i]!;
      if (s.speechText !== null && s.speechTtlSec > 0) {
        this.encoder.emitSpriteSpeech(s.id, s.speechText, s.speechTtlSec);
      }
    }

    // 5. Queued particle bursts
    for (let i = 0; i < this.queuedParticles.length; i++) {
      const p = this.queuedParticles[i]!;
      this.encoder.emitParticleBurst(p.x, p.y, p.presetId, p.rgba, p.count, p.seed);
    }
    this.queuedParticles.length = 0;

    // 6. Queued HUD updates
    for (let i = 0; i < this.queuedHudUpdates.length; i++) {
      const h = this.queuedHudUpdates[i]!;
      this.encoder.emitHudUpdate(h.hudId, h.kind, h.x, h.y, h.value, h.max, h.rgba, h.text);
    }
    this.queuedHudUpdates.length = 0;

    // 7. Queued sounds
    for (let i = 0; i < this.queuedSounds.length; i++) {
      const s = this.queuedSounds[i]!;
      this.encoder.emitPlaySound(s.presetId, s.freqHz, s.durationMs, s.volume, s.waveKind);
    }
    this.queuedSounds.length = 0;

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

  /**
   * Computes a deterministic 32-bit FNV-1a hash of the current world state
   * (sprites, camera, HUD, score, PRNG state, tick) for determinism assertions.
   */
  computeStateHash(): number {
    let hash = 0x811c9dc5;
    const mixInt = (v: number): void => {
      hash ^= v | 0;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    };
    const mixFloat = (v: number): void => {
      // Quantize to 1e-4 to avoid sub-ULP noise while staying strict
      mixInt(Math.round(v * 10000));
    };

    mixInt(this._tick);
    mixInt(this.prng.getState());
    mixFloat(this._score);
    mixInt(this._usedInputsMask);
    mixFloat(this.camX);
    mixFloat(this.camY);
    mixFloat(this.camZoom);

    const sorted = this.getAllSprites();
    mixInt(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const s = sorted[i]!;
      mixInt(s.id);
      mixInt(s.assetIdx);
      mixInt(s.frame);
      mixFloat(s.x);
      mixFloat(s.y);
      mixFloat(s.vx);
      mixFloat(s.vy);
      mixFloat(s.rotDeg);
      mixFloat(s.sx);
      mixFloat(s.sy);
      mixFloat(s.alpha);
      mixInt(s.z);
      mixInt((s.visible ? 1 : 0) | (s.solid ? 2 : 0) | (s.isClone ? 4 : 0));
    }

    const hudSorted = this.hud.getAll();
    mixInt(hudSorted.length);
    for (let i = 0; i < hudSorted.length; i++) {
      const h = hudSorted[i]!;
      mixInt(h.id);
      mixInt(h.kind);
      mixFloat(h.value);
      mixFloat(h.max);
      mixInt(h.rgba);
    }

    return hash >>> 0;
  }
}
