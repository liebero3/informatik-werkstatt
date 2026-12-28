import type { ModuleKind } from "@oide/contracts";
import type { AutomatonDocument } from "../automata/engine.js";
import type { BlockProgramDocument } from "../blocks/ast.js";
import { hasWebOptOut, setWebOptOut } from "../web/web-doc.js";

export { createDefaultJavaClassContent, JAVA_FILE_NAME_RE } from "./java-file-name.js";
export { parseWebProjectDocument, serializeWebProjectDocument } from "../web/web-doc.js";

/**
 * Lightweight, dependency-free workshop metadata, starter documents, and
 * Beamer-opt-out helpers for Zone 1 shell (`ide.tsx`) so the initial bundle
 * does not statically pull any of the 7 workshop engines or UI views.
 */

export const BEAMER_OPT_OUT_LINE_COMMENT = "// nicht zeigen";
export const PYTHON_BEAMER_OPT_OUT_COMMENT = "# nicht zeigen";

export const DEFAULT_JAVA_SOURCE = `public class Main {
  public static void main(String[] args) {
    System.out.println("Hallo Informatik-Werkstatt!");
  }
}
`;

export const DEFAULT_SQL_SOURCE = `-- Beispielabfrage auf der Q1-Schuldatenbank „Instahub“
SELECT u.username, COUNT(l.post_id) AS likes
FROM users u
JOIN posts p ON p.user_id = u.id
LEFT JOIN likes l ON l.post_id = p.id
WHERE u.grade_level = 'Q1'
GROUP BY u.username
ORDER BY likes DESC;
`;

export const DEFAULT_PYTHON_SOURCE = `# Diffkurs Python: Geometrische Turtle-Blüte
from werkstatt import Turtle, Color

t = Turtle()
t.set_width(2.5)

colors = [
    Color.BLUE,
    Color.ORANGE,
    Color.BLUISH_GREEN,
    Color.REDDISH_PURPLE,
    Color.SKY_BLUE,
    Color.VERMILION,
]

def draw_petal(size):
    for _ in range(4):
        t.forward(size)
        t.left(90)

for i in range(12):
    t.set_color(colors[i % len(colors)])
    draw_petal(95)
    t.left(30)

print(f"Fertig! Position: ({round(t.x)}, {round(t.y)}), Richtung: {t.heading:.0f}°")
`;

export const DEFAULT_AUTOMATA_SOURCE = `${JSON.stringify(
  {
    schema: "oide.automata.v1",
    kind: "dfa",
    alphabet: ["0", "1"],
    states: [
      { id: "q0", label: "q0", x: 180, y: 180, isStart: true, isAccepting: true },
      { id: "q1", label: "q1", x: 400, y: 180, isStart: false, isAccepting: false },
    ],
    transitions: [
      { id: "t0", from: "q0", to: "q0", symbol: "0" },
      { id: "t1", from: "q0", to: "q1", symbol: "1" },
      { id: "t2", from: "q1", to: "q1", symbol: "0" },
      { id: "t3", from: "q1", to: "q0", symbol: "1" },
    ],
    meta: { title: "Gerade Anzahl Einsen (DEA)" },
  },
  null,
  2,
)}\n`;

export const DEFAULT_BLOCKS_SOURCE = `${JSON.stringify(
  {
    schema: "oide.blocks.v1",
    mode: "turtle",
    meta: { title: "Buntes Sechseck" },
    fibers: [
      {
        id: "main",
        trigger: "on_start",
        blocks: [
          { id: "hex-color", kind: "turtle_color", color: "#0072B2" },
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
          { id: "hex-say", kind: "say", text: { kind: "string", value: "Sechseck fertig!" } },
        ],
      },
    ],
  },
  null,
  2,
)}\n`;

export const DEFAULT_WEB_SOURCE = `${JSON.stringify(
  {
    schema: "oide.web.v1",
    entryHtml: "index.html",
    meta: { title: "Interaktive Visitenkarte" },
    files: [
      {
        path: "index.html",
        mimeType: "text/html;charset=utf-8",
        content:
          '<!doctype html>\n<html lang="de">\n<head>\n  <meta charset="utf-8" />\n  <title>Interaktive Visitenkarte</title>\n  <link rel="stylesheet" href="style.css" />\n</head>\n<body>\n  <main class="card">\n    <div class="avatar" aria-hidden="true">IW</div>\n    <h1>Kim Beispiel</h1>\n    <p class="role">Diffkurs Informatik · Klasse 9</p>\n    <p id="status" class="status">Status: Bereit für Web-Projekte</p>\n    <button id="toggle-btn" type="button">Farbschema wechseln</button>\n  </main>\n  <script type="module" src="app.js"></script>\n</body>\n</html>\n',
      },
      {
        path: "style.css",
        mimeType: "text/css;charset=utf-8",
        content:
          "body {\n  margin: 0;\n  min-height: 100vh;\n  display: grid;\n  place-items: center;\n  font-family: system-ui, sans-serif;\n  background: #f1f5f9;\n  color: #0f172a;\n}\n\n.card {\n  width: min(340px, 90vw);\n  padding: 24px;\n  border-radius: 16px;\n  background: #ffffff;\n  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.12);\n  text-align: center;\n}\n\n.card.accent {\n  background: #0f172a;\n  color: #f8fafc;\n}\n\n.avatar {\n  width: 64px;\n  height: 64px;\n  margin: 0 auto 12px;\n  border-radius: 50%;\n  display: grid;\n  place-items: center;\n  font-weight: 700;\n  background: #0072b2;\n  color: #ffffff;\n}\n\n.role {\n  margin: 4px 0 12px;\n  opacity: 0.78;\n}\n\nbutton {\n  margin-top: 12px;\n  padding: 10px 16px;\n  border: 0;\n  border-radius: 8px;\n  background: #009e73;\n  color: #ffffff;\n  font-weight: 600;\n  cursor: pointer;\n}\n",
      },
      {
        path: "app.js",
        mimeType: "text/javascript;charset=utf-8",
        content:
          'const card = document.querySelector(".card");\nconst btn = document.getElementById("toggle-btn");\nconst status = document.getElementById("status");\nlet clicks = 0;\n\nbtn?.addEventListener("click", () => {\n  clicks += 1;\n  card?.classList.toggle("accent");\n  if (status) {\n    status.textContent = "Farbwechsel: " + clicks + "× geklickt";\n  }\n});\n',
      },
    ],
  },
  null,
  2,
)}\n`;

export const DEFAULT_STRUKTOGRAMM_SOURCE = "{}";

export interface DefaultWorkshopSpec {
  readonly filePath: string;
  readonly source: string;
}

export function getDefaultWorkshopSpec(kind: ModuleKind): DefaultWorkshopSpec {
  switch (kind) {
    case "java":
      return { filePath: "Main.java", source: DEFAULT_JAVA_SOURCE };
    case "sql":
      return { filePath: "query.sql", source: DEFAULT_SQL_SOURCE };
    case "blocks":
      return { filePath: "program.blocks.json", source: DEFAULT_BLOCKS_SOURCE };
    case "python":
      return { filePath: "main.py", source: DEFAULT_PYTHON_SOURCE };
    case "web":
      return { filePath: "project.web.json", source: DEFAULT_WEB_SOURCE };
    case "automata":
      return { filePath: "automaton.json", source: DEFAULT_AUTOMATA_SOURCE };
    case "struktogramm":
      return { filePath: "struktogramm.json", source: DEFAULT_STRUKTOGRAMM_SOURCE };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toggleLineCommentOptOut(source: string, marker: string, optOut: boolean): string {
  const lines = source.split("\n");
  const hasMarker = lines[0]?.trim() === marker;
  if (optOut && !hasMarker) {
    return `${marker}\n${source}`;
  }
  if (!optOut && hasMarker) {
    return lines.slice(1).join("\n");
  }
  return source;
}

function hasJsonMetaOptOut(source: string): boolean {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!isPlainRecord(parsed)) {
      return false;
    }
    const meta = parsed["meta"];
    return isPlainRecord(meta) && meta["showcaseOptOut"] === true;
  } catch {
    return false;
  }
}

function setJsonMetaOptOut(source: string, optOut: boolean): string {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!isPlainRecord(parsed)) {
      return source;
    }
    const prevMeta = isPlainRecord(parsed["meta"]) ? { ...parsed["meta"] } : {};
    if (optOut) {
      prevMeta["showcaseOptOut"] = true;
    } else {
      delete prevMeta["showcaseOptOut"];
    }
    return `${JSON.stringify({ ...parsed, meta: prevMeta }, null, 2)}\n`;
  } catch {
    return source;
  }
}

function hasStruktogrammTopLevelOptOut(source: string): boolean {
  const firstLine = source.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine === BEAMER_OPT_OUT_LINE_COMMENT) {
    return true;
  }
  try {
    const parsed = JSON.parse(source) as unknown;
    return isPlainRecord(parsed) && parsed["showcaseOptOut"] === true;
  } catch {
    return false;
  }
}

function setStruktogrammTopLevelOptOut(source: string, optOut: boolean): string {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!isPlainRecord(parsed)) {
      return toggleLineCommentOptOut(source, BEAMER_OPT_OUT_LINE_COMMENT, optOut);
    }
    const next = { ...parsed };
    if (optOut) {
      next["showcaseOptOut"] = true;
    } else {
      delete next["showcaseOptOut"];
    }
    return `${JSON.stringify(next, null, 2)}\n`;
  } catch {
    return toggleLineCommentOptOut(source, BEAMER_OPT_OUT_LINE_COMMENT, optOut);
  }
}

/**
 * Older tasks started with an empty file or `{}`, and the beamer opt-out adds `meta` to that. Learners
 * have not saved anything of their own in any of these.
 */
export function isBlankDocument(source: string): boolean {
  if (source.trim() === "") {
    return true;
  }
  try {
    const parsed = JSON.parse(source) as unknown;
    return isPlainRecord(parsed) && Object.keys(parsed).every((key) => key === "meta");
  } catch {
    return false;
  }
}

/** Nothing drawn yet. The first state a learner adds becomes the start state. */
export const EMPTY_AUTOMATON: AutomatonDocument = {
  schema: "oide.automata.v1",
  kind: "dfa",
  alphabet: [],
  states: [],
  transitions: [],
};

export const EMPTY_BLOCK_PROGRAM: BlockProgramDocument = {
  schema: "oide.blocks.v1",
  mode: "turtle",
  fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
};

/**
 * Turns a blank file into an empty document that keeps its `meta`; anything else stays as it is.
 * New tasks, the editors and the grader all use this, so they agree on what "empty" means.
 */
export function completeBlankDocument(kind: "automata" | "blocks", source: string): string {
  if (!isBlankDocument(source)) {
    return source;
  }
  const empty = kind === "automata" ? EMPTY_AUTOMATON : EMPTY_BLOCK_PROGRAM;
  const own = source.trim() === "" ? {} : (JSON.parse(source) as object);
  return `${JSON.stringify({ ...empty, ...own }, null, 2)}\n`;
}

/**
 * Pure, engine-free check whether `source` requests `/beamer` opt-out for `kind`.
 */
export function hasModuleOptOut(kind: ModuleKind, source: string): boolean {
  switch (kind) {
    case "struktogramm":
      return hasStruktogrammTopLevelOptOut(source);
    case "automata":
    case "blocks":
      return hasJsonMetaOptOut(source);
    case "web":
      return hasWebOptOut(source);
    case "python":
      return source.split("\n", 1)[0]?.trim() === PYTHON_BEAMER_OPT_OUT_COMMENT;
    case "java":
    case "sql":
      return source.split("\n", 1)[0]?.trim() === BEAMER_OPT_OUT_LINE_COMMENT;
  }
}

/**
 * Pure, engine-free toggle of `/beamer` opt-out marker on `source` for `kind`.
 */
export function setModuleOptOut(kind: ModuleKind, source: string, optOut: boolean): string {
  switch (kind) {
    case "struktogramm":
      return setStruktogrammTopLevelOptOut(source, optOut);
    case "automata":
    case "blocks":
      return setJsonMetaOptOut(source, optOut);
    case "web":
      return setWebOptOut(source, optOut);
    case "python":
      return toggleLineCommentOptOut(source, PYTHON_BEAMER_OPT_OUT_COMMENT, optOut);
    case "java":
    case "sql":
      return toggleLineCommentOptOut(source, BEAMER_OPT_OUT_LINE_COMMENT, optOut);
  }
}
