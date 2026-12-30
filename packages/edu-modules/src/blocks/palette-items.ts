import { OKABE_ITO_PALETTE } from "@oide/stage/core";
import type { BlockNode, BlockProgramMode, ProcedureDefinition } from "./ast.js";
import type { BlockCategory } from "./block-registry.js";
import { createProcedureCallBlock } from "./operations.js";

/**
 * Building blocks offered in the palette. Ids are placeholders: `insertAt` replaces them as soon
 * as they are taken. 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */
export interface PaletteItem {
  readonly labelDe: string;
  readonly category: BlockCategory;
  readonly block: BlockNode;
  /** Stable key when the item calls a custom procedure. */
  readonly procedureId?: string;
}

const TURTLE_ITEMS: readonly PaletteItem[] = [
  {
    labelDe: "Gehe 60 vor",
    category: "motion",
    block: { id: "turtle_forward-1", kind: "turtle_forward", steps: { kind: "number", value: 60 } },
  },
  {
    labelDe: "Gehe 40 zurück",
    category: "motion",
    block: {
      id: "turtle_backward-1",
      kind: "turtle_backward",
      steps: { kind: "number", value: 40 },
    },
  },
  {
    labelDe: "Drehe 90° rechts",
    category: "motion",
    block: {
      id: "turtle_turn_right-1",
      kind: "turtle_turn_right",
      deg: { kind: "number", value: 90 },
    },
  },
  {
    labelDe: "Drehe 60° links",
    category: "motion",
    block: {
      id: "turtle_turn_left-1",
      kind: "turtle_turn_left",
      deg: { kind: "number", value: 60 },
    },
  },
  {
    labelDe: "Stiftfarbe",
    category: "pen_world",
    block: { id: "turtle_color-1", kind: "turtle_color", color: OKABE_ITO_PALETTE.VERMILION },
  },
  {
    labelDe: "Stift auf/ab",
    category: "pen_world",
    block: { id: "turtle_pen-1", kind: "turtle_pen", down: true },
  },
  {
    labelDe: "Stiftdicke",
    category: "pen_world",
    block: { id: "turtle_width-1", kind: "turtle_width", width: { kind: "number", value: 3 } },
  },
];

const GRID_ITEMS: readonly PaletteItem[] = [
  { labelDe: "Schritt vor", category: "motion", block: { id: "grid_move-1", kind: "grid_move" } },
  {
    labelDe: "Links drehen",
    category: "motion",
    block: { id: "grid_turn_left-1", kind: "grid_turn_left" },
  },
  {
    labelDe: "Rechts drehen",
    category: "motion",
    block: { id: "grid_turn_right-1", kind: "grid_turn_right" },
  },
  {
    labelDe: "Aufheben",
    category: "pen_world",
    block: { id: "grid_pick_up-1", kind: "grid_pick_up" },
  },
  {
    labelDe: "Ablegen",
    category: "pen_world",
    block: { id: "grid_put_down-1", kind: "grid_put_down" },
  },
  {
    labelDe: "Markieren",
    category: "pen_world",
    block: { id: "grid_mark-1", kind: "grid_mark" },
  },
  {
    labelDe: "Markierung entfernen",
    category: "pen_world",
    block: { id: "grid_unmark-1", kind: "grid_unmark" },
  },
];

const VARIABLE_ITEMS: readonly PaletteItem[] = [
  {
    labelDe: "Setze Variable",
    category: "vars",
    block: {
      id: "set_var-1",
      kind: "set_var",
      name: "laenge",
      value: { kind: "number", value: 50 },
    },
  },
  {
    labelDe: "Ändere Variable",
    category: "vars",
    block: {
      id: "change_var-1",
      kind: "change_var",
      name: "laenge",
      delta: { kind: "number", value: 10 },
    },
  },
  {
    labelDe: "Sage Text",
    category: "vars",
    block: { id: "say-1", kind: "say", text: { kind: "string", value: "Hallo!" } },
  },
];

/** Brackets start empty: the insertion mark jumps inside, ready for the next block. */
function getControlItems(mode: BlockProgramMode): readonly PaletteItem[] {
  return [
    {
      labelDe: "Wiederhole 4×",
      category: "control",
      block: { id: "repeat-1", kind: "repeat", times: { kind: "number", value: 4 }, body: [] },
    },
    {
      labelDe: "Wenn / Sonst",
      category: "control",
      block: {
        id: "if_else-1",
        kind: "if_else",
        cond:
          mode === "grid"
            ? { kind: "sensor", sensor: "grid_front_clear" }
            : { kind: "boolean", value: true },
        thenBody: [],
        elseBody: [],
      },
    },
    {
      labelDe: "Solange",
      category: "control",
      block: {
        id: "while_do-1",
        kind: "while_do",
        cond:
          mode === "grid"
            ? { kind: "unary", op: "not", arg: { kind: "sensor", sensor: "grid_on_goal" } }
            : { kind: "boolean", value: false },
        body: [],
      },
    },
  ];
}

export function createProcedurePaletteItem(proc: ProcedureDefinition): PaletteItem {
  return {
    labelDe:
      proc.params.length === 0
        ? proc.name
        : `${proc.name} (${proc.params.map((p) => p.name).join(", ")})`,
    category: "procedures",
    block: createProcedureCallBlock(proc),
    procedureId: proc.id,
  };
}

export function getPaletteItems(
  mode: BlockProgramMode,
  procedures?: readonly ProcedureDefinition[],
): readonly PaletteItem[] {
  const procedureItems: readonly PaletteItem[] = (procedures ?? []).map(createProcedurePaletteItem);
  return [
    ...(mode === "turtle" ? TURTLE_ITEMS : GRID_ITEMS),
    ...getControlItems(mode),
    ...VARIABLE_ITEMS,
    ...procedureItems,
  ];
}
