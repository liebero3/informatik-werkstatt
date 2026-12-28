import { isStoredWebProject, type ModuleKind, type WorkspaceFile } from "@oide/contracts";

/** Modules in which several people can type at once. In the others, helpers watch instead. */
export const COLLAB_SUPPORTED_MODULES: ReadonlySet<ModuleKind> = new Set([
  "java",
  "python",
  "sql",
  "web",
]);

/**
 * Only plain text can be edited together. Blocks, diagrams and older web projects, which keep all
 * their pages in one file, are stored as JSON; merging two edits could make that unreadable.
 */
export function canShareFiles(moduleKind: ModuleKind, files: readonly WorkspaceFile[]): boolean {
  return (
    COLLAB_SUPPORTED_MODULES.has(moduleKind) &&
    !(moduleKind === "web" && files.some((file) => isStoredWebProject(file.content)))
  );
}
