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
  | "direction"
  | "number[]"
  | "function"
  | "sprite"
  | "rgba";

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
    readonly spriteStage: {
      readonly coordinateSystem: "bottom-left-stage";
      readonly fixedHz: 60;
      readonly maxSprites: 512;
      readonly maxClones: 64;
      readonly stageMethods: readonly StageApiMethodSpec[];
      readonly spriteMethods: readonly StageApiMethodSpec[];
      readonly spriteProperties: readonly StageApiPropertySpec[];
      readonly input: {
        readonly canonicalName: "Input";
        readonly aliases: readonly ["Key"];
        readonly methods: readonly StageApiMethodSpec[];
      };
    };
    readonly pixelCanvas: {
      readonly coordinateSystem: "top-left-matrix";
      readonly maxDimension: 1024;
      readonly methods: readonly StageApiMethodSpec[];
    };
    readonly plot: {
      readonly canonicalName: "Plot";
      readonly aliases: readonly ["Plotter"];
      readonly coordinateSystem: "center-math";
      readonly methods: readonly StageApiMethodSpec[];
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
          name: "fill",
          pythonName: "fill",
          blocklyId: "turtle_fill_block",
          params: [{ name: "color", type: "color", optional: true, docDe: "Füllfarbe; danach gilt wieder die vorherige Stiftfarbe" }],
          returns: "void",
          docDe: "Nur in Python: „with t.fill(farbe):“ füllt die im eingerückten Block gezeichnete Fläche.",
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
    spriteStage: {
      coordinateSystem: "bottom-left-stage",
      fixedHz: 60,
      maxSprites: 512,
      maxClones: 64,
      stageMethods: [
        {
          name: "init",
          pythonName: "init",
          params: [
            { name: "width", type: "integer", optional: true, defaultValue: 800, docDe: "Bühnenbreite in Einheiten" },
            { name: "height", type: "integer", optional: true, defaultValue: 600, docDe: "Bühnenhöhe in Einheiten" },
            { name: "background", type: "color", optional: true, defaultValue: "#0F172A", docDe: "Hintergrundfarbe" },
          ],
          returns: "void",
          docDe: "Initialisiert die 2D-Sprite-Bühne.",
        },
        {
          name: "onUpdate",
          pythonName: "on_update",
          blocklyId: "stage_forever",
          params: [{ name: "fn", type: "function", docDe: "Callback für jeden 60-Hz-Tick (dt)" }],
          returns: "void",
          docDe: "Registriert die Spiellogik, die 60-mal pro Sekunde ausgeführt wird.",
        },
        {
          name: "every",
          pythonName: "every",
          params: [
            { name: "intervalSec", type: "number", docDe: "Intervall in Sekunden" },
            { name: "fn", type: "function", docDe: "Wiederkehrender Callback" },
          ],
          returns: "integer",
          docDe: "Führt eine Funktion regelmäßig alle intervalSec Sekunden aus.",
        },
        {
          name: "ask",
          pythonName: "ask",
          blocklyId: "stage_ask",
          params: [
            { name: "prompt", type: "string", docDe: "Frage an die Benutzerin oder den Benutzer" },
            { name: "callback", type: "function", optional: true, docDe: "Callback mit der eingegebenen Antwort" },
          ],
          returns: "string",
          docDe: "Stellt eine interaktive Eingabefrage auf der Bühne (ersetzt stage.prompt).",
        },
        {
          name: "shakeCamera",
          pythonName: "shake_camera",
          blocklyId: "stage_camera_shake",
          params: [
            { name: "amp", type: "number", docDe: "Stärke des Wackelns in Einheiten" },
            { name: "sec", type: "number", docDe: "Dauer in Sekunden" },
          ],
          returns: "void",
          docDe: "Lässt die Bühnenkamera deterministisch wackeln.",
        },
        {
          name: "burstParticles",
          pythonName: "burst_particles",
          blocklyId: "stage_particles_burst",
          params: [
            { name: "x", type: "number", docDe: "x-Position" },
            { name: "y", type: "number", docDe: "y-Position" },
            { name: "preset", type: "string", optional: true, defaultValue: "spark", docDe: "Partikel-Preset" },
            { name: "color", type: "color", optional: true, defaultValue: "#E69F00", docDe: "Partikelfarbe" },
            { name: "count", type: "integer", optional: true, defaultValue: 16, docDe: "Anzahl der Partikel" },
          ],
          returns: "void",
          docDe: "Erzeugt einen deterministischen Partikel-Effekt an (x, y).",
        },
        {
          name: "playSound",
          pythonName: "play_sound",
          blocklyId: "stage_play_sound",
          params: [
            { name: "presetOrFreq", type: "string", docDe: "Sound-Preset oder Frequenz in Hz" },
            { name: "durationMs", type: "number", optional: true, defaultValue: 150, docDe: "Dauer in Millisekunden" },
          ],
          returns: "void",
          docDe: "Spielt ein WebAudio-Sound-Preset oder einen Synthesizer-Ton ab.",
        },
      ],
      spriteMethods: [
        {
          name: "moveAndSlide",
          pythonName: "move_and_slide",
          blocklyId: "sprite_move_and_slide",
          params: [
            { name: "dx", type: "number", docDe: "Bewegung in x-Richtung" },
            { name: "dy", type: "number", docDe: "Bewegung in y-Richtung" },
          ],
          returns: "boolean",
          docDe: "Bewegt den Sprite und gleitet sauber an soliden Hindernissen entlang.",
        },
        {
          name: "moveAndBounce",
          pythonName: "move_and_bounce",
          blocklyId: "sprite_move_and_bounce",
          params: [
            { name: "dx", type: "number", docDe: "Bewegung in x-Richtung" },
            { name: "dy", type: "number", docDe: "Bewegung in y-Richtung" },
            { name: "restitution", type: "number", optional: true, defaultValue: 1, docDe: "Abprallfaktor (0..1)" },
          ],
          returns: "boolean",
          docDe: "Bewegt den Sprite und prallt an soliden Hindernissen ab.",
        },
        {
          name: "clampToStage",
          pythonName: "clamp_to_stage",
          blocklyId: "sprite_clamp_to_stage",
          params: [],
          returns: "void",
          docDe: "Hält den Sprite innerhalb der sichtbaren Bühnengrenzen.",
        },
        {
          name: "wrapAroundStage",
          pythonName: "wrap_around_stage",
          blocklyId: "sprite_wrap_around_stage",
          params: [],
          returns: "void",
          docDe: "Lässt den Sprite am gegenüberliegenden Bühnenrand wieder erscheinen.",
        },
        {
          name: "collidesWith",
          pythonName: "collides_with",
          blocklyId: "sprite_collides_with",
          params: [{ name: "other", type: "sprite", docDe: "Anderer Sprite" }],
          returns: "boolean",
          docDe: "Prüft präzise auf Kollision (AABB, Kreis oder rotiertes OBB via SAT).",
        },
        {
          name: "say",
          pythonName: "say",
          blocklyId: "sprite_say",
          params: [
            { name: "text", type: "string", docDe: "Sprechblasen-Text" },
            { name: "ttlSec", type: "number", optional: true, defaultValue: 2, docDe: "Anzeigedauer in Sekunden" },
          ],
          returns: "void",
          docDe: "Zeigt eine Sprechblase über dem Sprite an.",
        },
        {
          name: "clone",
          pythonName: "clone",
          blocklyId: "sprite_clone",
          params: [],
          returns: "sprite",
          docDe: "Erzeugt einen Klon des Sprites (maximal 64 aktive Klone).",
        },
      ],
      spriteProperties: [
        { name: "x", pythonName: "x", javaGetter: "getX", type: "number", docDe: "Aktuelle x-Position." },
        { name: "y", pythonName: "y", javaGetter: "getY", type: "number", docDe: "Aktuelle y-Position." },
        { name: "vx", pythonName: "vx", javaGetter: "getVx", type: "number", docDe: "Geschwindigkeit in x-Richtung." },
        { name: "vy", pythonName: "vy", javaGetter: "getVy", type: "number", docDe: "Geschwindigkeit in y-Richtung." },
        { name: "rotDeg", pythonName: "rot_deg", javaGetter: "getRotation", type: "number", docDe: "Drehwinkel in Grad." },
        { name: "visible", pythonName: "visible", javaGetter: "isVisible", type: "boolean", docDe: "Sichtbarkeit des Sprites." },
      ],
      input: {
        canonicalName: "Input",
        aliases: ["Key"],
        methods: [
          {
            name: "axisX",
            pythonName: "axis_x",
            blocklyId: "input_axis_x",
            params: [],
            returns: "number",
            docDe: "Liefert die horizontale Steuerachse (-1 links, 0 neutral, +1 rechts).",
          },
          {
            name: "axisY",
            pythonName: "axis_y",
            blocklyId: "input_axis_y",
            params: [],
            returns: "number",
            docDe: "Liefert die vertikale Steuerachse (-1 unten, 0 neutral, +1 oben).",
          },
          {
            name: "isKeyDown",
            pythonName: "is_key_down",
            blocklyId: "input_key_down",
            params: [{ name: "key", type: "string", docDe: "Tastenname (z. B. 'Space', 'ArrowLeft')" }],
            returns: "boolean",
            docDe: "Prüft, ob eine Taste aktuell gedrückt gehalten wird.",
          },
          {
            name: "isKeyPressed",
            pythonName: "is_key_pressed",
            blocklyId: "input_key_pressed",
            params: [{ name: "key", type: "string", docDe: "Tastenname" }],
            returns: "boolean",
            docDe: "Prüft flankengesteuert, ob eine Taste in diesem Tick neu gedrückt wurde.",
          },
        ],
      },
    },
    pixelCanvas: {
      coordinateSystem: "top-left-matrix",
      maxDimension: 1024,
      methods: [
        {
          name: "getPixel",
          pythonName: "get_pixel",
          params: [
            { name: "x", type: "integer", docDe: "Spalte (0..width-1)" },
            { name: "y", type: "integer", docDe: "Zeile (0..height-1)" },
          ],
          returns: "rgba",
          docDe: "Liest die RGBA-Farbwerte (0..255) eines Pixels aus.",
        },
        {
          name: "setPixel",
          pythonName: "set_pixel",
          params: [
            { name: "x", type: "integer", docDe: "Spalte" },
            { name: "y", type: "integer", docDe: "Zeile" },
            { name: "r", type: "integer", docDe: "Rot-Anteil (0..255)" },
            { name: "g", type: "integer", docDe: "Grün-Anteil (0..255)" },
            { name: "b", type: "integer", docDe: "Blau-Anteil (0..255)" },
            { name: "a", type: "integer", optional: true, defaultValue: 255, docDe: "Alpha-Anteil (0..255)" },
          ],
          returns: "void",
          docDe: "Setzt ein einzelnes Pixel auf die angegebene RGBA-Farbe.",
        },
        {
          name: "fill",
          pythonName: "fill",
          params: [
            { name: "r", type: "integer", docDe: "Rot (0..255)" },
            { name: "g", type: "integer", docDe: "Grün (0..255)" },
            { name: "b", type: "integer", docDe: "Blau (0..255)" },
            { name: "a", type: "integer", optional: true, defaultValue: 255, docDe: "Alpha (0..255)" },
          ],
          returns: "void",
          docDe: "Füllt die gesamte Pixel-Leinwand einfarbig.",
        },
        {
          name: "fillRect",
          pythonName: "fill_rect",
          params: [
            { name: "x", type: "integer", docDe: "Linke obere x-Koordinate" },
            { name: "y", type: "integer", docDe: "Linke obere y-Koordinate" },
            { name: "w", type: "integer", docDe: "Breite in Pixeln" },
            { name: "h", type: "integer", docDe: "Höhe in Pixeln" },
            { name: "r", type: "integer", docDe: "Rot (0..255)" },
            { name: "g", type: "integer", docDe: "Grün (0..255)" },
            { name: "b", type: "integer", docDe: "Blau (0..255)" },
          ],
          returns: "void",
          docDe: "Füllt ein Rechteck mit einer RGBA-Farbe.",
        },
        {
          name: "drawLine",
          pythonName: "draw_line",
          params: [
            { name: "x0", type: "integer", docDe: "Start-x" },
            { name: "y0", type: "integer", docDe: "Start-y" },
            { name: "x1", type: "integer", docDe: "Ziel-x" },
            { name: "y1", type: "integer", docDe: "Ziel-y" },
            { name: "r", type: "integer", docDe: "Rot (0..255)" },
            { name: "g", type: "integer", docDe: "Grün (0..255)" },
            { name: "b", type: "integer", docDe: "Blau (0..255)" },
          ],
          returns: "void",
          docDe: "Zeichnet eine pixelgenaue Bresenham-Linie.",
        },
        {
          name: "flush",
          pythonName: "flush",
          params: [],
          returns: "void",
          docDe: "Überträgt nur den geänderten Bildbereich (Dirty-Rect) an den Renderer.",
        },
      ],
    },
    plot: {
      canonicalName: "Plot",
      aliases: ["Plotter"],
      coordinateSystem: "center-math",
      methods: [
        {
          name: "line",
          pythonName: "line",
          params: [
            { name: "xs", type: "number[]", docDe: "x-Werte" },
            { name: "ys", type: "number[]", docDe: "y-Werte" },
            { name: "label", type: "string", optional: true, docDe: "Legenden-Bezeichnung" },
          ],
          returns: "void",
          docDe: "Fügt eine Linienreihe mit Okabe-Ito-Farbe hinzu.",
        },
        {
          name: "scatter",
          pythonName: "scatter",
          params: [
            { name: "xs", type: "number[]", docDe: "x-Werte" },
            { name: "ys", type: "number[]", docDe: "y-Werte" },
            { name: "label", type: "string", optional: true, docDe: "Legenden-Bezeichnung" },
          ],
          returns: "void",
          docDe: "Fügt ein Streudiagramm (Punktwolke) hinzu.",
        },
        {
          name: "bar",
          pythonName: "bar",
          params: [
            { name: "xs", type: "number[]", docDe: "x-Positionen" },
            { name: "ys", type: "number[]", docDe: "Balkenhöhen" },
            { name: "label", type: "string", optional: true, docDe: "Legenden-Bezeichnung" },
          ],
          returns: "void",
          docDe: "Fügt ein Balkendiagramm hinzu.",
        },
        {
          name: "plotFunction",
          pythonName: "function",
          params: [
            { name: "fn", type: "function", docDe: "Mathematische Funktion f(x)" },
            { name: "xMin", type: "number", docDe: "Untere Intervallgrenze" },
            { name: "xMax", type: "number", docDe: "Obere Intervallgrenze" },
          ],
          returns: "void",
          docDe: "Zeichnet einen Funktionsgraphen mit sicherer Lückenbehandlung für NaN/Infinity.",
        },
        {
          name: "commit",
          pythonName: "show",
          params: [],
          returns: "void",
          docDe: "Überträgt das fertige Diagramm an den Bühnen-Renderer.",
        },
      ],
    },
  },
};
