import {
  isPythonDataFile,
  type CollabParticipant,
  type ModuleKind,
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

interface RawWebProjectFile {
  readonly path: string;
  readonly mimeType: string;
  readonly content: string;
}

interface RawWebProjectDoc {
  readonly schema: "oide.web.v1";
  readonly files: readonly RawWebProjectFile[];
  readonly entryHtml: string;
  readonly meta?: Record<string, unknown>;
}

function tryParseWebProjectDoc(source: string): RawWebProjectDoc | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { schema?: unknown }).schema !== "oide.web.v1" ||
      !Array.isArray((parsed as { files?: unknown }).files) ||
      typeof (parsed as { entryHtml?: unknown }).entryHtml !== "string"
    ) {
      return null;
    }
    const rawFiles = (parsed as { files: unknown[] }).files;
    if (rawFiles.length === 0) {
      return null;
    }
    const files: RawWebProjectFile[] = [];
    for (const entry of rawFiles) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof (entry as { path?: unknown }).path !== "string" ||
        typeof (entry as { content?: unknown }).content !== "string"
      ) {
        return null;
      }
      files.push({
        path: (entry as { path: string }).path,
        mimeType:
          typeof (entry as { mimeType?: unknown }).mimeType === "string"
            ? (entry as { mimeType: string }).mimeType
            : "text/plain",
        content: (entry as { content: string }).content,
      });
    }
    const meta = (parsed as { meta?: unknown }).meta;
    return {
      schema: "oide.web.v1",
      files,
      entryHtml: (parsed as { entryHtml: string }).entryHtml,
      ...(typeof meta === "object" && meta !== null
        ? { meta: meta as Record<string, unknown> }
        : {}),
    };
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
    const webDoc = tryParseWebProjectDoc(source);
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

  if (workspaceFiles.length > 0) {
    return workspaceFiles
      .filter(
        (f) =>
          f.hiddenFromStudents !== true &&
          (f as { readonly isHiddenTest?: boolean }).isHiddenTest !== true,
      )
      .map((f) => ({
        path: f.path,
        content: f.id === activeFileId ? source : f.content,
        ...(f.readOnly === true ? { isLocked: true, readOnly: true } : {}),
        ...(isWorkspaceFrozen ? { readOnly: true } : {}),
      }));
  }

  if (moduleKind === "java") {
    return guestJavaFiles.map((f) => ({
      path: f.path,
      content: f.path === activeFilePath ? source : f.content,
      ...(f.isLocked === true ? { isLocked: true, readOnly: true } : {}),
    }));
  }

  return [
    {
      path: activeFilePath,
      content: source,
      ...(isWorkspaceFrozen ? { readOnly: true } : {}),
    },
  ];
}

/**
 * Why replacing is off, else `null`. Drawings and blocks are stored as JSON and the search sees that
 * JSON, so replacing text in it could make the document unreadable. In web projects only an
 * `oide.web.v1` document can take the replaced files, see `applyUpdatedWebProjectFiles`.
 */
export function replaceBlockedReasonDe(moduleKind: ModuleKind, source: string): string | null {
  switch (moduleKind) {
    case "web":
      return tryParseWebProjectDoc(source) === null
        ? "Bei diesem Webprojekt ist Ersetzen ausgeschaltet. Suchen geht weiterhin."
        : null;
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
  const doc = tryParseWebProjectDoc(rawSource);
  if (doc === null) {
    return null;
  }
  const contentByPath = new Map<string, string>();
  for (const f of nextFiles) {
    contentByPath.set(f.path, f.content);
  }
  const updatedDoc: RawWebProjectDoc = {
    schema: doc.schema,
    entryHtml: doc.entryHtml,
    ...(doc.meta !== undefined ? { meta: doc.meta } : {}),
    files: doc.files.map((f) => ({
      path: f.path,
      mimeType: f.mimeType,
      content: contentByPath.get(f.path) ?? f.content,
    })),
  };
  return JSON.stringify(updatedDoc, null, 2);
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
    case "disconnected":
      return "Getrennt";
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
