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

/**
 * Why learners would have nothing to edit, for teachers; `undefined` if they have. Without an
 * editable file they get the default file of the module, unless a read-only file takes its place.
 * Hidden tests are stored in a folder of their own and never do.
 */
export function describeMissingEditableFile(
  kind: ModuleKind,
  files: readonly AssignmentStarterFile[],
): string | undefined {
  if (files.some(({ mode }) => mode === undefined || mode === "editable")) {
    return undefined;
  }
  const defaultPath = DEFAULT_FILE_PATHS[kind];
  const blocking = files.find(
    ({ path, mode }) => mode === "readonly" && pathsCollide(path, defaultPath),
  );
  return blocking === undefined
    ? undefined
    : `Lernende hätten keine Datei zum Bearbeiten: „${blocking.path}“ ist schreibgeschützt und belegt den Namen der Vorlage „${defaultPath}“. Stelle eine Datei auf „Bearbeitbar“ oder füge eine bearbeitbare Datei hinzu.`;
}
