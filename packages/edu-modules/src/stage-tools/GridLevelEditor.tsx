import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  tileNameToCode,
  type GridDirectionName,
  type GridWorldDocument,
  type GridWorldTheme,
} from "@oide/stage/core";
import { gridTileColor } from "@oide/stage/renderer";
import {
  createStarterMazeLevel,
  resizeGridLevel,
  setGridActorDirection,
  setGridCellTool,
  setGridTheme,
  validateGridLevel,
  type GridEditorTool,
} from "./grid-editor-doc.js";

export interface GridLevelEditorProps {
  /** Initial GridWorld level document. Defaults to the solvable 8x6 starter maze. */
  readonly initialLevel?: GridWorldDocument;
  /** Called whenever the GridWorld document changes. */
  readonly onChange?: (level: GridWorldDocument) => void;
  /** Called when the user clicks "Auf Bühne testen" to preview the level in `<StageViewport>`. */
  readonly onApplyToStage?: (level: GridWorldDocument) => void;
  readonly ariaLabel?: string;
}

const MAX_UNDO_STEPS = 50;
const UI_MIN_DIM = 4;
const UI_MAX_DIM = 20;

const TOUCH_BTN_STYLE = {
  minHeight: "44px",
  minWidth: "44px",
  padding: "6px 10px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "4px",
  fontSize: "0.85rem",
} as const;

const TOOL_BUTTONS: readonly (readonly [GridEditorTool, string, string])[] = [
  ["floor", "Boden", "#f8fafc"],
  ["wall", "Mauer", "#334155"],
  ["water", "Wasser", "#56B4E9"],
  ["goal", "Ziel", "#009E73"],
  ["item", "Gegenstand", "#E69F00"],
  ["marker", "Markierung", "#CC79A7"],
  ["start", "Roboter-Start", "#0072B2"],
];

const DIRECTION_BUTTONS: readonly (readonly [GridDirectionName, string])[] = [
  ["north", "N ↑"],
  ["east", "O →"],
  ["south", "S ↓"],
  ["west", "W ←"],
];

const THEME_OPTIONS: readonly (readonly [GridWorldTheme, string])[] = [
  ["clean", "Clean"],
  ["meadow", "Wiese"],
  ["space", "Weltraum"],
  ["dungeon", "Dungeon"],
];

interface LevelHistoryState {
  readonly past: readonly GridWorldDocument[];
  readonly present: GridWorldDocument;
  readonly future: readonly GridWorldDocument[];
}

function pushLevelHistory(
  state: LevelHistoryState,
  next: GridWorldDocument,
): LevelHistoryState {
  if (next === state.present) {
    return state;
  }
  const past =
    state.past.length >= MAX_UNDO_STEPS
      ? [...state.past.slice(state.past.length - MAX_UNDO_STEPS + 1), state.present]
      : [...state.past, state.present];
  return { past, present: next, future: [] };
}

function directionArrow(dir: GridDirectionName): string {
  switch (dir) {
    case "north":
      return "▲";
    case "east":
      return "▶";
    case "south":
      return "▼";
    case "west":
      return "◀";
  }
}

/**
 * Touch-friendly Preact 11 GridWorld Level Editor (`oide.gridworld.v1`).
 * Supports drag painting, single-start robot placement with direction selector,
 * live BFS reachability validation, 4..20 grid resizing, Undo/Redo, and 1-click stage preview.
 */
export function GridLevelEditor({
  initialLevel,
  onChange,
  onApplyToStage,
  ariaLabel = "GridWorld Level-Editor",
}: GridLevelEditorProps) {
  const [history, setHistory] = useState<LevelHistoryState>(() => ({
    past: [],
    present: initialLevel ?? createStarterMazeLevel(),
    future: [],
  }));
  const level = history.present;

  const [activeTool, setActiveTool] = useState<GridEditorTool>("wall");
  const isPaintingRef = useRef<boolean>(false);
  const strokeBaselineRef = useRef<GridWorldDocument | null>(null);
  const lastCellRef = useRef<string | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const isFirstRenderRef = useRef(true);
  useEffect(() => {
    if (isFirstRenderRef.current) {
      isFirstRenderRef.current = false;
      return;
    }
    onChangeRef.current?.(level);
  }, [level]);

  const validation = useMemo(() => validateGridLevel(level), [level]);
  const primaryActor = level.actors[0];
  const actorDir: GridDirectionName = primaryActor?.dir ?? "east";

  const commitChange = useCallback(
    (updater: (current: GridWorldDocument) => GridWorldDocument) => {
      setHistory((prev) => pushLevelHistory(prev, updater(prev.present)));
    },
    [],
  );

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) {
        return prev;
      }
      const previous = prev.past[prev.past.length - 1]!;
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future].slice(0, MAX_UNDO_STEPS),
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) {
        return prev;
      }
      const next = prev.future[0]!;
      return {
        past: [...prev.past, prev.present].slice(-MAX_UNDO_STEPS),
        present: next,
        future: prev.future.slice(1),
      };
    });
  }, []);

  const paintCell = useCallback(
    (x: number, y: number, isDrag: boolean) => {
      const key = `${x},${y}`;
      if (isDrag && lastCellRef.current === key) {
        return;
      }
      lastCellRef.current = key;
      setHistory((prev) => {
        const next = setGridCellTool(prev.present, x, y, activeTool, actorDir);
        if (next === prev.present) {
          return prev;
        }
        return { ...prev, present: next, future: [] };
      });
    },
    [activeTool, actorDir],
  );

  const finishStroke = useCallback(() => {
    if (!isPaintingRef.current) {
      return;
    }
    isPaintingRef.current = false;
    lastCellRef.current = null;
    const baseline = strokeBaselineRef.current;
    strokeBaselineRef.current = null;
    if (baseline !== null) {
      setHistory((prev) => {
        if (prev.present === baseline) {
          return prev;
        }
        const past =
          prev.past.length >= MAX_UNDO_STEPS
            ? [...prev.past.slice(prev.past.length - MAX_UNDO_STEPS + 1), baseline]
            : [...prev.past, baseline];
        return { ...prev, past };
      });
    }
  }, []);

  const getCellFromPointer = useCallback(
    (event: PointerEvent): readonly [number, number] | null => {
      const container = gridRef.current;
      if (container === null) {
        return null;
      }
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const x = Math.floor(((event.clientX - rect.left) / rect.width) * level.cols);
      const y = Math.floor(((event.clientY - rect.top) / rect.height) * level.rows);
      if (x < 0 || x >= level.cols || y < 0 || y >= level.rows) {
        return null;
      }
      return [x, y];
    },
    [level.cols, level.rows],
  );

  const handleGridPointerDown = useCallback(
    (event: PointerEvent) => {
      event.preventDefault();
      const coords = getCellFromPointer(event);
      if (coords === null) {
        return;
      }
      isPaintingRef.current = true;
      strokeBaselineRef.current = level;
      lastCellRef.current = null;
      try {
        (event.currentTarget as HTMLDivElement).setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture errors in synthetic test environments
      }
      paintCell(coords[0], coords[1], false);
    },
    [getCellFromPointer, level, paintCell],
  );

  const handleGridPointerMove = useCallback(
    (event: PointerEvent) => {
      if (!isPaintingRef.current) {
        return;
      }
      const coords = getCellFromPointer(event);
      if (coords !== null) {
        paintCell(coords[0], coords[1], true);
      }
    },
    [getCellFromPointer, paintCell],
  );

  const handleGridPointerUp = useCallback(
    (event: PointerEvent) => {
      try {
        (event.currentTarget as HTMLDivElement).releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if not captured
      }
      finishStroke();
    },
    [finishStroke],
  );

  const isGoalReachable =
    validation.valid && validation.totalGoals > 0 && validation.reachableGoals === validation.totalGoals;
  const primaryIssue = validation.issues[0];

  return (
    <div
      aria-label={ariaLabel}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "10px",
        height: "100%",
        overflow: "auto",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Tile Palette Toolbar */}
      <div
        role="toolbar"
        aria-label="Kachel-Palette"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
        }}
      >
        {TOOL_BUTTONS.map(([toolId, label, swatch]) => (
          <button
            key={toolId}
            type="button"
            class={`oide-btn${activeTool === toolId ? " oide-btn--primary" : ""}`}
            aria-pressed={activeTool === toolId}
            style={TOUCH_BTN_STYLE}
            onClick={() => setActiveTool(toolId)}
          >
            <span
              aria-hidden="true"
              style={{
                width: "12px",
                height: "12px",
                borderRadius: "3px",
                background:
                  toolId === "floor" || toolId === "wall" || toolId === "water"
                    ? gridTileColor(tileNameToCode(toolId), level.theme)
                    : swatch,
                border: "1px solid rgba(15, 23, 42, 0.35)",
                display: "inline-block",
              }}
            />
            {label}
          </button>
        ))}
      </div>

      {/* Direction, Resize, Theme & Action Controls */}
      <div
        role="toolbar"
        aria-label="Level-Einstellungen"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
          <span style={{ fontSize: "0.84rem" }}>Richtung:</span>
          {DIRECTION_BUTTONS.map(([dir, label]) => (
            <button
              key={dir}
              type="button"
              class={`oide-btn${actorDir === dir ? " oide-btn--primary" : ""}`}
              aria-pressed={actorDir === dir}
              style={TOUCH_BTN_STYLE}
              onClick={() => commitChange((curr) => setGridActorDirection(curr, dir))}
            >
              {label}
            </button>
          ))}
        </div>

        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.84rem" }}>
          <span>Spalten: {level.cols}</span>
          <input
            type="range"
            aria-label="Anzahl Spalten"
            min={UI_MIN_DIM}
            max={UI_MAX_DIM}
            value={level.cols}
            onInput={(e) => {
              const nextCols = Number(e.currentTarget.value);
              commitChange((curr) => resizeGridLevel(curr, nextCols, curr.rows));
            }}
          />
        </label>

        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.84rem" }}>
          <span>Zeilen: {level.rows}</span>
          <input
            type="range"
            aria-label="Anzahl Zeilen"
            min={UI_MIN_DIM}
            max={UI_MAX_DIM}
            value={level.rows}
            onInput={(e) => {
              const nextRows = Number(e.currentTarget.value);
              commitChange((curr) => resizeGridLevel(curr, curr.cols, nextRows));
            }}
          />
        </label>

        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.84rem" }}>
          <span>Thema:</span>
          <select
            aria-label="GridWorld-Thema"
            value={level.theme}
            onChange={(e) =>
              commitChange((curr) => setGridTheme(curr, e.currentTarget.value as GridWorldTheme))
            }
          >
            {THEME_OPTIONS.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          class="oide-btn"
          disabled={history.past.length === 0}
          style={TOUCH_BTN_STYLE}
          onClick={handleUndo}
        >
          ↶ Rückgängig
        </button>
        <button
          type="button"
          class="oide-btn"
          disabled={history.future.length === 0}
          style={TOUCH_BTN_STYLE}
          onClick={handleRedo}
        >
          ↷ Wiederholen
        </button>
        <button
          type="button"
          class="oide-btn"
          style={TOUCH_BTN_STYLE}
          onClick={() => commitChange(() => createStarterMazeLevel())}
        >
          ↺ Starter-Labyrinth
        </button>

        {onApplyToStage !== undefined ? (
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            disabled={!validation.valid}
            style={{ ...TOUCH_BTN_STYLE, marginLeft: "auto" }}
            onClick={() => onApplyToStage(level)}
          >
            ▶ Auf Bühne testen
          </button>
        ) : null}
      </div>

      {/* Live BFS Reachability Status Badge */}
      <div
        role="status"
        aria-live="polite"
        style={{
          padding: "8px 12px",
          borderRadius: "6px",
          fontSize: "0.86rem",
          fontWeight: 600,
          background: isGoalReachable
            ? "rgba(0, 158, 115, 0.16)"
            : validation.valid
              ? "rgba(230, 159, 0, 0.16)"
              : "rgba(213, 94, 0, 0.18)",
          border: `1px solid ${
            isGoalReachable ? "#009E73" : validation.valid ? "#E69F00" : "#D55E00"
          }`,
        }}
      >
        {isGoalReachable
          ? "Ziel vom Start erreichbar ✓"
          : primaryIssue?.messageDe ?? "Achtung: Ziel derzeit nicht erreichbar."}
      </div>

      {/* Interactive Grid Canvas */}
      <div
        ref={gridRef}
        role="grid"
        aria-label={`GridWorld-Raster ${level.cols} mal ${level.rows}`}
        onPointerDown={handleGridPointerDown}
        onPointerMove={handleGridPointerMove}
        onPointerUp={handleGridPointerUp}
        onPointerCancel={finishStroke}
        onLostPointerCapture={finishStroke}
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${level.cols}, minmax(26px, 44px))`,
          gridAutoRows: "minmax(26px, 44px)",
          gap: "2px",
          padding: "6px",
          width: "fit-content",
          maxWidth: "100%",
          background: "#0f172a",
          borderRadius: "8px",
          touchAction: "none",
          userSelect: "none",
          cursor: "crosshair",
        }}
      >
        {level.cells.map((cell, idx) => {
          const x = idx % level.cols;
          const y = Math.floor(idx / level.cols);
          const hasRobot = primaryActor !== undefined && primaryActor.x === x && primaryActor.y === y;

          const bg = gridTileColor(tileNameToCode(cell.tile), level.theme);
          let fg = "#0f172a";
          let glyph = "";

          if (cell.tile === "wall") {
            fg = "#f8fafc";
          } else if (cell.tile === "water") {
            fg = "#0f172a";
            glyph = "~";
          } else if (cell.tile === "goal") {
            fg = "#ffffff";
            glyph = "★";
          } else if (cell.tile === "start") {
            fg = "#0072B2";
          }

          if (hasRobot) {
            glyph = directionArrow(actorDir);
            fg = cell.tile === "wall" || cell.tile === "water" ? "#F0E442" : "#0072B2";
          } else if ((cell.items ?? 0) > 0) {
            glyph = "◆";
            fg = "#D55E00";
          } else if (cell.marked) {
            glyph = "●";
            fg = "#CC79A7";
          }

          return (
            <div
              key={`${x}-${y}`}
              role="gridcell"
              aria-label={`Zelle (${x}, ${y}): ${cell.tile}`}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: "4px",
                background: bg,
                color: fg,
                fontWeight: 700,
                fontSize: "1rem",
                position: "relative",
              }}
            >
              {glyph}
            </div>
          );
        })}
      </div>
    </div>
  );
}
