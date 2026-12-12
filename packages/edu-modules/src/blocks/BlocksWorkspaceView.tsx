import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { SourceAnchor } from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE } from "@oide/stage/core";
import {
  AdaptiveTabBar,
  CloseIcon,
  PlayIcon,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  type AdaptiveTabItem,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import {
  parseBlockProgram,
  serializeBlockProgram,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import {
  BLOCKS_PRESETS,
  getBlocksPreset,
  type BlocksPresetId,
} from "./examples.js";
import { runBlocksProgram } from "./vm.js";
import { emitBlocksToJava, emitBlocksToPython } from "./xray.js";

export interface BlocksWorkspaceViewProps {
  readonly source: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/X-Ray/Variables into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

type InspectorTab = "stage" | "xray" | "vars";
type XRayLanguage = "python" | "java";
type PaletteCategoryFilter = "all" | "motion" | "pen_world" | "control" | "vars";

const PALETTE_CATEGORIES: readonly { readonly id: PaletteCategoryFilter; readonly labelDe: string }[] = [
  { id: "all", labelDe: "Alle" },
  { id: "motion", labelDe: "Bewegung" },
  { id: "pen_world", labelDe: "Stift & Welt" },
  { id: "control", labelDe: "Steuerung" },
  { id: "vars", labelDe: "Variablen" },
];

/** Returns true when viewport height is tight (e.g. phone/tablet landscape <= 520px, Issue #104). */
export function isShortViewportHeight(heightPx: number): boolean {
  return heightPx > 0 && heightPx <= 520;
}

interface PaletteItem {
  readonly labelDe: string;
  readonly category: "motion" | "pen_world" | "control" | "vars";
  readonly color: string;
  readonly create: (id: string) => BlockNode;
}

const CATEGORY_COLORS = {
  motion: OKABE_ITO_PALETTE.BLUE,
  pen_world: OKABE_ITO_PALETTE.BLUISH_GREEN,
  control: OKABE_ITO_PALETTE.ORANGE,
  vars: OKABE_ITO_PALETTE.REDDISH_PURPLE,
} as const;

const COLOR_SWATCHES: readonly { readonly hex: string; readonly labelDe: string }[] = [
  { hex: OKABE_ITO_PALETTE.BLUE, labelDe: "Blau" },
  { hex: OKABE_ITO_PALETTE.VERMILION, labelDe: "Rot-Orange" },
  { hex: OKABE_ITO_PALETTE.BLUISH_GREEN, labelDe: "Grün" },
  { hex: OKABE_ITO_PALETTE.ORANGE, labelDe: "Orange" },
  { hex: OKABE_ITO_PALETTE.REDDISH_PURPLE, labelDe: "Violett" },
  { hex: OKABE_ITO_PALETTE.SKY_BLUE, labelDe: "Himmelblau" },
  { hex: OKABE_ITO_PALETTE.BLACK, labelDe: "Schwarz" },
];

function createBlockId(prefix: string): string {
  const rand = Math.floor(Math.random() * 1_000_000).toString(36);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function cloneBlockWithFreshIds(block: BlockNode): BlockNode {
  const nextId = createBlockId(block.kind);
  switch (block.kind) {
    case "repeat":
      return { ...block, id: nextId, body: block.body.map(cloneBlockWithFreshIds) };
    case "while_do":
      return { ...block, id: nextId, body: block.body.map(cloneBlockWithFreshIds) };
    case "if_else":
      return {
        ...block,
        id: nextId,
        thenBody: block.thenBody.map(cloneBlockWithFreshIds),
        elseBody: block.elseBody.map(cloneBlockWithFreshIds),
      };
    case "turtle_fill":
      return { ...block, id: nextId, body: block.body.map(cloneBlockWithFreshIds) };
    default:
      return { ...block, id: nextId };
  }
}

function getBlockCategoryColor(kind: BlockNode["kind"]): string {
  switch (kind) {
    case "turtle_forward":
    case "turtle_backward":
    case "turtle_turn_right":
    case "turtle_turn_left":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
      return CATEGORY_COLORS.motion;
    case "turtle_pen":
    case "turtle_color":
    case "turtle_width":
    case "turtle_fill":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
      return CATEGORY_COLORS.pen_world;
    case "repeat":
    case "if_else":
    case "while_do":
    case "broadcast":
      return CATEGORY_COLORS.control;
    case "set_var":
    case "change_var":
    case "say":
      return CATEGORY_COLORS.vars;
  }
}

function formatExprSummary(expr: ExprNode): string {
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return `"${expr.value}"`;
    case "boolean":
      return expr.value ? "wahr" : "falsch";
    case "var":
      return expr.name;
    case "unary":
      return expr.op === "not" ? `nicht (${formatExprSummary(expr.arg)})` : `-${formatExprSummary(expr.arg)}`;
    case "binary":
      return `${formatExprSummary(expr.left)} ${expr.op} ${formatExprSummary(expr.right)}`;
    case "sensor":
      switch (expr.sensor) {
        case "grid_front_clear":
          return "vor mir frei?";
        case "grid_left_clear":
          return "links frei?";
        case "grid_right_clear":
          return "rechts frei?";
        case "grid_on_item":
          return "Gegenstand hier?";
        case "grid_on_goal":
          return "am Ziel?";
        case "turtle_x":
          return "Turtle X";
        case "turtle_y":
          return "Turtle Y";
        case "turtle_heading":
          return "Turtle Richtung";
      }
  }
}

function getPaletteForMode(mode: "turtle" | "grid"): readonly PaletteItem[] {
  const commonControl: PaletteItem[] = [
    {
      labelDe: "Wiederhole 4×",
      category: "control",
      color: CATEGORY_COLORS.control,
      create: (id) => ({
        id,
        kind: "repeat",
        times: { kind: "number", value: 4 },
        body: [
          mode === "turtle"
            ? { id: createBlockId("fwd"), kind: "turtle_forward", steps: { kind: "number", value: 60 } }
            : { id: createBlockId("gmove"), kind: "grid_move" },
        ],
      }),
    },
    {
      labelDe: "Wenn / Sonst",
      category: "control",
      color: CATEGORY_COLORS.control,
      create: (id) => ({
        id,
        kind: "if_else",
        cond:
          mode === "grid"
            ? { kind: "sensor", sensor: "grid_front_clear" }
            : { kind: "boolean", value: true },
        thenBody: [],
        elseBody: [],
      }),
    },
    {
      labelDe: "Solange",
      category: "control",
      color: CATEGORY_COLORS.control,
      create: (id) => ({
        id,
        kind: "while_do",
        cond:
          mode === "grid"
            ? { kind: "unary", op: "not", arg: { kind: "sensor", sensor: "grid_on_goal" } }
            : { kind: "boolean", value: false },
        body: [],
      }),
    },
  ];

  const commonVars: PaletteItem[] = [
    {
      labelDe: "Setze Variable",
      category: "vars",
      color: CATEGORY_COLORS.vars,
      create: (id) => ({
        id,
        kind: "set_var",
        name: "laenge",
        value: { kind: "number", value: 50 },
      }),
    },
    {
      labelDe: "Ändere Variable",
      category: "vars",
      color: CATEGORY_COLORS.vars,
      create: (id) => ({
        id,
        kind: "change_var",
        name: "laenge",
        delta: { kind: "number", value: 10 },
      }),
    },
    {
      labelDe: "Sage Text",
      category: "vars",
      color: CATEGORY_COLORS.vars,
      create: (id) => ({
        id,
        kind: "say",
        text: { kind: "string", value: "Hallo!" },
      }),
    },
  ];

  if (mode === "turtle") {
    return [
      {
        labelDe: "Gehe 60 vor",
        category: "motion",
        color: CATEGORY_COLORS.motion,
        create: (id) => ({ id, kind: "turtle_forward", steps: { kind: "number", value: 60 } }),
      },
      {
        labelDe: "Gehe 40 zurück",
        category: "motion",
        color: CATEGORY_COLORS.motion,
        create: (id) => ({ id, kind: "turtle_backward", steps: { kind: "number", value: 40 } }),
      },
      {
        labelDe: "Drehe 90° rechts",
        category: "motion",
        color: CATEGORY_COLORS.motion,
        create: (id) => ({ id, kind: "turtle_turn_right", deg: { kind: "number", value: 90 } }),
      },
      {
        labelDe: "Drehe 60° links",
        category: "motion",
        color: CATEGORY_COLORS.motion,
        create: (id) => ({ id, kind: "turtle_turn_left", deg: { kind: "number", value: 60 } }),
      },
      {
        labelDe: "Stiftfarbe",
        category: "pen_world",
        color: CATEGORY_COLORS.pen_world,
        create: (id) => ({ id, kind: "turtle_color", color: OKABE_ITO_PALETTE.VERMILION }),
      },
      {
        labelDe: "Stift auf/ab",
        category: "pen_world",
        color: CATEGORY_COLORS.pen_world,
        create: (id) => ({ id, kind: "turtle_pen", down: true }),
      },
      {
        labelDe: "Stiftdicke",
        category: "pen_world",
        color: CATEGORY_COLORS.pen_world,
        create: (id) => ({ id, kind: "turtle_width", width: { kind: "number", value: 3 } }),
      },
      ...commonControl,
      ...commonVars,
    ];
  }

  return [
    {
      labelDe: "Schritt vor",
      category: "motion",
      color: CATEGORY_COLORS.motion,
      create: (id) => ({ id, kind: "grid_move" }),
    },
    {
      labelDe: "Links drehen",
      category: "motion",
      color: CATEGORY_COLORS.motion,
      create: (id) => ({ id, kind: "grid_turn_left" }),
    },
    {
      labelDe: "Rechts drehen",
      category: "motion",
      color: CATEGORY_COLORS.motion,
      create: (id) => ({ id, kind: "grid_turn_right" }),
    },
    {
      labelDe: "Aufheben",
      category: "pen_world",
      color: CATEGORY_COLORS.pen_world,
      create: (id) => ({ id, kind: "grid_pick_up" }),
    },
    {
      labelDe: "Ablegen",
      category: "pen_world",
      color: CATEGORY_COLORS.pen_world,
      create: (id) => ({ id, kind: "grid_put_down" }),
    },
    {
      labelDe: "Markieren",
      category: "pen_world",
      color: CATEGORY_COLORS.pen_world,
      create: (id) => ({ id, kind: "grid_mark" }),
    },
    ...commonControl,
    ...commonVars,
  ];
}

function updateBlockInList(
  list: readonly BlockNode[],
  targetId: string,
  updater: (block: BlockNode) => BlockNode,
): readonly BlockNode[] {
  return list.map((b) => {
    if (b.id === targetId) {
      return updater(b);
    }
    switch (b.kind) {
      case "repeat":
        return { ...b, body: updateBlockInList(b.body, targetId, updater) };
      case "while_do":
        return { ...b, body: updateBlockInList(b.body, targetId, updater) };
      case "if_else":
        return {
          ...b,
          thenBody: updateBlockInList(b.thenBody, targetId, updater),
          elseBody: updateBlockInList(b.elseBody, targetId, updater),
        };
      case "turtle_fill":
        return { ...b, body: updateBlockInList(b.body, targetId, updater) };
      default:
        return b;
    }
  });
}

function mutateBlockList(
  list: readonly BlockNode[],
  targetId: string,
  action: "up" | "down" | "duplicate" | "delete",
): readonly BlockNode[] {
  const idx = list.findIndex((b) => b.id === targetId);
  if (idx !== -1) {
    const copy = list.slice();
    if (action === "up" && idx > 0) {
      const tmp = copy[idx - 1]!;
      copy[idx - 1] = copy[idx]!;
      copy[idx] = tmp;
      return copy;
    }
    if (action === "down" && idx < copy.length - 1) {
      const tmp = copy[idx + 1]!;
      copy[idx + 1] = copy[idx]!;
      copy[idx] = tmp;
      return copy;
    }
    if (action === "duplicate") {
      copy.splice(idx + 1, 0, cloneBlockWithFreshIds(copy[idx]!));
      return copy;
    }
    if (action === "delete") {
      copy.splice(idx, 1);
      return copy;
    }
    return copy;
  }

  return list.map((b) => {
    switch (b.kind) {
      case "repeat":
        return { ...b, body: mutateBlockList(b.body, targetId, action) };
      case "while_do":
        return { ...b, body: mutateBlockList(b.body, targetId, action) };
      case "if_else":
        return {
          ...b,
          thenBody: mutateBlockList(b.thenBody, targetId, action),
          elseBody: mutateBlockList(b.elseBody, targetId, action),
        };
      case "turtle_fill":
        return { ...b, body: mutateBlockList(b.body, targetId, action) };
      default:
        return b;
    }
  });
}

function BlockRow({
  block,
  depth,
  highlightedBlockId,
  readOnly,
  onMutate,
  onUpdate,
  onSelect,
}: {
  readonly block: BlockNode;
  readonly depth: number;
  readonly highlightedBlockId: string | null;
  readonly readOnly: boolean;
  readonly onMutate: (blockId: string, action: "up" | "down" | "duplicate" | "delete") => void;
  readonly onUpdate: (blockId: string, updater: (b: BlockNode) => BlockNode) => void;
  readonly onSelect: (blockId: string) => void;
}) {
  const isHighlighted = highlightedBlockId === block.id;
  const accent = getBlockCategoryColor(block.kind);

  const renderNumberInput = (
    expr: ExprNode,
    ariaLabel: string,
    onNumberChange: (nextVal: number) => void,
  ) => {
    if (expr.kind !== "number") {
      return (
        <span
          class="oide-code"
          style={{
            padding: "2px 6px",
            borderRadius: "4px",
            background: "var(--oide-surface)",
            border: "1px solid var(--oide-border)",
          }}
        >
          {formatExprSummary(expr)}
        </span>
      );
    }
    return (
      <input
        type="number"
        aria-label={ariaLabel}
        disabled={readOnly}
        value={expr.value}
        onInput={(e) => {
          const parsed = Number(e.currentTarget.value);
          if (Number.isFinite(parsed)) {
            onNumberChange(parsed);
          }
        }}
        style={{
          width: "68px",
          padding: "4px 6px",
          borderRadius: "4px",
          border: "1px solid var(--oide-border)",
          background: "var(--oide-surface)",
          color: "var(--oide-fg)",
        }}
      />
    );
  };

  const renderBodyLabel = () => {
    switch (block.kind) {
      case "turtle_forward":
        return (
          <>
            <span>Gehe vor</span>
            {renderNumberInput(block.steps, "Schritte vorwärts", (v) =>
              onUpdate(block.id, () => ({ ...block, steps: { kind: "number", value: v } })),
            )}
          </>
        );
      case "turtle_backward":
        return (
          <>
            <span>Gehe zurück</span>
            {renderNumberInput(block.steps, "Schritte rückwärts", (v) =>
              onUpdate(block.id, () => ({ ...block, steps: { kind: "number", value: v } })),
            )}
          </>
        );
      case "turtle_turn_right":
        return (
          <>
            <span>Drehe rechts</span>
            {renderNumberInput(block.deg, "Grad rechts", (v) =>
              onUpdate(block.id, () => ({ ...block, deg: { kind: "number", value: v } })),
            )}
            <span>°</span>
          </>
        );
      case "turtle_turn_left":
        return (
          <>
            <span>Drehe links</span>
            {renderNumberInput(block.deg, "Grad links", (v) =>
              onUpdate(block.id, () => ({ ...block, deg: { kind: "number", value: v } })),
            )}
            <span>°</span>
          </>
        );
      case "turtle_pen":
        return (
          <>
            <span>Stift:</span>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              disabled={readOnly}
              onClick={() => onUpdate(block.id, () => ({ ...block, down: !block.down }))}
            >
              {block.down ? "Abgesetzt (zeichnet)" : "Angehoben"}
            </button>
          </>
        );
      case "turtle_color":
        return (
          <>
            <span>Stiftfarbe</span>
            <select
              aria-label="Stiftfarbe wählen"
              class="oide-select"
              style={{ height: "28px", fontSize: "12px" }}
              disabled={readOnly}
              value={block.color}
              onChange={(e) =>
                onUpdate(block.id, () => ({ ...block, color: e.currentTarget.value }))
              }
            >
              {COLOR_SWATCHES.map((sw) => (
                <option key={sw.hex} value={sw.hex}>
                  {sw.labelDe}
                </option>
              ))}
            </select>
          </>
        );
      case "turtle_width":
        return (
          <>
            <span>Stiftdicke</span>
            {renderNumberInput(block.width, "Stiftdicke", (v) =>
              onUpdate(block.id, () => ({
                ...block,
                width: { kind: "number", value: Math.max(1, v) },
              })),
            )}
            <span>px</span>
          </>
        );
      case "turtle_fill":
        return <span>Füllen ({block.color})</span>;
      case "repeat":
        return (
          <>
            <span>Wiederhole</span>
            {renderNumberInput(block.times, "Wiederholungen", (v) =>
              onUpdate(block.id, () => ({
                ...block,
                times: { kind: "number", value: Math.max(0, Math.floor(v)) },
              })),
            )}
            <span>mal</span>
          </>
        );
      case "if_else":
        return <span>Wenn {formatExprSummary(block.cond)}</span>;
      case "while_do":
        return <span>Solange {formatExprSummary(block.cond)}</span>;
      case "set_var":
        return (
          <>
            <span>Setze</span>
            <strong class="oide-code">{block.name}</strong>
            <span>=</span>
            {renderNumberInput(block.value, `Wert für ${block.name}`, (v) =>
              onUpdate(block.id, () => ({ ...block, value: { kind: "number", value: v } })),
            )}
          </>
        );
      case "change_var":
        return (
          <>
            <span>Ändere</span>
            <strong class="oide-code">{block.name}</strong>
            <span>um</span>
            {renderNumberInput(block.delta, `Änderung für ${block.name}`, (v) =>
              onUpdate(block.id, () => ({ ...block, delta: { kind: "number", value: v } })),
            )}
          </>
        );
      case "say":
        return (
          <>
            <span>Sage</span>
            {block.text.kind === "string" ? (
              <input
                type="text"
                aria-label="Ausgabetext"
                disabled={readOnly}
                value={block.text.value}
                onInput={(e) =>
                  onUpdate(block.id, () => ({
                    ...block,
                    text: { kind: "string", value: e.currentTarget.value },
                  }))
                }
                style={{
                  minWidth: "120px",
                  padding: "4px 6px",
                  borderRadius: "4px",
                  border: "1px solid var(--oide-border)",
                  background: "var(--oide-surface)",
                  color: "var(--oide-fg)",
                }}
              />
            ) : (
              <span class="oide-code">{formatExprSummary(block.text)}</span>
            )}
          </>
        );
      case "broadcast":
        return (
          <span>
            Sende Signal <strong class="oide-code">{block.eventName}</strong>
          </span>
        );
      case "grid_move":
        return <span>Schritt vor</span>;
      case "grid_turn_left":
        return <span>Links drehen</span>;
      case "grid_turn_right":
        return <span>Rechts drehen</span>;
      case "grid_pick_up":
        return <span>Gegenstand aufheben</span>;
      case "grid_put_down":
        return <span>Gegenstand ablegen</span>;
      case "grid_mark":
        return <span>Feld markieren</span>;
    }
  };

  return (
    <div style={{ marginLeft: `${depth * 18}px`, marginBottom: "6px" }}>
      <div
        data-block-id={block.id}
        onClick={() => onSelect(block.id)}
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px",
          padding: "8px 10px",
          minHeight: "44px",
          borderRadius: "8px",
          borderLeft: `6px solid ${accent}`,
          borderTop: isHighlighted ? `2px solid ${accent}` : "1px solid var(--oide-border)",
          borderRight: isHighlighted ? `2px solid ${accent}` : "1px solid var(--oide-border)",
          borderBottom: isHighlighted ? `2px solid ${accent}` : "1px solid var(--oide-border)",
          background: isHighlighted ? "var(--oide-accent-soft)" : "var(--oide-surface-raised)",
          boxShadow: isHighlighted ? `0 0 0 2px ${accent}55` : "none",
          cursor: "pointer",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flex: "1 1 auto", flexWrap: "wrap" }}>
          {renderBodyLabel()}
        </div>

        {!readOnly ? (
          <div style={{ display: "inline-flex", gap: "4px" }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              aria-label="Block nach oben"
              onClick={(e) => {
                e.stopPropagation();
                onMutate(block.id, "up");
              }}
            >
              ↑
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              aria-label="Block nach unten"
              onClick={(e) => {
                e.stopPropagation();
                onMutate(block.id, "down");
              }}
            >
              ↓
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              aria-label="Block duplizieren"
              onClick={(e) => {
                e.stopPropagation();
                onMutate(block.id, "duplicate");
              }}
            >
              ⧉
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--icon"
              aria-label="Block löschen"
              onClick={(e) => {
                e.stopPropagation();
                onMutate(block.id, "delete");
              }}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        ) : null}
      </div>

      {block.kind === "repeat" || block.kind === "while_do" || block.kind === "turtle_fill" ? (
        <div style={{ marginTop: "4px" }}>
          {block.body.map((child) => (
            <BlockRow
              key={child.id}
              block={child}
              depth={depth + 1}
              highlightedBlockId={highlightedBlockId}
              readOnly={readOnly}
              onMutate={onMutate}
              onUpdate={onUpdate}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}

      {block.kind === "if_else" ? (
        <div style={{ marginTop: "4px" }}>
          {block.thenBody.map((child) => (
            <BlockRow
              key={child.id}
              block={child}
              depth={depth + 1}
              highlightedBlockId={highlightedBlockId}
              readOnly={readOnly}
              onMutate={onMutate}
              onUpdate={onUpdate}
              onSelect={onSelect}
            />
          ))}
          {block.elseBody.length > 0 ? (
            <>
              <div
                style={{
                  marginLeft: `${(depth + 1) * 18}px`,
                  fontSize: "0.8rem",
                  fontWeight: 600,
                  opacity: 0.75,
                  marginBottom: "4px",
                }}
              >
                Sonst:
              </div>
              {block.elseBody.map((child) => (
                <BlockRow
                  key={child.id}
                  block={child}
                  depth={depth + 1}
                  highlightedBlockId={highlightedBlockId}
                  readOnly={readOnly}
                  onMutate={onMutate}
                  onUpdate={onUpdate}
                  onSelect={onSelect}
                />
              ))}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Kl. 6 touch-friendly Blocks workspace with Tap-to-Insert palette,
 * deterministic Multi-Fiber AST-VM, synced `<StageViewport>` Time-Travel,
 * Reverse Source-Mapping (click Turtle segment -> highlight block),
 * and live Python/Java 1:1 X-Ray code view.
 */
export function BlocksWorkspaceView({
  source,
  readOnly = false,
  onChange,
  onSecondarySlotChange,
}: BlocksWorkspaceViewProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("stage");
  const [xrayLang, setXrayLang] = useState<XRayLanguage>("python");
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [scrubStep, setScrubStep] = useState<number | null>(null);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? !isShortViewportHeight(window.innerHeight) : true,
  );
  const [paletteCategory, setPaletteCategory] = useState<PaletteCategoryFilter>("all");
  const [recentPaletteLabels, setRecentPaletteLabels] = useState<readonly string[]>([]);
  const blockStackRef = useRef<HTMLDivElement | null>(null);
  const wasShortViewportRef = useRef<boolean>(
    typeof window !== "undefined" ? isShortViewportHeight(window.innerHeight) : false,
  );
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback((tab: InspectorTab, revealOnCompact = true) => {
    setInspectorTab(tab);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
  }, []);

  // Auto-collapse palette when rotating/resizing into a short landscape viewport (#104)
  // without causing idle re-renders or fighting manual toggles.
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleResize = () => {
      const shortNow = isShortViewportHeight(window.innerHeight);
      if (shortNow !== wasShortViewportRef.current) {
        wasShortViewportRef.current = shortNow;
        if (shortNow) {
          setPaletteOpen(false);
        }
      }
    };
    window.addEventListener("resize", handleResize, { passive: true });
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  const scrollBlockIntoView = useCallback((blockId: string) => {
    const scroll = () => {
      const root = blockStackRef.current;
      if (root === null) return;
      const escapedId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(blockId)
          : blockId.replace(/["\\]/g, "\\$&");
      const target = root.querySelector(`[data-block-id="${escapedId}"]`);
      if (target !== null && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "nearest" });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(scroll);
    } else {
      scroll();
    }
  }, []);

  const parsed = useMemo(() => {
    try {
      return { doc: parseBlockProgram(source), error: null as string | null };
    } catch (err) {
      return {
        doc: getBlocksPreset("hexagon").document,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [source]);

  const doc = parsed.doc;

  const fullRun = useMemo(() => runBlocksProgram(doc), [doc]);

  const activeStepIndex = useMemo(() => {
    if (fullRun.trace.length === 0) {
      return -1;
    }
    if (scrubStep === null) {
      return fullRun.trace.length - 1;
    }
    return Math.max(0, Math.min(fullRun.trace.length - 1, scrubStep));
  }, [fullRun.trace.length, scrubStep]);

  const activeFrame = activeStepIndex >= 0 ? fullRun.trace[activeStepIndex] ?? null : null;

  const stagePackets = useMemo(() => {
    if (
      activeStepIndex < 0 ||
      activeStepIndex >= fullRun.trace.length - 1
    ) {
      return fullRun.packets;
    }
    return runBlocksProgram(doc, { maxSteps: activeStepIndex + 1 }).packets;
  }, [activeStepIndex, doc, fullRun.packets, fullRun.trace.length]);

  const highlightedBlockId =
    scrubStep !== null && activeFrame !== null ? activeFrame.blockId : selectedBlockId;

  const xrayEmission = useMemo(() => {
    return xrayLang === "python" ? emitBlocksToPython(doc) : emitBlocksToJava(doc);
  }, [doc, xrayLang]);

  const commitDoc = useCallback(
    (nextDoc: BlockProgramDocument) => {
      // Always preserve Beamer-Opt-Out metadata from current document
      const preserved: BlockProgramDocument =
        doc.meta?.showcaseOptOut !== undefined && nextDoc.meta?.showcaseOptOut === undefined
          ? {
              ...nextDoc,
              meta: {
                ...nextDoc.meta,
                showcaseOptOut: doc.meta.showcaseOptOut,
              },
            }
          : nextDoc;
      setScrubStep(null);
      onChange?.(serializeBlockProgram(preserved));
    },
    [doc.meta?.showcaseOptOut, onChange],
  );

  const handleLoadPreset = useCallback(
    (presetId: BlocksPresetId) => {
      const preset = getBlocksPreset(presetId);
      setSelectedBlockId(null);
      commitDoc(preset.document);
    },
    [commitDoc],
  );

  const handleInsertBlock = useCallback(
    (item: PaletteItem) => {
      if (readOnly) {
        return;
      }
      const newBlock = item.create(createBlockId("blk"));
      const fibers: BlockFiber[] =
        doc.fibers.length > 0
          ? doc.fibers.map((f, idx) =>
              idx === 0 ? { ...f, blocks: [...f.blocks, newBlock] } : f,
            )
          : [{ id: "main", trigger: "on_start", blocks: [newBlock] }];
      setSelectedBlockId(newBlock.id);
      setRecentPaletteLabels((prev) =>
        [item.labelDe, ...prev.filter((l) => l !== item.labelDe)].slice(0, 3),
      );
      commitDoc({ ...doc, fibers });
      scrollBlockIntoView(newBlock.id);
    },
    [commitDoc, doc, readOnly, scrollBlockIntoView],
  );

  const handleMutateBlock = useCallback(
    (blockId: string, action: "up" | "down" | "duplicate" | "delete") => {
      if (readOnly) {
        return;
      }
      const fibers = doc.fibers.map((f) => ({
        ...f,
        blocks: mutateBlockList(f.blocks, blockId, action),
      }));
      commitDoc({ ...doc, fibers });
      if (action === "up" || action === "down") {
        scrollBlockIntoView(blockId);
      }
    },
    [commitDoc, doc, readOnly, scrollBlockIntoView],
  );

  const handleUpdateBlock = useCallback(
    (blockId: string, updater: (b: BlockNode) => BlockNode) => {
      if (readOnly) {
        return;
      }
      const fibers = doc.fibers.map((f) => ({
        ...f,
        blocks: updateBlockInList(f.blocks, blockId, updater),
      }));
      commitDoc({ ...doc, fibers });
    },
    [commitDoc, doc, readOnly],
  );

  const handleStageSelectAnchor = useCallback((anchor: SourceAnchor) => {
    if (anchor.blockId !== undefined) {
      setScrubStep(null);
      setSelectedBlockId(anchor.blockId);
    }
  }, []);

  const palette = useMemo(() => getPaletteForMode(doc.mode), [doc.mode]);
  const filteredPalette = useMemo(
    () =>
      paletteCategory === "all"
        ? palette
        : palette.filter((item) => item.category === paletteCategory),
    [palette, paletteCategory],
  );
  const recentPaletteItems = useMemo(
    () =>
      recentPaletteLabels
        .map((label) => palette.find((item) => item.labelDe === label))
        .filter((item): item is PaletteItem => item !== undefined),
    [palette, recentPaletteLabels],
  );
  const xrayLines = useMemo(() => xrayEmission.code.trimEnd().split("\n"), [xrayEmission.code]);

  const timeTravelFooter = useMemo(
    () => (
      <div
        role="toolbar"
        aria-label="Zeitreise-Steuerung für Blöcke"
        class="oide-toolbar oide-toolbar--footer"
        style={{ fontSize: "12px" }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Einen Block-Schritt zurück"
          disabled={activeStepIndex <= 0}
          onClick={() => setScrubStep(Math.max(0, activeStepIndex - 1))}
        >
          <StepBackIcon size={13} />
          <span>Zurück</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Einen Block-Schritt vor"
          disabled={activeStepIndex >= fullRun.trace.length - 1}
          onClick={() =>
            setScrubStep(Math.min(fullRun.trace.length - 1, activeStepIndex + 1))
          }
        >
          <span>Vor</span>
          <StepForwardIcon size={13} />
        </button>
        <input
          type="range"
          aria-label="Block-Zeitreise"
          min={0}
          max={Math.max(0, fullRun.trace.length - 1)}
          value={Math.max(0, activeStepIndex)}
          disabled={fullRun.trace.length === 0}
          onInput={(e) => setScrubStep(Number(e.currentTarget.value))}
          style={{ flex: "1 1 100px", minWidth: "80px" }}
        />
        <span class="oide-code" style={{ whiteSpace: "nowrap", color: "var(--oide-fg-muted)" }}>
          {fullRun.trace.length === 0 ? 0 : activeStepIndex + 1} / {fullRun.trace.length}
        </span>
      </div>
    ),
    [activeStepIndex, fullRun.trace.length],
  );

  const renderStageTab = useCallback(
    () => (
      <div class="oide-workspace-pane">
        <div class="oide-workspace-editor-slot">
          <StageViewport
            packets={stagePackets}
            showDemoPicker={false}
            onSelectSourceAnchor={handleStageSelectAnchor}
            ariaLabel="Kl.-6-Blöcke-Bühne"
          />
        </div>
        {timeTravelFooter}
      </div>
    ),
    [handleStageSelectAnchor, stagePackets, timeTravelFooter],
  );

  const renderXrayTab = useCallback(
    () => (
      <div class="oide-workspace-pane">
        <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
          <div
            class="oide-segmented"
            role="group"
            aria-label="Röntgenblick-Sprache"
            style={{ maxWidth: "280px" }}
          >
            <button
              type="button"
              class="oide-tab"
              aria-selected={xrayLang === "python"}
              aria-pressed={xrayLang === "python"}
              style={{ flex: "1 0 auto" }}
              onClick={() => setXrayLang("python")}
            >
              Python (Diffkurs)
            </button>
            <button
              type="button"
              class="oide-tab"
              aria-selected={xrayLang === "java"}
              aria-pressed={xrayLang === "java"}
              style={{ flex: "1 0 auto" }}
              onClick={() => setXrayLang("java")}
            >
              Java (Sek II)
            </button>
          </div>
          <div class="oide-code oide-console-pre" style={{ padding: "8px" }}>
            {xrayLines.map((line, idx) => {
              const lineNum = idx + 1;
              const mappedBlockId = xrayEmission.lineToBlockId[lineNum];
              const isActive =
                highlightedBlockId !== null && mappedBlockId === highlightedBlockId;
              return (
                <div
                  key={lineNum}
                  onClick={() => {
                    if (mappedBlockId !== undefined) {
                      setScrubStep(null);
                      setSelectedBlockId(mappedBlockId);
                    }
                  }}
                  style={{
                    display: "flex",
                    gap: "10px",
                    padding: "1px 6px",
                    borderRadius: "4px",
                    background: isActive ? "var(--oide-accent-soft)" : "transparent",
                    cursor: mappedBlockId !== undefined ? "pointer" : "default",
                    whiteSpace: "pre",
                  }}
                >
                  <span style={{ opacity: 0.5, minWidth: "24px", textAlign: "right" }}>
                    {lineNum}
                  </span>
                  <span>{line}</span>
                </div>
              );
            })}
          </div>
        </div>
        {timeTravelFooter}
      </div>
    ),
    [highlightedBlockId, timeTravelFooter, xrayEmission.lineToBlockId, xrayLang, xrayLines],
  );

  const renderVarsTab = useCallback(
    () => (
      <div class="oide-workspace-pane">
        <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
          <section>
            <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>
              Variablen (Schritt {activeStepIndex + 1})
            </h4>
            {activeFrame !== null && Object.keys(activeFrame.vars).length > 0 ? (
              <div class="oide-table-wrap">
                <table class="oide-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Wert</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(activeFrame.vars).map(([name, val]) => (
                      <tr key={name}>
                        <td class="oide-code">{name}</td>
                        <td class="oide-code">{String(val)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
                Keine Variablen gesetzt.
              </p>
            )}
          </section>
          <section>
            <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>Ausgabe (Sage-Blöcke)</h4>
            <pre class="oide-code oide-console-pre">
              {(activeFrame?.stdout ?? fullRun.stdout).length > 0
                ? (activeFrame?.stdout ?? fullRun.stdout).join("\n")
                : "(Keine Ausgabe)"}
            </pre>
          </section>
          {fullRun.terminatedReason === "max_steps" ? (
            <p role="status" class="oide-card oide-card--warning" style={{ margin: 0 }}>
              Hinweis: Maximale Schrittzahl (2000) erreicht — Programm sicher angehalten.
            </p>
          ) : null}
        </div>
        {timeTravelFooter}
      </div>
    ),
    [activeFrame, activeStepIndex, fullRun.stdout, fullRun.terminatedReason, timeTravelFooter],
  );

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: renderStageTab,
      },
      {
        id: "xray",
        labelDe: "Code (X-Ray)",
        shortLabelDe: "Code",
        render: renderXrayTab,
      },
      {
        id: "vars",
        labelDe: "Variablen",
        render: renderVarsTab,
      },
    ],
    [renderStageTab, renderVarsTab, renderXrayTab],
  );

  const standaloneTabItems: readonly AdaptiveTabItem[] = useMemo(
    () =>
      secondaryTabs.map((t) => ({
        id: t.id,
        label: t.labelDe,
        ...(t.shortLabelDe !== undefined ? { shortLabel: t.shortLabelDe } : {}),
        ...(t.icon !== undefined ? { icon: t.icon } : {}),
      })),
    [secondaryTabs],
  );

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: "stage",
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [focusTabRequest, onSecondarySlotChange, secondaryTabs]);

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    return () => {
      onSecondarySlotChange(null);
    };
  }, [onSecondarySlotChange]);

  const isSplitSlot = onSecondarySlotChange !== undefined;

  const editorPane = (
    <div
      class="oide-workspace-pane"
      style={
        isSplitSlot
          ? { minHeight: 0 }
          : {
              borderRight: "1px solid var(--oide-border)",
              borderBottom: "1px solid var(--oide-border)",
              minHeight: 0,
            }
      }
    >
      <div
        role="toolbar"
        aria-label="Blöcke-Steuerung"
        class="oide-toolbar oide-toolbar--bar"
      >
        <button
          type="button"
          class="oide-btn oide-btn--primary oide-btn--compact"
          onClick={() => {
            setScrubStep(null);
            requestPanelTab("stage");
          }}
        >
          <PlayIcon size={13} />
          <span>Ausführen</span>
        </button>

        <select
          aria-label="Block-Vorlage auswählen"
          class="oide-select oide-toolbar-select"
          disabled={readOnly}
          value={
            BLOCKS_PRESETS.find((p) => p.document.meta?.title === doc.meta?.title)?.id ?? ""
          }
          onChange={(e) => {
            if (e.currentTarget.value.length > 0) {
              handleLoadPreset(e.currentTarget.value as BlocksPresetId);
            }
          }}
        >
          <option value="">Vorlage laden…</option>
          {BLOCKS_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.labelDe}
            </option>
          ))}
        </select>

        <span class="oide-toolbar-meta">
          {doc.mode === "turtle" ? "Turtle" : "GridWorld"} · {fullRun.stepsExecuted} Schritte
        </span>
      </div>

      {parsed.error !== null ? (
        <div
          role="alert"
          class="oide-card--error"
          style={{
            padding: "8px 10px",
            fontSize: "12.5px",
            borderBottom: "1px solid var(--oide-border)",
          }}
        >
          Ungültiges Block-Dokument ({parsed.error}) — Standard-Vorlage angezeigt.
        </div>
      ) : null}

      {/* Collapsible, Category-Filtered Baustein-Palette (#104) */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface)",
        }}
      >
        <div
          class="oide-toolbar"
          style={{
            padding: "4px 8px",
            gap: "6px",
            alignItems: "center",
            borderBottom: paletteOpen ? "1px solid var(--oide-border)" : "none",
          }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-expanded={paletteOpen}
            aria-controls="oide-blocks-palette-drawer"
            disabled={readOnly}
            onClick={() => setPaletteOpen((prev) => !prev)}
          >
            {paletteOpen ? "Bausteine ausblenden" : "+ Bausteine einfügen"}
          </button>

          {!paletteOpen && !readOnly && recentPaletteItems.length > 0 ? (
            <div
              aria-label="Zuletzt benutzte Bausteine"
              style={{ display: "inline-flex", gap: "4px", flexWrap: "wrap", alignItems: "center" }}
            >
              {recentPaletteItems.slice(0, 2).map((item) => (
                <button
                  key={`recent-${item.labelDe}`}
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => handleInsertBlock(item)}
                  style={{ borderLeft: `3px solid ${item.color}`, fontSize: "12px" }}
                >
                  + {item.labelDe}
                </button>
              ))}
            </div>
          ) : null}

          <span
            style={{
              marginLeft: "auto",
              fontSize: "11.5px",
              color: "var(--oide-fg-muted)",
              whiteSpace: "nowrap",
            }}
          >
            Einfügeort: Ende von „Wenn Start“
          </span>
        </div>

        {paletteOpen ? (
          <div
            id="oide-blocks-palette-drawer"
            aria-label="Baustein-Palette (Tippen zum Einfügen)"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "6px",
              padding: "6px 8px",
              maxHeight: "min(36vh, 152px)",
              overflowY: "auto",
            }}
          >
            <div
              role="group"
              aria-label="Baustein-Kategorien"
              style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}
            >
              {PALETTE_CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  class={`oide-btn oide-btn--compact${paletteCategory === cat.id ? " oide-btn--primary" : ""}`}
                  aria-pressed={paletteCategory === cat.id}
                  style={{ fontSize: "11.5px", minHeight: "26px", padding: "0 8px" }}
                  onClick={() => setPaletteCategory(cat.id)}
                >
                  {cat.labelDe}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {filteredPalette.map((item) => (
                <button
                  key={item.labelDe}
                  type="button"
                  disabled={readOnly}
                  onClick={() => handleInsertBlock(item)}
                  style={{
                    minHeight: "36px",
                    padding: "4px 10px",
                    borderRadius: "8px",
                    border: "1px solid var(--oide-border)",
                    borderLeft: `4px solid ${item.color}`,
                    background: "var(--oide-surface-raised)",
                    color: "var(--oide-fg)",
                    fontWeight: 500,
                    fontSize: "12.5px",
                    cursor: readOnly ? "default" : "pointer",
                  }}
                >
                  + {item.labelDe}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Editable Block Stack — always scrollable even on 390px landscape heights (#104) */}
      <div
        ref={blockStackRef}
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          overflowY: "auto",
          padding: "10px",
          minWidth: 0,
          maxWidth: "100%",
        }}
      >
        {doc.fibers.map((fiber) => (
          <section key={fiber.id} style={{ marginBottom: "14px" }}>
            <div
              class="oide-status-pill"
              style={{
                padding: "4px 10px",
                marginBottom: "8px",
                background: OKABE_ITO_PALETTE.ORANGE,
                color: "#111827",
                fontSize: "12px",
              }}
            >
              {fiber.trigger === "on_start" ? (
                <>
                  <PlayIcon size={11} />
                  <span>Wenn Start geklickt</span>
                </>
              ) : fiber.trigger === "on_broadcast" ? (
                <span>Signal „{fiber.eventName ?? ""}“</span>
              ) : (
                <span>Taste „{fiber.key ?? ""}“</span>
              )}
            </div>
            {fiber.blocks.length === 0 ? (
              <p class="oide-empty-state" style={{ margin: "4px 0", padding: 0 }}>
                Tippe oben auf einen Baustein, um ihn hinzuzufügen.
              </p>
            ) : (
              fiber.blocks.map((block) => (
                <BlockRow
                  key={block.id}
                  block={block}
                  depth={0}
                  highlightedBlockId={highlightedBlockId}
                  readOnly={readOnly}
                  onMutate={handleMutateBlock}
                  onUpdate={handleUpdateBlock}
                  onSelect={(id) => {
                    setScrubStep(null);
                    setSelectedBlockId(id);
                  }}
                />
              ))
            )}
          </section>
        ))}
      </div>
    </div>
  );

  if (isSplitSlot) {
    return editorPane;
  }

  return (
    <div class="oide-workspace-pane--standalone-grid">
      {editorPane}

      {/* Standalone Backwards-Compatible Right Pane */}
      <div class="oide-workspace-pane" style={{ minHeight: 0 }}>
        <div class="oide-tabbar-strip">
          <AdaptiveTabBar
            items={standaloneTabItems}
            activeId={inspectorTab}
            onSelect={(id) => setInspectorTab(id as InspectorTab)}
            ariaLabel="Bühne und Röntgenblick"
            variant="segmented"
          />
        </div>

        <div style={{ flex: "1 1 auto", overflow: "auto", minHeight: 0, minWidth: 0, maxWidth: "100%" }}>
          {inspectorTab === "stage" ? renderStageTab() : null}
          {inspectorTab === "xray" ? renderXrayTab() : null}
          {inspectorTab === "vars" ? renderVarsTab() : null}
        </div>
      </div>
    </div>
  );
}
