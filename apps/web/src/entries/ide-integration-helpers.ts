import { useCallback, useState } from "preact/hooks";
import {
  hasModuleOptOut,
  parseWebProjectDocument,
  serializeWebProjectDocument,
} from "@oide/edu-modules/meta";
import {
  isPythonDataFile,
  isStoredWebProject,
  normalizeJavaRunLimits,
  type CollabParticipant,
  type JavaRunLimits,
  type ModuleKind,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceSnapshotSummary,
} from "@oide/contracts";
import type { SearchableProjectFile } from "@oide/ui";
import type {
  SnapshotHistoryListState,
  SnapshotRefKind,
  SnapshotSummaryItem,
} from "@oide/ui/snapshot-history";
import type { JavaProjectFile } from "@oide/edu-modules/java";
import type { CollabSyncStatus } from "./collab-client.js";

/**
 * Level files a Python program may open with `GridWorld.load("level.grid.json")`. The grader passes
 * the same ones, so files that only teachers can see are left out here too.
 */
export function buildPythonDataFiles(
  workspaceFiles: readonly WorkspaceFile[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    workspaceFiles
      .filter((f) => f.hiddenFromStudents !== true && isPythonDataFile(f.path))
      .map((f) => [f.path, f.content]),
  );
}

/**
 * Extracts per-task Java browser run limits from an active workspace for `JavaWorkspaceView` (#185).
 * Returns `undefined` for free workshops, non-Java modules, or tasks using default limits.
 */
export function resolveWorkspaceJavaRunLimits(
  workspace: Pick<WorkspaceDetail, "moduleKind" | "javaRunLimits"> | null | undefined,
): JavaRunLimits | undefined {
  if (workspace === null || workspace === undefined || workspace.moduleKind !== "java") {
    return undefined;
  }
  return normalizeJavaRunLimits(workspace.javaRunLimits);
}

/**
 * Updates live Java browser run limits from a refreshed `WorkspaceDetail` (#185).
 * Keeps the previous object reference when the normalized limits did not change so
 * unchanged refreshes do not force unnecessary re-renders.
 */
export function mergeWorkspaceJavaRunLimits(
  previous: JavaRunLimits | undefined,
  refreshed: Pick<WorkspaceDetail, "moduleKind" | "javaRunLimits"> | null | undefined,
): JavaRunLimits | undefined {
  const next = resolveWorkspaceJavaRunLimits(refreshed);
  if (
    previous?.timeLimitMs === next?.timeLimitMs &&
    previous?.stepBudget === next?.stepBudget
  ) {
    return previous;
  }
  return next;
}

/**
 * Selects the live Java browser run limits forwarded to `JavaWorkspaceView` (#185).
 * Ensures free workshops and non-Java modules never inherit stale assignment limits.
 */
export function selectActiveJavaRunLimits(
  activeWorkspace: Pick<WorkspaceDetail, "moduleKind"> | null | undefined,
  liveLimits: JavaRunLimits | undefined,
): JavaRunLimits | undefined {
  return activeWorkspace?.moduleKind === "java" ? liveLimits : undefined;
}

/**
 * Manages live per-task Java browser run limits independently of `activeWorkspace` object
 * identity so background `refreshTaskFiles` updates take effect without re-running unrelated
 * workspace-open effects (#185).
 */
export function useWorkspaceJavaRunLimits() {
  const [limits, setLimits] = useState<JavaRunLimits | undefined>(undefined);
  const loadFromWorkspace = useCallback(
    (workspace: Pick<WorkspaceDetail, "moduleKind" | "javaRunLimits"> | null | undefined) => {
      setLimits(resolveWorkspaceJavaRunLimits(workspace));
    },
    [],
  );
  const syncFromRefresh = useCallback(
    (detail: Pick<WorkspaceDetail, "moduleKind" | "javaRunLimits"> | null | undefined) => {
      setLimits((prev) => mergeWorkspaceJavaRunLimits(prev, detail));
    },
    [],
  );
  const clear = useCallback(() => {
    setLimits(undefined);
  }, []);
  return { limits, loadFromWorkspace, syncFromRefresh, clear };
}

/**
 * Whether the Beamer opt-out is on after an edit led to `source`. HTML, CSS and JavaScript
 * files carry no mark for it, so the setting of the workspace stays.
 */
export function beamerOptOutAfterEdit(kind: ModuleKind, source: string, current: boolean): boolean {
  return kind === "web" && !isStoredWebProject(source) ? current : hasModuleOptOut(kind, source);
}

function readWebProject(source: string): ReturnType<typeof parseWebProjectDocument> | null {
  try {
    return parseWebProjectDocument(source);
  } catch {
    return null;
  }
}

export interface BuildSearchableProjectFilesInput {
  readonly moduleKind: ModuleKind;
  readonly source: string;
  readonly activeFilePath: string;
  readonly activeFileId: string | null;
  readonly workspaceFiles: readonly WorkspaceFile[];
  readonly guestJavaFiles: readonly JavaProjectFile[];
  readonly isWorkspaceFrozen: boolean;
}

/**
 * Builds the list of currently accessible searchable project files (including unsaved RAM buffers)
 * for CommandPalette quick-open and ProjectSearchModal (#120).
 * Never includes hidden test files or foreign workspace files.
 */
export function buildSearchableProjectFiles(
  input: BuildSearchableProjectFilesInput,
): readonly SearchableProjectFile[] {
  const {
    moduleKind,
    source,
    activeFilePath,
    activeFileId,
    workspaceFiles,
    guestJavaFiles,
    isWorkspaceFrozen,
  } = input;

  if (moduleKind === "web") {
    const webDoc = readWebProject(source);
    if (webDoc !== null) {
      const isLocked = workspaceFiles.find((f) => f.id === activeFileId)?.readOnly === true;
      return webDoc.files.map((f) => ({
        path: f.path,
        content: f.content,
        ...(isLocked ? { isLocked: true, readOnly: true } : {}),
        ...(isWorkspaceFrozen ? { readOnly: true } : {}),
      }));
    }
  }

  const withLock = (path: string, content: string, readOnly: boolean): SearchableProjectFile => ({
    path,
    content,
    // The web view shows a damaged project, or one next to separate files, read-only.
    ...(readOnly || (moduleKind === "web" && isStoredWebProject(content))
      ? { isLocked: true, readOnly: true }
      : {}),
    ...(isWorkspaceFrozen ? { readOnly: true } : {}),
  });

  if (workspaceFiles.length > 0) {
    return workspaceFiles
      .filter(
        (f) =>
          f.hiddenFromStudents !== true &&
          (f as { readonly isHiddenTest?: boolean }).isHiddenTest !== true,
      )
      .map((f) =>
        withLock(f.path, f.id === activeFileId ? source : f.content, f.readOnly === true),
      );
  }

  if (moduleKind === "java") {
    return guestJavaFiles.map((f) => ({
      path: f.path,
      content: f.path === activeFilePath ? source : f.content,
      ...(f.isLocked === true ? { isLocked: true, readOnly: true } : {}),
    }));
  }

  return [withLock(activeFilePath, source, false)];
}

/**
 * Why replacing is off, else `null`. Drawings and blocks are stored as JSON and the search sees that
 * JSON, so replacing text in it could make the document unreadable. Damaged web projects are locked
 * one by one, see `buildSearchableProjectFiles`.
 */
export function replaceBlockedReasonDe(moduleKind: ModuleKind): string | null {
  switch (moduleKind) {
    case "blocks":
      return "Bei Blöcken ist Ersetzen ausgeschaltet. Ändere Werte direkt in den Blöcken.";
    case "automata":
      return "Bei Automaten ist Ersetzen ausgeschaltet. Ändere den Automaten direkt in der Zeichnung.";
    case "struktogramm":
      return "Bei Struktogrammen ist Ersetzen ausgeschaltet. Ändere Texte direkt im Struktogramm.";
    default:
      return null;
  }
}

/**
 * Applies replaced file contents back into a serialized `oide.web.v1` JSON document (#120).
 * Returns `null` if `rawSource` is not a valid `oide.web.v1` document.
 */
export function applyUpdatedWebProjectFiles(
  rawSource: string,
  nextFiles: readonly SearchableProjectFile[],
): string | null {
  const doc = readWebProject(rawSource);
  if (doc === null) {
    return null;
  }
  const contentByPath = new Map<string, string>();
  for (const f of nextFiles) {
    contentByPath.set(f.path, f.content);
  }
  return serializeWebProjectDocument({
    ...doc,
    files: doc.files.map((f) => ({ ...f, content: contentByPath.get(f.path) ?? f.content })),
  });
}

/**
 * Converts a 0-based UTF-16 character offset in `text` into 1-based `{ line, column }` (#128).
 */
export function offsetToLineColumn(
  text: string,
  offset: number,
): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(offset)));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return {
    line,
    column: clamped - lastNewline,
  };
}

/**
 * Maps a `CollabSyncStatus` to a clear German status label for learners (#128).
 */
export function collabSyncStatusLabelDe(status: CollabSyncStatus): string {
  switch (status) {
    case "synced":
      return "Synchron";
    case "connected":
      return "Verbunden";
    case "reconnecting":
      return "Verbinde neu…";
    case "resyncing":
      return "Gleiche ab…";
    case "refused":
      return "Nicht gespeichert";
    case "disconnected":
      return "Getrennt";
  }
}

/** The colour that goes with `collabSyncStatusLabelDe()`: red as long as text might not arrive. */
export function collabSyncStatusTone(status: CollabSyncStatus): "ok" | "idle" | "error" {
  switch (status) {
    case "synced":
      return "ok";
    case "connected":
    case "resyncing":
      return "idle";
    case "reconnecting":
    case "refused":
    case "disconnected":
      return "error";
  }
}

/**
 * Resolves the display name of the currently active writing person (driver) so
 * writing authority is always clear without relying on color alone (#128).
 */
export function resolveActiveDriverName(
  participants: readonly CollabParticipant[],
): string | null {
  const driver = participants.find((p) => p.role === "driver");
  if (driver !== undefined) {
    return driver.displayName;
  }
  const teacher = participants.find((p) => p.role === "teacher_guest");
  return teacher?.displayName ?? null;
}

/**
 * Maps an HTTP error status from `GET /snapshots` to a structured `SnapshotHistoryListState`
 * and German error message (#125).
 */
export function classifySnapshotListHttpError(status: number): {
  readonly state: SnapshotHistoryListState;
  readonly messageDe: string;
} {
  if (status === 403 || status === 401) {
    return {
      state: "forbidden",
      messageDe: "Keine Berechtigung zum Laden des Verlaufs (HTTP " + status + ").",
    };
  }
  if (status === 423) {
    return {
      state: "frozen",
      messageDe: "Dieser Arbeitsbereich ist eingefroren (HTTP 423).",
    };
  }
  return {
    state: "error",
    messageDe: `Verlauf konnte nicht geladen werden (HTTP ${status}). Bitte erneut versuchen.`,
  };
}

function mapSnapshotKindToRefKind(
  kind: WorkspaceSnapshotSummary["kind"],
): SnapshotRefKind {
  return kind === "exam_frozen" ? "exam-frozen" : kind;
}

/**
 * Maps a backend `WorkspaceSnapshotSummary` into a `SnapshotSummaryItem` for `SnapshotHistoryModal` (#125).
 * Sets `oid` to `summary.id` so both `onRestore(oid)` and `onRestoreFile(id, ...)` pass the
 * authoritative numeric snapshot ID expected by `/snapshots/:snapId/restore`.
 */
export function mapWorkspaceSnapshotSummary(
  summary: WorkspaceSnapshotSummary,
): SnapshotSummaryItem {
  return {
    id: summary.id,
    oid: summary.id,
    createdAt: summary.createdAt,
    refKind: mapSnapshotKindToRefKind(summary.kind),
    labelDe: summary.label,
    fileCount: summary.fileCount,
    ...(summary.changedFilePaths !== undefined
      ? { changedFilePaths: summary.changedFilePaths }
      : {}),
  };
}
