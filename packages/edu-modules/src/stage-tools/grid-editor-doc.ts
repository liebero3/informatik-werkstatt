/**
 * Isomorphic `oide.gridworld.v1` level editor model and BFS reachability validator.
 * Zero DOM, zero Preact, zero `node:*` imports — safe for WebWorkers, headless graders, and CLI.
 */

import {
  parseGridWorldV1,
  type GridActorSpec,
  type GridCellSpec,
  type GridDirectionName,
  type GridWorldDocument,
  type GridWorldTheme,
} from "@oide/stage/core";

export const GRID_EDITOR_MIN_DIM = 2;
export const GRID_EDITOR_MAX_DIM = 32;

export type GridEditorTool =
  | "floor"
  | "wall"
  | "water"
  | "goal"
  | "item"
  | "marker"
  | "start";

export type GridLevelIssueSeverity = "error" | "warning";

export interface GridLevelIssue {
  readonly severity: GridLevelIssueSeverity;
  readonly code:
    | "invalid-dimensions"
    | "missing-start"
    | "start-out-of-bounds"
    | "start-blocked"
    | "missing-goal"
    | "unreachable-goal"
    | "partially-reachable-goals";
  readonly messageDe: string;
}

export interface GridLevelValidationResult {
  readonly valid: boolean;
  readonly reachableGoals: number;
  readonly totalGoals: number;
  readonly issues: readonly GridLevelIssue[];
}

function clampGridDim(value: number): number {
  if (!Number.isFinite(value)) {
    return 8;
  }
  return Math.max(GRID_EDITOR_MIN_DIM, Math.min(GRID_EDITOR_MAX_DIM, Math.floor(value)));
}

/**
 * Creates a clean empty `oide.gridworld.v1` level with a robot start at `(0, 0)`
 * and a goal at `(cols - 1, rows - 1)`.
 */
export function createEmptyGridLevel(
  cols = 8,
  rows = 6,
  theme: GridWorldTheme = "clean",
): GridWorldDocument {
  const c = clampGridDim(cols);
  const r = clampGridDim(rows);
  const cells: GridCellSpec[] = new Array<GridCellSpec>(c * r);
  for (let i = 0; i < cells.length; i += 1) {
    cells[i] = { tile: "floor" };
  }
  cells[0] = { tile: "start" };
  cells[c * r - 1] = { tile: "goal" };

  return {
    schema: "oide.gridworld.v1",
    title: "Neues Level",
    cols: c,
    rows: r,
    theme,
    cells,
    actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
  };
}

/**
 * Creates a solvable 8x6 starter maze level with walls, water, items, and a marker.
 */
export function createStarterMazeLevel(): GridWorldDocument {
  const cols = 8;
  const rows = 6;
  const cells: GridCellSpec[] = [
    // Row 0
    { tile: "start" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" },
    { tile: "floor", items: 1 }, { tile: "floor" }, { tile: "wall" }, { tile: "goal" },
    // Row 1
    { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" },
    { tile: "wall" }, { tile: "floor" }, { tile: "wall" }, { tile: "floor" },
    // Row 2
    { tile: "floor" }, { tile: "floor", items: 1 }, { tile: "floor" }, { tile: "floor" },
    { tile: "water" }, { tile: "floor", marked: true }, { tile: "floor" }, { tile: "floor" },
    // Row 3
    { tile: "floor" }, { tile: "wall" }, { tile: "wall" }, { tile: "floor" },
    { tile: "water" }, { tile: "wall" }, { tile: "wall" }, { tile: "floor" },
    // Row 4
    { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" },
    { tile: "floor" }, { tile: "floor" }, { tile: "floor" }, { tile: "floor" },
    // Row 5
    { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" },
    { tile: "wall" }, { tile: "wall" }, { tile: "wall" }, { tile: "wall" },
  ];

  return {
    schema: "oide.gridworld.v1",
    title: "Starter-Labyrinth",
    cols,
    rows,
    theme: "clean",
    cells,
    actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
  };
}

/**
 * Pure immutable tool application on a GridWorld cell.
 * Guarantees a single `"start"` position and keeps the primary robot actor synchronized.
 */
export function setGridCellTool(
  spec: GridWorldDocument,
  x: number,
  y: number,
  tool: GridEditorTool,
  actorDir?: GridDirectionName,
): GridWorldDocument {
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    x >= spec.cols ||
    y < 0 ||
    y >= spec.rows
  ) {
    return spec;
  }

  const offset = y * spec.cols + x;
  const nextCells: GridCellSpec[] = spec.cells.slice();
  let nextActors: readonly GridActorSpec[] = spec.actors;

  if (tool === "start") {
    // Enforce single-start invariant: demote any previous start tile to floor
    for (let i = 0; i < nextCells.length; i += 1) {
      const cell = nextCells[i]!;
      if (cell.tile === "start" && i !== offset) {
        nextCells[i] = {
          tile: "floor",
          ...(cell.items ? { items: cell.items } : {}),
          ...(cell.marked ? { marked: cell.marked } : {}),
        };
      }
    }
    nextCells[offset] = { tile: "start" };

    const primary = spec.actors[0];
    const dir: GridDirectionName = actorDir ?? primary?.dir ?? "east";
    const updatedPrimary: GridActorSpec = {
      id: primary?.id ?? "bot",
      x,
      y,
      dir,
      skin: primary?.skin ?? "robot",
      ...(primary?.inventory !== undefined ? { inventory: primary.inventory } : {}),
    };
    nextActors = [updatedPrimary, ...spec.actors.slice(1)];
  } else if (tool === "floor") {
    nextCells[offset] = { tile: "floor" };
  } else if (tool === "wall") {
    nextCells[offset] = { tile: "wall" };
  } else if (tool === "water") {
    nextCells[offset] = { tile: "water" };
  } else if (tool === "goal") {
    nextCells[offset] = { tile: "goal" };
  } else if (tool === "item") {
    const prev = nextCells[offset]!;
    const baseTile = prev.tile === "wall" || prev.tile === "water" ? "floor" : prev.tile;
    nextCells[offset] = {
      tile: baseTile,
      items: 1,
      ...(prev.marked ? { marked: true } : {}),
    };
  } else if (tool === "marker") {
    const prev = nextCells[offset]!;
    const baseTile = prev.tile === "wall" || prev.tile === "water" ? "floor" : prev.tile;
    nextCells[offset] = {
      tile: baseTile,
      marked: true,
      ...(prev.items ? { items: prev.items } : {}),
    };
  }

  return {
    ...spec,
    cells: nextCells,
    actors: nextActors,
  };
}

/**
 * Pure immutable update of the primary robot actor's facing direction.
 */
export function setGridActorDirection(
  spec: GridWorldDocument,
  dir: GridDirectionName,
): GridWorldDocument {
  if (spec.actors.length === 0) {
    const startIdx = spec.cells.findIndex((c) => c.tile === "start");
    const sx = startIdx >= 0 ? startIdx % spec.cols : 0;
    const sy = startIdx >= 0 ? Math.floor(startIdx / spec.cols) : 0;
    return {
      ...spec,
      actors: [{ id: "bot", x: sx, y: sy, dir, skin: "robot" }],
    };
  }
  const primary = spec.actors[0]!;
  if (primary.dir === dir) {
    return spec;
  }
  return {
    ...spec,
    actors: [{ ...primary, dir }, ...spec.actors.slice(1)],
  };
}

/**
 * Pure immutable theme update for a GridWorld level.
 */
export function setGridTheme(
  spec: GridWorldDocument,
  theme: GridWorldTheme,
): GridWorldDocument {
  if (spec.theme === theme) {
    return spec;
  }
  return { ...spec, theme };
}

/**
 * Pure immutable resize of a GridWorld level (clamped to `2..32`).
 * Preserves existing cells within the overlapping rectangle and clamps actors inside bounds.
 */
export function resizeGridLevel(
  spec: GridWorldDocument,
  newCols: number,
  newRows: number,
): GridWorldDocument {
  const c = clampGridDim(newCols);
  const r = clampGridDim(newRows);
  if (c === spec.cols && r === spec.rows) {
    return spec;
  }

  const nextCells: GridCellSpec[] = new Array<GridCellSpec>(c * r);
  for (let y = 0; y < r; y += 1) {
    for (let x = 0; x < c; x += 1) {
      if (x < spec.cols && y < spec.rows) {
        nextCells[y * c + x] = spec.cells[y * spec.cols + x]!;
      } else {
        nextCells[y * c + x] = { tile: "floor" };
      }
    }
  }

  const nextActors: GridActorSpec[] = spec.actors.map((actor) => ({
    ...actor,
    x: Math.max(0, Math.min(c - 1, actor.x)),
    y: Math.max(0, Math.min(r - 1, actor.y)),
  }));

  // Ensure single start tile matches primary actor if primary actor exists
  const primary = nextActors[0];
  if (primary !== undefined) {
    const pOffset = primary.y * c + primary.x;
    for (let i = 0; i < nextCells.length; i += 1) {
      if (nextCells[i]!.tile === "start" && i !== pOffset) {
        nextCells[i] = { tile: "floor" };
      }
    }
    const targetCell = nextCells[pOffset]!;
    if (targetCell.tile === "wall" || targetCell.tile === "water" || targetCell.tile !== "start") {
      nextCells[pOffset] = {
        tile: "start",
        ...(targetCell.items ? { items: targetCell.items } : {}),
        ...(targetCell.marked ? { marked: targetCell.marked } : {}),
      };
    }
  }

  return {
    ...spec,
    cols: c,
    rows: r,
    cells: nextCells,
    actors: nextActors,
  };
}

/**
 * Validates a GridWorld level and runs an iterative 4-connected BFS reachability check
 * from the primary actor / start tile to all `"goal"` tiles.
 */
export function validateGridLevel(spec: GridWorldDocument): GridLevelValidationResult {
  const issues: GridLevelIssue[] = [];
  const { cols, rows, cells, actors } = spec;

  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < GRID_EDITOR_MIN_DIM ||
    cols > GRID_EDITOR_MAX_DIM ||
    rows < GRID_EDITOR_MIN_DIM ||
    rows > GRID_EDITOR_MAX_DIM ||
    cells.length !== cols * rows
  ) {
    issues.push({
      severity: "error",
      code: "invalid-dimensions",
      messageDe: `Ungültige Rastergröße (${cols}×${rows}). Erlaubt sind ${GRID_EDITOR_MIN_DIM} bis ${GRID_EDITOR_MAX_DIM} Felder.`,
    });
    return { valid: false, reachableGoals: 0, totalGoals: 0, issues };
  }

  let totalGoals = 0;
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i]!.tile === "goal") {
      totalGoals += 1;
    }
  }
  if (totalGoals === 0) {
    issues.push({
      severity: "warning",
      code: "missing-goal",
      messageDe: "Hinweis: Es ist noch kein Zielfeld gesetzt.",
    });
  }

  const primary = actors[0];
  let startX: number | null = null;
  let startY: number | null = null;

  if (primary !== undefined) {
    startX = primary.x;
    startY = primary.y;
  } else {
    const startIdx = cells.findIndex((c) => c.tile === "start");
    if (startIdx >= 0) {
      startX = startIdx % cols;
      startY = Math.floor(startIdx / cols);
    }
  }

  if (startX === null || startY === null) {
    issues.push({
      severity: "error",
      code: "missing-start",
      messageDe: "Kein Roboter-Startfeld vorhanden.",
    });
    return { valid: false, reachableGoals: 0, totalGoals, issues };
  }

  if (
    !Number.isInteger(startX) ||
    !Number.isInteger(startY) ||
    startX < 0 ||
    startX >= cols ||
    startY < 0 ||
    startY >= rows
  ) {
    issues.push({
      severity: "error",
      code: "start-out-of-bounds",
      messageDe: "Der Roboter-Start liegt außerhalb des Rasters.",
    });
    return { valid: false, reachableGoals: 0, totalGoals, issues };
  }

  for (let i = 1; i < actors.length; i += 1) {
    const actor = actors[i]!;
    if (
      !Number.isInteger(actor.x) ||
      !Number.isInteger(actor.y) ||
      actor.x < 0 ||
      actor.x >= cols ||
      actor.y < 0 ||
      actor.y >= rows
    ) {
      issues.push({
        severity: "error",
        code: "start-out-of-bounds",
        messageDe: `Akteur '${actor.id}' liegt außerhalb des Rasters.`,
      });
      return { valid: false, reachableGoals: 0, totalGoals, issues };
    }
  }

  const startOffset = startY * cols + startX;
  const startCell = cells[startOffset]!;
  if (startCell.tile === "wall" || startCell.tile === "water") {
    issues.push({
      severity: "error",
      code: "start-blocked",
      messageDe: "Der Roboter-Start liegt auf einer Mauer oder im Wasser.",
    });
    return { valid: false, reachableGoals: 0, totalGoals, issues };
  }

  // Iterative 4-connected BFS from startOffset
  const visited = new Uint8Array(cols * rows);
  const queue = new Int32Array(cols * rows);
  let head = 0;
  let tail = 0;

  visited[startOffset] = 1;
  queue[tail++] = startOffset;

  let reachableGoals = 0;

  while (head < tail) {
    const offset = queue[head++]!;
    if (cells[offset]!.tile === "goal") {
      reachableGoals += 1;
    }

    const cx = offset % cols;
    const cy = (offset - cx) / cols;

    const tryEnqueue = (nx: number, ny: number): void => {
      const nextOff = ny * cols + nx;
      if (visited[nextOff] === 1) {
        return;
      }
      const tile = cells[nextOff]!.tile;
      if (tile === "wall" || tile === "water") {
        return;
      }
      visited[nextOff] = 1;
      queue[tail++] = nextOff;
    };

    if (cx > 0) tryEnqueue(cx - 1, cy);
    if (cx + 1 < cols) tryEnqueue(cx + 1, cy);
    if (cy > 0) tryEnqueue(cx, cy - 1);
    if (cy + 1 < rows) tryEnqueue(cx, cy + 1);
  }

  if (totalGoals > 0 && reachableGoals === 0) {
    issues.push({
      severity: "error",
      code: "unreachable-goal",
      messageDe: "Achtung: Ziel derzeit nicht erreichbar.",
    });
  } else if (totalGoals > 0 && reachableGoals < totalGoals) {
    issues.push({
      severity: "warning",
      code: "partially-reachable-goals",
      messageDe: `Nur ${reachableGoals} von ${totalGoals} Zielfeldern sind vom Start erreichbar.`,
    });
  }

  const valid = issues.every((issue) => issue.severity !== "error");
  return { valid, reachableGoals, totalGoals, issues };
}

/**
 * Serializes a GridWorld level document to canonical JSON.
 */
export function serializeGridLevel(spec: GridWorldDocument): string {
  return JSON.stringify(spec, null, 2);
}

/**
 * Parses and validates a GridWorld level document, enforcing editor bounds (`2..32`).
 */
export function parseGridLevel(raw: string | unknown): GridWorldDocument {
  const doc = parseGridWorldV1(raw);
  if (
    doc.cols < GRID_EDITOR_MIN_DIM ||
    doc.cols > GRID_EDITOR_MAX_DIM ||
    doc.rows < GRID_EDITOR_MIN_DIM ||
    doc.rows > GRID_EDITOR_MAX_DIM
  ) {
    throw new RangeError(
      `GridWorld level dimensions (${doc.cols}x${doc.rows}) must be in ${GRID_EDITOR_MIN_DIM}..${GRID_EDITOR_MAX_DIM}.`,
    );
  }
  return doc;
}
