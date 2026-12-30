import {
  StageMode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, parseColor } from "./color.js";
import {
  CommandBatchEncoder,
  GridDirection,
  GridItemActionCode,
  GridSensorKindCode,
  GridTileCode,
  StageOriginKind,
  type GridDirectionValue,
  type GridTileCodeValue,
} from "./command-encoder.js";

export const GRID_WORLD_MAX_DIM = 128;

export type GridWorldTheme = "meadow" | "space" | "dungeon" | "clean";

export type GridTileName =
  | "floor"
  | "wall"
  | "goal"
  | "water"
  | "item"
  | "start"
  | "visited"
  | "path";

export type GridDirectionName = "north" | "east" | "south" | "west";

export interface GridCellSpec {
  readonly tile: GridTileName;
  readonly items?: number;
  readonly marked?: boolean;
  readonly heat?: number | null;
  readonly label?: string | null;
  readonly arrow?: GridDirectionName | null;
}

export interface GridActorSpec {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly dir: GridDirectionName;
  readonly skin?: string;
  readonly inventory?: number;
}

export interface GridWorldVariantSpec {
  readonly id: string;
  readonly title?: string;
  readonly hidden?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly cells: readonly string[] | readonly GridCellSpec[];
  readonly actors: readonly GridActorSpec[];
}

export interface GridWorldDocument {
  readonly schema: "oide.gridworld.v1";
  readonly title?: string;
  readonly cols: number;
  readonly rows: number;
  readonly theme: GridWorldTheme;
  readonly cells: readonly GridCellSpec[];
  readonly actors: readonly GridActorSpec[];
  readonly variants?: readonly GridWorldVariantSpec[];
}

export class GridWorldValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GridWorldValidationError";
  }
}

const VALID_THEMES = new Set<string>(["meadow", "space", "dungeon", "clean"]);

const TILE_NAME_TO_CODE: Readonly<Record<GridTileName, GridTileCodeValue>> = {
  floor: GridTileCode.Floor,
  wall: GridTileCode.Wall,
  goal: GridTileCode.Goal,
  water: GridTileCode.Water,
  item: GridTileCode.Item,
  start: GridTileCode.Start,
  visited: GridTileCode.Visited,
  path: GridTileCode.Path,
};

const CODE_TO_TILE_NAME: Readonly<Record<GridTileCodeValue, GridTileName>> = {
  [GridTileCode.Floor]: "floor",
  [GridTileCode.Wall]: "wall",
  [GridTileCode.Goal]: "goal",
  [GridTileCode.Water]: "water",
  [GridTileCode.Item]: "item",
  [GridTileCode.Start]: "start",
  [GridTileCode.Visited]: "visited",
  [GridTileCode.Path]: "path",
};

const DIR_NAME_TO_CODE: Readonly<Record<GridDirectionName, GridDirectionValue>> = {
  north: GridDirection.North,
  east: GridDirection.East,
  south: GridDirection.South,
  west: GridDirection.West,
};

const CODE_TO_DIR_NAME: Readonly<Record<GridDirectionValue, GridDirectionName>> = {
  [GridDirection.North]: "north",
  [GridDirection.East]: "east",
  [GridDirection.South]: "south",
  [GridDirection.West]: "west",
};

const DIR_DELTAS: Readonly<Record<GridDirectionValue, readonly [number, number]>> = {
  [GridDirection.North]: [0, -1],
  [GridDirection.East]: [1, 0],
  [GridDirection.South]: [0, 1],
  [GridDirection.West]: [-1, 0],
};

export function tileNameToCode(tile: GridTileName): GridTileCodeValue {
  return TILE_NAME_TO_CODE[tile];
}

export function tileCodeToName(code: GridTileCodeValue): GridTileName {
  return CODE_TO_TILE_NAME[code] ?? "floor";
}

export function directionNameToCode(dir: GridDirectionName): GridDirectionValue {
  return DIR_NAME_TO_CODE[dir];
}

export function directionCodeToName(code: GridDirectionValue): GridDirectionName {
  return CODE_TO_DIR_NAME[code] ?? "east";
}

function parseAsciiChar(ch: string, row: number, col: number): GridCellSpec {
  switch (ch) {
    case ".":
    case " ":
      return { tile: "floor" };
    case "#":
      return { tile: "wall" };
    case "G":
    case "g":
      return { tile: "goal" };
    case "~":
      return { tile: "water" };
    case "*":
    case "I":
      return { tile: "floor", items: 1 };
    case "S":
      return { tile: "start" };
    case "M":
      return { tile: "floor", marked: true };
    default:
      throw new GridWorldValidationError(
        `Invalid ASCII tile '${ch}' at (${col}, ${row}). Allowed: '.', '#', 'G', '~', '*', 'S', 'M'.`,
      );
  }
}

function parseDirection(raw: unknown, context: string): GridDirectionName {
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "north" || lower === "n") return "north";
    if (lower === "east" || lower === "e") return "east";
    if (lower === "south" || lower === "s") return "south";
    if (lower === "west" || lower === "w") return "west";
  } else if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 3) {
    return CODE_TO_DIR_NAME[raw as GridDirectionValue];
  }
  throw new GridWorldValidationError(`Invalid direction '${String(raw)}' in ${context}.`);
}

function parseTileName(raw: unknown, context: string): GridTileName {
  if (typeof raw === "string" && Object.hasOwn(TILE_NAME_TO_CODE, raw)) {
    return raw as GridTileName;
  }
  throw new GridWorldValidationError(`Invalid tile '${String(raw)}' in ${context}.`);
}

function parseCells(
  rawCells: unknown,
  cols: number,
  rows: number,
  context: string,
): GridCellSpec[] {
  if (!Array.isArray(rawCells) || rawCells.length === 0) {
    throw new GridWorldValidationError(`${context}: 'cells' must be a non-empty array.`);
  }

  // Case 1: ASCII rows (string[])
  if (typeof rawCells[0] === "string") {
    if (rawCells.length !== rows) {
      throw new GridWorldValidationError(
        `${context}: ASCII cell row count (${rawCells.length}) does not match rows (${rows}).`,
      );
    }
    const result: GridCellSpec[] = [];
    for (let y = 0; y < rows; y++) {
      const line = rawCells[y];
      if (typeof line !== "string" || line.length !== cols) {
        throw new GridWorldValidationError(
          `${context}: ASCII row ${y} length (${typeof line === "string" ? line.length : "non-string"}) does not match cols (${cols}).`,
        );
      }
      for (let x = 0; x < cols; x++) {
        result.push(parseAsciiChar(line[x]!, y, x));
      }
    }
    return result;
  }

  // Case 2: Flat array of GridCellSpec objects
  if (rawCells.length !== cols * rows) {
    throw new GridWorldValidationError(
      `${context}: flat 'cells' length (${rawCells.length}) must equal cols * rows (${cols * rows}).`,
    );
  }
  const result: GridCellSpec[] = [];
  for (let i = 0; i < rawCells.length; i++) {
    const item = rawCells[i];
    if (typeof item !== "object" || item === null) {
      throw new GridWorldValidationError(`${context}: cell[${i}] must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    const tile = parseTileName(obj["tile"], `${context}.cells[${i}]`);
    const items =
      obj["items"] !== undefined
        ? typeof obj["items"] === "number" && Number.isInteger(obj["items"]) && obj["items"] >= 0
          ? obj["items"]
          : (() => {
              throw new GridWorldValidationError(
                `${context}.cells[${i}].items must be a non-negative integer.`,
              );
            })()
        : tile === "item"
          ? 1
          : 0;
    const marked = obj["marked"] !== undefined ? Boolean(obj["marked"]) : false;
    const heat =
      typeof obj["heat"] === "number" && Number.isFinite(obj["heat"])
        ? Math.max(0, Math.min(1, obj["heat"]))
        : null;
    const label = typeof obj["label"] === "string" ? obj["label"] : null;
    const arrow =
      obj["arrow"] !== undefined && obj["arrow"] !== null
        ? parseDirection(obj["arrow"], `${context}.cells[${i}].arrow`)
        : null;
    result.push({
      tile: tile === "item" ? "floor" : tile,
      ...(items > 0 ? { items } : {}),
      ...(marked ? { marked } : {}),
      ...(heat !== null ? { heat } : {}),
      ...(label !== null ? { label } : {}),
      ...(arrow !== null ? { arrow } : {}),
    });
  }
  return result;
}

function parseActors(
  rawActors: unknown,
  cols: number,
  rows: number,
  cells: readonly GridCellSpec[],
  context: string,
): GridActorSpec[] {
  if (!Array.isArray(rawActors)) {
    throw new GridWorldValidationError(`${context}: 'actors' must be an array.`);
  }
  const seenIds = new Set<string>();
  const result: GridActorSpec[] = [];
  for (let i = 0; i < rawActors.length; i++) {
    const raw = rawActors[i];
    if (typeof raw !== "object" || raw === null) {
      throw new GridWorldValidationError(`${context}.actors[${i}] must be an object.`);
    }
    const obj = raw as Record<string, unknown>;
    const id =
      typeof obj["id"] === "string" && obj["id"].trim().length > 0
        ? obj["id"].trim()
        : typeof obj["id"] === "number" && Number.isInteger(obj["id"])
          ? String(obj["id"])
          : (() => {
              throw new GridWorldValidationError(`${context}.actors[${i}].id is required.`);
            })();
    if (seenIds.has(id)) {
      throw new GridWorldValidationError(`${context}: duplicate actor id '${id}'.`);
    }
    seenIds.add(id);

    const x = obj["x"];
    const y = obj["y"];
    if (
      typeof x !== "number" ||
      !Number.isInteger(x) ||
      typeof y !== "number" ||
      !Number.isInteger(y)
    ) {
      throw new GridWorldValidationError(
        `${context}.actors[${i}] coordinates (x, y) must be integers.`,
      );
    }
    if (x < 0 || x >= cols || y < 0 || y >= rows) {
      throw new GridWorldValidationError(
        `${context}.actors[${i}] (${id}) is out of bounds at (${x}, ${y}) for ${cols}x${rows} grid.`,
      );
    }
    const cell = cells[y * cols + x]!;
    if (cell.tile === "wall" || cell.tile === "water") {
      throw new GridWorldValidationError(
        `${context}.actors[${i}] (${id}) cannot spawn on blocked tile '${cell.tile}' at (${x}, ${y}).`,
      );
    }
    const dir = parseDirection(obj["dir"] ?? "east", `${context}.actors[${i}].dir`);
    const skin = typeof obj["skin"] === "string" && obj["skin"].length > 0 ? obj["skin"] : "robot";
    const inventory =
      typeof obj["inventory"] === "number" && Number.isInteger(obj["inventory"]) && obj["inventory"] >= 0
        ? obj["inventory"]
        : 0;
    result.push({ id, x, y, dir, skin, inventory });
  }
  return result;
}

function validateDimension(value: unknown, name: string, context: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > GRID_WORLD_MAX_DIM) {
    throw new GridWorldValidationError(
      `${context}: '${name}' must be an integer between 1 and ${GRID_WORLD_MAX_DIM} (got ${String(value)}).`,
    );
  }
  return value;
}

/**
 * Strictly parses and validates an `oide.gridworld.v1` JSON string or object.
 */
export function parseGridWorldV1(input: unknown): GridWorldDocument {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch (err) {
      throw new GridWorldValidationError(
        `Invalid GridWorld JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (typeof raw !== "object" || raw === null) {
    throw new GridWorldValidationError("GridWorld document must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schema"] !== "oide.gridworld.v1") {
    throw new GridWorldValidationError(
      `Unsupported GridWorld schema '${String(obj["schema"])}'; expected 'oide.gridworld.v1'.`,
    );
  }

  const cols = validateDimension(obj["cols"], "cols", "root");
  const rows = validateDimension(obj["rows"], "rows", "root");
  const rawTheme = obj["theme"] ?? "clean";
  if (typeof rawTheme !== "string" || !VALID_THEMES.has(rawTheme)) {
    throw new GridWorldValidationError(
      `Invalid theme '${String(rawTheme)}'. Expected one of: meadow, space, dungeon, clean.`,
    );
  }
  const theme = rawTheme as GridWorldTheme;
  const cells = parseCells(obj["cells"], cols, rows, "root");
  const actors = parseActors(obj["actors"] ?? [], cols, rows, cells, "root");

  let variants: GridWorldVariantSpec[] | undefined;
  if (obj["variants"] !== undefined) {
    if (!Array.isArray(obj["variants"])) {
      throw new GridWorldValidationError("root: 'variants' must be an array.");
    }
    variants = [];
    for (let i = 0; i < obj["variants"].length; i++) {
      const vRaw = obj["variants"][i];
      if (typeof vRaw !== "object" || vRaw === null) {
        throw new GridWorldValidationError(`variants[${i}] must be an object.`);
      }
      const vObj = vRaw as Record<string, unknown>;
      const id =
        typeof vObj["id"] === "string" && vObj["id"].trim().length > 0
          ? vObj["id"].trim()
          : (() => {
              throw new GridWorldValidationError(`variants[${i}].id is required.`);
            })();
      const vCols = vObj["cols"] !== undefined ? validateDimension(vObj["cols"], "cols", `variants[${i}]`) : cols;
      const vRows = vObj["rows"] !== undefined ? validateDimension(vObj["rows"], "rows", `variants[${i}]`) : rows;
      const vCells = parseCells(vObj["cells"], vCols, vRows, `variants[${i}]`);
      const vActors = parseActors(vObj["actors"] ?? [], vCols, vRows, vCells, `variants[${i}]`);
      const hidden = Boolean(vObj["hidden"]);
      const title = typeof vObj["title"] === "string" ? vObj["title"] : undefined;
      variants.push({
        id,
        ...(title !== undefined ? { title } : {}),
        hidden,
        cols: vCols,
        rows: vRows,
        cells: vCells,
        actors: vActors,
      });
    }
  }

  const title = typeof obj["title"] === "string" ? obj["title"] : undefined;
  return {
    schema: "oide.gridworld.v1",
    ...(title !== undefined ? { title } : {}),
    cols,
    rows,
    theme,
    cells,
    actors,
    ...(variants !== undefined ? { variants } : {}),
  };
}

export interface GridCellState {
  tile: GridTileName;
  items: number;
  marked: boolean;
  heat: number | null;
  label: string | null;
  arrow: GridDirectionName | null;
}

export interface GridActorState {
  readonly numericId: number;
  readonly id: string;
  x: number;
  y: number;
  dir: GridDirectionValue;
  readonly skin: string;
  inventory: number;
  steps: number;
  collisions: number;
}

export interface GridCoord {
  readonly x: number;
  readonly y: number;
}

export interface GridWorldEngineOptions {
  readonly runId?: number;
  readonly maxBatchCommands?: number;
  readonly maxTotalCommands?: number;
  readonly onBatch?: (packet: CommandBatchPacket) => void;
}

/**
 * Actor controller bound to a `GridWorldEngine` instance.
 * Provides 0-ms synchronous sensors (emitting `GridSensorPing`) and wall-safe movement.
 */
export class GridRobot {
  private readonly engine: GridWorldEngine;
  private readonly actor: GridActorState;

  constructor(engine: GridWorldEngine, actor: GridActorState) {
    this.engine = engine;
    this.actor = actor;
  }

  get id(): string {
    return this.actor.id;
  }

  get x(): number {
    return this.actor.x;
  }

  get y(): number {
    return this.actor.y;
  }

  get dir(): GridDirectionName {
    return directionCodeToName(this.actor.dir);
  }

  get inventory(): number {
    return this.actor.inventory;
  }

  get steps(): number {
    return this.actor.steps;
  }

  get collisions(): number {
    return this.actor.collisions;
  }

  move(): boolean {
    return this.engine._actorMove(this.actor);
  }

  turnLeft(): this {
    this.engine._actorTurn(this.actor, -1);
    return this;
  }

  turnRight(): this {
    this.engine._actorTurn(this.actor, 1);
    return this;
  }

  pickUp(): boolean {
    return this.engine._actorPickUp(this.actor);
  }

  putDown(): boolean {
    return this.engine._actorPutDown(this.actor);
  }

  mark(): this {
    this.engine._actorSetMark(this.actor, true);
    return this;
  }

  unmark(): this {
    this.engine._actorSetMark(this.actor, false);
    return this;
  }

  isFrontClear(): boolean {
    return this.engine._actorSenseClear(this.actor, 0, GridSensorKindCode.FrontClear);
  }

  isLeftClear(): boolean {
    return this.engine._actorSenseClear(this.actor, -1, GridSensorKindCode.LeftClear);
  }

  isRightClear(): boolean {
    return this.engine._actorSenseClear(this.actor, 1, GridSensorKindCode.RightClear);
  }

  isOnItem(): boolean {
    return this.engine._actorSenseCell(this.actor, GridSensorKindCode.OnItem);
  }

  isOnGoal(): boolean {
    return this.engine._actorSenseCell(this.actor, GridSensorKindCode.OnGoal);
  }

  isMarked(): boolean {
    return this.engine._actorSenseCell(this.actor, GridSensorKindCode.Marked);
  }
}

/**
 * Layer B: Deterministic 0-DOM GridWorld simulation engine supporting both
 * Actor Mode (Kl. 6–10 robot/maze puzzles) and Cell/Algorithm Mode (Q1/Q2 BFS/DFS).
 */
export class GridWorldEngine {
  readonly cols: number;
  readonly rows: number;
  readonly theme: GridWorldTheme;

  private readonly cells: GridCellState[];
  private readonly actors = new Map<string, GridActorState>();
  private readonly actorOrder: GridActorState[] = [];
  private readonly encoder: CommandBatchEncoder;
  private readonly flushedPackets: CommandBatchPacket[] = [];
  private readonly onBatchCallback: ((packet: CommandBatchPacket) => void) | undefined;

  private _generation = 0;
  private _sensorPings = 0;
  private _totalCollisions = 0;

  constructor(docInput: GridWorldDocument | unknown, options: GridWorldEngineOptions = {}) {
    const doc = parseGridWorldV1(docInput);
    this.cols = doc.cols;
    this.rows = doc.rows;
    this.theme = doc.theme;
    this.onBatchCallback = options.onBatch;

    this.cells = doc.cells.map((c) => ({
      tile: c.tile,
      items: c.items ?? 0,
      marked: c.marked ?? false,
      heat: c.heat ?? null,
      label: c.label ?? null,
      arrow: c.arrow ?? null,
    }));

    this.encoder = new CommandBatchEncoder({
      runId: options.runId ?? 1,
      mode: StageMode.GridWorld,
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

    this.encoder.emitInitStage(
      StageMode.GridWorld,
      this.cols * 48,
      this.rows * 48,
      StageOriginKind.TopLeftMatrix,
      parseColor(OKABE_ITO_PALETTE.WHITE),
    );
    this.encoder.emitGridInit(
      this.cols,
      this.rows,
      this.theme,
      this.cells.map((c) => (c.items > 0 && c.tile === "floor" ? GridTileCode.Item : tileNameToCode(c.tile))),
    );

    // Emit initial overlays (markers, extra/non-floor items, heat, labels, arrows) if present in document
    for (let y = 0; y < this.rows; y++) {
      for (let x = 0; x < this.cols; x++) {
        const cell = this.cells[y * this.cols + x]!;
        const initialEncodedItems = cell.items > 0 && cell.tile === "floor" ? 1 : 0;
        for (let k = initialEncodedItems; k < cell.items; k++) {
          this.encoder.emitGridItemChange(x, y, "item", GridItemActionCode.Drop);
        }
        if (cell.marked) {
          this.encoder.emitGridItemChange(x, y, "marker", GridItemActionCode.MarkerSet);
        }
        if (cell.heat !== null || cell.label !== null || cell.arrow !== null) {
          this.encoder.emitGridSetCell(
            x,
            y,
            tileNameToCode(cell.tile),
            cell.heat,
            cell.label,
            cell.arrow !== null ? directionNameToCode(cell.arrow) : null,
          );
        }
      }
    }

    for (let i = 0; i < doc.actors.length; i++) {
      const a = doc.actors[i]!;
      const state: GridActorState = {
        numericId: i,
        id: a.id,
        x: a.x,
        y: a.y,
        dir: directionNameToCode(a.dir),
        skin: a.skin ?? "robot",
        inventory: a.inventory ?? 0,
        steps: 0,
        collisions: 0,
      };
      this.actors.set(state.id, state);
      this.actorOrder.push(state);
      this.encoder.emitGridActorSpawn(state.numericId, state.x, state.y, state.dir, state.skin);
    }
  }

  get generation(): number {
    return this._generation;
  }

  get sensorPings(): number {
    return this._sensorPings;
  }

  get totalCollisions(): number {
    return this._totalCollisions;
  }

  /** Sequence number of the most recently encoded stage command. */
  get currentSeq(): number {
    return this.encoder.lastSeq;
  }

  setSourceAnchor(
    anchor: (Omit<SourceAnchor, "sourceId"> & { readonly sourceId?: number }) | null,
  ): this {
    this.encoder.setSourceAnchor(anchor);
    return this;
  }

  /**
   * Returns a `GridRobot` controller for the given actor ID (defaults to the first actor).
   */
  robot(actorId?: string): GridRobot {
    const actor = actorId !== undefined ? this.actors.get(actorId) : this.actorOrder[0];
    if (actor === undefined) {
      throw new Error(
        actorId !== undefined
          ? `GridWorld actor '${actorId}' not found.`
          : "GridWorld has no actors defined.",
      );
    }
    return new GridRobot(this, actor);
  }

  inBounds(x: number, y: number): boolean {
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < this.cols && y >= 0 && y < this.rows;
  }

  isWalkable(x: number, y: number): boolean {
    if (!this.inBounds(x, y)) return false;
    const cell = this.cells[y * this.cols + x]!;
    return cell.tile !== "wall" && cell.tile !== "water";
  }

  getCell(x: number, y: number): Readonly<GridCellState> {
    if (!this.inBounds(x, y)) {
      throw new RangeError(`GridWorld cell (${x}, ${y}) out of bounds (${this.cols}x${this.rows}).`);
    }
    return this.cells[y * this.cols + x]!;
  }

  // --- Cell / Algorithm Mode (Q1/Q2 BFS/DFS) ---

  /**
   * Returns 4-connected neighbors (North, East, South, West) within grid bounds.
   * By default filters out blocked tiles (`wall`, `water`).
   */
  neighbors4(x: number, y: number, walkableOnly = true): GridCoord[] {
    const coords: GridCoord[] = [];
    const dirs: readonly GridDirectionValue[] = [
      GridDirection.North,
      GridDirection.East,
      GridDirection.South,
      GridDirection.West,
    ];
    for (const d of dirs) {
      const [dx, dy] = DIR_DELTAS[d];
      const nx = x + dx;
      const ny = y + dy;
      if (walkableOnly ? this.isWalkable(nx, ny) : this.inBounds(nx, ny)) {
        coords.push({ x: nx, y: ny });
      }
    }
    return coords;
  }

  setTile(x: number, y: number, tile: GridTileName): this {
    if (!this.inBounds(x, y)) return this;
    const cell = this.cells[y * this.cols + x]!;
    cell.tile = tile;
    this.emitCellUpdate(x, y, cell);
    return this;
  }

  setHeat(x: number, y: number, heat: number | null): this {
    if (!this.inBounds(x, y)) return this;
    const cell = this.cells[y * this.cols + x]!;
    cell.heat = heat !== null && Number.isFinite(heat) ? Math.max(0, Math.min(1, heat)) : null;
    this.emitCellUpdate(x, y, cell);
    return this;
  }

  setLabel(x: number, y: number, label: string | null): this {
    if (!this.inBounds(x, y)) return this;
    const cell = this.cells[y * this.cols + x]!;
    cell.label = label;
    this.emitCellUpdate(x, y, cell);
    return this;
  }

  setArrow(x: number, y: number, dir: GridDirectionName | null): this {
    if (!this.inBounds(x, y)) return this;
    const cell = this.cells[y * this.cols + x]!;
    cell.arrow = dir;
    this.emitCellUpdate(x, y, cell);
    return this;
  }

  /**
   * Commits the current algorithm/automaton generation as a timeline step boundary.
   */
  commitGeneration(): number {
    this._generation++;
    this.encoder.emitStageWait(0);
    return this._generation;
  }

  // --- Batch access ---

  flush(): CommandBatchPacket | null {
    const packet = this.encoder.flush();
    if (packet !== null) {
      this.flushedPackets.push(packet);
      this.onBatchCallback?.(packet);
    }
    return packet;
  }

  getPackets(): readonly CommandBatchPacket[] {
    this.flush();
    return this.flushedPackets.slice();
  }

  // --- Internal actor operations ---

  /** @internal */
  _actorMove(actor: GridActorState): boolean {
    const [dx, dy] = DIR_DELTAS[actor.dir];
    const tx = actor.x + dx;
    const ty = actor.y + dy;
    if (!this.inBounds(tx, ty)) {
      actor.collisions++;
      this._totalCollisions++;
      this.encoder.emitGridCollision(actor.numericId, tx, ty, "boundary");
      return false;
    }
    const target = this.cells[ty * this.cols + tx]!;
    if (target.tile === "wall" || target.tile === "water") {
      actor.collisions++;
      this._totalCollisions++;
      this.encoder.emitGridCollision(actor.numericId, tx, ty, target.tile);
      return false;
    }
    const fx = actor.x;
    const fy = actor.y;
    actor.x = tx;
    actor.y = ty;
    actor.steps++;
    this.encoder.emitGridActorMove(actor.numericId, fx, fy, tx, ty, actor.dir);
    return true;
  }

  /** @internal */
  _actorTurn(actor: GridActorState, delta: -1 | 1): void {
    actor.dir = (((actor.dir + delta) % 4) + 4) % 4 as GridDirectionValue;
    this.encoder.emitGridActorMove(actor.numericId, actor.x, actor.y, actor.x, actor.y, actor.dir);
  }

  /** @internal */
  _actorPickUp(actor: GridActorState): boolean {
    const cell = this.cells[actor.y * this.cols + actor.x]!;
    if (cell.items <= 0) return false;
    cell.items--;
    actor.inventory++;
    this.encoder.emitGridItemChange(actor.x, actor.y, "item", GridItemActionCode.Pick);
    return true;
  }

  /** @internal */
  _actorPutDown(actor: GridActorState): boolean {
    if (actor.inventory <= 0) return false;
    const cell = this.cells[actor.y * this.cols + actor.x]!;
    actor.inventory--;
    cell.items++;
    this.encoder.emitGridItemChange(actor.x, actor.y, "item", GridItemActionCode.Drop);
    return true;
  }

  /** @internal */
  _actorSetMark(actor: GridActorState, marked: boolean): void {
    const cell = this.cells[actor.y * this.cols + actor.x]!;
    cell.marked = marked;
    this.encoder.emitGridItemChange(
      actor.x,
      actor.y,
      "marker",
      marked ? GridItemActionCode.MarkerSet : GridItemActionCode.MarkerClear,
    );
  }

  /** @internal */
  _actorSenseClear(
    actor: GridActorState,
    turnOffset: -1 | 0 | 1,
    sensorKind: (typeof GridSensorKindCode)[keyof typeof GridSensorKindCode],
  ): boolean {
    const checkDir = ((((actor.dir + turnOffset) % 4) + 4) % 4) as GridDirectionValue;
    const [dx, dy] = DIR_DELTAS[checkDir];
    const tx = actor.x + dx;
    const ty = actor.y + dy;
    const clear = this.isWalkable(tx, ty);
    this._sensorPings++;
    this.encoder.emitGridSensorPing(actor.numericId, tx, ty, clear, sensorKind);
    return clear;
  }

  /** @internal */
  _actorSenseCell(
    actor: GridActorState,
    sensorKind: (typeof GridSensorKindCode)[keyof typeof GridSensorKindCode],
  ): boolean {
    const cell = this.cells[actor.y * this.cols + actor.x]!;
    let result = false;
    if (sensorKind === GridSensorKindCode.OnItem) {
      result = cell.items > 0;
    } else if (sensorKind === GridSensorKindCode.OnGoal) {
      result = cell.tile === "goal";
    } else if (sensorKind === GridSensorKindCode.Marked) {
      result = cell.marked;
    }
    this._sensorPings++;
    this.encoder.emitGridSensorPing(actor.numericId, actor.x, actor.y, result, sensorKind);
    return result;
  }

  private emitCellUpdate(x: number, y: number, cell: GridCellState): void {
    this.encoder.emitGridSetCell(
      x,
      y,
      tileNameToCode(cell.tile),
      cell.heat,
      cell.label,
      cell.arrow !== null ? directionNameToCode(cell.arrow) : null,
    );
  }
}
