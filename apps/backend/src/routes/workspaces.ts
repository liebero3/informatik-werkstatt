import { randomBytes } from "node:crypto";
import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  FileSaveRequestSchema,
  FileSaveResponseSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  WorkspaceDetailSchema,
  WorkspaceSummarySchema,
  type FileSaveRequest,
  type FileSaveResponse,
  type ModuleKind,
  type Principal,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceSummary,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import type { GitObjectStore } from "../storage/git-object-store.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import { sha256Hex } from "../auth/session-service.js";

const FROZEN_EXAM_STATES: ReadonlySet<string> = new Set([
  "submitted",
  "frozen",
  "checking",
  "checked",
  "sent",
  "archived",
]);

const BEAMER_OPT_OUT_LINE1_RE = /^(?:\/\/|#|--|<!--)\s*nicht\s+zeigen\b/i;

/**
 * Checks line 1 of a text file for the student `/beamer` opt-out directive:
 * `// nicht zeigen`, `# nicht zeigen`, `-- nicht zeigen`, or `<!-- nicht zeigen`.
 */
export function checkBeamerOptOut(content: string): boolean {
  const newlineIdx = content.indexOf("\n");
  const firstLine = (
    newlineIdx >= 0 ? content.slice(0, newlineIdx) : content
  ).trim();
  return BEAMER_OPT_OUT_LINE1_RE.test(firstLine);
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

const CreateSnapshotRequestSchema = Type.Object(
  {
    message: Type.Optional(Type.String({ maxLength: 500 })),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
type CreateSnapshotRequest = Static<typeof CreateSnapshotRequestSchema>;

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
  instructions_md?: string | null;
}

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

function canAccessHiddenFiles(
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
  if (principal.schoolRole === "student") {
    return false;
  }
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (ws.owner_school_id !== principalSchoolId) {
    return false;
  }
  const userId = Number.parseInt(principal.userId, 10);
  if (ws.owner_id === userId) {
    return true;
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

function mapWorkspaceSummary(row: WorkspaceRow): WorkspaceSummary {
  const frozen =
    row.is_readonly === 1 ||
    (row.exam_attempt_state !== null &&
      FROZEN_EXAM_STATES.has(row.exam_attempt_state));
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
): WorkspaceDetail | null {
  return dbManager.read((db) => {
    const ws = db
      .prepare(
        `SELECT w.id, w.owner_id, w.course_id, w.assignment_id, w.exam_attempt_id,
                w.kind, w.name, w.is_readonly, w.showcase_opt_out, w.updated_at,
                t.slug AS template_slug,
                ea.state AS exam_attempt_state,
                a.instructions_md AS instructions_md
           FROM workspaces w
           LEFT JOIN templates t ON t.id = w.template_id
           LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
           LEFT JOIN assignments a ON a.id = w.assignment_id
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

    return {
      ...mapWorkspaceSummary(ws),
      ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
      files: fileRows.map(mapWorkspaceFile),
    };
  });
}

function broadcastBeamerOptOut(
  broker: RealtimeBroker,
  wsId: number,
  courseId: number | null,
  optedOut: boolean,
): void {
  const event = {
    type: "beamer.optout" as const,
    workspaceId: String(wsId),
    optedOut,
  };
  broker.publish(`workspace:${wsId}`, event);
  // Publish ONLY to active beamer:<publicSessionId> topics (never to student-accessible course:<id>).
  if (courseId !== null) {
    broker.publishToCourseBeamers(courseId, event);
  }
}

export interface RegisterWorkspaceRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly gitStore: GitObjectStore;
  readonly broker: RealtimeBroker;
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  options: RegisterWorkspaceRoutesOptions,
): void {
  const { dbManager, casStore, gitStore, broker } = options;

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
              `SELECT w.id, w.owner_id, w.course_id, w.assignment_id, w.exam_attempt_id,
                      w.kind, w.name, w.is_readonly, w.showcase_opt_out, w.updated_at,
                      t.slug AS template_slug,
                      ea.state AS exam_attempt_state
                 FROM workspaces w
                 LEFT JOIN templates t ON t.id = w.template_id
                 LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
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
            `SELECT w.id, w.owner_id, w.course_id, w.assignment_id, w.exam_attempt_id,
                    w.kind, w.name, w.is_readonly, w.showcase_opt_out, w.updated_at,
                    t.slug AS template_slug,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               LEFT JOIN templates t ON t.id = w.template_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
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

      // Enforce multi-tenant school_id, (courseId, assignmentId) consistency & course enrollment.
      if (assignmentId !== null) {
        const assignment = dbManager.read((db) => {
          return db
            .prepare("SELECT id, course_id, school_id FROM assignments WHERE id = ?")
            .get(assignmentId) as
            | { id: number; course_id: number; school_id: number }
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

      const initialFiles = (body.files ?? []).map((f) => ({
        path: f.path,
        name: f.path.split("/").pop() || f.path,
        content: f.content,
        sha256: sha256Hex(f.content),
        sizeBytes: Buffer.byteLength(f.content, "utf8"),
        optOut: checkBeamerOptOut(f.content),
      }));

      const anyOptOut = initialFiles.some((f) => f.optOut) ? 1 : 0;

      const wsId = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name, showcase_opt_out)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(userId, courseId, assignmentId, body.moduleKind, body.title, anyOptOut);
        const newWsId = Number(res.lastInsertRowid);

        const insertFile = db.prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, content_text, content_sha256, size_bytes
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        let order = 0;
        for (const f of initialFiles) {
          insertFile.run(
            newWsId,
            f.path,
            f.name,
            order++,
            f.content,
            f.sha256,
            f.sizeBytes,
          );
        }

        return newWsId;
      }, "workspaces:create");

      const detail = loadWorkspaceDetail(dbManager, wsId, true)!;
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
      const detail = loadWorkspaceDetail(dbManager, wsId, includeHidden)!;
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
        };
        return reply.code(409).send(conflictResponse);
      }

      if (txResult.savedMutated) {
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

      return reply.code(txResult.httpStatus).send(txResult.response);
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
            "SELECT path, content_text FROM workspace_files WHERE workspace_id = ? AND is_folder = 0 ORDER BY path ASC",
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
      const message = body.message?.trim() || "Manual snapshot";
      const reason = body.reason?.trim() || "manual";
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
               changed_files, resolved_issues_json, created_at
             ) VALUES (?, 'refs/oide/manual', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            wsId,
            commit.oid,
            commit.parentOid,
            commit.treeOid,
            reason,
            message,
            loaded.files.length,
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
}
