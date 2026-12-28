import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_FILE_PATHS,
  hasEditableProgram,
  isProgramFile,
  pathsCollide,
  type AssignmentFileMode,
  type AssignmentStarterFile,
  type ModuleKind,
  type PedagogicalPreset,
} from "@oide/contracts";
import { completeBlankDocument } from "@oide/edu-modules/meta";
import { sha256Hex } from "../auth/session-service.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import type { CollabAuthority } from "../realtime/collab-authority.js";

/**
 * Files of an assignment inside workspaces (#186).
 *
 * `editable` files are copied once and belong to the learner afterwards. `readonly` and `hidden`
 * files ("protected") belong to the assignment: `workspace_files` only holds a copy, marked with
 * `is_locked` / `is_hidden_test`, which `syncProtectedFiles` replaces when the teacher changes the
 * assignment. Grading reads protected files from the assignment itself.
 *
 * Hidden tests are stored below `.hidden-tests/`. Learners cannot create files there, so no
 * "already exists" answer can ever tell them the name of a hidden test.
 */
const HIDDEN_TEST_DIR = ".hidden-tests";

const MAX_FILE_PATH_LENGTH = 120;

export function fileModeOf(file: AssignmentStarterFile): AssignmentFileMode {
  return file.mode ?? "editable";
}

/** Path in `workspace_files`. The whole path of a hidden test is below the reserved folder. */
export function storedPathOf(file: AssignmentStarterFile): string {
  return fileModeOf(file) === "hidden" && !isStoredHiddenTestPath(file.path)
    ? `${HIDDEN_TEST_DIR}/${file.path}`
    : file.path;
}

/** Where hidden tests have to stay. Anywhere else, learners would find their names taken. */
export function isStoredHiddenTestPath(path: string): boolean {
  return path.startsWith(`${HIDDEN_TEST_DIR}/`);
}

/** The columns of `assignments` that decide about files. */
export interface AssignmentFilesRow {
  readonly id: number;
  readonly kind: ModuleKind;
  readonly preset: PedagogicalPreset;
  readonly config_json: string;
}

export function parseAssignmentConfig(configJson: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(configJson);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/** Starter files set by the teacher; empty when the module defaults apply. */
export function readStarterFiles(
  row: Pick<AssignmentFilesRow, "config_json">,
): readonly AssignmentStarterFile[] {
  const files = parseAssignmentConfig(row.config_json)["starterFiles"];
  return Array.isArray(files) ? (files as AssignmentStarterFile[]) : [];
}

const DEFAULT_FILE_CONTENTS: Readonly<Record<ModuleKind, string>> = {
  java: "public class Main {\n    public static void main(String[] args) {\n        \n    }\n}\n",
  python: "# Python starter\n",
  sql: "-- SQL starter\nSELECT 1;\n",
  web: "<!DOCTYPE html>\n<html>\n<body>\n</body>\n</html>\n",
  struktogramm: "{}\n",
  automata: completeBlankDocument("automata", ""),
  blocks: completeBlankDocument("blocks", ""),
};

/** What new automata and blocks files contained in older versions. */
const FORMER_EMPTY_DOCUMENT_SHA256 = sha256Hex("{}\n");

/** Own files that do not take the place of a protected file; `protectedPaths` as stored. */
export function withoutProtectedPaths<T extends { readonly path: string }>(
  ownFiles: readonly T[],
  protectedPaths: readonly string[],
): readonly T[] {
  return ownFiles.filter((file) => !protectedPaths.some((path) => pathsCollide(path, file.path)));
}

/**
 * Files of a new workspace; every way to create one goes through here.
 *
 * All read-only files and hidden tests of `starterFiles` are always included. Only `ownFiles`,
 * which learners bring along, make room. Whoever brings no program gets the editable starter
 * files, or the default file of the module if there is no program among them either. No other name
 * is made up if that one is taken (`describeMissingEditableFile`).
 */
export function initialWorkspaceFiles(
  kind: ModuleKind,
  starterFiles: readonly AssignmentStarterFile[],
  ownFiles: readonly AssignmentStarterFile[] = [],
): readonly AssignmentStarterFile[] {
  const defaultPath = DEFAULT_FILE_PATHS[kind];
  const needsDefault =
    !hasEditableProgram(kind, starterFiles) &&
    !starterFiles.some((file) => pathsCollide(storedPathOf(file), defaultPath));
  const given = needsDefault
    ? [{ path: defaultPath, content: DEFAULT_FILE_CONTENTS[kind] }, ...starterFiles]
    : starterFiles;
  const protectedFiles = given.filter((file) => fileModeOf(file) !== "editable");
  const own = withoutProtectedPaths(ownFiles, protectedFiles.map(storedPathOf));
  if (own.length === 0) {
    return given;
  }
  const editableFiles = hasEditableProgram(kind, own)
    ? []
    : given.filter(
        (file) =>
          fileModeOf(file) === "editable" &&
          !own.some((other) => pathsCollide(other.path, file.path)),
      );
  return [...editableFiles, ...own, ...protectedFiles];
}

/** Saving such an assignment is refused, so only data from elsewhere can cause this. */
export const NO_EDITABLE_FILE_ERROR = {
  code: "assignment_without_editable_file",
  message:
    "In dieser Aufgabe gibt es keine Datei, die du bearbeiten kannst. Sag deiner Lehrkraft Bescheid.",
} as const;

function insertFile(
  db: DatabaseSync,
  workspaceId: number,
  file: AssignmentStarterFile,
  sortingOrder: number,
): void {
  const mode = fileModeOf(file);
  const path = storedPathOf(file);
  db.prepare(
    `INSERT INTO workspace_files (
       workspace_id, path, name, sorting_order, content_text, content_sha256, size_bytes,
       is_locked, is_hidden_test
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workspaceId,
    path,
    path.slice(path.lastIndexOf("/") + 1),
    sortingOrder,
    file.content,
    sha256Hex(file.content),
    Buffer.byteLength(file.content, "utf8"),
    mode === "editable" ? 0 : 1,
    mode === "hidden" ? 1 : 0,
  );
}

/**
 * Inserts the files of a new workspace and returns those learners may see (for the Git baseline).
 * Hidden tests come last: ids and sorting order of the visible files show no gap.
 */
export function insertWorkspaceFiles(
  db: DatabaseSync,
  workspaceId: number,
  files: readonly AssignmentStarterFile[],
): readonly AssignmentStarterFile[] {
  const visible = files.filter((file) => fileModeOf(file) !== "hidden");
  const hidden = files.filter((file) => fileModeOf(file) === "hidden");
  [...visible, ...hidden].forEach((file, index) => insertFile(db, workspaceId, file, index));
  return visible;
}

/** What `syncProtectedFiles` changed in one workspace. */
export interface WorkspaceFileChange {
  readonly workspaceId: number;
  /** False when only hidden tests changed; learners must not be told. */
  readonly visible: boolean;
  /** Rows whose content or lock changed underneath an open editor. */
  readonly replacedFileIds: readonly number[];
}

export interface ProtectedFileSyncInput {
  readonly previousFiles: readonly AssignmentStarterFile[];
  readonly nextFiles: readonly AssignmentStarterFile[];
  readonly assignment: AssignmentFileOwner;
  /** Text of a file that is being edited together and not saved yet. */
  readonly readLiveContent?: ((workspaceId: number, fileId: number) => string | undefined) | undefined;
}

export interface AssignmentFileOwner {
  readonly id: number;
  readonly kind: ModuleKind;
  readonly preset: PedagogicalPreset;
  /** Set when the assignment stopped being an exam; workspaces up to then are exam papers. */
  readonly examEndedAt: string | undefined;
}

/** What decides whether a workspace follows the protected files of the assignment. */
export function readFileOwner(
  row: AssignmentFilesRow,
): AssignmentFileOwner {
  const examEndedAt = parseAssignmentConfig(row.config_json)["examEndedAt"];
  return {
    id: row.id,
    kind: row.kind,
    preset: row.preset,
    examEndedAt: typeof examEndedAt === "string" ? examEndedAt : undefined,
  };
}

export interface WorkspaceSyncState {
  readonly is_readonly: number;
  readonly exam_attempt_id: number | null;
  readonly created_at: string;
  /** 1 for learners, 0 for trial runs of course staff. */
  readonly is_learner: number;
}

/**
 * Submitted work and exams are records: a later change of the assignment neither replaces files
 * in them nor changes what they are graded with.
 */
export function keepsStoredProtectedFiles(
  assignment: Pick<AssignmentFileOwner, "preset" | "examEndedAt">,
  workspace: WorkspaceSyncState,
): boolean {
  return (
    workspace.is_readonly === 1 ||
    workspace.exam_attempt_id !== null ||
    (workspace.is_learner === 1 &&
      (assignment.preset === "exam" ||
        (assignment.examEndedAt !== undefined &&
          workspace.created_at <= assignment.examEndedAt)))
  );
}

interface SyncWorkspaceRow extends WorkspaceSyncState {
  readonly id: number;
  readonly updated_at: string;
}

interface SyncFileRow {
  readonly id: number;
  readonly workspace_id: number;
  readonly path: string;
  readonly content_sha256: string;
  readonly sorting_order: number;
  readonly is_locked: number;
  readonly is_hidden_test: number;
}

/** Editable file of the learner; everything else belongs to the assignment. */
function isOwnFile(row: { readonly is_locked: number; readonly is_hidden_test: number }): boolean {
  return row.is_locked === 0 && row.is_hidden_test === 0;
}

/** What a learner without a program of their own gets. Never takes the place of an existing file. */
function missingEditableFiles(
  kind: ModuleKind,
  starterFiles: readonly AssignmentStarterFile[],
  rows: readonly Pick<SyncFileRow, "path" | "is_locked" | "is_hidden_test">[],
): readonly AssignmentStarterFile[] {
  return rows.some((row) => isOwnFile(row) && isProgramFile(kind, row.path))
    ? []
    : initialWorkspaceFiles(kind, starterFiles).filter(
        (file) =>
          fileModeOf(file) === "editable" &&
          !rows.some((row) => pathsCollide(row.path, file.path)),
      );
}

const SYNC_WORKSPACE_SQL = `SELECT w.id, w.updated_at, w.created_at, w.is_readonly, w.exam_attempt_id,
       COALESCE(cm.role, u.school_role) = 'student' AS is_learner
  FROM workspaces w
  JOIN users u ON u.id = w.owner_id
  LEFT JOIN course_memberships cm
         ON cm.course_id = w.course_id AND cm.user_id = w.owner_id`;

/**
 * Gives an existing workspace of an assignment a program to work in if it has none. Like
 * `syncProtectedFiles` it leaves submitted work, exams and `workspaces.updated_at` alone.
 */
export function restoreEditableFiles(db: DatabaseSync, workspaceId: number): void {
  const row = db
    .prepare(
      `SELECT a.id, a.kind, a.preset, a.config_json
         FROM workspaces w
         JOIN assignments a ON a.id = w.assignment_id
        WHERE w.id = ?`,
    )
    .get(workspaceId) as unknown as AssignmentFilesRow | undefined;
  if (row === undefined) {
    return;
  }
  const rows = db
    .prepare(
      `SELECT path, sorting_order, is_locked, is_hidden_test
         FROM workspace_files
        WHERE workspace_id = ? AND is_folder = 0`,
    )
    .all(workspaceId) as unknown as readonly Omit<SyncFileRow, "id" | "content_sha256">[];
  const missing = missingEditableFiles(row.kind, readStarterFiles(row), rows);
  if (missing.length === 0) {
    return;
  }
  const workspace = db
    .prepare(`${SYNC_WORKSPACE_SQL} WHERE w.id = ?`)
    .get(workspaceId) as unknown as SyncWorkspaceRow;
  if (keepsStoredProtectedFiles(readFileOwner(row), workspace)) {
    return;
  }
  const firstOrder = rows.reduce((max, file) => Math.max(max, file.sorting_order), -1) + 1;
  missing.forEach((file, index) => insertFile(db, workspaceId, file, firstOrder + index));
  db.prepare("UPDATE workspaces SET updated_at = ? WHERE id = ?").run(
    workspace.updated_at,
    workspaceId,
  );
}

/** `Main.java` -> `Main.java.eigene-fassung.txt`: a second `.java` file would declare `Main` twice. */
function backupPathFor(originalPath: string, isTaken: (path: string) => boolean): string {
  const base = originalPath.replace(/^\.+/, "").replaceAll("/", "-");
  for (let attempt = 1; ; attempt += 1) {
    const suffix = `.eigene-fassung${attempt === 1 ? "" : `-${attempt}`}.txt`;
    const candidate = `${base.slice(0, MAX_FILE_PATH_LENGTH - suffix.length)}${suffix}`;
    if (!isTaken(candidate)) {
      return candidate;
    }
  }
}

/**
 * Brings the protected files of all existing workspaces in line with a changed assignment. Runs
 * inside the transaction that changes the assignment.
 *
 * - Read-only files and hidden tests are added, replaced and removed.
 * - Editable files of learners are never overwritten or deleted. If one is in the way of a file
 *   that is now protected, an untouched copy of the starter file becomes the protected file;
 *   anything else, including names that differ only in upper/lower case, is renamed
 *   (`….eigene-fassung.txt`). It keeps its id, so an open editor goes on saving into it.
 * - A read-only file that becomes editable is unlocked in place.
 * - Learners who have no program of their own (any more) get the editable files of the assignment.
 * - Snapshots stay as they are. `workspaces.updated_at` too: it shows when learners last worked.
 */
export function syncProtectedFiles(
  db: DatabaseSync,
  input: ProtectedFileSyncInput,
): readonly WorkspaceFileChange[] {
  const { assignment, previousFiles, nextFiles } = input;
  const { kind } = assignment;
  const isProtected = (file: AssignmentStarterFile) => fileModeOf(file) !== "editable";
  const serialize = (files: readonly AssignmentStarterFile[]) =>
    JSON.stringify(files.map((file) => [fileModeOf(file), file.path, file.content]));
  if (serialize(previousFiles) === serialize(nextFiles)) {
    return [];
  }

  const desired = nextFiles.filter(isProtected).map((file) => ({
    file,
    path: storedPathOf(file),
    isHidden: fileModeOf(file) === "hidden" ? 1 : 0,
    sha256: sha256Hex(file.content),
    sizeBytes: Buffer.byteLength(file.content, "utf8"),
  }));
  const previouslyProtected = previousFiles.filter(isProtected).map((file) => ({
    path: storedPathOf(file),
    isHidden: fileModeOf(file) === "hidden" ? 1 : 0,
    nowEditable: nextFiles.find(
      (next) => next.path === file.path && fileModeOf(next) === "editable",
    ),
  }));
  const starterSha = new Map(
    initialWorkspaceFiles(kind, previousFiles)
      .filter((file) => !isProtected(file))
      .map((file) => [file.path, sha256Hex(file.content)]),
  );
  /** Starter files that are hidden from now on: raw paths that learners must not keep using. */
  const nowHiddenPaths = nextFiles
    .filter((file) => fileModeOf(file) === "hidden" && starterSha.has(file.path))
    .map((file) => file.path);

  const workspaces = (
    db
      .prepare(`${SYNC_WORKSPACE_SQL} WHERE w.assignment_id = ?`)
      .all(assignment.id) as unknown as SyncWorkspaceRow[]
  ).filter((workspace) => !keepsStoredProtectedFiles(assignment, workspace));

  const listFiles = db.prepare(
    `SELECT id, workspace_id, path, content_sha256, sorting_order, is_locked, is_hidden_test
       FROM workspace_files
      WHERE workspace_id = ? AND is_folder = 0
      ORDER BY sorting_order ASC, id ASC`,
  );
  const replaceFile = db.prepare(
    `UPDATE workspace_files
        SET content_text = ?, content_sha256 = ?, size_bytes = ?,
            is_locked = ?, is_hidden_test = ?, version = version + 1,
            last_save_session_id = NULL, last_save_client_seq = 0, last_save_hash = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id = ?`,
  );
  const renameFile = db.prepare("UPDATE workspace_files SET path = ?, name = ? WHERE id = ?");
  const deleteFile = db.prepare("DELETE FROM workspace_files WHERE id = ?");
  const restoreTimestamp = db.prepare("UPDATE workspaces SET updated_at = ? WHERE id = ?");

  const changes: WorkspaceFileChange[] = [];
  for (const workspace of workspaces) {
    let rows = listFiles.all(workspace.id) as unknown as SyncFileRow[];
    let changed = false;
    let visible = false;
    const replacedFileIds: number[] = [];

    const drop = (row: SyncFileRow): void => {
      deleteFile.run(row.id);
      rows = rows.filter((other) => other !== row);
      replacedFileIds.push(row.id);
      changed = true;
      visible ||= row.is_hidden_test === 0;
    };
    const insert = (file: AssignmentStarterFile): void => {
      const order = rows.reduce((max, row) => Math.max(max, row.sorting_order), -1) + 1;
      insertFile(db, workspace.id, file, order);
      rows = listFiles.all(workspace.id) as unknown as SyncFileRow[];
      changed = true;
      visible ||= fileModeOf(file) !== "hidden";
    };
    const currentSha = (row: SyncFileRow): string => {
      const live = input.readLiveContent?.(workspace.id, row.id);
      return live === undefined ? row.content_sha256 : sha256Hex(live);
    };
    const isUntouched = (row: SyncFileRow): boolean => {
      const sha = currentSha(row);
      return (
        sha === starterSha.get(row.path) ||
        ((kind === "automata" || kind === "blocks") && sha === FORMER_EMPTY_DOCUMENT_SHA256)
      );
    };
    const moveAside = (row: SyncFileRow): void => {
      const path = backupPathFor(
        row.path,
        (candidate) =>
          rows.some((other) => pathsCollide(other.path, candidate)) ||
          desired.some((entry) => pathsCollide(entry.path, candidate)),
      );
      renameFile.run(path, path, row.id);
      rows = rows.map((other) => (other === row ? { ...row, path } : other));
      changed = true;
      visible = true;
    };

    for (const before of previouslyProtected) {
      const row = rows.find(
        (candidate) =>
          candidate.path === before.path &&
          candidate.is_hidden_test === before.isHidden &&
          !isOwnFile(candidate),
      );
      if (
        row === undefined ||
        desired.some(
          (entry) => entry.path === before.path && entry.isHidden === before.isHidden,
        )
      ) {
        continue;
      }
      if (before.isHidden === 0 && before.nowEditable !== undefined) {
        const { content } = before.nowEditable;
        replaceFile.run(
          content,
          sha256Hex(content),
          Buffer.byteLength(content, "utf8"),
          0,
          0,
          row.id,
        );
        rows = rows.map((other) => (other === row ? { ...row, is_locked: 0 } : other));
        replacedFileIds.push(row.id);
        changed = true;
        visible = true;
      } else {
        drop(row);
      }
    }

    for (const path of nowHiddenPaths) {
      const row = rows.find((candidate) => candidate.path === path && isOwnFile(candidate));
      if (row === undefined) {
        continue;
      }
      if (isUntouched(row)) {
        drop(row);
      } else {
        moveAside(row);
      }
    }

    for (const entry of desired) {
      const existing = rows.find((row) => row.path === entry.path);
      const isOwn = existing !== undefined && isOwnFile(existing);
      const untouched =
        isOwn &&
        entry.isHidden === 0 &&
        (currentSha(existing) === entry.sha256 || isUntouched(existing));
      const keepsRow = existing !== undefined && (!isOwn || untouched);
      if (keepsRow && (isOwn || existing.content_sha256 !== entry.sha256)) {
        replaceFile.run(
          entry.file.content,
          entry.sha256,
          entry.sizeBytes,
          1,
          entry.isHidden,
          existing.id,
        );
        rows = rows.map((row) => (row === existing ? { ...existing, is_locked: 1 } : row));
        replacedFileIds.push(existing.id);
        changed = true;
        visible ||= entry.isHidden === 0;
      }
      for (const row of rows.filter(
        (candidate) => isOwnFile(candidate) && pathsCollide(candidate.path, entry.path),
      )) {
        moveAside(row);
      }
      if (!keepsRow) {
        insert(entry.file);
      }
    }

    missingEditableFiles(kind, nextFiles, rows).forEach(insert);
    if (changed) {
      restoreTimestamp.run(workspace.updated_at, workspace.id);
      changes.push({ workspaceId: workspace.id, visible, replacedFileIds });
    }
  }
  return changes;
}

/** Tells open editors about replaced files. Call it right after the transaction. */
export function announceWorkspaceFileChanges(
  changes: readonly WorkspaceFileChange[],
  targets: { readonly collabAuthority: CollabAuthority; readonly broker: RealtimeBroker },
): void {
  for (const change of changes) {
    targets.collabAuthority.forgetFiles(change.workspaceId, change.replacedFileIds);
    if (change.visible) {
      targets.broker.publish(`workspace:${change.workspaceId}`, {
        type: "workspace.files_changed",
        workspaceId: String(change.workspaceId),
      });
    }
  }
}
