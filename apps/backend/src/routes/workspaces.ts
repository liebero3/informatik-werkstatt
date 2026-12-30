import { createHash, randomBytes } from "node:crypto";
import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  hasEditableProgram,
  ApiErrorSchema,
  CreateWorkspaceFileRequestSchema,
  CreateWorkspaceSnapshotRequestSchema,
  FileSaveRequestSchema,
  FileSaveResponseSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  RenameWorkspaceFileRequestSchema,
  Value,
  WorkspaceDetailSchema,
  WorkspaceFileMutationResponseSchema,
  WorkspaceSnapshotDetailResponseSchema,
  WorkspaceSnapshotListResponseSchema,
  WorkspaceSnapshotRestoreRequestSchema,
  WorkspaceSnapshotRestoreResponseSchema,
  WorkspaceSummarySchema,
  pathsCollide,
  isHiddenTestConventionPath,
  type AssignmentStarterFile,
  type AssignmentVisibility,
  type CreateWorkspaceFileRequest,
  type CreateWorkspaceSnapshotRequest,
  type FileSaveRequest,
  type FileSaveResponse,
  type ModuleKind,
  type PedagogicalPreset,
  type Principal,
  type RenameWorkspaceFileRequest,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceSnapshotFile,
  type WorkspaceSnapshotKind,
  type WorkspaceSnapshotRestoreMode,
  type WorkspaceSnapshotRestoreRequest,
  type WorkspaceSnapshotSummary,
  type WorkspaceSummary,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import type { GitObjectStore } from "../storage/git-object-store.js";
import { broadcastBeamerOptOut, checkBeamerOptOut } from "../realtime/beamer-opt-out.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import type { CollabAuthority } from "../realtime/collab-authority.js";
import {
  assignmentNotAvailableError,
  isLearnerInCourse,
  readCourseRole,
} from "../courses/assignment-access.js";
import {
  fileModeOf,
  initialWorkspaceFiles,
  NO_EDITABLE_FILE_ERROR,
  restoreEditableFiles,
  withoutProtectedPaths,
  insertWorkspaceFiles,
  isStoredHiddenTestPath,
  keepsStoredProtectedFiles,
  readAssignmentBlocksPolicy,
  readFileOwner,
  readStarterFiles,
  storedPathOf,
  type AssignmentFilesRow,
} from "../courses/assignment-files.js";
import { readWorkspaceHelp } from "../courses/assignment-hints.js";
import { readHiddenTests } from "../grader/hidden-spec.js";
import { sha256Hex } from "../auth/session-service.js";

const FROZEN_EXAM_STATES: ReadonlySet<string> = new Set([
  "submitted",
  "frozen",
  "checking",
  "checked",
  "sent",
  "archived",
]);


const MAX_FILE_PATH_LENGTH = 120;
const MAX_FILE_PATH_DEPTH = 6;
const MAX_WORKSPACE_FILES = 32;
const MAX_INITIAL_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOT_LIST_LIMIT = 50;
const MAX_SNAPSHOT_OFFSET = 100_000;
const MAX_SNAPSHOT_LABEL_LENGTH = 80;
const MAX_SNAPSHOT_TEXT_BYTES = 256 * 1024;
const DEFAULT_FILE_MIME_TYPE = "text/plain; charset=utf-8";
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;

function sanitizeSnapshotText(raw: string | undefined, maxLength: number): string {
  if (raw === undefined) {
    return "";
  }
  return raw
    .replace(CONTROL_CHARS_GLOBAL_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function buildUniqueCopyPath(
  sourcePath: string,
  isTaken: (path: string) => boolean,
): string | null {
  const slashIdx = sourcePath.lastIndexOf("/");
  const dir = slashIdx >= 0 ? sourcePath.slice(0, slashIdx + 1) : "";
  const fileName = slashIdx >= 0 ? sourcePath.slice(slashIdx + 1) : sourcePath;
  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : "";

  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const suffix = attempt === 1 ? ".copy" : `.copy-${attempt}`;
    const maxStemLen = Math.max(
      1,
      MAX_FILE_PATH_LENGTH - dir.length - suffix.length - ext.length,
    );
    const candidate = `${dir}${stem.slice(0, maxStemLen)}${suffix}${ext}`;
    const validated = validateWorkspaceFilePath(candidate);
    if (
      validated.ok &&
      !isHiddenTestConventionPath(validated.path) &&
      !isTaken(validated.path)
    ) {
      return validated.path;
    }
  }
  return null;
}

/**
 * Validates a safe relative workspace file path (no traversal, no absolute paths,
 * no backslashes, no control characters or NUL bytes, bounded depth and length).
 */
export function validateWorkspaceFilePath(
  rawPath: string,
): { readonly ok: true; readonly path: string; readonly name: string } | { readonly ok: false; readonly message: string } {
  if (rawPath.length === 0 || rawPath.length > MAX_FILE_PATH_LENGTH) {
    return {
      ok: false,
      message: `File path must be between 1 and ${MAX_FILE_PATH_LENGTH} characters`,
    };
  }
  if (rawPath !== rawPath.trim()) {
    return {
      ok: false,
      message: "File path must not have leading or trailing whitespace",
    };
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    return {
      ok: false,
      message: "File path must not contain control characters or NUL bytes",
    };
  }
  if (rawPath.includes("\\")) {
    return {
      ok: false,
      message: "File path must use forward slashes only",
    };
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/")) {
    return {
      ok: false,
      message: "File path must be a relative path without leading or trailing slashes",
    };
  }
  const segments = rawPath.split("/");
  if (segments.length > MAX_FILE_PATH_DEPTH) {
    return {
      ok: false,
      message: `File path depth must not exceed ${MAX_FILE_PATH_DEPTH} segments`,
    };
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment !== segment.trim() ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git"
    ) {
      return {
        ok: false,
        message: `Invalid path segment '${segment}'`,
      };
    }
  }
  return {
    ok: true,
    path: rawPath,
    name: segments[segments.length - 1]!,
  };
}

export function hasPathHierarchyConflict(
  candidatePath: string,
  existingPaths: Iterable<string>,
): boolean {
  const candidatePrefix = `${candidatePath}/`;
  for (const existing of existingPaths) {
    if (
      existing === candidatePath ||
      existing.startsWith(candidatePrefix) ||
      candidatePath.startsWith(`${existing}/`)
    ) {
      return true;
    }
  }
  return false;
}

interface ExistingFile {
  readonly path: string;
  readonly is_locked: number;
  readonly is_hidden_test: number;
}

/** Also covers names that differ from a read-only file only in upper/lower case. */
function isPathTaken(path: string, files: readonly ExistingFile[]): boolean {
  return (
    hasPathHierarchyConflict(
      path,
      files.map((file) => file.path),
    ) ||
    files.some(
      (file) =>
        file.is_locked === 1 && file.is_hidden_test === 0 && pathsCollide(file.path, path),
    )
  );
}

/** The limit applies to visible files only; otherwise it would reveal the number of hidden tests. */
function countVisibleFiles(files: readonly ExistingFile[]): number {
  return files.filter((file) => file.is_hidden_test === 0).length;
}

const RESERVED_FILE_PATH_ERROR = {
  code: "invalid_file_path",
  message: "This folder name is reserved",
} as const;

function mapSnapshotRefToKind(ref: string): WorkspaceSnapshotKind {
  switch (ref) {
    case "refs/oide/baseline":
      return "baseline";
    case "refs/oide/auto":
      return "auto";
    case "refs/oide/exam-frozen":
      return "exam_frozen";
    case "refs/oide/manual":
    default:
      return "manual";
  }
}

interface SnapshotRow {
  id: number;
  workspace_id: number;
  ref: string;
  oid: string;
  parent_oid: string | null;
  tree_oid: string;
  reason: string;
  message: string | null;
  changed_files: number;
  changes_json?: string | null;
  created_at: string;
}

function parseSnapshotChangedPaths(
  rawJson: string | null | undefined,
  allowHidden: boolean,
  hiddenPathSet: ReadonlySet<string>,
): string[] | undefined {
  if (typeof rawJson !== "string" || rawJson.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const paths: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || item.length === 0 || item.length > MAX_FILE_PATH_LENGTH) {
        continue;
      }
      if (!allowHidden && (hiddenPathSet.has(item) || isHiddenTestConventionPath(item))) {
        continue;
      }
      paths.push(item);
      if (paths.length >= 64) {
        break;
      }
    }
    return paths.length > 0 ? paths : undefined;
  } catch {
    return undefined;
  }
}

function mapSnapshotSummary(
  row: SnapshotRow,
  allowHidden = false,
  hiddenPathSet: ReadonlySet<string> = new Set(),
): WorkspaceSnapshotSummary {
  const trimmedMsg = row.message?.trim() ?? "";
  const changedFilePaths = parseSnapshotChangedPaths(
    row.changes_json,
    allowHidden,
    hiddenPathSet,
  );
  return {
    id: String(row.id),
    label: trimmedMsg.length > 0 ? trimmedMsg : row.reason,
    kind: mapSnapshotRefToKind(row.ref),
    ...(row.reason.length > 0 ? { reason: row.reason } : {}),
    commitSha: row.oid,
    createdAt: row.created_at,
    fileCount: row.changed_files,
    ...(changedFilePaths !== undefined ? { changedFilePaths } : {}),
  };
}

function sha256BufferHex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function decodeSnapshotFile(
  filePath: string,
  buf: Buffer,
): WorkspaceSnapshotFile {
  const contentSha256 = sha256BufferHex(buf);
  const sizeBytes = buf.byteLength;
  if (isBinaryBuffer(buf)) {
    return {
      path: filePath,
      content: "",
      sizeBytes,
      contentSha256,
      truncated: true,
      isBinary: true,
    };
  }
  if (sizeBytes > MAX_SNAPSHOT_TEXT_BYTES) {
    return {
      path: filePath,
      content: buf.subarray(0, MAX_SNAPSHOT_TEXT_BYTES).toString("utf8"),
      sizeBytes,
      contentSha256,
      truncated: true,
    };
  }
  return {
    path: filePath,
    content: buf.toString("utf8"),
    sizeBytes,
    contentSha256,
  };
}

const CreateWorkspaceRequestSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 200 }),
    moduleKind: ModuleKindSchema,
    courseId: Type.Optional(Type.String({ minLength: 1 })),
    assignmentId: Type.Optional(Type.String({ minLength: 1 })),
    files: Type.Optional(
      Type.Array(
        Type.Object(
          {
            path: Type.String({ minLength: 1, maxLength: 256 }),
            content: Type.String(),
          },
          { additionalProperties: false },
        ),
        { maxItems: 50 },
      ),
    ),
  },
  { additionalProperties: false },
);
type CreateWorkspaceRequest = Static<typeof CreateWorkspaceRequestSchema>;

const CreateSnapshotRequestSchema = Type.Optional(
  CreateWorkspaceSnapshotRequestSchema,
);
type CreateSnapshotRequest = CreateWorkspaceSnapshotRequest;

const ShowcaseOptOutRequestSchema = Type.Object(
  {
    showcaseOptOut: Type.Boolean(),
  },
  { additionalProperties: false },
);
type ShowcaseOptOutRequest = Static<typeof ShowcaseOptOutRequestSchema>;

interface WorkspaceRow {
  id: number;
  owner_id: number;
  course_id: number | null;
  assignment_id: number | null;
  exam_attempt_id: number | null;
  kind: ModuleKind;
  name: string;
  is_readonly: number;
  showcase_opt_out: number;
  updated_at: string;
  template_slug: string | null;
  exam_attempt_state: string | null;
  assignment_preset: PedagogicalPreset | null;
  instructions_md?: string | null;
  assignment_config_json?: string | null;
  created_at?: string;
  is_learner?: number;
}

/** Everything `mapWorkspaceSummary` needs, shared by all queries that return workspaces. */
const WORKSPACE_COLUMNS = `w.id, w.owner_id, w.course_id, w.assignment_id, w.exam_attempt_id,
                w.kind, w.name, w.is_readonly, w.showcase_opt_out, w.updated_at,
                t.slug AS template_slug,
                ea.state AS exam_attempt_state,
                a.preset AS assignment_preset`;
const WORKSPACE_TABLES = `workspaces w
           LEFT JOIN templates t ON t.id = w.template_id
           LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
           LEFT JOIN assignments a ON a.id = w.assignment_id`;

interface WorkspaceAuthRow {
  owner_id: number;
  owner_school_id: number;
  course_id: number | null;
}

interface WorkspaceFileRow {
  id: number;
  workspace_id: number;
  path: string;
  name: string;
  content_text: string;
  content_sha256: string;
  size_bytes: number;
  is_locked: number;
  is_hidden_test: number;
  version: number;
  last_save_session_id: string | null;
  last_save_client_seq: number;
  last_save_hash: string | null;
  updated_at: string;
}

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function isSystemAdmin(principal: Principal): boolean {
  return principal.schoolRole === "system_admin";
}

function isSchoolAdminInSchool(principal: Principal, schoolId: number): boolean {
  return (
    principal.schoolRole === "school_admin" &&
    Number.parseInt(principal.schoolId, 10) === schoolId
  );
}

function canReadWorkspace(
  dbManager: DatabaseManager,
  ws: WorkspaceAuthRow,
  principal: Principal,
): boolean {
  const userId = Number.parseInt(principal.userId, 10);
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (ws.owner_id === userId || isSystemAdmin(principal)) {
    return true;
  }
  if (isSchoolAdminInSchool(principal, ws.owner_school_id)) {
    return true;
  }
  if (ws.owner_school_id !== principalSchoolId) {
    return false;
  }
  if (ws.course_id !== null) {
    return dbManager.read((db) => {
      const mem = db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(ws.course_id, userId) as { role: string } | undefined;
      return (
        mem !== undefined &&
        (mem.role === "teacher" ||
          mem.role === "co_teacher" ||
          mem.role === "tutor" ||
          mem.role === "substitute")
      );
    });
  }
  return false;
}

function canWriteWorkspace(
  dbManager: DatabaseManager,
  ws: WorkspaceAuthRow,
  principal: Principal,
): boolean {
  const userId = Number.parseInt(principal.userId, 10);
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (ws.owner_id === userId || isSystemAdmin(principal)) {
    return true;
  }
  if (isSchoolAdminInSchool(principal, ws.owner_school_id)) {
    return true;
  }
  if (ws.owner_school_id !== principalSchoolId) {
    return false;
  }
  if (ws.course_id !== null) {
    return dbManager.read((db) => {
      const mem = db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(ws.course_id, userId) as { role: string } | undefined;
      return (
        mem !== undefined &&
        (mem.role === "teacher" || mem.role === "co_teacher")
      );
    });
  }
  return false;
}

/**
 * Who may see hidden tests and change read-only files. In a course the role there decides, so a
 * teacher account that is enrolled as a learner is treated like any other learner.
 */
export function canAccessHiddenFiles(
  dbManager: DatabaseManager,
  ws: WorkspaceAuthRow,
  principal: Principal,
): boolean {
  if (
    isSystemAdmin(principal) ||
    isSchoolAdminInSchool(principal, ws.owner_school_id)
  ) {
    return true;
  }
  if (ws.owner_school_id !== Number.parseInt(principal.schoolId, 10)) {
    return false;
  }
  const userId = Number.parseInt(principal.userId, 10);
  const courseRole =
    ws.course_id !== null ? readCourseRole(dbManager, ws.course_id, userId) : undefined;
  if (courseRole === undefined) {
    return ws.owner_id === userId && principal.schoolRole !== "student";
  }
  // Tutors with a learner account are classmates.
  return courseRole === "tutor"
    ? principal.schoolRole !== "student"
    : courseRole !== "student";
}

function mapWorkspaceSummary(row: WorkspaceRow): WorkspaceSummary {
  const frozen =
    row.is_readonly === 1 ||
    (row.exam_attempt_state !== null &&
      FROZEN_EXAM_STATES.has(row.exam_attempt_state));
  // The workspace of an exam attempt has no assignment that could carry the mode.
  const preset = row.exam_attempt_id !== null ? "exam" : row.assignment_preset;
  return {
    id: String(row.id),
    title: row.name,
    moduleKind: row.kind,
    ...(row.course_id !== null ? { courseId: String(row.course_id) } : {}),
    ...(row.assignment_id !== null
      ? { assignmentId: String(row.assignment_id) }
      : {}),
    ...(row.template_slug !== null ? { templateSlug: row.template_slug } : {}),
    showcaseOptOut: row.showcase_opt_out === 1,
    frozen,
    updatedAt: row.updated_at,
    ...(preset !== null ? { preset } : {}),
  };
}

function mapWorkspaceFile(row: WorkspaceFileRow): WorkspaceFile {
  return {
    id: String(row.id),
    path: row.path,
    content: row.content_text,
    version: row.version,
    contentSha256: row.content_sha256,
    ...(row.is_locked === 1 ? { readOnly: true } : {}),
    ...(row.is_hidden_test === 1 ? { hiddenFromStudents: true } : {}),
    updatedAt: row.updated_at,
  };
}

export function loadWorkspaceDetail(
  dbManager: DatabaseManager,
  wsId: number,
  includeHiddenTests: boolean,
  viewer: Principal,
): WorkspaceDetail | null {
  return dbManager.read((db) => {
    const ws = db
      .prepare(
        `SELECT ${WORKSPACE_COLUMNS},
                w.created_at,
                COALESCE(cm.role, u.school_role) = 'student' AS is_learner,
                a.instructions_md,
                a.config_json AS assignment_config_json
           FROM ${WORKSPACE_TABLES}
           JOIN users u ON u.id = w.owner_id
           LEFT JOIN course_memberships cm
                  ON cm.course_id = w.course_id AND cm.user_id = w.owner_id
          WHERE w.id = ?`,
      )
      .get(wsId) as unknown as WorkspaceRow | undefined;

    if (ws === undefined) {
      return null;
    }

    const fileRows = db
      .prepare(
        `SELECT id, workspace_id, path, name, content_text, content_sha256,
                size_bytes, is_locked, is_hidden_test, version,
                last_save_session_id, last_save_client_seq, last_save_hash, updated_at
           FROM workspace_files
          WHERE workspace_id = ?
            ${includeHiddenTests ? "" : "AND is_hidden_test = 0"}
          ORDER BY sorting_order ASC, id ASC`,
      )
      .all(wsId) as unknown as WorkspaceFileRow[];

    const instructionsMarkdown =
      typeof ws.instructions_md === "string" && ws.instructions_md.trim().length > 0
        ? ws.instructions_md
        : undefined;

    const blocksPolicy =
      ws.kind === "blocks" && typeof ws.assignment_config_json === "string"
        ? readAssignmentBlocksPolicy({ config_json: ws.assignment_config_json })
        : undefined;

    let hasServerGridSpec = false;
    if (ws.kind === "blocks") {
      const assignmentConfig =
        ws.assignment_id !== null && typeof ws.assignment_config_json === "string"
          ? {
              id: ws.assignment_id,
              kind: ws.kind,
              preset: ws.assignment_preset ?? ("practice" as const),
              config_json: ws.assignment_config_json,
            }
          : undefined;
      const useStoredFiles =
        assignmentConfig === undefined ||
        keepsStoredProtectedFiles(readFileOwner(assignmentConfig), {
          is_readonly: ws.is_readonly,
          exam_attempt_id: ws.exam_attempt_id,
          created_at: ws.created_at ?? "",
          is_learner: ws.is_learner ?? 1,
        });
      const hiddenFiles = useStoredFiles
        ? (
            db
              .prepare(
                `SELECT path, content_text FROM workspace_files
                  WHERE workspace_id = ? AND is_hidden_test = 1`,
              )
              .all(wsId) as Array<{ path: string; content_text: string }>
          ).map((f) => ({ path: f.path, content: f.content_text }))
        : readStarterFiles(assignmentConfig)
            .filter((file) => fileModeOf(file) === "hidden")
            .map((file) => ({ path: storedPathOf(file), content: file.content }));
      if (hiddenFiles.length > 0) {
        const parsed = readHiddenTests("blocks", hiddenFiles, { strict: false });
        hasServerGridSpec = parsed.ok && parsed.tests.gridMap !== undefined;
      }
    }

    return {
      ...mapWorkspaceSummary(ws),
      ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
      ...(blocksPolicy !== undefined ? { blocksPolicy } : {}),
      ...(hasServerGridSpec ? { hasServerGridSpec: true } : {}),
      ...readWorkspaceHelp(db, wsId, viewer),
      files: fileRows.map(mapWorkspaceFile),
    };
  });
}

export interface RegisterWorkspaceRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly gitStore: GitObjectStore;
  readonly broker: RealtimeBroker;
  readonly collabAuthority: CollabAuthority;
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  options: RegisterWorkspaceRoutesOptions,
): void {
  const { dbManager, casStore, gitStore, broker, collabAuthority } = options;

  // GET /api/v2/workspaces
  app.get(
    `${OIDE_API_PREFIX}/workspaces`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: Type.Array(WorkspaceSummarySchema),
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const principalSchoolId = Number.parseInt(principal.schoolId, 10);
      const query = (request.query ?? {}) as { courseId?: string };

      if (query.courseId !== undefined) {
        const courseId = parsePositiveIntId(query.courseId);
        if (courseId === null) {
          return reply.code(400).send({
            code: "invalid_course_id",
            message: "Invalid courseId query parameter",
          });
        }

        const course = dbManager.read((db) => {
          return db
            .prepare("SELECT id, school_id FROM courses WHERE id = ?")
            .get(courseId) as { id: number; school_id: number } | undefined;
        });
        if (course === undefined) {
          return reply.code(404).send({
            code: "course_not_found",
            message: "Course not found",
          });
        }

        const isAuthorized =
          isSystemAdmin(principal) ||
          isSchoolAdminInSchool(principal, course.school_id) ||
          (course.school_id === principalSchoolId &&
            dbManager.read((db) => {
              const mem = db
                .prepare(
                  "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
                )
                .get(courseId, userId) as { role: string } | undefined;
              return (
                mem !== undefined &&
                (mem.role === "teacher" ||
                  mem.role === "co_teacher" ||
                  mem.role === "tutor" ||
                  mem.role === "substitute")
              );
            }));

        if (!isAuthorized) {
          return reply.code(403).send({
            code: "forbidden",
            message: "Only course staff may list all course workspaces",
          });
        }

        const rows = dbManager.read((db) => {
          return db
            .prepare(
              `SELECT ${WORKSPACE_COLUMNS}
                 FROM ${WORKSPACE_TABLES}
                WHERE w.course_id = ?
                ORDER BY w.updated_at DESC, w.id DESC`,
            )
            .all(courseId) as unknown as WorkspaceRow[];
        });
        return reply.code(200).send(rows.map(mapWorkspaceSummary));
      }

      const rows = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT ${WORKSPACE_COLUMNS}
               FROM ${WORKSPACE_TABLES}
              WHERE w.owner_id = ?
              ORDER BY w.updated_at DESC, w.id DESC`,
          )
          .all(userId) as unknown as WorkspaceRow[];
      });
      return reply.code(200).send(rows.map(mapWorkspaceSummary));
    },
  );

  // POST /api/v2/workspaces
  app.post(
    `${OIDE_API_PREFIX}/workspaces`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CreateWorkspaceRequestSchema,
        response: {
          201: WorkspaceDetailSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const principalSchoolId = Number.parseInt(principal.schoolId, 10);
      const body = request.body as CreateWorkspaceRequest;

      let courseId =
        body.courseId !== undefined ? parsePositiveIntId(body.courseId) : null;
      const assignmentId =
        body.assignmentId !== undefined
          ? parsePositiveIntId(body.assignmentId)
          : null;

      if (body.courseId !== undefined && courseId === null) {
        return reply.code(400).send({
          code: "invalid_course_id",
          message: "Invalid courseId",
        });
      }
      if (body.assignmentId !== undefined && assignmentId === null) {
        return reply.code(400).send({
          code: "invalid_assignment_id",
          message: "Invalid assignmentId",
        });
      }

      let starterFiles: readonly AssignmentStarterFile[] = [];
      // Enforce multi-tenant school_id, (courseId, assignmentId) consistency & course enrollment.
      if (assignmentId !== null) {
        const assignment = dbManager.read((db) => {
          return db
            .prepare(
              "SELECT id, course_id, visibility, kind, preset, config_json FROM assignments WHERE id = ?",
            )
            .get(assignmentId) as
            | (AssignmentFilesRow & { course_id: number; visibility: AssignmentVisibility })
            | undefined;
        });
        if (assignment === undefined) {
          return reply.code(404).send({
            code: "assignment_not_found",
            message: "Assignment not found",
          });
        }
        if (courseId !== null && assignment.course_id !== courseId) {
          return reply.code(400).send({
            code: "course_assignment_mismatch",
            message: "Assignment does not belong to the specified course",
          });
        }
        courseId = assignment.course_id;
        starterFiles = readStarterFiles(assignment);
        if (
          assignment.visibility !== "visible" &&
          isLearnerInCourse(principal, readCourseRole(dbManager, courseId, userId))
        ) {
          return reply.code(403).send(assignmentNotAvailableError(assignment.visibility));
        }
        if (assignment.kind !== body.moduleKind) {
          return reply.code(400).send({
            code: "assignment_module_mismatch",
            message: "moduleKind differs from the module of the assignment",
          });
        }
      }

      if (courseId !== null) {
        const course = dbManager.read((db) => {
          return db
            .prepare("SELECT id, school_id FROM courses WHERE id = ?")
            .get(courseId) as { id: number; school_id: number } | undefined;
        });
        if (course === undefined) {
          return reply.code(404).send({
            code: "course_not_found",
            message: "Course not found",
          });
        }
        const allowedInCourse =
          isSystemAdmin(principal) ||
          isSchoolAdminInSchool(principal, course.school_id) ||
          (course.school_id === principalSchoolId &&
            dbManager.read((db) => {
              const mem = db
                .prepare(
                  "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
                )
                .get(course.id, userId) as { ok: number } | undefined;
              return mem !== undefined;
            }));
        if (!allowedInCourse) {
          return reply.code(403).send({
            code: "forbidden",
            message: "Not enrolled in the specified course",
          });
        }
      }

      const ownFiles = body.files ?? [];
      const acceptedPaths: string[] = [];
      for (const { path } of ownFiles) {
        const validated = validateWorkspaceFilePath(path);
        if (!validated.ok) {
          return reply.code(400).send({ code: "invalid_file_path", message: validated.message });
        }
        if (isHiddenTestConventionPath(path)) {
          return reply.code(400).send(RESERVED_FILE_PATH_ERROR);
        }
        if (hasPathHierarchyConflict(path, acceptedPaths)) {
          return reply.code(409).send({
            code: "file_path_conflict",
            message: `File path '${path}' is used twice or is also a folder`,
          });
        }
        acceptedPaths.push(path);
      }
      // Protected files come from the assignment, whatever the client sends under their name.
      const initialFiles =
        assignmentId === null
          ? ownFiles
          : initialWorkspaceFiles(body.moduleKind, starterFiles, ownFiles);
      if (assignmentId !== null && !hasEditableProgram(body.moduleKind, initialFiles)) {
        return reply.code(409).send(NO_EDITABLE_FILE_ERROR);
      }
      const anyOptOut = ownFiles.some((file) => checkBeamerOptOut(file.content)) ? 1 : 0;

      const wsId = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name, showcase_opt_out)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(userId, courseId, assignmentId, body.moduleKind, body.title, anyOptOut);
        const newWsId = Number(res.lastInsertRowid);

        insertWorkspaceFiles(db, newWsId, initialFiles);
        return newWsId;
      }, "workspaces:create");

      const includeHidden = canAccessHiddenFiles(
        dbManager,
        { owner_id: userId, owner_school_id: principalSchoolId, course_id: courseId },
        principal,
      );
      const detail = loadWorkspaceDetail(dbManager, wsId, includeHidden, principal)!;
      return reply.code(201).send(detail);
    },
  );

  // GET /api/v2/workspaces/:wsId
  app.get(
    `${OIDE_API_PREFIX}/workspaces/:wsId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: WorkspaceDetailSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspace ID",
        });
      }

      const wsMeta = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT w.owner_id, u.school_id AS owner_school_id, w.course_id
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as WorkspaceAuthRow | undefined;
      });
      if (wsMeta === undefined) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canReadWorkspace(dbManager, wsMeta, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to view this workspace",
        });
      }

      const includeHidden = canAccessHiddenFiles(dbManager, wsMeta, principal);
      const detail = loadWorkspaceDetail(dbManager, wsId, includeHidden, principal)!;
      return reply.code(200).send(detail);
    },
  );

  // PUT /api/v2/workspaces/:wsId/files/:fileId — Canonical Same-Session-OCC Save
  app.put(
    `${OIDE_API_PREFIX}/workspaces/:wsId/files/:fileId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: FileSaveRequestSchema,
        response: {
          200: FileSaveResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: FileSaveResponseSchema,
          423: Type.Union([FileSaveResponseSchema, ApiErrorSchema]),
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string; fileId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const fileId = parsePositiveIntId(params.fileId);
      if (wsId === null || fileId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or fileId",
        });
      }

      const body = request.body as FileSaveRequest;
      const principal = request.authContext!.principal;

      // Compute UTF-8 byte size, SHA-256 hash, and line-1 opt-out BEFORE writeTx!
      const contentBuffer = Buffer.from(body.content, "utf8");
      const sizeBytes = contentBuffer.byteLength;
      const contentSha256 = sha256Hex(body.content);
      const line1OptOut = checkBeamerOptOut(body.content);

      // Preflight read: authorization, hidden-test, readonly/locked & frozen exam check.
      const preflight = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id,
                    w.exam_attempt_id, w.is_readonly, w.showcase_opt_out,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              id: number;
              owner_id: number;
              owner_school_id: number;
              course_id: number | null;
              exam_attempt_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { status: "ws_not_found" as const };
        }
        const file = db
          .prepare(
            `SELECT id, version, content_sha256, is_locked, is_hidden_test
               FROM workspace_files
              WHERE id = ? AND workspace_id = ?`,
          )
          .get(fileId, wsId) as
          | {
              id: number;
              version: number;
              content_sha256: string;
              is_locked: number;
              is_hidden_test: number;
            }
          | undefined;
        if (file === undefined) {
          return { status: "file_not_found" as const, ws };
        }
        return { status: "ok" as const, ws, file };
      });

      if (preflight.status === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, preflight.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to save files in this workspace",
        });
      }
      if (preflight.status === "file_not_found") {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, preflight.ws, principal);

      // Hidden test file IDOR protection: NEVER leak existence or serverContent to students!
      if (preflight.file.is_hidden_test === 1 && !allowHidden) {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }

      const storeExamLateSave = async (
        fileVersion: number,
        fileSha256: string,
        showcaseOptOut: boolean,
        examAttemptId: number | null,
      ) => {
        const blob = await casStore.put(contentBuffer, {
          mimeType: "text/plain; charset=utf-8",
        });
        const latePath = `exam-late/${fileId}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`;
        dbManager.writeTx((db) => {
          db.prepare(
            `INSERT INTO workspace_artifacts (
               workspace_id, role, path, blob_sha256, mime_type, size_bytes, meta_json
             ) VALUES (?, 'exam_late_save', ?, ?, 'text/plain; charset=utf-8', ?, ?)`,
          ).run(
            wsId,
            latePath,
            blob.sha256,
            sizeBytes,
            JSON.stringify({
              fileId,
              clientSessionId: body.clientSessionId,
              clientSeq: body.clientSeq,
              examAttemptId,
            }),
          );
        }, "workspaces:exam-late-save");

        const response: FileSaveResponse = {
          outcome: "exam_late_save",
          version: fileVersion,
          contentSha256: fileSha256,
          showcaseOptOut,
        };
        return reply.code(423).send(response);
      };

      // Frozen exam attempt (preflight fast-path): leave workspace_files untouched, store late save in CAS.
      if (
        preflight.ws.exam_attempt_state !== null &&
        FROZEN_EXAM_STATES.has(preflight.ws.exam_attempt_state)
      ) {
        return storeExamLateSave(
          preflight.file.version,
          preflight.file.content_sha256,
          preflight.ws.showcase_opt_out === 1,
          preflight.ws.exam_attempt_id,
        );
      }

      if (preflight.ws.is_readonly === 1) {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }

      if (preflight.file.is_locked === 1 && !allowHidden) {
        return reply.code(403).send({
          code: "file_locked",
          message: "File is locked and cannot be overwritten",
        });
      }

      // Deterministic Same-Session-OCC inside writeTx with atomic re-checks (eliminates TOCTOU).
      type TxResult =
        | { readonly kind: "not_found"; readonly code: "workspace_not_found" | "file_not_found" }
        | { readonly kind: "readonly" }
        | { readonly kind: "locked" }
        | {
            readonly kind: "exam_late_save";
            readonly fileVersion: number;
            readonly fileSha256: string;
            readonly showcaseOptOut: boolean;
            readonly examAttemptId: number | null;
          }
        | {
            readonly kind: "done";
            readonly httpStatus: 200 | 409;
            readonly response: FileSaveResponse;
            readonly savedMutated: boolean;
            readonly optOutBecameTrue: boolean;
            readonly courseId: number | null;
          }
        | {
            readonly kind: "conflict";
            readonly serverVersion: number;
            readonly serverContent: string;
            readonly serverSha256: string;
            readonly showcaseOptOut: boolean;
          };

      const txResult: TxResult = dbManager.writeTx((db) => {
        const ws = db
          .prepare(
            `SELECT w.course_id, w.is_readonly, w.showcase_opt_out, w.exam_attempt_id,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              course_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              exam_attempt_id: number | null;
              exam_attempt_state: string | null;
            }
          | undefined;

        if (ws === undefined) {
          return { kind: "not_found", code: "workspace_not_found" };
        }

        const row = db
          .prepare(
            `SELECT id, workspace_id, path, name, content_text, content_sha256,
                    size_bytes, is_locked, is_hidden_test, version,
                    last_save_session_id, last_save_client_seq, last_save_hash, updated_at
               FROM workspace_files
              WHERE id = ? AND workspace_id = ?`,
          )
          .get(fileId, wsId) as unknown as WorkspaceFileRow | undefined;

        if (row === undefined || (row.is_hidden_test === 1 && !allowHidden)) {
          return { kind: "not_found", code: "file_not_found" };
        }

        // Atomic TOCTOU re-check: exam may have been frozen between preflight and writeTx!
        if (
          ws.exam_attempt_state !== null &&
          FROZEN_EXAM_STATES.has(ws.exam_attempt_state)
        ) {
          return {
            kind: "exam_late_save",
            fileVersion: row.version,
            fileSha256: row.content_sha256,
            showcaseOptOut: ws.showcase_opt_out === 1,
            examAttemptId: ws.exam_attempt_id,
          };
        }

        if (ws.is_readonly === 1) {
          return { kind: "readonly" };
        }

        if (row.is_locked === 1 && !allowHidden) {
          return { kind: "locked" };
        }

        const currentOptOut = ws.showcase_opt_out === 1;

        const applyUpdate = (
          outcome: "saved" | "continued",
        ): TxResult => {
          const nextVersion = row.version + 1;
          db.prepare(
            `UPDATE workspace_files
                SET content_text = ?,
                    content_sha256 = ?,
                    size_bytes = ?,
                    version = ?,
                    last_save_session_id = ?,
                    last_save_client_seq = ?,
                    last_save_hash = ?,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(
            body.content,
            contentSha256,
            sizeBytes,
            nextVersion,
            body.clientSessionId,
            body.clientSeq,
            contentSha256,
            fileId,
          );

          let optOutBecameTrue = false;
          let finalOptOut = currentOptOut;
          if (line1OptOut && !currentOptOut) {
            db.prepare(
              `UPDATE workspaces
                  SET showcase_opt_out = 1,
                      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                WHERE id = ?`,
            ).run(wsId);
            optOutBecameTrue = true;
            finalOptOut = true;
          }

          return {
            kind: "done",
            httpStatus: 200,
            savedMutated: true,
            optOutBecameTrue,
            courseId: ws.course_id,
            response: {
              outcome,
              version: nextVersion,
              contentSha256,
              showcaseOptOut: finalOptOut,
            },
          };
        };

        // 1. Exact expectedVersion match -> saved.
        if (body.expectedVersion === row.version) {
          return applyUpdate("saved");
        }

        // 2. Exact retry of the same session + clientSeq + hash -> idempotent_replay.
        if (
          row.last_save_session_id === body.clientSessionId &&
          row.last_save_client_seq === body.clientSeq &&
          row.last_save_hash === contentSha256
        ) {
          return {
            kind: "done",
            httpStatus: 200,
            savedMutated: false,
            optOutBecameTrue: false,
            courseId: ws.course_id,
            response: {
              outcome: "idempotent_replay",
              version: row.version,
              contentSha256: row.content_sha256,
              showcaseOptOut: currentOptOut,
            },
          };
        }

        // 3. Identical content already stored -> semantic_noop.
        if (row.content_sha256 === contentSha256) {
          return {
            kind: "done",
            httpStatus: 200,
            savedMutated: false,
            optOutBecameTrue: false,
            courseId: ws.course_id,
            response: {
              outcome: "semantic_noop",
              version: row.version,
              contentSha256: row.content_sha256,
              showcaseOptOut: currentOptOut,
            },
          };
        }

        // 4. Same clientSessionId: strictly newer clientSeq -> continued; older -> stale_client_seq.
        if (row.last_save_session_id === body.clientSessionId) {
          if (body.clientSeq > row.last_save_client_seq) {
            return applyUpdate("continued");
          }
          return {
            kind: "done",
            httpStatus: 409,
            savedMutated: false,
            optOutBecameTrue: false,
            courseId: ws.course_id,
            response: {
              outcome: "stale_client_seq",
              version: row.version,
              contentSha256: row.content_sha256,
              showcaseOptOut: currentOptOut,
              serverContent: row.content_text,
              serverVersion: row.version,
            },
          };
        }

        // 5. Real multi-device conflict: store rejected draft in CAS outside writeTx.
        return {
          kind: "conflict",
          serverVersion: row.version,
          serverContent: row.content_text,
          serverSha256: row.content_sha256,
          showcaseOptOut: currentOptOut,
        };
      }, "workspaces:save-file");

      if (txResult.kind === "not_found") {
        return reply.code(404).send({
          code: txResult.code,
          message:
            txResult.code === "workspace_not_found"
              ? "Workspace not found"
              : "Workspace file not found",
        });
      }
      if (txResult.kind === "readonly") {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (txResult.kind === "locked") {
        return reply.code(403).send({
          code: "file_locked",
          message: "File is locked and cannot be overwritten",
        });
      }
      if (txResult.kind === "exam_late_save") {
        return storeExamLateSave(
          txResult.fileVersion,
          txResult.fileSha256,
          txResult.showcaseOptOut,
          txResult.examAttemptId,
        );
      }

      if (txResult.kind === "conflict") {
        // Store rejected draft in CAS so 0 bytes are ever lost!
        const blob = await casStore.put(contentBuffer, {
          mimeType: "text/plain; charset=utf-8",
        });
        const backupPath = `conflicts/${fileId}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`;
        const artifactId = dbManager.writeTx((db) => {
          const res = db
            .prepare(
              `INSERT INTO workspace_artifacts (
                 workspace_id, role, path, blob_sha256, mime_type, size_bytes, meta_json
               ) VALUES (?, 'conflict_backup', ?, ?, 'text/plain; charset=utf-8', ?, ?)`,
            )
            .run(
              wsId,
              backupPath,
              blob.sha256,
              sizeBytes,
              JSON.stringify({
                fileId,
                expectedVersion: body.expectedVersion,
                serverVersion: txResult.serverVersion,
                clientSessionId: body.clientSessionId,
                clientSeq: body.clientSeq,
              }),
            );
          return Number(res.lastInsertRowid);
        }, "workspaces:conflict-backup");

        const conflictResponse: FileSaveResponse = {
          outcome: "conflict",
          version: txResult.serverVersion,
          contentSha256: txResult.serverSha256,
          showcaseOptOut: txResult.showcaseOptOut,
          conflictBackupArtifactId: String(artifactId),
          serverContent: txResult.serverContent,
          serverVersion: txResult.serverVersion,
          ...(collabAuthority.isSessionLive(wsId) ? { collabActive: true } : {}),
        };
        return reply.code(409).send(conflictResponse);
      }

      if (txResult.savedMutated && preflight.file.is_hidden_test === 0) {
        collabAuthority.followWorkspace(wsId);
        broker.publish(`workspace:${wsId}`, {
          type: "workspace.saved",
          workspaceId: String(wsId),
          fileId: String(fileId),
          version: txResult.response.version,
          contentSha256: txResult.response.contentSha256,
          clientSessionId: body.clientSessionId,
        });
      }

      if (txResult.optOutBecameTrue) {
        broadcastBeamerOptOut(broker, wsId, txResult.courseId, true);
      }

      return reply.code(txResult.httpStatus).send({
        ...txResult.response,
        ...(collabAuthority.isSessionLive(wsId) ? { collabActive: true } : {}),
      });
    },
  );

  // POST /api/v2/workspaces/:wsId/snapshots — Manual commit to refs/oide/manual
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/snapshots`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CreateSnapshotRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspace ID",
        });
      }

      const body = (request.body ?? {}) as CreateSnapshotRequest;
      const principal = request.authContext!.principal;

      const loaded = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.owner_id, u.school_id AS owner_school_id, w.course_id
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as WorkspaceAuthRow | undefined;
        if (ws === undefined) {
          return null;
        }
        const files = db
          .prepare(
            `SELECT path, content_text
               FROM workspace_files
              WHERE workspace_id = ? AND is_folder = 0 AND is_hidden_test = 0
              ORDER BY path ASC`,
          )
          .all(wsId) as Array<{ path: string; content_text: string }>;
        return { ws, files };
      });

      if (loaded === null) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, loaded.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to snapshot this workspace",
        });
      }

      const fileMap = new Map<string, string>();
      for (const f of loaded.files) {
        fileMap.set(f.path, f.content_text);
      }

      const userId = Number.parseInt(principal.userId, 10);
      const authorKind =
        principal.schoolRole === "student" ? "student" : "teacher";
      const sanitizedLabel = sanitizeSnapshotText(
        body.label,
        MAX_SNAPSHOT_LABEL_LENGTH,
      );
      const sanitizedMessage = sanitizeSnapshotText(body.message, 500);
      const message =
        sanitizedLabel.length > 0
          ? sanitizedLabel
          : sanitizedMessage.length > 0
            ? sanitizedMessage
            : "Manual snapshot";
      const sanitizedReason = sanitizeSnapshotText(body.reason, 64);
      const reason = sanitizedReason.length > 0 ? sanitizedReason : "manual";
      const changedPathsJson = JSON.stringify(loaded.files.map((f) => f.path));
      const nowIso = new Date().toISOString();

      // Commit to bare Git object store OUTSIDE writeTx!
      const commit = await gitStore.commitSnapshot({
        workspaceId: wsId,
        ref: "refs/oide/manual",
        files: fileMap,
        message,
        author: { kind: authorKind, userId },
      });

      const snapshotId = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT OR IGNORE INTO snapshots (
               workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
               changed_files, changes_json, resolved_issues_json, created_at
             ) VALUES (?, 'refs/oide/manual', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            wsId,
            commit.oid,
            commit.parentOid,
            commit.treeOid,
            reason,
            message,
            loaded.files.length,
            changedPathsJson,
            JSON.stringify(commit.resolvedIssues),
            nowIso,
          );
        if (Number(res.changes) === 0) {
          const existing = db
            .prepare(
              "SELECT id FROM snapshots WHERE workspace_id = ? AND ref = 'refs/oide/manual' AND oid = ?",
            )
            .get(wsId, commit.oid) as { id: number };
          return existing.id;
        }
        return Number(res.lastInsertRowid);
      }, "workspaces:create-snapshot");

      return reply.code(201).send({
        id: String(snapshotId),
        workspaceId: String(wsId),
        ref: "refs/oide/manual",
        label: message,
        oid: commit.oid,
        treeOid: commit.treeOid,
        parentOid: commit.parentOid,
        resolvedIssues: commit.resolvedIssues,
        createdAt: nowIso,
      });
    },
  );

  // PATCH /api/v2/workspaces/:wsId/showcase-opt-out — Explicit toggle + immediate beamer.optout SSE
  app.patch(
    `${OIDE_API_PREFIX}/workspaces/:wsId/showcase-opt-out`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: ShowcaseOptOutRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspace ID",
        });
      }

      const body = request.body as ShowcaseOptOutRequest;
      const principal = request.authContext!.principal;

      const wsMeta = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT w.owner_id, u.school_id AS owner_school_id, w.course_id
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as WorkspaceAuthRow | undefined;
      });
      if (wsMeta === undefined) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, wsMeta, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to update showcase opt-out",
        });
      }

      dbManager.writeTx((db) => {
        db.prepare(
          `UPDATE workspaces
              SET showcase_opt_out = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(body.showcaseOptOut ? 1 : 0, wsId);
      }, "workspaces:showcase-opt-out");

      broadcastBeamerOptOut(broker, wsId, wsMeta.course_id, body.showcaseOptOut);

      return reply.code(200).send({
        workspaceId: String(wsId),
        showcaseOptOut: body.showcaseOptOut,
      });
    },
  );

  // POST /api/v2/workspaces/:wsId/files — Create new file in workspace
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/files`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CreateWorkspaceFileRequestSchema,
        response: {
          201: WorkspaceFileMutationResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          423: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspace ID",
        });
      }

      const body = request.body as CreateWorkspaceFileRequest;
      const validated = validateWorkspaceFilePath(body.path);
      if (!validated.ok) {
        return reply.code(400).send({
          code: "invalid_file_path",
          message: validated.message,
        });
      }

      if (isHiddenTestConventionPath(validated.path)) {
        return reply.code(400).send(RESERVED_FILE_PATH_ERROR);
      }

      const content = body.content ?? "";
      const contentBuffer = Buffer.from(content, "utf8");
      const sizeBytes = contentBuffer.byteLength;
      if (sizeBytes > MAX_INITIAL_FILE_BYTES) {
        return reply.code(400).send({
          code: "file_too_large",
          message: `Initial file content exceeds maximum size of ${MAX_INITIAL_FILE_BYTES} bytes`,
        });
      }

      const mimeType = body.mimeType?.trim() || DEFAULT_FILE_MIME_TYPE;
      if (CONTROL_CHAR_RE.test(mimeType)) {
        return reply.code(400).send({
          code: "invalid_mime_type",
          message: "MIME type must not contain control characters",
        });
      }

      const principal = request.authContext!.principal;

      const preflight = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id,
                    w.is_readonly, w.showcase_opt_out,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              id: number;
              owner_id: number;
              owner_school_id: number;
              course_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return null;
        }
        const existingFiles = db
          .prepare(
            "SELECT path, is_locked, is_hidden_test FROM workspace_files WHERE workspace_id = ? AND is_folder = 0",
          )
          .all(wsId) as unknown as ExistingFile[];
        return { ws, existingFiles };
      });

      if (preflight === null) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, preflight.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to create files in this workspace",
        });
      }
      if (
        preflight.ws.exam_attempt_state !== null &&
        FROZEN_EXAM_STATES.has(preflight.ws.exam_attempt_state)
      ) {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (preflight.ws.is_readonly === 1) {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (countVisibleFiles(preflight.existingFiles) >= MAX_WORKSPACE_FILES) {
        return reply.code(400).send({
          code: "max_files_exceeded",
          message: `Workspace cannot contain more than ${MAX_WORKSPACE_FILES} files`,
        });
      }
      if (isPathTaken(validated.path, preflight.existingFiles)) {
        return reply.code(409).send({
          code: "file_path_conflict",
          message: "A file with this path already exists",
        });
      }

      // Persist blob in CAS outside writeTx.
      const blob = await casStore.put(contentBuffer, { mimeType });
      const line1OptOut = checkBeamerOptOut(content);
      const allowHidden = canAccessHiddenFiles(dbManager, preflight.ws, principal);

      type CreateFileTxResult =
        | { readonly kind: "not_found" }
        | { readonly kind: "exam_frozen" }
        | { readonly kind: "readonly" }
        | { readonly kind: "max_files" }
        | { readonly kind: "conflict" }
        | {
            readonly kind: "created";
            readonly file: WorkspaceFileRow;
            readonly fileCount: number;
            readonly optOutBecameTrue: boolean;
            readonly courseId: number | null;
          };

      const txResult: CreateFileTxResult = dbManager.writeTx((db) => {
        const ws = db
          .prepare(
            `SELECT w.course_id, w.is_readonly, w.showcase_opt_out,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              course_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { kind: "not_found" };
        }
        if (
          ws.exam_attempt_state !== null &&
          FROZEN_EXAM_STATES.has(ws.exam_attempt_state)
        ) {
          return { kind: "exam_frozen" };
        }
        if (ws.is_readonly === 1) {
          return { kind: "readonly" };
        }

        const existingRows = db
          .prepare(
            "SELECT path, sorting_order, is_locked, is_hidden_test FROM workspace_files WHERE workspace_id = ? AND is_folder = 0",
          )
          .all(wsId) as unknown as Array<ExistingFile & { readonly sorting_order: number }>;
        if (countVisibleFiles(existingRows) >= MAX_WORKSPACE_FILES) {
          return { kind: "max_files" };
        }
        if (isPathTaken(validated.path, existingRows)) {
          return { kind: "conflict" };
        }

        const maxOrder = existingRows.reduce(
          (acc, r) => (r.sorting_order > acc ? r.sorting_order : acc),
          -1,
        );
        const res = db
          .prepare(
            `INSERT INTO workspace_files (
               workspace_id, path, name, sorting_order, mime_type,
               content_text, content_sha256, size_bytes
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            wsId,
            validated.path,
            validated.name,
            maxOrder + 1,
            mimeType,
            content,
            blob.sha256,
            sizeBytes,
          );
        const insertedId = Number(res.lastInsertRowid);

        let optOutBecameTrue = false;
        if (line1OptOut && ws.showcase_opt_out === 0) {
          db.prepare(
            `UPDATE workspaces
                SET showcase_opt_out = 1,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(wsId);
          optOutBecameTrue = true;
        } else {
          db.prepare(
            `UPDATE workspaces
                SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(wsId);
        }

        const createdRow = db
          .prepare(
            `SELECT id, workspace_id, path, name, content_text, content_sha256,
                    size_bytes, is_locked, is_hidden_test, version,
                    last_save_session_id, last_save_client_seq, last_save_hash, updated_at
               FROM workspace_files
              WHERE id = ?`,
          )
          .get(insertedId) as unknown as WorkspaceFileRow;

        const visibleCount = allowHidden
          ? existingRows.length + 1
          : countVisibleFiles(existingRows) + 1;

        return {
          kind: "created",
          file: createdRow,
          fileCount: visibleCount,
          optOutBecameTrue,
          courseId: ws.course_id,
        };
      }, "workspaces:create-file");

      if (txResult.kind === "not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (txResult.kind === "exam_frozen") {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (txResult.kind === "readonly") {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (txResult.kind === "max_files") {
        return reply.code(400).send({
          code: "max_files_exceeded",
          message: `Workspace cannot contain more than ${MAX_WORKSPACE_FILES} files`,
        });
      }
      if (txResult.kind === "conflict") {
        return reply.code(409).send({
          code: "file_path_conflict",
          message: "A file with this path already exists",
        });
      }

      if (txResult.optOutBecameTrue) {
        broadcastBeamerOptOut(broker, wsId, txResult.courseId, true);
      }

      collabAuthority.followWorkspace(wsId, { fileListChanged: true });
      return reply.code(201).send({
        workspaceId: String(wsId),
        file: mapWorkspaceFile(txResult.file),
        fileCount: txResult.fileCount,
      });
    },
  );

  // PATCH /api/v2/workspaces/:wsId/files/:fileId — Rename file in workspace
  app.patch(
    `${OIDE_API_PREFIX}/workspaces/:wsId/files/:fileId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: RenameWorkspaceFileRequestSchema,
        response: {
          200: WorkspaceFileMutationResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          423: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string; fileId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const fileId = parsePositiveIntId(params.fileId);
      if (wsId === null || fileId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or fileId",
        });
      }

      const body = request.body as RenameWorkspaceFileRequest;
      const validated = validateWorkspaceFilePath(body.path);
      if (!validated.ok) {
        return reply.code(400).send({
          code: "invalid_file_path",
          message: validated.message,
        });
      }

      const principal = request.authContext!.principal;

      const preflight = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id,
                    w.is_readonly, ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              id: number;
              owner_id: number;
              owner_school_id: number;
              course_id: number | null;
              is_readonly: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { status: "ws_not_found" as const };
        }
        const file = db
          .prepare(
            `SELECT id, path, is_locked, is_hidden_test
               FROM workspace_files
              WHERE id = ? AND workspace_id = ? AND is_folder = 0`,
          )
          .get(fileId, wsId) as
          | {
              id: number;
              path: string;
              is_locked: number;
              is_hidden_test: number;
            }
          | undefined;
        if (file === undefined) {
          return { status: "file_not_found" as const, ws };
        }
        return { status: "ok" as const, ws, file };
      });

      if (preflight.status === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, preflight.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to rename files in this workspace",
        });
      }
      if (preflight.status === "file_not_found") {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, preflight.ws, principal);
      if (preflight.file.is_hidden_test === 1 && !allowHidden) {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }
      if (
        preflight.ws.exam_attempt_state !== null &&
        FROZEN_EXAM_STATES.has(preflight.ws.exam_attempt_state)
      ) {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (preflight.ws.is_readonly === 1) {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (preflight.file.is_locked === 1 && !allowHidden) {
        return reply.code(403).send({
          code: "file_locked",
          message: "File is locked and cannot be renamed",
        });
      }
      if (
        preflight.file.is_hidden_test === 1
          ? !isStoredHiddenTestPath(validated.path)
          : isHiddenTestConventionPath(validated.path)
      ) {
        return reply.code(400).send(RESERVED_FILE_PATH_ERROR);
      }

      type RenameTxResult =
        | { readonly kind: "ws_not_found" }
        | { readonly kind: "file_not_found" }
        | { readonly kind: "exam_frozen" }
        | { readonly kind: "readonly" }
        | { readonly kind: "locked" }
        | { readonly kind: "conflict" }
        | {
            readonly kind: "renamed";
            readonly file: WorkspaceFileRow;
            readonly fileCount: number;
          };

      const txResult: RenameTxResult = dbManager.writeTx((db) => {
        const ws = db
          .prepare(
            `SELECT w.is_readonly, ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | { is_readonly: number; exam_attempt_state: string | null }
          | undefined;
        if (ws === undefined) {
          return { kind: "ws_not_found" };
        }
        const row = db
          .prepare(
            `SELECT id, workspace_id, path, name, content_text, content_sha256,
                    size_bytes, is_locked, is_hidden_test, version,
                    last_save_session_id, last_save_client_seq, last_save_hash, updated_at
               FROM workspace_files
              WHERE id = ? AND workspace_id = ? AND is_folder = 0`,
          )
          .get(fileId, wsId) as unknown as WorkspaceFileRow | undefined;
        if (row === undefined || (row.is_hidden_test === 1 && !allowHidden)) {
          return { kind: "file_not_found" };
        }
        if (
          ws.exam_attempt_state !== null &&
          FROZEN_EXAM_STATES.has(ws.exam_attempt_state)
        ) {
          return { kind: "exam_frozen" };
        }
        if (ws.is_readonly === 1) {
          return { kind: "readonly" };
        }
        if (row.is_locked === 1 && !allowHidden) {
          return { kind: "locked" };
        }

        const allRows = db
          .prepare(
            "SELECT id, path, is_locked, is_hidden_test FROM workspace_files WHERE workspace_id = ? AND is_folder = 0",
          )
          .all(wsId) as unknown as Array<ExistingFile & { readonly id: number }>;
        const visibleCount = allowHidden ? allRows.length : countVisibleFiles(allRows);

        if (row.path === validated.path) {
          return { kind: "renamed", file: row, fileCount: visibleCount };
        }

        const otherRows = allRows.filter((r) => r.id !== fileId);
        if (isPathTaken(validated.path, otherRows)) {
          return { kind: "conflict" };
        }

        db.prepare(
          `UPDATE workspace_files
              SET path = ?,
                  name = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(validated.path, validated.name, fileId);

        db.prepare(
          `UPDATE workspaces
              SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(wsId);

        const updatedRow = db
          .prepare(
            `SELECT id, workspace_id, path, name, content_text, content_sha256,
                    size_bytes, is_locked, is_hidden_test, version,
                    last_save_session_id, last_save_client_seq, last_save_hash, updated_at
               FROM workspace_files
              WHERE id = ?`,
          )
          .get(fileId) as unknown as WorkspaceFileRow;

        return { kind: "renamed", file: updatedRow, fileCount: visibleCount };
      }, "workspaces:rename-file");

      if (txResult.kind === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (txResult.kind === "file_not_found") {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }
      if (txResult.kind === "exam_frozen") {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (txResult.kind === "readonly") {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (txResult.kind === "locked") {
        return reply.code(403).send({
          code: "file_locked",
          message: "File is locked and cannot be renamed",
        });
      }
      if (txResult.kind === "conflict") {
        return reply.code(409).send({
          code: "file_path_conflict",
          message: "A file with this path already exists",
        });
      }

      collabAuthority.followWorkspace(wsId, {
        fileListChanged: preflight.file.is_hidden_test === 0,
      });
      return reply.code(200).send({
        workspaceId: String(wsId),
        file: mapWorkspaceFile(txResult.file),
        fileCount: txResult.fileCount,
      });
    },
  );

  // DELETE /api/v2/workspaces/:wsId/files/:fileId — Delete file from workspace
  app.delete(
    `${OIDE_API_PREFIX}/workspaces/:wsId/files/:fileId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: WorkspaceFileMutationResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          423: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string; fileId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const fileId = parsePositiveIntId(params.fileId);
      if (wsId === null || fileId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or fileId",
        });
      }

      const principal = request.authContext!.principal;

      const preflight = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id,
                    w.is_readonly, ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              id: number;
              owner_id: number;
              owner_school_id: number;
              course_id: number | null;
              is_readonly: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { status: "ws_not_found" as const };
        }
        const file = db
          .prepare(
            `SELECT id, is_locked, is_hidden_test
               FROM workspace_files
              WHERE id = ? AND workspace_id = ? AND is_folder = 0`,
          )
          .get(fileId, wsId) as
          | { id: number; is_locked: number; is_hidden_test: number }
          | undefined;
        if (file === undefined) {
          return { status: "file_not_found" as const, ws };
        }
        return { status: "ok" as const, ws, file };
      });

      if (preflight.status === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, preflight.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to delete files in this workspace",
        });
      }
      if (preflight.status === "file_not_found") {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, preflight.ws, principal);
      if (preflight.file.is_hidden_test === 1 && !allowHidden) {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }
      if (
        preflight.ws.exam_attempt_state !== null &&
        FROZEN_EXAM_STATES.has(preflight.ws.exam_attempt_state)
      ) {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (preflight.ws.is_readonly === 1) {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (preflight.file.is_locked === 1 && !allowHidden) {
        return reply.code(400).send({
          code: "file_locked",
          message: "Locked or read-only files cannot be deleted",
        });
      }

      type DeleteTxResult =
        | { readonly kind: "ws_not_found" }
        | { readonly kind: "file_not_found" }
        | { readonly kind: "exam_frozen" }
        | { readonly kind: "readonly" }
        | { readonly kind: "locked" }
        | { readonly kind: "last_file" }
        | { readonly kind: "deleted"; readonly remainingCount: number };

      const txResult: DeleteTxResult = dbManager.writeTx((db) => {
        const ws = db
          .prepare(
            `SELECT w.is_readonly, ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | { is_readonly: number; exam_attempt_state: string | null }
          | undefined;
        if (ws === undefined) {
          return { kind: "ws_not_found" };
        }
        const row = db
          .prepare(
            `SELECT id, is_locked, is_hidden_test
               FROM workspace_files
              WHERE id = ? AND workspace_id = ? AND is_folder = 0`,
          )
          .get(fileId, wsId) as
          | { id: number; is_locked: number; is_hidden_test: number }
          | undefined;
        if (row === undefined || (row.is_hidden_test === 1 && !allowHidden)) {
          return { kind: "file_not_found" };
        }
        if (
          ws.exam_attempt_state !== null &&
          FROZEN_EXAM_STATES.has(ws.exam_attempt_state)
        ) {
          return { kind: "exam_frozen" };
        }
        if (ws.is_readonly === 1) {
          return { kind: "readonly" };
        }
        if (row.is_locked === 1 && !allowHidden) {
          return { kind: "locked" };
        }

        // Files of the assignment do not count: learners need one of their own to work in.
        const countRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt,
                    SUM(is_locked = 0 AND is_hidden_test = 0 AND id <> ?) AS other_own
               FROM workspace_files
              WHERE workspace_id = ? AND is_folder = 0
                ${allowHidden ? "" : "AND is_hidden_test = 0"}`,
          )
          .get(fileId, wsId) as { cnt: number; other_own: number };
        if (countRow.other_own < 1) {
          return { kind: "last_file" };
        }

        db.prepare(
          "DELETE FROM workspace_files WHERE id = ? AND workspace_id = ?",
        ).run(fileId, wsId);

        db.prepare(
          `UPDATE workspaces
              SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(wsId);

        return { kind: "deleted", remainingCount: countRow.cnt - 1 };
      }, "workspaces:delete-file");

      if (txResult.kind === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (txResult.kind === "file_not_found") {
        return reply.code(404).send({
          code: "file_not_found",
          message: "Workspace file not found",
        });
      }
      if (txResult.kind === "exam_frozen") {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (txResult.kind === "readonly") {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (txResult.kind === "locked") {
        return reply.code(400).send({
          code: "file_locked",
          message: "Locked or read-only files cannot be deleted",
        });
      }
      if (txResult.kind === "last_file") {
        return reply.code(400).send({
          code: "cannot_delete_last_file",
          message: "Cannot delete the last remaining file in a workspace",
        });
      }

      collabAuthority.followWorkspace(wsId, {
        fileListChanged: preflight.file.is_hidden_test === 0,
      });
      return reply.code(200).send({
        workspaceId: String(wsId),
        deletedFileId: String(fileId),
        fileCount: txResult.remainingCount,
      });
    },
  );

  // GET /api/v2/workspaces/:wsId/snapshots — Chronological snapshot history (newest first)
  app.get(
    `${OIDE_API_PREFIX}/workspaces/:wsId/snapshots`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: WorkspaceSnapshotListResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspace ID",
        });
      }

      const query = (request.query ?? {}) as {
        limit?: string;
        beforeSeq?: string;
        offset?: string;
      };
      let limit = MAX_SNAPSHOT_LIST_LIMIT;
      if (query.limit !== undefined) {
        const parsedLimit = parsePositiveIntId(query.limit);
        if (parsedLimit === null) {
          return reply.code(400).send({
            code: "invalid_limit",
            message: "Invalid limit query parameter",
          });
        }
        limit = Math.min(parsedLimit, MAX_SNAPSHOT_LIST_LIMIT);
      }

      let beforeSeq: number | null = null;
      if (query.beforeSeq !== undefined) {
        beforeSeq = parsePositiveIntId(query.beforeSeq);
        if (beforeSeq === null) {
          return reply.code(400).send({
            code: "invalid_before_seq",
            message: "Invalid beforeSeq query parameter",
          });
        }
      }

      let offset = 0;
      if (query.offset !== undefined) {
        const parsedOffset = parseNonNegativeInt(query.offset);
        if (parsedOffset === null || parsedOffset > MAX_SNAPSHOT_OFFSET) {
          return reply.code(400).send({
            code: "invalid_offset",
            message: "Invalid offset query parameter",
          });
        }
        offset = parsedOffset;
      }

      const wsMeta = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT w.owner_id, u.school_id AS owner_school_id, w.course_id
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as WorkspaceAuthRow | undefined;
      });
      if (wsMeta === undefined) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canReadWorkspace(dbManager, wsMeta, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to view snapshots for this workspace",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, wsMeta, principal);

      const { rows, totalCount, hiddenPaths } = dbManager.read((db) => {
        const countRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM snapshots WHERE workspace_id = ?")
          .get(wsId) as { cnt: number };

        const fetchedRows =
          beforeSeq !== null
            ? (db
                .prepare(
                  `SELECT id, workspace_id, ref, oid, parent_oid, tree_oid,
                          reason, message, changed_files, changes_json, created_at
                     FROM snapshots
                    WHERE workspace_id = ? AND id < ?
                    ORDER BY id DESC
                    LIMIT ?`,
                )
                .all(wsId, beforeSeq, limit + 1) as unknown as SnapshotRow[])
            : (db
                .prepare(
                  `SELECT id, workspace_id, ref, oid, parent_oid, tree_oid,
                          reason, message, changed_files, changes_json, created_at
                     FROM snapshots
                    WHERE workspace_id = ?
                    ORDER BY id DESC
                    LIMIT ? OFFSET ?`,
                )
                .all(wsId, limit + 1, offset) as unknown as SnapshotRow[]);

        const hidden = allowHidden
          ? []
          : (
              db
                .prepare(
                  "SELECT path FROM workspace_files WHERE workspace_id = ? AND is_hidden_test = 1",
                )
                .all(wsId) as Array<{ path: string }>
            ).map((r) => r.path);

        return {
          rows: fetchedRows,
          totalCount: Number(countRow.cnt),
          hiddenPaths: hidden,
        };
      });

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const hiddenPathSet = new Set<string>(hiddenPaths);
      const nextBeforeSeq =
        hasMore && pageRows.length > 0
          ? String(pageRows[pageRows.length - 1]!.id)
          : undefined;

      return reply.code(200).send({
        workspaceId: String(wsId),
        snapshots: pageRows.map((row) =>
          mapSnapshotSummary(row, allowHidden, hiddenPathSet),
        ),
        hasMore,
        ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
        totalCount,
      });
    },
  );

  // GET /api/v2/workspaces/:wsId/snapshots/:snapId — Read-only snapshot file reconstruction
  app.get(
    `${OIDE_API_PREFIX}/workspaces/:wsId/snapshots/:snapId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: WorkspaceSnapshotDetailResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string; snapId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const snapId = parsePositiveIntId(params.snapId);
      if (wsId === null || snapId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or snapshotId",
        });
      }

      const loaded = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.owner_id, u.school_id AS owner_school_id, w.course_id
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as WorkspaceAuthRow | undefined;
        if (ws === undefined) {
          return { status: "ws_not_found" as const };
        }
        const snap = db
          .prepare(
            `SELECT id, workspace_id, ref, oid, parent_oid, tree_oid,
                    reason, message, changed_files, changes_json, created_at
               FROM snapshots
              WHERE id = ? AND workspace_id = ?`,
          )
          .get(snapId, wsId) as unknown as SnapshotRow | undefined;
        if (snap === undefined) {
          return { status: "snap_not_found" as const, ws };
        }
        const hiddenPaths = (
          db
            .prepare(
              "SELECT path FROM workspace_files WHERE workspace_id = ? AND is_hidden_test = 1",
            )
            .all(wsId) as Array<{ path: string }>
        ).map((r) => r.path);
        return { status: "ok" as const, ws, snap, hiddenPaths };
      });

      if (loaded.status === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      const principal = request.authContext!.principal;
      if (!canReadWorkspace(dbManager, loaded.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to view this snapshot",
        });
      }
      if (loaded.status === "snap_not_found") {
        return reply.code(404).send({
          code: "snapshot_not_found",
          message: "Snapshot not found",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, loaded.ws, principal);
      const hiddenPathSet = allowHidden
        ? new Set<string>()
        : new Set<string>(loaded.hiddenPaths);

      let commitFiles: Map<string, Buffer>;
      try {
        commitFiles = await gitStore.readCommitFiles(wsId, loaded.snap.oid);
      } catch {
        return reply.code(404).send({
          code: "snapshot_objects_missing",
          message: "Snapshot objects could not be reconstructed",
        });
      }

      const sortedPaths = [...commitFiles.keys()]
        .filter(
          (p) =>
            allowHidden ||
            (!hiddenPathSet.has(p) && !isHiddenTestConventionPath(p)),
        )
        .sort((a, b) => a.localeCompare(b));

      const files = sortedPaths.map((p) =>
        decodeSnapshotFile(p, commitFiles.get(p)!),
      );

      return reply.code(200).send({
        workspaceId: String(wsId),
        snapshot: mapSnapshotSummary(loaded.snap, allowHidden, hiddenPathSet),
        files,
      });
    },
  );

  // POST /api/v2/workspaces/:wsId/snapshots/:snapId/restore — Safe restore (full or single-file / copy) with automatic pre-restore safety snapshot
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/snapshots/:snapId/restore`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: WorkspaceSnapshotRestoreResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          423: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { wsId: string; snapId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const snapId = parsePositiveIntId(params.snapId);
      if (wsId === null || snapId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or snapshotId",
        });
      }

      if (
        request.body !== undefined &&
        request.body !== null &&
        !Value.Check(WorkspaceSnapshotRestoreRequestSchema, request.body)
      ) {
        return reply.code(400).send({
          code: "invalid_restore_request",
          message: "Invalid snapshot restore request body",
        });
      }

      const body = (request.body ?? {}) as WorkspaceSnapshotRestoreRequest;
      const requestedFilePath = body.filePath;
      const requestedMode: WorkspaceSnapshotRestoreMode = body.mode ?? "restore";
      const requestedTargetPath = body.targetPath;

      if (
        (requestedMode === "copy" || requestedTargetPath !== undefined) &&
        requestedFilePath === undefined
      ) {
        return reply.code(400).send({
          code: "invalid_restore_request",
          message: "filePath is required when using single-file copy or targetPath",
        });
      }

      let validatedFilePath: { readonly path: string; readonly name: string } | null = null;
      if (requestedFilePath !== undefined) {
        const checked = validateWorkspaceFilePath(requestedFilePath);
        if (!checked.ok) {
          return reply.code(400).send({
            code: "invalid_file_path",
            message: checked.message,
          });
        }
        validatedFilePath = { path: checked.path, name: checked.name };
      }

      let validatedTargetPath: { readonly path: string; readonly name: string } | null = null;
      if (requestedTargetPath !== undefined) {
        if (requestedMode !== "copy" && requestedTargetPath !== validatedFilePath?.path) {
          return reply.code(400).send({
            code: "invalid_restore_request",
            message: "targetPath is only supported when mode is 'copy'",
          });
        }
        const checked = validateWorkspaceFilePath(requestedTargetPath);
        if (!checked.ok) {
          return reply.code(400).send({
            code: "invalid_file_path",
            message: checked.message,
          });
        }
        validatedTargetPath = { path: checked.path, name: checked.name };
      }

      const principal = request.authContext!.principal;

      // Someone typing together with others would otherwise make this fail again and again.
      using _hold = collabAuthority.holdUpdates(wsId);

      const preflight = dbManager.read((db) => {
        const ws = db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id,
                    w.is_readonly, w.showcase_opt_out, w.dirty_seq,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              id: number;
              owner_id: number;
              owner_school_id: number;
              course_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              dirty_seq: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { status: "ws_not_found" as const };
        }
        const snap = db
          .prepare(
            `SELECT id, workspace_id, ref, oid, parent_oid, tree_oid,
                    reason, message, changed_files, changes_json, created_at
               FROM snapshots
              WHERE id = ? AND workspace_id = ?`,
          )
          .get(snapId, wsId) as unknown as SnapshotRow | undefined;
        if (snap === undefined) {
          return { status: "snap_not_found" as const, ws };
        }
        // Only include non-hidden files in pre_restore safety snapshots so hidden tests are never leaked into history.
        const currentFiles = db
          .prepare(
            `SELECT path, content_text
               FROM workspace_files
              WHERE workspace_id = ? AND is_folder = 0 AND is_hidden_test = 0
              ORDER BY path ASC`,
          )
          .all(wsId) as Array<{ path: string; content_text: string }>;
        const hiddenPaths = (
          db
            .prepare(
              `SELECT path
                 FROM workspace_files
                WHERE workspace_id = ? AND is_folder = 0 AND is_hidden_test = 1`,
            )
            .all(wsId) as Array<{ path: string }>
        ).map((r) => r.path);
        return { status: "ok" as const, ws, snap, currentFiles, hiddenPaths };
      });

      if (preflight.status === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (!canWriteWorkspace(dbManager, preflight.ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to restore snapshots in this workspace",
        });
      }
      if (preflight.status === "snap_not_found") {
        return reply.code(404).send({
          code: "snapshot_not_found",
          message: "Snapshot not found",
        });
      }
      if (
        preflight.ws.exam_attempt_state !== null &&
        FROZEN_EXAM_STATES.has(preflight.ws.exam_attempt_state)
      ) {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (preflight.ws.is_readonly === 1) {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }

      const allowHidden = canAccessHiddenFiles(dbManager, preflight.ws, principal);
      const hiddenPathSet = allowHidden
        ? new Set<string>()
        : new Set<string>(preflight.hiddenPaths);

      if (
        validatedFilePath !== null &&
        !allowHidden &&
        (hiddenPathSet.has(validatedFilePath.path) ||
          isHiddenTestConventionPath(validatedFilePath.path))
      ) {
        return reply.code(404).send({
          code: "snapshot_file_not_found",
          message: "File not found in snapshot",
        });
      }
      if (
        validatedTargetPath !== null &&
        (hiddenPathSet.has(validatedTargetPath.path) ||
          isHiddenTestConventionPath(validatedTargetPath.path))
      ) {
        return reply.code(403).send({
          code: "forbidden_file_path",
          message: "Target file path is reserved",
        });
      }

      // Reconstruct target snapshot files from GitObjectStore outside writeTx.
      let targetCommitFiles: Map<string, Buffer>;
      try {
        targetCommitFiles = await gitStore.readCommitFiles(
          wsId,
          preflight.snap.oid,
        );
      } catch {
        return reply.code(404).send({
          code: "snapshot_objects_missing",
          message: "Snapshot objects could not be reconstructed",
        });
      }

      const restoredEntries: Array<{
        readonly path: string;
        readonly name: string;
        readonly content: string;
        readonly sha256: string;
        readonly sizeBytes: number;
      }> = [];

      let singleFileEntry: {
        readonly sourcePath: string;
        readonly content: string;
        readonly sha256: string;
        readonly sizeBytes: number;
      } | null = null;

      if (validatedFilePath !== null) {
        const buf = targetCommitFiles.get(validatedFilePath.path);
        if (buf === undefined) {
          return reply.code(404).send({
            code: "snapshot_file_not_found",
            message: `File '${validatedFilePath.path}' not found in snapshot`,
          });
        }
        if (isBinaryBuffer(buf)) {
          return reply.code(400).send({
            code: "binary_file_not_restorable",
            message: "Binary snapshot files cannot be restored into the text editor",
          });
        }
        if (buf.byteLength > MAX_INITIAL_FILE_BYTES) {
          return reply.code(400).send({
            code: "file_too_large",
            message: `Snapshot file '${validatedFilePath.path}' exceeds maximum restorable size of ${MAX_INITIAL_FILE_BYTES} bytes`,
          });
        }
        const content = buf.toString("utf8");
        singleFileEntry = {
          sourcePath: validatedFilePath.path,
          content,
          sha256: sha256Hex(content),
          sizeBytes: Buffer.byteLength(content, "utf8"),
        };
      } else {
        for (const [filePath, buf] of targetCommitFiles.entries()) {
          if (!allowHidden && isHiddenTestConventionPath(filePath)) {
            continue;
          }
          const validated = validateWorkspaceFilePath(filePath);
          if (!validated.ok || isBinaryBuffer(buf)) {
            continue;
          }
          if (buf.byteLength > MAX_INITIAL_FILE_BYTES) {
            return reply.code(400).send({
              code: "file_too_large",
              message: `Snapshot file '${validated.path}' exceeds maximum restorable size of ${MAX_INITIAL_FILE_BYTES} bytes`,
            });
          }
          const content = buf.toString("utf8");
          restoredEntries.push({
            path: validated.path,
            name: validated.name,
            content,
            sha256: sha256Hex(content),
            sizeBytes: Buffer.byteLength(content, "utf8"),
          });
        }
        restoredEntries.sort((a, b) => a.path.localeCompare(b.path));
      }

      // Create safety auto-snapshot of the current workspace state BEFORE restoring!
      const currentFileMap = new Map<string, string>();
      for (const f of preflight.currentFiles) {
        currentFileMap.set(f.path, f.content_text);
      }

      const userId = Number.parseInt(principal.userId, 10);
      const authorKind =
        principal.schoolRole === "student" ? "student" : "teacher";
      const safetyMessage =
        singleFileEntry !== null
          ? `Auto-snapshot before ${requestedMode === "copy" ? "copying" : "restoring"} ${singleFileEntry.sourcePath} from snapshot #${snapId}`
          : `Auto-snapshot before restoring snapshot #${snapId}`;
      const safetyChangedPathsJson = JSON.stringify(
        preflight.currentFiles.map((f) => f.path),
      );
      const safetyNowIso = new Date().toISOString();

      const safetyCommit = await gitStore.commitSnapshot({
        workspaceId: wsId,
        ref: "refs/oide/auto",
        files: currentFileMap,
        message: safetyMessage,
        author: { kind: authorKind, userId },
      });

      const preflightDirtySeq = preflight.ws.dirty_seq;

      type RestoreTxResult =
        | { readonly kind: "ws_not_found" }
        | { readonly kind: "exam_frozen" }
        | { readonly kind: "readonly" }
        | { readonly kind: "concurrent_modification" }
        | { readonly kind: "path_conflict" }
        | { readonly kind: "file_locked" }
        | { readonly kind: "file_hidden" }
        | { readonly kind: "file_already_exists" }
        | { readonly kind: "copy_path_exhausted" }
        | { readonly kind: "empty_restore" }
        | { readonly kind: "max_files" }
        | {
            readonly kind: "restored";
            readonly safetySnapshotId: number;
            readonly optOutBecameTrue: boolean;
            readonly courseId: number | null;
            readonly restoredFilePath?: string;
          };

      const txResult: RestoreTxResult = dbManager.writeTx((db) => {
        const ws = db
          .prepare(
            `SELECT w.course_id, w.is_readonly, w.showcase_opt_out, w.dirty_seq,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.id = ?`,
          )
          .get(wsId) as
          | {
              course_id: number | null;
              is_readonly: number;
              showcase_opt_out: number;
              dirty_seq: number;
              exam_attempt_state: string | null;
            }
          | undefined;
        if (ws === undefined) {
          return { kind: "ws_not_found" };
        }
        if (
          ws.exam_attempt_state !== null &&
          FROZEN_EXAM_STATES.has(ws.exam_attempt_state)
        ) {
          return { kind: "exam_frozen" };
        }
        if (ws.is_readonly === 1) {
          return { kind: "readonly" };
        }
        // Guard against concurrent edits between safety-snapshot preflight and writeTx!
        if (ws.dirty_seq !== preflightDirtySeq) {
          return { kind: "concurrent_modification" };
        }

        const existingFiles = db
          .prepare(
            `SELECT id, path, is_locked, is_hidden_test, sorting_order, version
               FROM workspace_files
              WHERE workspace_id = ? AND is_folder = 0`,
          )
          .all(wsId) as Array<{
          id: number;
          path: string;
          is_locked: number;
          is_hidden_test: number;
          sorting_order: number;
          version: number;
        }>;

        const existingByPath = new Map(existingFiles.map((f) => [f.path, f]));
        const visibleCount = countVisibleFiles(existingFiles);

        const recordSafetySnapshot = (): number => {
          const safetyInsert = db
            .prepare(
              `INSERT OR IGNORE INTO snapshots (
                 workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
                 changed_files, changes_json, resolved_issues_json, created_at
               ) VALUES (?, 'refs/oide/auto', ?, ?, ?, 'pre_restore', ?, ?, ?, '[]', ?)`,
            )
            .run(
              wsId,
              safetyCommit.oid,
              safetyCommit.parentOid,
              safetyCommit.treeOid,
              safetyMessage,
              preflight.currentFiles.length,
              safetyChangedPathsJson,
              safetyNowIso,
            );
          if (Number(safetyInsert.changes) === 0) {
            const existing = db
              .prepare(
                "SELECT id FROM snapshots WHERE workspace_id = ? AND ref = 'refs/oide/auto' AND oid = ?",
              )
              .get(wsId, safetyCommit.oid) as { id: number };
            return existing.id;
          }
          return Number(safetyInsert.lastInsertRowid);
        };

        const updateStmt = db.prepare(
          `UPDATE workspace_files
              SET content_text = ?,
                  content_sha256 = ?,
                  size_bytes = ?,
                  version = version + 1,
                  last_save_session_id = NULL,
                  last_save_client_seq = 0,
                  last_save_hash = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        );
        const insertStmt = db.prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, mime_type,
             content_text, content_sha256, size_bytes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        let nextOrder =
          existingFiles.reduce(
            (acc, f) => (f.sorting_order > acc ? f.sorting_order : acc),
            -1,
          ) + 1;

        // Single-file restore or copy branch
        if (singleFileEntry !== null) {
          const sourceExisting = existingByPath.get(singleFileEntry.sourcePath);
          if (sourceExisting !== undefined && sourceExisting.is_hidden_test === 1 && !allowHidden) {
            return { kind: "file_hidden" };
          }

          let destPath: string;
          let destName: string;
          if (requestedMode === "copy") {
            if (validatedTargetPath !== null) {
              if (existingByPath.has(validatedTargetPath.path)) {
                return { kind: "file_already_exists" };
              }
              if (isPathTaken(validatedTargetPath.path, existingFiles)) {
                return { kind: "path_conflict" };
              }
              destPath = validatedTargetPath.path;
              destName = validatedTargetPath.name;
            } else {
              const generated = buildUniqueCopyPath(
                singleFileEntry.sourcePath,
                (candidate) => isPathTaken(candidate, existingFiles),
              );
              if (generated === null) {
                return { kind: "copy_path_exhausted" };
              }
              destPath = generated;
              destName = generated.split("/").pop() ?? generated;
            }
          } else {
            destPath = singleFileEntry.sourcePath;
            destName = destPath.split("/").pop() ?? destPath;
            const targetExisting = existingByPath.get(destPath);
            if (targetExisting !== undefined) {
              if (targetExisting.is_locked === 1) {
                return { kind: "file_locked" };
              }
              if (targetExisting.is_hidden_test === 1 && !allowHidden) {
                return { kind: "file_hidden" };
              }
            } else if (isPathTaken(destPath, existingFiles)) {
              return { kind: "path_conflict" };
            }
          }

          const destExisting = existingByPath.get(destPath);
          if (destExisting === undefined && visibleCount + 1 > MAX_WORKSPACE_FILES) {
            return { kind: "max_files" };
          }

          const safetySnapshotId = recordSafetySnapshot();

          if (destExisting !== undefined) {
            updateStmt.run(
              singleFileEntry.content,
              singleFileEntry.sha256,
              singleFileEntry.sizeBytes,
              singleFileEntry.sha256,
              destExisting.id,
            );
          } else {
            insertStmt.run(
              wsId,
              destPath,
              destName,
              nextOrder++,
              DEFAULT_FILE_MIME_TYPE,
              singleFileEntry.content,
              singleFileEntry.sha256,
              singleFileEntry.sizeBytes,
            );
          }

          const anyOptOut = checkBeamerOptOut(singleFileEntry.content);
          let optOutBecameTrue = false;
          if (anyOptOut && ws.showcase_opt_out === 0) {
            db.prepare(
              `UPDATE workspaces
                  SET showcase_opt_out = 1,
                      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                WHERE id = ?`,
            ).run(wsId);
            optOutBecameTrue = true;
          } else {
            db.prepare(
              `UPDATE workspaces
                  SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                WHERE id = ?`,
            ).run(wsId);
          }

          return {
            kind: "restored",
            safetySnapshotId,
            optOutBecameTrue,
            courseId: ws.course_id,
            restoredFilePath: destPath,
          };
        }

        // Full workspace restore branch. Protected files belong to the assignment, whoever restores.
        const protectedFiles = existingFiles.filter(
          (f) => f.is_hidden_test === 1 || f.is_locked === 1,
        );
        const protectedPaths = new Set(protectedFiles.map((f) => f.path));
        const preservedVisibleCount = countVisibleFiles(protectedFiles);

        // Validate candidate restored paths against protected paths and workspace bounds BEFORE mutating!
        const candidateEntries: typeof restoredEntries = [];
        const acceptedPaths = new Set<string>(protectedPaths);
        const ownEntries = withoutProtectedPaths(
          restoredEntries.filter((entry) => !protectedPaths.has(entry.path)),
          protectedFiles.filter((f) => f.is_hidden_test === 0).map((f) => f.path),
        );
        for (const entry of ownEntries) {
          if (hasPathHierarchyConflict(entry.path, acceptedPaths)) {
            return { kind: "path_conflict" };
          }
          acceptedPaths.add(entry.path);
          candidateEntries.push(entry);
        }

        if (candidateEntries.length < 1) {
          return { kind: "empty_restore" };
        }
        if (preservedVisibleCount + candidateEntries.length > MAX_WORKSPACE_FILES) {
          return { kind: "max_files" };
        }

        // Record the pre-restore safety snapshot in SQLite.
        const safetySnapshotId = recordSafetySnapshot();

        const targetPathSet = new Set<string>();
        let anyOptOut = false;

        const deleteStmt = db.prepare(
          "DELETE FROM workspace_files WHERE id = ? AND workspace_id = ?",
        );

        for (const entry of candidateEntries) {
          targetPathSet.add(entry.path);
          if (checkBeamerOptOut(entry.content)) {
            anyOptOut = true;
          }
          const existing = existingByPath.get(entry.path);
          if (existing !== undefined) {
            updateStmt.run(
              entry.content,
              entry.sha256,
              entry.sizeBytes,
              entry.sha256,
              existing.id,
            );
          } else {
            insertStmt.run(
              wsId,
              entry.path,
              entry.name,
              nextOrder++,
              DEFAULT_FILE_MIME_TYPE,
              entry.content,
              entry.sha256,
              entry.sizeBytes,
            );
          }
        }

        // Remove non-protected files that did not exist in the restored snapshot.
        for (const f of existingFiles) {
          if (protectedPaths.has(f.path)) {
            continue;
          }
          if (!targetPathSet.has(f.path)) {
            deleteStmt.run(f.id, wsId);
          }
        }

        let optOutBecameTrue = false;
        if (anyOptOut && ws.showcase_opt_out === 0) {
          db.prepare(
            `UPDATE workspaces
                SET showcase_opt_out = 1,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(wsId);
          optOutBecameTrue = true;
        } else {
          db.prepare(
            `UPDATE workspaces
                SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(wsId);
        }

        // The old state may only have had a program that is read-only by now.
        restoreEditableFiles(db, wsId);

        return {
          kind: "restored",
          safetySnapshotId,
          optOutBecameTrue,
          courseId: ws.course_id,
        };
      }, "workspaces:restore-snapshot");

      if (txResult.kind === "ws_not_found") {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found",
        });
      }
      if (txResult.kind === "exam_frozen") {
        return reply.code(423).send({
          code: "exam_frozen",
          message: "Workspace is frozen for a submitted or locked exam",
        });
      }
      if (txResult.kind === "readonly") {
        return reply.code(423).send({
          code: "workspace_readonly",
          message: "Workspace is read-only",
        });
      }
      if (txResult.kind === "concurrent_modification") {
        return reply.code(409).send({
          code: "workspace_modified",
          message: "Workspace was modified concurrently; please retry restore",
        });
      }
      if (txResult.kind === "file_locked") {
        return reply.code(403).send({
          code: "file_locked",
          message: "Locked files cannot be overwritten by snapshot restore",
        });
      }
      if (txResult.kind === "file_hidden") {
        return reply.code(404).send({
          code: "snapshot_file_not_found",
          message: "File not found in snapshot",
        });
      }
      if (txResult.kind === "file_already_exists") {
        return reply.code(409).send({
          code: "file_already_exists",
          message: "Target file path already exists in workspace",
        });
      }
      if (txResult.kind === "copy_path_exhausted") {
        return reply.code(409).send({
          code: "copy_path_exhausted",
          message: "Could not derive a free copy filename for this file",
        });
      }
      if (txResult.kind === "path_conflict") {
        return reply.code(409).send({
          code: "file_path_conflict",
          message:
            "Snapshot contains a file path that conflicts with a protected file",
        });
      }
      if (txResult.kind === "empty_restore") {
        return reply.code(400).send({
          code: "empty_restore",
          message:
            "Cannot restore a snapshot that leaves the workspace without files of its own",
        });
      }
      if (txResult.kind === "max_files") {
        return reply.code(400).send({
          code: "max_files_exceeded",
          message: `Restoring this snapshot would exceed the maximum of ${MAX_WORKSPACE_FILES} files`,
        });
      }

      if (txResult.optOutBecameTrue) {
        broadcastBeamerOptOut(broker, wsId, txResult.courseId, true);
      }

      collabAuthority.followWorkspace(wsId, { fileListChanged: true });
      const workspace = loadWorkspaceDetail(dbManager, wsId, allowHidden, principal)!;
      return reply.code(200).send({
        workspace,
        restoredSnapshotId: String(snapId),
        safetySnapshotId: String(txResult.safetySnapshotId),
        ...(txResult.restoredFilePath !== undefined
          ? {
              restoredFilePath: txResult.restoredFilePath,
              mode: requestedMode,
            }
          : {}),
      });
    },
  );
}
