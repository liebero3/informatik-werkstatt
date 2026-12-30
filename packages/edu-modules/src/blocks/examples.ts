import { OKABE_ITO_PALETTE, parseGridWorldV1 } from "@oide/stage/core";
import {
  BLOCKS_SCHEMA_VERSION,
  BLOCKS_SCHEMA_VERSION_V2,
  serializeBlockProgram,
  type BlockProgramDocument,
} from "./ast.js";

export type BlocksPresetId = "hexagon" | "spiral" | "maze" | "polygon";

export interface BlocksPreset {
  readonly id: BlocksPresetId;
  readonly labelDe: string;
  readonly descriptionDe: string;
  readonly document: BlockProgramDocument;
}

const HEXAGON_DOC: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION,
  mode: "turtle",
  meta: {
    title: "Buntes Sechseck",
  },
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [
        { id: "hex-color", kind: "turtle_color", color: OKABE_ITO_PALETTE.BLUE },
        { id: "hex-width", kind: "turtle_width", width: { kind: "number", value: 3 } },
        {
          id: "hex-repeat",
          kind: "repeat",
          times: { kind: "number", value: 6 },
          body: [
            { id: "hex-fwd", kind: "turtle_forward", steps: { kind: "number", value: 80 } },
            { id: "hex-left", kind: "turtle_turn_left", deg: { kind: "number", value: 60 } },
          ],
        },
        {
          id: "hex-say",
          kind: "say",
          text: { kind: "string", value: "Sechseck fertig!" },
        },
      ],
    },
  ],
};

const SPIRAL_DOC: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION,
  mode: "turtle",
  meta: {
    title: "Regenbogen-Spirale mit Variable",
  },
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [
        { id: "sp-color", kind: "turtle_color", color: OKABE_ITO_PALETTE.VERMILION },
        { id: "sp-width", kind: "turtle_width", width: { kind: "number", value: 2.5 } },
        { id: "sp-init", kind: "set_var", name: "laenge", value: { kind: "number", value: 20 } },
        {
          id: "sp-repeat",
          kind: "repeat",
          times: { kind: "number", value: 18 },
          body: [
            { id: "sp-fwd", kind: "turtle_forward", steps: { kind: "var", name: "laenge" } },
            { id: "sp-turn", kind: "turtle_turn_right", deg: { kind: "number", value: 62 } },
            { id: "sp-grow", kind: "change_var", name: "laenge", delta: { kind: "number", value: 8 } },
          ],
        },
      ],
    },
  ],
};

const MAZE_GRID_MAP = parseGridWorldV1({
  schema: "oide.gridworld.v1",
  title: "Labyrinth-Roboter",
  cols: 7,
  rows: 5,
  theme: "meadow",
  cells: [
    "S..*###",
    "###.###",
    "###.###",
    "###..G#",
    "#######",
  ],
  actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
});

const MAZE_DOC: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION,
  mode: "grid",
  gridMap: MAZE_GRID_MAP,
  meta: {
    title: "Labyrinth-Roboter",
  },
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [
        {
          id: "maze-loop",
          kind: "while_do",
          cond: {
            kind: "unary",
            op: "not",
            arg: { kind: "sensor", sensor: "grid_on_goal" },
          },
          body: [
            {
              id: "maze-check-item",
              kind: "if_else",
              cond: { kind: "sensor", sensor: "grid_on_item" },
              thenBody: [{ id: "maze-pick", kind: "grid_pick_up" }],
              elseBody: [],
            },
            {
              id: "maze-check-front",
              kind: "if_else",
              cond: { kind: "sensor", sensor: "grid_front_clear" },
              thenBody: [{ id: "maze-move", kind: "grid_move" }],
              elseBody: [
                {
                  id: "maze-check-right",
                  kind: "if_else",
                  cond: { kind: "sensor", sensor: "grid_right_clear" },
                  thenBody: [{ id: "maze-right", kind: "grid_turn_right" }],
                  elseBody: [{ id: "maze-left", kind: "grid_turn_left" }],
                },
              ],
            },
          ],
        },
        {
          id: "maze-say",
          kind: "say",
          text: { kind: "string", value: "Ziel erreicht!" },
        },
      ],
    },
  ],
};

const POLYGON_DOC: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION_V2,
  mode: "turtle",
  meta: {
    title: "Vielecke mit eigenem Baustein",
  },
  procedures: [
    {
      id: "proc-vieleck",
      name: "Vieleck",
      params: [
        { id: "p-seiten", name: "seiten", type: "number" },
        { id: "p-laenge", name: "laenge", type: "number" },
      ],
      body: [
        {
          id: "poly-repeat",
          kind: "repeat",
          times: { kind: "param_ref", paramId: "p-seiten" },
          body: [
            {
              id: "poly-fwd",
              kind: "turtle_forward",
              steps: { kind: "param_ref", paramId: "p-laenge" },
            },
            {
              id: "poly-turn",
              kind: "turtle_turn_left",
              deg: {
                kind: "binary",
                op: "/",
                left: { kind: "number", value: 360 },
                right: { kind: "param_ref", paramId: "p-seiten" },
              },
            },
          ],
        },
      ],
    },
  ],
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [
        { id: "poly-c1", kind: "turtle_color", color: OKABE_ITO_PALETTE.BLUE },
        {
          id: "poly-call-3",
          kind: "call_procedure",
          procedureId: "proc-vieleck",
          args: {
            "p-seiten": { kind: "number", value: 3 },
            "p-laenge": { kind: "number", value: 70 },
          },
        },
        { id: "poly-c2", kind: "turtle_color", color: OKABE_ITO_PALETTE.VERMILION },
        {
          id: "poly-call-4",
          kind: "call_procedure",
          procedureId: "proc-vieleck",
          args: {
            "p-seiten": { kind: "number", value: 4 },
            "p-laenge": { kind: "number", value: 70 },
          },
        },
        { id: "poly-c3", kind: "turtle_color", color: OKABE_ITO_PALETTE.BLUISH_GREEN },
        {
          id: "poly-call-6",
          kind: "call_procedure",
          procedureId: "proc-vieleck",
          args: {
            "p-seiten": { kind: "number", value: 6 },
            "p-laenge": { kind: "number", value: 70 },
          },
        },
      ],
    },
  ],
};

export const BLOCKS_PRESETS: readonly BlocksPreset[] = [
  {
    id: "hexagon",
    labelDe: "Buntes Sechseck (Turtle)",
    descriptionDe: "Zeichnet ein regelmäßiges Sechseck mit einer Wiederhole-Schleife.",
    document: HEXAGON_DOC,
  },
  {
    id: "spiral",
    labelDe: "Regenbogen-Spirale mit Variable (Turtle)",
    descriptionDe: "Nutzt die Variable „laenge“, um eine wachsende Spirale zu zeichnen.",
    document: SPIRAL_DOC,
  },
  {
    id: "maze",
    labelDe: "Labyrinth-Roboter (GridWorld)",
    descriptionDe: "Steuert den Roboter mit Sensoren (vor frei?, Gegenstand?, Ziel?) durch das Labyrinth.",
    document: MAZE_DOC,
  },
  {
    id: "polygon",
    labelDe: "Vielecke mit eigenem Baustein (Turtle)",
    descriptionDe:
      "Definiert den eigenen Baustein „Vieleck(seiten, laenge)“ und zeichnet Dreieck, Quadrat und Sechseck.",
    document: POLYGON_DOC,
  },
];

export function getBlocksPreset(id: BlocksPresetId): BlocksPreset {
  return BLOCKS_PRESETS.find((p) => p.id === id) ?? BLOCKS_PRESETS[0]!;
}

export function createDefaultBlocksSource(): string {
  return serializeBlockProgram(HEXAGON_DOC);
}
