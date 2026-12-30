import { OKABE_ITO_PALETTE } from "@oide/stage/core";
import type { BinaryOp, BlockFiber, BlockNode, BlockProgramDocument, ExprNode } from "./ast.js";
import {
  assertNever,
  findBlockPath,
  getBlocksAt,
  type InsertionBranch,
  type InsertionPoint,
} from "./selection.js";

/**
 * Central registry: how every block reads, which category it belongs to and what can be edited.
 * Tree, palette, labels for screen readers and later views (beamer, structogram) all use it, so
 * a new block kind only has to be described here. Missing kinds fail to compile (`assertNever`).
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */

export type BlockCategory = "motion" | "pen_world" | "control" | "vars";

/** Value a slot expects; decides its shape (hexagon for yes/no, pill for everything else). */
export type SlotType = "number" | "boolean" | "string" | "any";

export interface NumberSlotOptions {
  readonly min?: number;
  readonly whole?: boolean;
  /** The number is an angle by which the turtle turns to this side. */
  readonly turn?: "left" | "right";
}

export type BlockPart =
  | { readonly type: "text"; readonly text: string }
  /** Fixed name inside a block, e.g. a variable (optionally switchable) or a signal. */
  | {
      readonly type: "name";
      readonly text: string;
      readonly nameKind?: "variable" | "event";
      readonly apply?: (nextName: string) => BlockNode;
    }
  | {
      readonly type: "slot";
      readonly labelDe: string;
      readonly expected: SlotType;
      readonly expr: ExprNode;
      readonly number?: NumberSlotOptions;
      /** Returns the block with a new expression in this slot. */
      readonly apply: (expr: ExprNode) => BlockNode;
    }
  | {
      readonly type: "choice";
      readonly labelDe: string;
      readonly value: string;
      readonly options: readonly { readonly value: string; readonly labelDe: string }[];
      readonly apply: (value: string) => BlockNode;
    };

export interface BlockDescription {
  readonly category: BlockCategory;
  /** Reads as one sentence from left to right. */
  readonly parts: readonly BlockPart[];
}

export const COLOR_SWATCHES: readonly { readonly value: string; readonly labelDe: string }[] = [
  { value: OKABE_ITO_PALETTE.BLUE, labelDe: "Blau" },
  { value: OKABE_ITO_PALETTE.VERMILION, labelDe: "Rot-Orange" },
  { value: OKABE_ITO_PALETTE.BLUISH_GREEN, labelDe: "Grün" },
  { value: OKABE_ITO_PALETTE.ORANGE, labelDe: "Orange" },
  { value: OKABE_ITO_PALETTE.REDDISH_PURPLE, labelDe: "Violett" },
  { value: OKABE_ITO_PALETTE.SKY_BLUE, labelDe: "Himmelblau" },
  { value: OKABE_ITO_PALETTE.BLACK, labelDe: "Schwarz" },
];

const text = (value: string): BlockPart => ({ type: "text", text: value });
const name = (
  value: string,
  nameKind?: "variable" | "event",
  apply?: (nextName: string) => BlockNode,
): BlockPart => ({
  type: "name",
  text: value,
  ...(nameKind !== undefined ? { nameKind } : {}),
  ...(apply !== undefined ? { apply } : {}),
});

function slot(
  labelDe: string,
  expected: SlotType,
  expr: ExprNode,
  apply: (expr: ExprNode) => BlockNode,
  number?: NumberSlotOptions,
): BlockPart {
  return { type: "slot", labelDe, expected, expr, apply, ...(number !== undefined ? { number } : {}) };
}

function colorChoice(
  labelDe: string,
  value: string,
  apply: (color: string) => BlockNode,
): BlockPart {
  const known = COLOR_SWATCHES.find((s) => s.value.toLowerCase() === value.toLowerCase());
  const shown = known?.value ?? value;
  return {
    type: "choice",
    labelDe,
    value: shown,
    options:
      known !== undefined
        ? COLOR_SWATCHES
        : [{ value, labelDe: `Eigene Farbe (${value})` }, ...COLOR_SWATCHES],
    // "#0072b2" and "#0072B2" are the same colour: choosing it again changes nothing.
    apply: (color) => apply(color === shown ? value : color),
  };
}

/** Limits a typed number; expressions other than literals pass through untouched. */
function clampNumber(expr: ExprNode, clamp: (value: number) => number): ExprNode {
  return expr.kind === "number" ? { kind: "number", value: clamp(expr.value) } : expr;
}

export function describeBlock(block: BlockNode): BlockDescription {
  switch (block.kind) {
    case "repeat":
      return {
        category: "control",
        parts: [
          text("Wiederhole"),
          slot(
            "Wiederholungen",
            "number",
            block.times,
            (expr) => ({
              ...block,
              times: clampNumber(expr, (v) => Math.max(0, Math.floor(v))),
            }),
            { min: 0, whole: true },
          ),
          text("mal"),
        ],
      };
    case "if_else":
      return {
        category: "control",
        parts: [
          text("Wenn"),
          slot("Bedingung", "boolean", block.cond, (cond) => ({ ...block, cond })),
          text("dann"),
        ],
      };
    case "while_do":
      return {
        category: "control",
        parts: [
          text("Solange"),
          slot("Bedingung", "boolean", block.cond, (cond) => ({ ...block, cond })),
        ],
      };
    case "broadcast":
      return { category: "control", parts: [text("Sende Signal"), name(block.eventName, "event")] };
    case "set_var":
      return {
        category: "vars",
        parts: [
          text("Setze"),
          name(block.name, "variable", (nextName) => ({ ...block, name: nextName })),
          text("auf"),
          slot(`Wert für ${block.name}`, "any", block.value, (value) => ({ ...block, value })),
        ],
      };
    case "change_var":
      return {
        category: "vars",
        parts: [
          text("Ändere"),
          name(block.name, "variable", (nextName) => ({ ...block, name: nextName })),
          text("um"),
          slot(`Änderung für ${block.name}`, "number", block.delta, (delta) => ({
            ...block,
            delta,
          })),
        ],
      };
    case "say":
      return {
        category: "vars",
        parts: [
          text("Sage"),
          slot("Ausgabetext", "string", block.text, (next) => ({ ...block, text: next })),
        ],
      };
    case "turtle_forward":
      return {
        category: "motion",
        parts: [
          text("Gehe"),
          slot("Schritte vorwärts", "number", block.steps, (steps) => ({ ...block, steps })),
          text("vor"),
        ],
      };
    case "turtle_backward":
      return {
        category: "motion",
        parts: [
          text("Gehe"),
          slot("Schritte rückwärts", "number", block.steps, (steps) => ({ ...block, steps })),
          text("zurück"),
        ],
      };
    case "turtle_turn_right":
      return {
        category: "motion",
        parts: [
          text("Drehe"),
          slot("Grad rechts", "number", block.deg, (deg) => ({ ...block, deg }), { turn: "right" }),
          text("° rechts"),
        ],
      };
    case "turtle_turn_left":
      return {
        category: "motion",
        parts: [
          text("Drehe"),
          slot("Grad links", "number", block.deg, (deg) => ({ ...block, deg }), { turn: "left" }),
          text("° links"),
        ],
      };
    case "turtle_pen":
      return {
        category: "pen_world",
        parts: [
          text("Stift"),
          {
            type: "choice",
            labelDe: "Stift heben oder senken",
            value: block.down ? "down" : "up",
            options: [
              { value: "down", labelDe: "senken (zeichnet)" },
              { value: "up", labelDe: "heben (zeichnet nicht)" },
            ],
            apply: (value) => ({ ...block, down: value === "down" }),
          },
        ],
      };
    case "turtle_color":
      return {
        category: "pen_world",
        parts: [
          text("Stiftfarbe"),
          colorChoice("Stiftfarbe wählen", block.color, (color) => ({ ...block, color })),
        ],
      };
    case "turtle_width":
      return {
        category: "pen_world",
        parts: [
          text("Stiftdicke"),
          slot(
            "Stiftdicke",
            "number",
            block.width,
            (expr) => ({ ...block, width: clampNumber(expr, (v) => Math.max(1, v)) }),
            { min: 1 },
          ),
        ],
      };
    case "turtle_fill":
      return {
        category: "pen_world",
        parts: [
          text("Fülle mit"),
          colorChoice("Füllfarbe wählen", block.color, (color) => ({ ...block, color })),
        ],
      };
    case "grid_move":
      return { category: "motion", parts: [text("Schritt vor")] };
    case "grid_turn_left":
      return { category: "motion", parts: [text("Links drehen")] };
    case "grid_turn_right":
      return { category: "motion", parts: [text("Rechts drehen")] };
    case "grid_pick_up":
      return { category: "pen_world", parts: [text("Gegenstand aufheben")] };
    case "grid_put_down":
      return { category: "pen_world", parts: [text("Gegenstand ablegen")] };
    case "grid_mark":
      return { category: "pen_world", parts: [text("Feld markieren")] };
    case "grid_unmark":
      return { category: "pen_world", parts: [text("Markierung entfernen")] };
    default:
      return assertNever(block);
  }
}

export const BINARY_OP_DE: Readonly<Record<BinaryOp, string>> = {
  "+": "+",
  "-": "−",
  "*": "×",
  "/": "÷",
  "%": "Rest bei ÷",
  "==": "=",
  "!=": "≠",
  "<": "<",
  "<=": "≤",
  ">": ">",
  ">=": "≥",
  and: "und",
  or: "oder",
};

export const BINARY_OP_BUTTON_DE: Readonly<Record<BinaryOp, string>> = {
  "+": "+",
  "-": "−",
  "*": "×",
  "/": "÷",
  "%": "%",
  "==": "=",
  "!=": "≠",
  "<": "<",
  "<=": "≤",
  ">": ">",
  ">=": "≥",
  and: "und",
  or: "oder",
};

export const BINARY_OP_ARIA_DE: Readonly<Record<BinaryOp, string>> = {
  "+": "Plus (+)",
  "-": "Minus (−)",
  "*": "Mal (×)",
  "/": "Geteilt durch (÷)",
  "%": "Rest bei Division (%)",
  "==": "Gleich (=)",
  "!=": "Ungleich (≠)",
  "<": "Kleiner als (<)",
  "<=": "Kleiner oder gleich (≤)",
  ">": "Größer als (>)",
  ">=": "Größer oder gleich (≥)",
  and: "Und",
  or: "Oder",
};

export function formatNumberDe(value: number): string {
  return String(value).replace("-", "−").replace(".", ",");
}

/** Reads what a pupil typed, with comma or point; `null` as long as it is no complete number. */
export function parseNumberDe(raw: string): number | null {
  const text = raw.trim().replace("−", "-").replace(",", ".");
  const value = /^-?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** One up or down. Keeps the decimals as they are: 1.1 − 1 is 0.1, not 0.10000000000000009. */
export function stepNumber(value: number, delta: 1 | -1): number {
  const decimals = String(value).split(".")[1]?.length ?? 0;
  return Number((value + delta).toFixed(decimals));
}

/** Readable German text for any expression, however deeply nested. */
export function formatExprDe(expr: ExprNode): string {
  const nested = (child: ExprNode): string =>
    child.kind === "binary" ? `(${formatExprDe(child)})` : formatExprDe(child);
  switch (expr.kind) {
    case "number":
      return formatNumberDe(expr.value);
    case "string":
      return expr.value;
    case "boolean":
      return expr.value ? "wahr" : "falsch";
    case "var":
      return expr.name;
    case "unary":
      return expr.op === "not" ? `nicht ${nested(expr.arg)}` : `−${nested(expr.arg)}`;
    case "binary":
      return `${nested(expr.left)} ${BINARY_OP_DE[expr.op]} ${nested(expr.right)}`;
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
        case "grid_is_marked":
          return "markiert?";
        case "turtle_x":
          return "x-Position";
        case "turtle_y":
          return "y-Position";
        case "turtle_heading":
          return "Blickrichtung";
      }
  }
}

function getPartTextDe(part: BlockPart): string {
  switch (part.type) {
    case "text":
    case "name":
      return part.text;
    case "slot":
      return formatExprDe(part.expr);
    case "choice":
      return part.options.find((option) => option.value === part.value)?.labelDe ?? part.value;
  }
}

/** The whole block as one readable sentence, e.g. "Drehe 60° links". */
export function getBlockTextDe(block: BlockNode): string {
  return describeBlock(block).parts.map(getPartTextDe).join(" ").replaceAll(" °", "°");
}

export function getFiberTextDe(fiber: BlockFiber): string {
  switch (fiber.trigger) {
    case "on_start":
      return "Wenn Start geklickt";
    case "on_broadcast":
      return `Wenn Signal „${fiber.eventName ?? ""}“ kommt`;
    case "on_key_pressed":
      return `Wenn Taste „${fiber.key ?? ""}“ gedrückt`;
    default:
      return assertNever(fiber.trigger);
  }
}

const BRANCH_PREFIX_DE: Readonly<Record<Exclude<InsertionBranch, "blocks">, string>> = {
  body: "in",
  thenBody: "im Dann-Teil von",
  elseBody: "im Sonst-Teil von",
};

/** Describes a list of blocks for screen readers, e.g. `im Sonst-Teil von „Wenn …“`. */
export function describeBranchDe(
  container: BlockNode,
  branch: Exclude<InsertionBranch, "blocks">,
): string {
  return `${BRANCH_PREFIX_DE[branch]} „${getBlockTextDe(container)}“`;
}

/** Surroundings of an insertion point, as known while the tree is drawn. */
export interface InsertionPlace {
  readonly fiber: BlockFiber | undefined;
  /** Block directly in front of the point. */
  readonly previous: BlockNode | undefined;
  readonly container: BlockNode | undefined;
  readonly branch: InsertionBranch;
}

/** Tells in plain words where a block will land. */
export function describePlaceDe({ fiber, previous, container, branch }: InsertionPlace): string {
  if (previous !== undefined) {
    return `nach „${getBlockTextDe(previous)}“`;
  }
  if (container !== undefined && branch !== "blocks") {
    return `${describeBranchDe(container, branch)} ganz oben`;
  }
  return fiber === undefined || fiber.trigger === "on_start"
    ? "am Anfang des Programms"
    : `am Anfang von „${getFiberTextDe(fiber)}“`;
}

export function describeInsertionPointDe(
  doc: BlockProgramDocument,
  point: InsertionPoint,
): string {
  return describePlaceDe({
    fiber: doc.fibers.find((candidate) => candidate.id === point.fiberId),
    previous: getBlocksAt(doc, point)?.[point.index - 1],
    container:
      point.containerBlockId === undefined
        ? undefined
        : findBlockPath(doc, point.containerBlockId)?.block,
    branch: point.branch,
  });
}
