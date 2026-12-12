import { OKABE_ITO_PALETTE } from "../core/color.js";

export type StageSpecTypeName =
  | "number"
  | "integer"
  | "boolean"
  | "string"
  | "color"
  | "void"
  | "coord[]"
  | "tile"
  | "direction";

export interface StageApiParamSpec {
  readonly name: string;
  readonly type: StageSpecTypeName;
  readonly optional?: boolean;
  readonly defaultValue?: number | boolean | string | null;
  readonly docDe: string;
}

export interface StageApiMethodSpec {
  readonly name: string;
  readonly pythonName: string;
  readonly blocklyId?: string;
  readonly params: readonly StageApiParamSpec[];
  readonly returns: StageSpecTypeName;
  readonly docDe: string;
}

export interface StageApiPropertySpec {
  readonly name: string;
  readonly pythonName: string;
  readonly javaGetter: string;
  readonly type: StageSpecTypeName;
  readonly docDe: string;
}

export interface StageApiSpecV1 {
  readonly schema: "oide.stage-api-spec.v1";
  readonly version: 1;
  readonly colors: typeof OKABE_ITO_PALETTE;
  readonly layers: {
    readonly turtle: {
      readonly coordinateSystem: "center-math";
      readonly methods: readonly StageApiMethodSpec[];
      readonly properties: readonly StageApiPropertySpec[];
    };
    readonly gridWorld: {
      readonly coordinateSystem: "top-left-matrix";
      readonly documentSchema: "oide.gridworld.v1";
      readonly actorMethods: readonly StageApiMethodSpec[];
      readonly cellMethods: readonly StageApiMethodSpec[];
    };
  };
}

/**
 * Single Source of Truth for `@oide/stage` v1 cross-language API parity
 * across Blockly (Kl. 6), Python & JS (Diffkurs), and Java (Sek II).
 */
export const STAGE_API_SPEC_V1: StageApiSpecV1 = {
  schema: "oide.stage-api-spec.v1",
  version: 1,
  colors: OKABE_ITO_PALETTE,
  layers: {
    turtle: {
      coordinateSystem: "center-math",
      methods: [
        {
          name: "forward",
          pythonName: "forward",
          blocklyId: "turtle_forward",
          params: [{ name: "dist", type: "number", docDe: "Strecke in Einheiten" }],
          returns: "void",
          docDe: "Bewegt die Schildkröte vorwärts in Blickrichtung.",
        },
        {
          name: "backward",
          pythonName: "backward",
          blocklyId: "turtle_backward",
          params: [{ name: "dist", type: "number", docDe: "Strecke in Einheiten" }],
          returns: "void",
          docDe: "Bewegt die Schildkröte rückwärts.",
        },
        {
          name: "left",
          pythonName: "left",
          blocklyId: "turtle_left",
          params: [{ name: "deg", type: "number", docDe: "Drehwinkel in Grad" }],
          returns: "void",
          docDe: "Dreht die Schildkröte gegen den Uhrzeigersinn nach links.",
        },
        {
          name: "right",
          pythonName: "right",
          blocklyId: "turtle_right",
          params: [{ name: "deg", type: "number", docDe: "Drehwinkel in Grad" }],
          returns: "void",
          docDe: "Dreht die Schildkröte im Uhrzeigersinn nach rechts.",
        },
        {
          name: "turnTo",
          pythonName: "turn_to",
          blocklyId: "turtle_turn_to",
          params: [{ name: "deg", type: "number", docDe: "Zielrichtung in Grad" }],
          returns: "void",
          docDe: "Setzt die Blickrichtung direkt auf den angegebenen Winkel.",
        },
        {
          name: "moveTo",
          pythonName: "move_to",
          blocklyId: "turtle_move_to",
          params: [
            { name: "x", type: "number", docDe: "Ziel-x-Koordinate" },
            { name: "y", type: "number", docDe: "Ziel-y-Koordinate" },
          ],
          returns: "void",
          docDe: "Bewegt die Schildkröte direkt zu (x, y) und zeichnet bei abgesenktem Stift.",
        },
        {
          name: "jumpTo",
          pythonName: "jump_to",
          blocklyId: "turtle_jump_to",
          params: [
            { name: "x", type: "number", docDe: "Ziel-x-Koordinate" },
            { name: "y", type: "number", docDe: "Ziel-y-Koordinate" },
          ],
          returns: "void",
          docDe: "Springt ohne zu zeichnen direkt zu (x, y).",
        },
        {
          name: "home",
          pythonName: "home",
          blocklyId: "turtle_home",
          params: [],
          returns: "void",
          docDe: "Kehrt zum Ursprung (0, 0) mit Blickrichtung 0° zurück.",
        },
        {
          name: "penUp",
          pythonName: "pen_up",
          blocklyId: "turtle_pen_up",
          params: [],
          returns: "void",
          docDe: "Hebt den Stift an (Bewegungen zeichnen nicht).",
        },
        {
          name: "penDown",
          pythonName: "pen_down",
          blocklyId: "turtle_pen_down",
          params: [],
          returns: "void",
          docDe: "Senkt den Stift ab (Bewegungen zeichnen Linien).",
        },
        {
          name: "setColor",
          pythonName: "set_color",
          blocklyId: "turtle_set_color",
          params: [{ name: "color", type: "color", docDe: "Farbname oder Hex-Farbe" }],
          returns: "void",
          docDe: "Ändert die Stift- und Füllfarbe.",
        },
        {
          name: "setWidth",
          pythonName: "set_width",
          blocklyId: "turtle_set_width",
          params: [{ name: "px", type: "number", defaultValue: 2, docDe: "Linienstärke in Pixeln" }],
          returns: "void",
          docDe: "Ändert die Linienstärke des Stifts.",
        },
        {
          name: "setOpacity",
          pythonName: "set_opacity",
          params: [{ name: "alpha", type: "number", defaultValue: 1, docDe: "Deckkraft von 0 bis 1" }],
          returns: "void",
          docDe: "Ändert die Deckkraft nachfolgender Linien und Flächen.",
        },
        {
          name: "beginFill",
          pythonName: "begin_fill",
          blocklyId: "turtle_fill_block",
          params: [],
          returns: "void",
          docDe: "Startet das Aufzeichnen einer geschlossenen Füllfläche.",
        },
        {
          name: "endFill",
          pythonName: "end_fill",
          blocklyId: "turtle_fill_block",
          params: [],
          returns: "void",
          docDe: "Schließt und füllt die seit beginFill gezeichnete Fläche.",
        },
        {
          name: "dot",
          pythonName: "dot",
          blocklyId: "turtle_dot",
          params: [{ name: "radius", type: "number", optional: true, defaultValue: 4, docDe: "Punktradius" }],
          returns: "void",
          docDe: "Zeichnet einen ausgefüllten Punkt an der aktuellen Position.",
        },
        {
          name: "arc",
          pythonName: "arc",
          blocklyId: "turtle_arc",
          params: [
            { name: "radius", type: "number", docDe: "Radius des Kreisbogens" },
            { name: "angleDeg", type: "number", docDe: "Mittelpunktswinkel in Grad" },
          ],
          returns: "void",
          docDe: "Zeichnet einen Kreisbogen mit gegebenem Radius und Winkel.",
        },
        {
          name: "circle",
          pythonName: "circle",
          blocklyId: "turtle_circle",
          params: [{ name: "radius", type: "number", docDe: "Kreisradius" }],
          returns: "void",
          docDe: "Zeichnet einen vollständigen Kreis mit dem angegebenen Radius.",
        },
        {
          name: "write",
          pythonName: "write",
          blocklyId: "turtle_write",
          params: [
            { name: "text", type: "string", docDe: "Auszugebender Text" },
            { name: "fontSize", type: "number", optional: true, defaultValue: 16, docDe: "Schriftgröße" },
          ],
          returns: "void",
          docDe: "Schreibt Text an der aktuellen Position der Schildkröte.",
        },
        {
          name: "setSpeed",
          pythonName: "speed",
          blocklyId: "turtle_speed",
          params: [{ name: "n", type: "number", defaultValue: 5, docDe: "Tempo von 0 bis 10" }],
          returns: "void",
          docDe: "Legt das Animationstempo der Schildkröte fest.",
        },
        {
          name: "instant",
          pythonName: "instant",
          params: [{ name: "enabled", type: "boolean", defaultValue: false, docDe: "Sofortzeichnen ein/aus" }],
          returns: "void",
          docDe: "Schaltet den Sofortmodus ohne Zwischenanimation ein oder aus.",
        },
        {
          name: "clear",
          pythonName: "clear",
          blocklyId: "turtle_clear",
          params: [],
          returns: "void",
          docDe: "Löscht alle bisher gezeichneten Linien und Formen.",
        },
      ],
      properties: [
        { name: "x", pythonName: "x", javaGetter: "getX", type: "number", docDe: "Aktuelle x-Koordinate." },
        { name: "y", pythonName: "y", javaGetter: "getY", type: "number", docDe: "Aktuelle y-Koordinate." },
        { name: "heading", pythonName: "heading", javaGetter: "getHeading", type: "number", docDe: "Aktuelle Blickrichtung in Grad." },
        { name: "isPenDown", pythonName: "is_pen_down", javaGetter: "isPenDown", type: "boolean", docDe: "Gibt an, ob der Stift abgesenkt ist." },
      ],
    },
    gridWorld: {
      coordinateSystem: "top-left-matrix",
      documentSchema: "oide.gridworld.v1",
      actorMethods: [
        { name: "move", pythonName: "move", blocklyId: "grid_move", params: [], returns: "boolean", docDe: "Geht einen Schritt vorwärts, falls das Feld frei ist." },
        { name: "turnLeft", pythonName: "turn_left", blocklyId: "grid_turn_left", params: [], returns: "void", docDe: "Dreht den Akteur um 90° nach links." },
        { name: "turnRight", pythonName: "turn_right", blocklyId: "grid_turn_right", params: [], returns: "void", docDe: "Dreht den Akteur um 90° nach rechts." },
        { name: "pickUp", pythonName: "pick_up", blocklyId: "grid_pick_up", params: [], returns: "boolean", docDe: "Hebt einen Gegenstand auf dem aktuellen Feld auf." },
        { name: "putDown", pythonName: "put_down", blocklyId: "grid_put_down", params: [], returns: "boolean", docDe: "Legt einen Gegenstand aus dem Inventar ab." },
        { name: "mark", pythonName: "mark", blocklyId: "grid_mark", params: [], returns: "void", docDe: "Markiert das aktuelle Feld." },
        { name: "unmark", pythonName: "unmark", blocklyId: "grid_unmark", params: [], returns: "void", docDe: "Entfernt die Markierung auf dem aktuellen Feld." },
        { name: "isFrontClear", pythonName: "is_front_clear", blocklyId: "grid_front_clear", params: [], returns: "boolean", docDe: "Prüft, ob das Feld direkt vor dem Akteur frei ist." },
        { name: "isLeftClear", pythonName: "is_left_clear", blocklyId: "grid_left_clear", params: [], returns: "boolean", docDe: "Prüft, ob das Feld links neben dem Akteur frei ist." },
        { name: "isRightClear", pythonName: "is_right_clear", blocklyId: "grid_right_clear", params: [], returns: "boolean", docDe: "Prüft, ob das Feld rechts neben dem Akteur frei ist." },
        { name: "isOnItem", pythonName: "is_on_item", blocklyId: "grid_on_item", params: [], returns: "boolean", docDe: "Prüft, ob auf dem aktuellen Feld ein Gegenstand liegt." },
        { name: "isOnGoal", pythonName: "is_on_goal", blocklyId: "grid_on_goal", params: [], returns: "boolean", docDe: "Prüft, ob der Akteur auf einem Zielfeld steht." },
        { name: "isMarked", pythonName: "is_marked", blocklyId: "grid_is_marked", params: [], returns: "boolean", docDe: "Prüft, ob das aktuelle Feld markiert ist." },
      ],
      cellMethods: [
        {
          name: "neighbors4",
          pythonName: "neighbors4",
          params: [
            { name: "x", type: "integer", docDe: "Spalte (0-basiert)" },
            { name: "y", type: "integer", docDe: "Zeile (0-basiert)" },
          ],
          returns: "coord[]",
          docDe: "Liefert alle begehbaren 4er-Nachbarn einer Zelle (Nord, Ost, Süd, West).",
        },
        {
          name: "setTile",
          pythonName: "set_tile",
          params: [
            { name: "x", type: "integer", docDe: "Spalte" },
            { name: "y", type: "integer", docDe: "Zeile" },
            { name: "tile", type: "tile", docDe: "Kacheltyp (floor, wall, goal, visited, path, ...)" },
          ],
          returns: "void",
          docDe: "Ändert den Kacheltyp einer Zelle.",
        },
        {
          name: "setHeat",
          pythonName: "set_heat",
          params: [
            { name: "x", type: "integer", docDe: "Spalte" },
            { name: "y", type: "integer", docDe: "Zeile" },
            { name: "heat", type: "number", docDe: "Intensität von 0 bis 1" },
          ],
          returns: "void",
          docDe: "Färbt eine Zelle für Heatmap- oder Distanzvisualisierungen ein.",
        },
        {
          name: "setLabel",
          pythonName: "set_label",
          params: [
            { name: "x", type: "integer", docDe: "Spalte" },
            { name: "y", type: "integer", docDe: "Zeile" },
            { name: "label", type: "string", docDe: "Kurzer Zelltext (z. B. Distanz)" },
          ],
          returns: "void",
          docDe: "Beschriftet eine Zelle mit einem kurzen Text.",
        },
        {
          name: "setArrow",
          pythonName: "set_arrow",
          params: [
            { name: "x", type: "integer", docDe: "Spalte" },
            { name: "y", type: "integer", docDe: "Zeile" },
            { name: "dir", type: "direction", docDe: "Pfeilrichtung (north, east, south, west)" },
          ],
          returns: "void",
          docDe: "Zeichnet einen Vorgänger- oder Richtungspfeil in der Zelle.",
        },
        {
          name: "commitGeneration",
          pythonName: "commit_generation",
          params: [],
          returns: "integer",
          docDe: "Schließt eine Berechnungsgeneration als Schritt in der Zeitleiste ab.",
        },
      ],
    },
  },
};
