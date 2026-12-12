import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
  type InputSnapshot,
  type SourceAnchor,
  type StageModeValue,
  type StagePort,
} from "@oide/contracts/stage-protocol";
import {
  decodeCommandBatch,
  type DecodedStageCommand,
  type SpriteFrameRecord,
} from "../core/command-encoder.js";
import {
  GridRobot,
  GridWorldEngine,
  parseGridWorldV1,
  type GridWorldDocument,
  type GridWorldEngineOptions,
} from "../core/grid-engine.js";
import {
  computePixelDiff,
  type PixelBufferLike,
  type PixelDiffResult,
} from "../core/pixel-engine.js";
import {
  PlotEngine,
  parsePlotSceneJson,
  type PlotEngineOptions,
  type PlotScene,
} from "../core/plot-engine.js";
import {
  SpriteWorldEngine,
  type HudItemState,
  type SpriteCollisionEvent,
  type SpriteState,
  type SpriteWorldOptions,
} from "../core/sprite-engine.js";
import {
  TurtleEngine,
  findSegmentAtPoint,
  type TurtleDot,
  type TurtleEngineOptions,
  type TurtlePolygon,
  type TurtleSegment,
  type TurtleTextItem,
} from "../core/turtle-engine.js";

export interface BoundingBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

export interface GridSuiteVariantResult {
  readonly variantId: string;
  readonly title: string;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly steps: number;
  readonly collisions: number;
  readonly sensorPings: number;
  readonly errorMessage?: string;
}

export interface GridSuiteReport {
  readonly allPassed: boolean;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly results: readonly GridSuiteVariantResult[];
}

export interface GridSuiteOptions {
  /** Optional custom predicate; defaults to checking that the primary robot ended on a goal tile. */
  readonly check?: (world: GridWorldEngine, bot: GridRobot) => boolean;
  /** If true, any wall/boundary collision fails the variant. Default false. */
  readonly forbidCollisions?: boolean;
  /** Optional step budget per variant. */
  readonly maxSteps?: number;
}

export interface SpriteScenarioOptions {
  readonly ticks: number;
  readonly seed?: number;
  readonly inputScript?: Readonly<Record<number, Partial<InputSnapshot>>>;
  readonly worldOptions?: Omit<SpriteWorldOptions, "seed" | "onBatch">;
}

export interface SpriteTickCollisionLog {
  readonly tick: number;
  readonly events: readonly SpriteCollisionEvent[];
}

export interface SpriteScenarioReport {
  readonly ticksExecuted: number;
  readonly finalSprites: readonly SpriteState[];
  readonly collisionsLog: readonly SpriteTickCollisionLog[];
  readonly score: number;
  readonly hud: readonly HudItemState[];
  readonly usedInputsMask: number;
  readonly finalSnapshotHash: number;
  readonly stage: HeadlessStage;
}

export interface PixelDiffAssertOptions {
  readonly minMatchRatio?: number;
  readonly maxChannelDiff?: number;
  readonly tolerance?: number;
}

export interface PixelDiffAssertionResult {
  readonly passed: boolean;
  readonly diff: PixelDiffResult;
  readonly reason?: string;
}

export interface PlotSeriesStats {
  readonly label: string;
  readonly kind: string;
  readonly totalPoints: number;
  readonly finitePoints: number;
  readonly gapCount: number;
  readonly minY: number | null;
  readonly maxY: number | null;
  readonly meanY: number | null;
}

export interface PlotScenarioReport {
  readonly scene: PlotScene;
  readonly seriesStats: readonly PlotSeriesStats[];
  readonly stage: HeadlessStage;
}

/**
 * 0-DOM Node-26 / WebWorker headless stage implementing `StagePort`.
 * Records Turtle and GridWorld runs synchronously for deterministic grading assertions.
 */
export class HeadlessStage implements StagePort {
  private _mode: StageModeValue = StageMode.Turtle;
  private _commands: DecodedStageCommand[] = [];
  private _currentSeq = 0;

  private _segments: TurtleSegment[] = [];
  private _polygons: TurtlePolygon[] = [];
  private _dots: TurtleDot[] = [];
  private _texts: TurtleTextItem[] = [];
  private _sensorPings = 0;
  private _collisions = 0;
  private _lastSprites: SpriteFrameRecord[] = [];
  private _lastPlotScene: PlotScene | null = null;
  private _usedInputsMask = 0;

  get mode(): StageModeValue {
    return this._mode;
  }

  get currentSeq(): number {
    return this._currentSeq;
  }

  get totalCommands(): number {
    return this._commands.length;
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

  get sensorPings(): number {
    return this._sensorPings;
  }

  get collisions(): number {
    return this._collisions;
  }

  get lastSprites(): readonly SpriteFrameRecord[] {
    return this._lastSprites;
  }

  get lastPlotScene(): PlotScene | null {
    return this._lastPlotScene;
  }

  get usedInputsMask(): number {
    return this._usedInputsMask;
  }

  // --- StagePort implementation ---

  applyBatch(packet: CommandBatchPacket): void {
    this._mode = packet.mode;
    this._usedInputsMask |= packet.usedInputsMask;
    for (const cmd of decodeCommandBatch(packet)) {
      this._commands.push(cmd);
      this.applyCommand(cmd);
      this._currentSeq = cmd.seq;
    }
  }

  seekToSeq(seq: number): void {
    this.clearDerivedState();
    this._currentSeq = 0;
    for (let i = 0; i < this._commands.length; i++) {
      const cmd = this._commands[i]!;
      if (cmd.seq > seq) break;
      this.applyCommand(cmd);
      this._currentSeq = cmd.seq;
    }
  }

  reset(): void {
    this._commands.length = 0;
    this._currentSeq = 0;
    this.clearDerivedState();
  }

  // --- Turtle Geometry Assertion Helpers ---

  get boundingBox(): BoundingBox | null {
    if (this._segments.length === 0) return null;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < this._segments.length; i++) {
      const s = this._segments[i]!;
      if (s.x1 < minX) minX = s.x1;
      if (s.x2 < minX) minX = s.x2;
      if (s.x1 > maxX) maxX = s.x1;
      if (s.x2 > maxX) maxX = s.x2;
      if (s.y1 < minY) minY = s.y1;
      if (s.y2 < minY) minY = s.y2;
      if (s.y1 > maxY) maxY = s.y1;
      if (s.y2 > maxY) maxY = s.y2;
    }

    return {
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
    };
  }

  get totalPathLength(): number {
    let sum = 0;
    for (let i = 0; i < this._segments.length; i++) {
      const s = this._segments[i]!;
      sum += Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    }
    return sum;
  }

  /**
   * Returns true if the drawn segments form a single contiguous closed polygon
   * with at least 3 edges within `tolerance`.
   */
  isClosedPolygon(tolerance = 1e-2): boolean {
    const segs = this._segments;
    if (segs.length < 3) return false;

    for (let i = 1; i < segs.length; i++) {
      const prev = segs[i - 1]!;
      const curr = segs[i]!;
      if (Math.hypot(curr.x1 - prev.x2, curr.y1 - prev.y2) > tolerance) {
        return false;
      }
    }

    const first = segs[0]!;
    const last = segs[segs.length - 1]!;
    return Math.hypot(last.x2 - first.x1, last.y2 - first.y1) <= tolerance;
  }

  /**
   * Counts distinct vertices in the drawn path (deduplicated within `tolerance`).
   */
  get vertexCount(): number {
    return this.countDistinctVertices(1e-2);
  }

  countDistinctVertices(tolerance = 1e-2): number {
    const unique: { x: number; y: number }[] = [];
    const addPoint = (x: number, y: number): void => {
      for (let i = 0; i < unique.length; i++) {
        const p = unique[i]!;
        if (Math.hypot(p.x - x, p.y - y) <= tolerance) return;
      }
      unique.push({ x, y });
    };

    for (let i = 0; i < this._segments.length; i++) {
      const s = this._segments[i]!;
      addPoint(s.x1, s.y1);
      addPoint(s.x2, s.y2);
    }
    return unique.length;
  }

  /**
   * Returns true if any drawn segment matches `(x1, y1)-(x2, y2)` in either direction within `tol`.
   */
  hasSegmentNear(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    tol = 2,
  ): boolean {
    for (let i = 0; i < this._segments.length; i++) {
      const s = this._segments[i]!;
      const forwardMatch =
        Math.hypot(s.x1 - x1, s.y1 - y1) <= tol &&
        Math.hypot(s.x2 - x2, s.y2 - y2) <= tol;
      if (forwardMatch) return true;

      const reverseMatch =
        Math.hypot(s.x1 - x2, s.y1 - y2) <= tol &&
        Math.hypot(s.x2 - x1, s.y2 - y1) <= tol;
      if (reverseMatch) return true;
    }
    return false;
  }

  /**
   * Reverse Source-Mapping lookup at world coordinates `(worldX, worldY)`.
   */
  hitTestWorld(worldX: number, worldY: number, tolerance = 6): SourceAnchor | null {
    return findSegmentAtPoint(this._segments, worldX, worldY, tolerance);
  }

  // --- Static Synchronous Recording Helpers ---

  static recordTurtle(
    runStudentFn: (turtle: TurtleEngine) => void,
    options: TurtleEngineOptions = {},
  ): { readonly stage: HeadlessStage; readonly turtle: TurtleEngine } {
    const stage = new HeadlessStage();
    const turtle = new TurtleEngine({
      ...options,
      onBatch: (packet) => {
        stage.applyBatch(packet);
        options.onBatch?.(packet);
      },
    });
    runStudentFn(turtle);
    turtle.flush();
    return { stage, turtle };
  }

  static recordGrid(
    docInput: GridWorldDocument | unknown,
    runStudentFn: (world: GridWorldEngine, bot: GridRobot) => void,
    options: GridWorldEngineOptions = {},
  ): { readonly stage: HeadlessStage; readonly world: GridWorldEngine } {
    const stage = new HeadlessStage();
    const world = new GridWorldEngine(docInput, {
      ...options,
      onBatch: (packet) => {
        stage.applyBatch(packet);
        options.onBatch?.(packet);
      },
    });
    const bot = world.robot();
    runStudentFn(world, bot);
    world.flush();
    return { stage, world };
  }

  /**
   * Executes a student GridWorld solution against the main map AND all `variants`
   * (including `hidden: true` anti-hardcoding maps) without leaking hidden map layouts on failure.
   */
  static runGridSuite(
    docInput: GridWorldDocument | unknown,
    runStudentFn: (world: GridWorldEngine, bot: GridRobot) => void,
    options: GridSuiteOptions = {},
  ): GridSuiteReport {
    const doc = parseGridWorldV1(docInput);
    const entries: Array<{
      id: string;
      title: string;
      hidden: boolean;
      mapDoc: GridWorldDocument;
    }> = [
      {
        id: "main",
        title: doc.title ?? "Main Map",
        hidden: false,
        mapDoc: {
          schema: "oide.gridworld.v1",
          ...(doc.title !== undefined ? { title: doc.title } : {}),
          cols: doc.cols,
          rows: doc.rows,
          theme: doc.theme,
          cells: doc.cells,
          actors: doc.actors,
        },
      },
    ];

    if (doc.variants !== undefined) {
      for (const v of doc.variants) {
        entries.push({
          id: v.id,
          title: v.title ?? v.id,
          hidden: Boolean(v.hidden),
          mapDoc: {
            schema: "oide.gridworld.v1",
            ...(v.title !== undefined ? { title: v.title } : {}),
            cols: v.cols ?? doc.cols,
            rows: v.rows ?? doc.rows,
            theme: doc.theme,
            cells: v.cells as GridWorldDocument["cells"],
            actors: v.actors,
          },
        });
      }
    }

    const results: GridSuiteVariantResult[] = [];
    let passedCount = 0;

    for (const entry of entries) {
      let steps = 0;
      let collisions = 0;
      let sensorPings = 0;
      let passed = false;
      let errorMessage: string | undefined;

      try {
        const world = new GridWorldEngine(entry.mapDoc);
        const bot = world.robot();
        runStudentFn(world, bot);
        world.flush();

        steps = bot.steps;
        collisions = world.totalCollisions;
        sensorPings = world.sensorPings;

        const goalOk =
          options.check !== undefined
            ? options.check(world, bot)
            : world.getCell(bot.x, bot.y).tile === "goal";
        const collisionOk = !options.forbidCollisions || collisions === 0;
        const stepOk = options.maxSteps === undefined || steps <= options.maxSteps;

        passed = goalOk && collisionOk && stepOk;
        if (!passed) {
          if (entry.hidden) {
            // Never leak hidden map layout, coordinates, or dimensions!
            errorMessage = !goalOk
              ? `Hidden variant '${entry.id}' did not satisfy the goal condition.`
              : !collisionOk
                ? `Hidden variant '${entry.id}' encountered a collision.`
                : `Hidden variant '${entry.id}' exceeded the step budget.`;
          } else {
            errorMessage = !goalOk
              ? `Variant '${entry.id}' ended at (${bot.x}, ${bot.y}) without reaching the goal.`
              : !collisionOk
                ? `Variant '${entry.id}' had ${collisions} collision(s).`
                : `Variant '${entry.id}' took ${steps} steps (max ${options.maxSteps}).`;
          }
        }
      } catch (err) {
        passed = false;
        errorMessage = entry.hidden
          ? `Hidden variant '${entry.id}' raised a runtime error.`
          : err instanceof Error
            ? err.message
            : String(err);
      }

      if (passed) passedCount++;
      results.push({
        variantId: entry.id,
        title: entry.hidden ? `Hidden (${entry.id})` : entry.title,
        hidden: entry.hidden,
        passed,
        steps,
        collisions,
        sensorPings,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      });
    }

    return {
      allPassed: passedCount === results.length,
      passedCount,
      totalCount: results.length,
      results,
    };
  }

  /**
   * Executes a deterministic 60 Hz SpriteWorld scenario with optional scripted inputs
   * and returns a structured report for headless grading.
   */
  static runSpriteScenario(
    setupAndLoop: (world: SpriteWorldEngine) => ((dt: number, tick: number) => void) | void,
    options: SpriteScenarioOptions,
  ): SpriteScenarioReport {
    const stage = new HeadlessStage();
    const world = new SpriteWorldEngine({
      ...options.worldOptions,
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      onBatch: (packet) => stage.applyBatch(packet),
    });

    const onTick = setupAndLoop(world) ?? undefined;
    const totalTicks = Math.max(0, Math.floor(options.ticks));
    const collisionsLog: SpriteTickCollisionLog[] = [];

    for (let t = 1; t <= totalTicks; t++) {
      const scripted = options.inputScript?.[t];
      if (scripted !== undefined) {
        world.setInput(scripted);
      } else {
        // Keep held keys/axes? Reset edge-triggered keys if no script entry for this tick
      }
      const events = world.stepTick(onTick);
      if (events.length > 0) {
        collisionsLog.push({ tick: t, events: events.slice() });
      }
    }

    world.flush();

    return {
      ticksExecuted: totalTicks,
      finalSprites: world.getAllSprites(),
      collisionsLog,
      score: world.score,
      hud: world.hud.getAll(),
      usedInputsMask: world.usedInputsMask,
      finalSnapshotHash: world.computeStateHash(),
      stage,
    };
  }

  /**
   * Grades an actual RGBA pixel buffer against an expected reference buffer using
   * `computePixelDiff` and optional `minMatchRatio` / `maxChannelDiff` thresholds.
   */
  static assertPixelDiff(
    actual: PixelBufferLike | Uint8ClampedArray,
    expected: PixelBufferLike | Uint8ClampedArray,
    opts: PixelDiffAssertOptions = {},
  ): PixelDiffAssertionResult {
    const diff = computePixelDiff(actual, expected, opts.tolerance ?? 0);
    const minMatchRatio = opts.minMatchRatio ?? 1;
    const maxAllowedDiff = opts.maxChannelDiff;

    const ratioOk = diff.matchRatio >= minMatchRatio;
    const channelOk = maxAllowedDiff === undefined || diff.maxChannelDiff <= maxAllowedDiff;
    const passed = ratioOk && channelOk;

    let reason: string | undefined;
    if (!ratioOk) {
      reason = `Pixel match ratio ${(diff.matchRatio * 100).toFixed(2)}% is below required ${(minMatchRatio * 100).toFixed(2)}%.`;
    } else if (!channelOk) {
      reason = `Max channel difference ${diff.maxChannelDiff} exceeds allowed ${maxAllowedDiff}.`;
    }

    return {
      passed,
      diff,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  /**
   * Executes a deterministic Plot scenario and returns the validated `PlotScene`
   * along with per-series summary statistics for automated grading.
   */
  static runPlotScenario(
    buildPlotFn: (plot: PlotEngine) => void,
    options: PlotEngineOptions = {},
  ): PlotScenarioReport {
    const stage = new HeadlessStage();
    const plot = new PlotEngine({
      ...options,
      onBatch: (packet) => {
        stage.applyBatch(packet);
        options.onBatch?.(packet);
      },
    });
    buildPlotFn(plot);
    const { scene } = plot.commit();

    const seriesStats: PlotSeriesStats[] = scene.series.map((s) => {
      let finitePoints = 0;
      let gapCount = 0;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let sumY = 0;

      for (let i = 0; i < s.points.length; i++) {
        const y = s.points[i]!.y;
        if (y === null || !Number.isFinite(y)) {
          gapCount++;
        } else {
          finitePoints++;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          sumY += y;
        }
      }

      return {
        label: s.label,
        kind: s.kind,
        totalPoints: s.points.length,
        finitePoints,
        gapCount,
        minY: finitePoints > 0 ? minY : null,
        maxY: finitePoints > 0 ? maxY : null,
        meanY: finitePoints > 0 ? sumY / finitePoints : null,
      };
    });

    return { scene, seriesStats, stage };
  }

  private clearDerivedState(): void {
    this._segments.length = 0;
    this._polygons.length = 0;
    this._dots.length = 0;
    this._texts.length = 0;
    this._sensorPings = 0;
    this._collisions = 0;
    this._lastSprites = [];
    this._lastPlotScene = null;
    this._usedInputsMask = 0;
  }

  private applyCommand(cmd: DecodedStageCommand): void {
    switch (cmd.op) {
      case StageOpCode.Clear:
        this._segments.length = 0;
        this._polygons.length = 0;
        this._dots.length = 0;
        this._texts.length = 0;
        break;
      case StageOpCode.TurtleMove:
        if (cmd.penDown) {
          this._segments.push({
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
      case StageOpCode.TurtleFillEnd:
        if (cmd.vertices.length >= 3) {
          this._polygons.push({
            seq: cmd.seq,
            vertices: cmd.vertices,
            rgba: cmd.rgba,
            opacity: cmd.opacity,
            ...(cmd.anchor !== undefined ? { anchor: cmd.anchor } : {}),
          });
        }
        break;
      case StageOpCode.TurtleDot:
        this._dots.push({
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
        this._texts.push({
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
      case StageOpCode.GridSensorPing:
        this._sensorPings++;
        break;
      case StageOpCode.GridCollision:
        this._collisions++;
        break;
      case StageOpCode.SpriteFrameBatch:
        this._lastSprites = cmd.sprites.slice();
        break;
      case StageOpCode.PlotCommit:
        this._lastPlotScene = parsePlotSceneJson(cmd.json);
        break;
      default:
        break;
    }
  }
}
