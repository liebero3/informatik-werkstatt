import type { ModuleKind } from "@oide/contracts";

/**
 * Lightweight, zero-dependency helper for collecting shareable/exportable project files
 * from the active workshop or workspace.
 *
 * Strictly excludes staff-only hidden grading tests (`hiddenFromStudents === true` /
 * `isHiddenTest === true`) so teachers never accidentally leak hidden tests into
 * `.oide-project.json` bundles or `#s=v1...` task links.
 */

export interface LocalProjectFile {
  readonly path: string;
  readonly content: string;
}

export interface CollectShareableFilesInput {
  readonly moduleKind: ModuleKind;
  readonly source: string;
  readonly activeFilePath: string;
  readonly activeFileId: string | null;
  readonly workspaceFiles: readonly {
    readonly id: string;
    readonly path: string;
    readonly content: string;
    readonly hiddenFromStudents?: boolean;
  }[];
  readonly guestJavaFiles: readonly {
    readonly path: string;
    readonly content: string;
    readonly isHiddenTest?: boolean;
  }[];
}

export function collectShareableLocalProjectFiles(
  input: CollectShareableFilesInput,
): readonly LocalProjectFile[] {
  if (input.workspaceFiles.length > 0) {
    return input.workspaceFiles
      .filter((f) => f.hiddenFromStudents !== true)
      .map((f) => ({
        path: f.path,
        content: f.id === input.activeFileId ? input.source : f.content,
      }));
  }
  if (input.moduleKind === "java") {
    return input.guestJavaFiles
      .filter((f) => f.isHiddenTest !== true)
      .map((f) => ({
        path: f.path,
        content: f.path === input.activeFilePath ? input.source : f.content,
      }));
  }
  return [{ path: input.activeFilePath, content: input.source }];
}
