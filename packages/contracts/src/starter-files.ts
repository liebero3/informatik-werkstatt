import type { ModuleKind } from "./common.js";
import { pathsCollide } from "./task-files.js";
import type { AssignmentStarterFile } from "./workspace.js";

/** File a module starts with if the assignment brings no editable one. */
export const DEFAULT_FILE_PATHS: Readonly<Record<ModuleKind, string>> = {
  java: "Main.java",
  python: "main.py",
  sql: "query.sql",
  web: "index.html",
  struktogramm: "diagram.json",
  automata: "automaton.json",
  blocks: "blocks.json",
};

/** Files learners can write, run or check a solution in. The first one is named in messages. */
const PROGRAM_EXTENSIONS: Readonly<Record<ModuleKind, readonly string[]>> = {
  java: [".java"],
  python: [".py"],
  sql: [".sql"],
  web: [".html", ".htm", ".css", ".js", ".mjs", ".json"],
  struktogramm: [".json"],
  automata: [".json"],
  blocks: [".json"],
};

/**
 * Whether learners can work on the task in this file. Data, notes and kept copies
 * (`….eigene-fassung.txt`) do not count: the module neither runs nor checks them.
 */
export function isProgramFile(kind: ModuleKind, path: string): boolean {
  const lower = path.toLowerCase();
  return PROGRAM_EXTENSIONS[kind].some((extension) => lower.endsWith(extension));
}

export function hasEditableProgram(
  kind: ModuleKind,
  files: readonly Pick<AssignmentStarterFile, "path" | "mode">[],
): boolean {
  return files.some(
    ({ path, mode }) => (mode ?? "editable") === "editable" && isProgramFile(kind, path),
  );
}

const MODULES_WITHOUT_CHECK: ReadonlySet<ModuleKind> = new Set(["web", "struktogramm"]);

/**
 * Whether „Prüfen“ can recognise a wrong solution: the module has automatic checks and the
 * assignment brings a test.
 */
export function canCheckSolution(
  kind: ModuleKind,
  files: readonly AssignmentStarterFile[],
): boolean {
  return (
    !MODULES_WITHOUT_CHECK.has(kind) &&
    files.some(
      ({ path, content, mode }) =>
        mode === "hidden" ||
        (kind === "java" && isProgramFile(kind, path) && /@Test\b/.test(content)),
    )
  );
}

/**
 * Why learners would have nothing to work in, for teachers; `undefined` if they have. Without an
 * editable program they get the default file of the module, unless its name is taken. Hidden tests
 * are stored in a folder of their own and never take it.
 */
export function describeMissingEditableFile(
  kind: ModuleKind,
  files: readonly AssignmentStarterFile[],
): string | undefined {
  if (hasEditableProgram(kind, files)) {
    return undefined;
  }
  const defaultPath = DEFAULT_FILE_PATHS[kind];
  const blocking = files.find(
    ({ path, mode }) => mode !== "hidden" && pathsCollide(path, defaultPath),
  );
  if (blocking === undefined) {
    return undefined;
  }
  const extension = PROGRAM_EXTENSIONS[kind][0]!;
  const locked = blocking.mode === "readonly" ? "ist schreibgeschützt und " : "";
  return `Lernende hätten keine ${extension}-Datei zum Bearbeiten: „${blocking.path}“ ${locked}belegt den Namen der Vorlage „${defaultPath}“. Stelle eine ${extension}-Datei auf „Bearbeitbar“ oder füge eine bearbeitbare hinzu.`;
}
