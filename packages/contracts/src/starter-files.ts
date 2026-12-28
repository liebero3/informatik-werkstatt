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
 * Whether learners can work on the task in this file. Levels (`level.grid.json`), notes and kept
 * copies (`….eigene-fassung.txt`) do not count: the module neither runs nor checks them.
 */
export function isProgramFile(kind: ModuleKind, path: string): boolean {
  const lower = path.toLowerCase();
  return (
    !lower.endsWith(".grid.json") &&
    PROGRAM_EXTENSIONS[kind].some((extension) => lower.endsWith(extension))
  );
}

/**
 * The program learners start in and „Prüfen“ takes. Java and web projects have none, all their
 * files belong together: learners start in the first Java file or in the page of the preview.
 */
export function pickMainProgram<T extends { readonly path: string }>(
  kind: ModuleKind,
  files: readonly T[],
): T | undefined {
  const programs = files.filter((file) => isProgramFile(kind, file.path));
  if (kind === "java") {
    return programs[0];
  }
  if (kind === "web") {
    return findWebStartPage(programs) ?? programs[0];
  }
  return (
    programs.find((file) => file.path === DEFAULT_FILE_PATHS[kind]) ??
    programs.find((file) => file.path.toLowerCase().endsWith(`.${kind}.json`)) ??
    programs[0]
  );
}

export function hasEditableProgram(
  kind: ModuleKind,
  files: readonly Pick<AssignmentStarterFile, "path" | "mode">[],
): boolean {
  return files.some(
    ({ path, mode }) => (mode ?? "editable") === "editable" && isProgramFile(kind, path),
  );
}

/**
 * Whether a file holds a whole web project (`oide.web.v1`) instead of a single page, style sheet or
 * script. Also true for a damaged project, which must not be mistaken for a normal text file.
 */
export function isStoredWebProject(content: string): boolean {
  return /^\s*\{[^]*"schema"\s*:\s*"oide\.web\.v1"/.test(content);
}

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/** The page a web project starts with: `index.html`, else the first one learners can edit. */
export function findWebStartPage<T extends { readonly path: string; readonly readOnly?: boolean }>(
  files: readonly T[],
): T | undefined {
  const pages = files.filter((f) => isHtmlPath(f.path));
  return (
    pages.find((f) => /^index\.html?$/i.test(f.path)) ??
    pages.find((f) => f.readOnly !== true) ??
    pages[0]
  );
}

/** The closing sign is optional: searching for a missing one again and again takes minutes. */
const JAVA_TEXT_AND_COMMENTS =
  /"""(?:\\[\s\S]|[^\\])*?(?:"""|\\?$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/g;

/** Whether Java source contains `@Test`, with or without its package, outside comments and texts. */
export function hasJUnitTest(source: string): boolean {
  return /@\s*(?:[\w$]+\s*\.\s*)*Test\b/.test(source.replace(JAVA_TEXT_AND_COMMENTS, " "));
}

const MODULES_WITHOUT_CHECK: ReadonlySet<ModuleKind> = new Set(["web", "struktogramm"]);

/**
 * Whether „Prüfen“ can tell a wrong solution from a right one: the module has automatic checks and
 * the assignment brings a test. Without one, „Prüfen“ only says whether the program runs. A hidden
 * test counts even if it turns out to be invalid.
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
        (kind === "java" && isProgramFile(kind, path) && hasJUnitTest(content)),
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
