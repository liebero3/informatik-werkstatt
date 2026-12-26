import type { DatabaseSync } from "node:sqlite";
import type {
  AssignmentFileMode,
  AssignmentStarterFile,
  ModuleKind,
  PedagogicalPreset,
} from "@oide/contracts";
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

const RESERVED_DIR_NAMES: ReadonlySet<string> = new Set([
  "hidden_tests",
  "hidden-tests",
  HIDDEN_TEST_DIR,
  "__hidden_tests__",
]);

const MAX_FILE_PATH_LENGTH = 120;

export function isHiddenTestConventionPath(filePath: string): boolean {
  return filePath
    .toLowerCase()
    .split("/")
    .some((segment) => RESERVED_DIR_NAMES.has(segment));
}

/**
 * Same file, or one path is a folder of the other. Ignores upper/lower case and Unicode spelling,
 * so `queuetest.java` cannot pose as the protected `QueueTest.java`.
 */
export function pathsCollide(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => path.normalize("NFC").toLowerCase()) as [string, string];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export function fileModeOf(file: AssignmentStarterFile): AssignmentFileMode {
  return file.mode ?? "editable";
}

/** Path in `workspace_files`. */
export function storedPathOf(file: AssignmentStarterFile): string {
  return fileModeOf(file) === "hidden" && !isHiddenTestConventionPath(file.path)
    ? `${HIDDEN_TEST_DIR}/${file.path}`
    : file.path;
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

export function defaultStarterFiles(kind: ModuleKind): readonly AssignmentStarterFile[] {
  switch (kind) {
    case "java":
      return [
        {
          path: "Main.java",
          content:
            "public class Main {\n    public static void main(String[] args) {\n        \n    }\n}\n",
        },
      ];
    case "python":
      return [{ path: "main.py", content: "# Python starter\n" }];
    case "sql":
      return [{ path: "query.sql", content: "-- SQL starter\nSELECT 1;\n" }];
    case "web":
      return [
        {
          path: "index.html",
          content: "<!DOCTYPE html>\n<html>\n<body>\n</body>\n</html>\n",
        },
      ];
    case "struktogramm":
      return [{ path: "diagram.json", content: "{}\n" }];
    case "automata":
      return [{ path: "automaton.json", content: "{}\n" }];
    case "blocks":
      return [{ path: "blocks.json", content: "{}\n" }];
  }
}

/**
 * Files of a new workspace. An assignment that only defines protected files still gives learners
 * the default files of the module, so they have something to work in.
 */
export function initialWorkspaceFiles(
  kind: ModuleKind,
  starterFiles: readonly AssignmentStarterFile[],
): readonly AssignmentStarterFile[] {
  if (starterFiles.some((file) => fileModeOf(file) === "editable")) {
    return starterFiles;
  }
  const defaults = defaultStarterFiles(kind).filter(
    (file) => !starterFiles.some((own) => pathsCollide(storedPathOf(own), file.path)),
  );
  return [...defaults, ...starterFiles];
}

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
 *   anything else is renamed (`….eigene-fassung.txt`). It keeps its id, so an open editor goes on
 *   saving into it.
 * - A read-only file that becomes editable is unlocked in place.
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
    JSON.stringify(
      files.filter(isProtected).map((file) => [fileModeOf(file), file.path, file.content]),
    );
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
      .prepare(
        `SELECT w.id, w.updated_at, w.created_at, w.is_readonly, w.exam_attempt_id,
                COALESCE(cm.role, u.school_role) = 'student' AS is_learner
           FROM workspaces w
           JOIN users u ON u.id = w.owner_id
           LEFT JOIN course_memberships cm
                  ON cm.course_id = w.course_id AND cm.user_id = w.owner_id
          WHERE w.assignment_id = ?`,
      )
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
      if (currentSha(row) === starterSha.get(path)) {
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
        [entry.sha256, starterSha.get(entry.path)].includes(currentSha(existing));
      if (existing !== undefined && (!isOwn || untouched)) {
        if (isOwn || existing.content_sha256 !== entry.sha256) {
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
        continue;
      }
      for (const row of rows.filter(
        (candidate) => isOwnFile(candidate) && pathsCollide(candidate.path, entry.path),
      )) {
        moveAside(row);
      }
      insert(entry.file);
    }

    if (!rows.some((row) => row.is_hidden_test === 0)) {
      initialWorkspaceFiles(kind, nextFiles)
        .filter((file) => !isProtected(file))
        .forEach(insert);
    }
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
