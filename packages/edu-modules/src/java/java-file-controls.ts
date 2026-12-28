/**
 * Pure helpers for the Java multi-file project bar and touch-safe active-file
 * actions (Issue #129).
 *
 * Separates destructive / mutating actions (rename, delete) from file-switching
 * tabs and determines when the compact file-picker menu is shown.
 */

export interface JavaFileBarItem {
  readonly id: number;
  readonly path: string;
  readonly isLocked?: boolean;
}

export interface ResolveJavaFileBarActionsInput {
  readonly projectFiles: readonly JavaFileBarItem[] | undefined;
  readonly activeFilePath: string | undefined;
  readonly readOnly: boolean;
  readonly examMode: boolean;
  readonly hasCreateHandler: boolean;
  readonly hasRenameHandler: boolean;
  readonly hasDeleteHandler: boolean;
}

export interface JavaFileBarActionsState {
  readonly activeFile: JavaFileBarItem | null;
  readonly showFilePicker: boolean;
  readonly canCreate: boolean;
  readonly canRename: boolean;
  readonly canDelete: boolean;
}

/** Whether learners keep a file they can edit if `path` is deleted. */
export function hasOtherEditableFile(
  files: readonly Pick<JavaFileBarItem, "path" | "isLocked">[],
  path: string,
): boolean {
  return files.some((file) => file.path !== path && file.isLocked !== true);
}

/**
 * Computes which active-file controls and file-picker menu should be rendered
 * in `JavaWorkspaceView`. Guarantees that rename and delete are never enabled
 * for locked files, the last file that is not locked (delete), `readOnly`, or `examMode`.
 */
export function resolveJavaFileBarActions(
  input: ResolveJavaFileBarActionsInput,
): JavaFileBarActionsState {
  const files = input.projectFiles ?? [];
  const activeFile =
    files.find((f) => f.path === input.activeFilePath) ?? files[0] ?? null;

  const canMutateWorkspace = !input.readOnly && !input.examMode;
  const canMutateActive =
    canMutateWorkspace && activeFile !== null && activeFile.isLocked !== true;

  return {
    activeFile,
    showFilePicker: files.length > 1,
    canCreate: canMutateWorkspace && input.hasCreateHandler,
    canRename: canMutateActive && input.hasRenameHandler,
    canDelete:
      canMutateActive &&
      input.hasDeleteHandler &&
      hasOtherEditableFile(files, activeFile.path),
  };
}
