import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  BeamerSessionCreateResponseSchema,
  BeamerWorkspaceViewSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  type BeamerWorkspaceView,
  type ModuleKind,
  type Principal,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { SessionService } from "../auth/session-service.js";
import type { RealtimeBroker } from "../realtime/broker.js";

const CreateBeamerSessionBodySchema = Type.Object(
  {
    assignmentId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
type CreateBeamerSessionBody = Static<typeof CreateBeamerSessionBodySchema>;

const BeamerCandidateSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    slotId: Type.String({ minLength: 1 }),
    anonymousLabel: Type.String({ minLength: 1 }),
    moduleKind: ModuleKindSchema,
    fileCount: Type.Integer({ minimum: 0 }),
    updatedAt: IsoUtcTimestampSchema,
  },
  { additionalProperties: false },
);

const BeamerCandidatesQuerySchema = Type.Object({
  assignmentId: Type.Optional(Type.String({ minLength: 1 })),
});
type BeamerCandidatesQuery = Static<typeof BeamerCandidatesQuerySchema>;

const BeamerCompareModeSchema = Type.Union([
  Type.Literal("single"),
  Type.Literal("split"),
  Type.Literal("toggle"),
]);

const BeamerFontScaleSchema = Type.Union([
  Type.Literal("md"),
  Type.Literal("lg"),
  Type.Literal("xl"),
]);

const StageBeamerWorkspaceBodySchema = Type.Object(
  {
    beamerToken: Type.String({ minLength: 16 }),
    workspaceId: Type.String({ minLength: 1 }),
    slotId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    anonymousLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    secondaryWorkspaceId: Type.Optional(Type.String({ minLength: 1 })),
    secondarySlotId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    secondaryAnonymousLabel: Type.Optional(
      Type.String({ minLength: 1, maxLength: 64 }),
    ),
    compareMode: Type.Optional(BeamerCompareModeSchema),
    activePane: Type.Optional(
      Type.Union([Type.Literal("a"), Type.Literal("b")]),
    ),
    fontScale: Type.Optional(BeamerFontScaleSchema),
    lineWrap: Type.Optional(Type.Boolean()),
    paused: Type.Optional(Type.Boolean()),
    excerptStartLine: Type.Optional(Type.Integer({ minimum: 1 })),
    excerptEndLine: Type.Optional(Type.Integer({ minimum: 1 })),
    highlightLines: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 128 }),
    ),
    secondaryExcerptStartLine: Type.Optional(Type.Integer({ minimum: 1 })),
    secondaryExcerptEndLine: Type.Optional(Type.Integer({ minimum: 1 })),
    secondaryHighlightLines: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 128 }),
    ),
  },
  { additionalProperties: false },
);
type StageBeamerWorkspaceBody = Static<typeof StageBeamerWorkspaceBodySchema>;

/**
 * Exam work never gets onto the beamer: neither exam attempts nor assignments in exam mode. A
 * condition on `workspaces w`.
 */
export const NOT_EXAM_WORK = `w.exam_attempt_id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM assignments a
                                       WHERE a.id = w.assignment_id AND a.preset = 'exam')`;

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function canManageCourse(
  dbManager: DatabaseManager,
  principal: Principal,
  courseId: number,
  courseSchoolId: number,
): boolean {
  if (principal.schoolRole === "system_admin") {
    return true;
  }
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (courseSchoolId !== principalSchoolId) {
    return false;
  }
  if (principal.schoolRole === "school_admin") {
    return true;
  }
  const userId = Number.parseInt(principal.userId, 10);
  return dbManager.read((db) => {
    const mem = db
      .prepare(
        "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
      )
      .get(courseId, userId) as { role: string } | undefined;
    return (
      mem !== undefined &&
      (mem.role === "teacher" ||
        mem.role === "co_teacher" ||
        mem.role === "substitute")
    );
  });
}

/**
 * Converts a zero-based index into an Excel-style alphabetical label:
 * 0 -> "A", 1 -> "B", ..., 25 -> "Z", 26 -> "AA".
 */
function indexToAnonymousLetter(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

export interface RegisterBeamerRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly sessionService: SessionService;
  readonly broker: RealtimeBroker;
}

export function registerBeamerRoutes(
  app: FastifyInstance,
  options: RegisterBeamerRoutesOptions,
): void {
  const { dbManager, sessionService, broker } = options;

  // POST /api/v2/courses/:courseId/beamer-sessions — Teacher creates 4-hour room-paired oideb_ token
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/beamer-sessions`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        body: Type.Optional(CreateBeamerSessionBodySchema),
        response: {
          201: BeamerSessionCreateResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { courseId: string };
      const courseId = parsePositiveIntId(params.courseId);
      if (courseId === null) {
        return reply.code(400).send({
          code: "invalid_course_id",
          message: "Invalid courseId",
        });
      }

      const body = (request.body ?? {}) as CreateBeamerSessionBody;
      const assignmentId =
        body.assignmentId !== undefined
          ? parsePositiveIntId(body.assignmentId)
          : null;
      if (body.assignmentId !== undefined && assignmentId === null) {
        return reply.code(400).send({
          code: "invalid_assignment_id",
          message: "Invalid assignmentId",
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

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to create a beamer session for this course",
        });
      }

      // Verify assignmentId belongs to this courseId when provided.
      if (assignmentId !== null) {
        const assignmentExists = dbManager.read((db) => {
          const row = db
            .prepare(
              "SELECT 1 AS ok FROM assignments WHERE id = ? AND course_id = ?",
            )
            .get(assignmentId, course.id) as { ok: number } | undefined;
          return row !== undefined;
        });
        if (!assignmentExists) {
          return reply.code(404).send({
            code: "assignment_not_found",
            message: "Assignment does not belong to this course",
          });
        }
      }

      const userId = Number.parseInt(principal.userId, 10);
      const created = sessionService.createBeamerSession({
        courseId,
        assignmentId,
        schoolId: course.school_id,
        createdByUserId: userId,
      });

      broker.registerBeamerTopicForCourse(created.streamTopic, courseId);
      return reply.code(201).send(created);
    },
  );

  // GET /api/v2/courses/:courseId/beamer-candidates — Atomic teacher-only list of non-opt-out workspaces (0 PII)
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/beamer-candidates`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        querystring: BeamerCandidatesQuerySchema,
        response: {
          200: Type.Array(BeamerCandidateSchema),
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { courseId: string };
      const courseId = parsePositiveIntId(params.courseId);
      if (courseId === null) {
        return reply.code(400).send({
          code: "invalid_course_id",
          message: "Invalid courseId",
        });
      }

      const query = (request.query ?? {}) as BeamerCandidatesQuery;
      const assignmentId =
        query.assignmentId !== undefined
          ? parsePositiveIntId(query.assignmentId)
          : null;
      if (query.assignmentId !== undefined && assignmentId === null) {
        return reply.code(400).send({
          code: "invalid_assignment_id",
          message: "Invalid assignmentId",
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

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to inspect beamer candidates for this course",
        });
      }

      const candidates = dbManager.read((db) => {
        const rows = (
          assignmentId !== null
            ? db
                .prepare(
                  `SELECT w.id, w.kind, w.updated_at,
                          (SELECT COUNT(*) FROM workspace_files f
                            WHERE f.workspace_id = w.id
                              AND f.is_folder = 0
                              AND f.is_hidden_test = 0) AS file_count
                     FROM workspaces w
                    WHERE w.course_id = ?
                      AND w.assignment_id = ?
                      AND ${NOT_EXAM_WORK}
                      AND w.showcase_opt_out = 0
                    ORDER BY w.id ASC`,
                )
                .all(courseId, assignmentId)
            : db
                .prepare(
                  `SELECT w.id, w.kind, w.updated_at,
                          (SELECT COUNT(*) FROM workspace_files f
                            WHERE f.workspace_id = w.id
                              AND f.is_folder = 0
                              AND f.is_hidden_test = 0) AS file_count
                     FROM workspaces w
                    WHERE w.course_id = ?
                      AND ${NOT_EXAM_WORK}
                      AND w.showcase_opt_out = 0
                    ORDER BY w.id ASC`,
                )
                .all(courseId)
        ) as Array<{
          id: number;
          kind: ModuleKind;
          updated_at: string;
          file_count: number;
        }>;

        return rows.map((row, idx) => ({
          workspaceId: String(row.id),
          slotId: `slot-${row.id}`,
          anonymousLabel: `Lösung ${indexToAnonymousLetter(idx)}`,
          moduleKind: row.kind,
          fileCount: Number(row.file_count),
          updatedAt: row.updated_at,
        }));
      });

      return reply.code(200).send(candidates);
    },
  );

  // GET /api/v2/beamer/workspaces — Strictly PII-free, opt-out-filtered views via Bearer oideb_
  app.get(
    `${OIDE_API_PREFIX}/beamer/workspaces`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "beamer-token",
        },
      },
      schema: {
        response: {
          200: Type.Array(BeamerWorkspaceViewSchema),
        },
      },
    },
    async (request, reply) => {
      const beamer = request.beamerContext!;

      const views: BeamerWorkspaceView[] = dbManager.read((db) => {
        const wsRows = (
          beamer.assignmentId !== null
            ? db
                .prepare(
                  `SELECT w.id, w.kind, w.updated_at
                     FROM workspaces w
                    WHERE w.course_id = ?
                      AND w.assignment_id = ?
                      AND ${NOT_EXAM_WORK}
                      AND w.showcase_opt_out = 0
                    ORDER BY w.id ASC`,
                )
                .all(beamer.courseId, beamer.assignmentId)
            : db
                .prepare(
                  `SELECT w.id, w.kind, w.updated_at
                     FROM workspaces w
                    WHERE w.course_id = ?
                      AND ${NOT_EXAM_WORK}
                      AND w.showcase_opt_out = 0
                    ORDER BY w.id ASC`,
                )
                .all(beamer.courseId)
        ) as Array<{ id: number; kind: ModuleKind; updated_at: string }>;

        const selectFiles = db.prepare(
          `SELECT path, content_text
             FROM workspace_files
            WHERE workspace_id = ?
              AND is_folder = 0
              AND is_hidden_test = 0
            ORDER BY sorting_order ASC, id ASC`,
        );

        return wsRows.map((ws, idx) => {
          const files = selectFiles.all(ws.id) as Array<{
            path: string;
            content_text: string;
          }>;
          return {
            slotId: `slot-${ws.id}`,
            anonymousLabel: `Lösung ${indexToAnonymousLetter(idx)}`,
            moduleKind: ws.kind,
            files: files.map((f) => ({
              path: f.path,
              content: f.content_text,
            })),
            frozenAt: ws.updated_at,
          };
        });
      });

      return reply.code(200).send(views);
    },
  );

  // POST /api/v2/beamer/stage — Teacher stages a non-opted-out workspace onto /beamer SSE
  app.post(
    `${OIDE_API_PREFIX}/beamer/stage`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        body: StageBeamerWorkspaceBodySchema,
      },
    },
    async (request, reply) => {
      const body = request.body as StageBeamerWorkspaceBody;
      const beamerCtx = sessionService.authenticateBeamerToken(body.beamerToken);
      if (beamerCtx === null) {
        return reply.code(401).send({
          code: "invalid_beamer_token",
          message: "Invalid or expired beamer token",
        });
      }

      const principal = request.authContext!.principal;
      if (
        !canManageCourse(
          dbManager,
          principal,
          beamerCtx.courseId,
          beamerCtx.schoolId,
        )
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to stage workspaces for this beamer session",
        });
      }

      const wsId = parsePositiveIntId(body.workspaceId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const ws = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT id, course_id, assignment_id, showcase_opt_out FROM workspaces w WHERE id = ? AND ${NOT_EXAM_WORK}`,
          )
          .get(wsId) as
          | {
              id: number;
              course_id: number | null;
              assignment_id: number | null;
              showcase_opt_out: number;
            }
          | undefined;
      });

      if (
        ws === undefined ||
        ws.course_id !== beamerCtx.courseId ||
        (beamerCtx.assignmentId !== null &&
          ws.assignment_id !== beamerCtx.assignmentId)
      ) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found in beamer session scope",
        });
      }

      if (ws.showcase_opt_out === 1) {
        return reply.code(403).send({
          code: "opt_out_enforced",
          message:
            "Workspace has showcase opt-out enabled and cannot be staged to /beamer",
        });
      }

      let secondarySlotId: string | undefined;
      let secondaryAnonymousLabel: string | undefined;
      if (body.secondaryWorkspaceId !== undefined) {
        const secondaryWsId = parsePositiveIntId(body.secondaryWorkspaceId);
        if (secondaryWsId === null) {
          return reply.code(400).send({
            code: "invalid_secondary_workspace_id",
            message: "Invalid secondaryWorkspaceId",
          });
        }
        const secondaryWs = dbManager.read((db) => {
          return db
            .prepare(
              `SELECT id, course_id, assignment_id, showcase_opt_out FROM workspaces w WHERE id = ? AND ${NOT_EXAM_WORK}`,
            )
            .get(secondaryWsId) as
            | {
                id: number;
                course_id: number | null;
                assignment_id: number | null;
                showcase_opt_out: number;
              }
            | undefined;
        });
        if (
          secondaryWs === undefined ||
          secondaryWs.course_id !== beamerCtx.courseId ||
          (beamerCtx.assignmentId !== null &&
            secondaryWs.assignment_id !== beamerCtx.assignmentId)
        ) {
          return reply.code(404).send({
            code: "workspace_not_found",
            message: "Secondary workspace not found in beamer session scope",
          });
        }
        if (secondaryWs.showcase_opt_out === 1) {
          return reply.code(403).send({
            code: "opt_out_enforced",
            message:
              "Secondary workspace has showcase opt-out enabled and cannot be staged to /beamer",
          });
        }
        secondarySlotId = `slot-${secondaryWs.id}`;
        secondaryAnonymousLabel = body.secondaryAnonymousLabel ?? "Lösung B";
      }

      const topic = `beamer:${beamerCtx.beamerSessionId}`;
      const updatedAt = new Date().toISOString();
      const slotId = `slot-${ws.id}`;
      const anonymousLabel = body.anonymousLabel ?? "Lösung A";
      const compareMode =
        secondarySlotId !== undefined
          ? (body.compareMode === "single" ? "split" : (body.compareMode ?? "split"))
          : "single";

      broker.publish(topic, {
        type: "beamer.snapshot",
        courseId: String(beamerCtx.courseId),
        slotId,
        anonymousLabel,
        ...(secondarySlotId !== undefined ? { secondarySlotId } : {}),
        ...(secondaryAnonymousLabel !== undefined
          ? { secondaryAnonymousLabel }
          : {}),
        compareMode,
        ...(body.activePane !== undefined ? { activePane: body.activePane } : {}),
        ...(body.fontScale !== undefined ? { fontScale: body.fontScale } : {}),
        ...(body.lineWrap !== undefined ? { lineWrap: body.lineWrap } : {}),
        ...(body.paused !== undefined ? { paused: body.paused } : {}),
        ...(body.excerptStartLine !== undefined
          ? { excerptStartLine: body.excerptStartLine }
          : {}),
        ...(body.excerptEndLine !== undefined
          ? { excerptEndLine: body.excerptEndLine }
          : {}),
        ...(body.highlightLines !== undefined
          ? { highlightLines: body.highlightLines }
          : {}),
        ...(body.secondaryExcerptStartLine !== undefined
          ? { secondaryExcerptStartLine: body.secondaryExcerptStartLine }
          : {}),
        ...(body.secondaryExcerptEndLine !== undefined
          ? { secondaryExcerptEndLine: body.secondaryExcerptEndLine }
          : {}),
        ...(body.secondaryHighlightLines !== undefined
          ? { secondaryHighlightLines: body.secondaryHighlightLines }
          : {}),
        updatedAt,
      });

      return reply.code(200).send({
        staged: true,
        topic,
        slotId,
        anonymousLabel,
        ...(secondarySlotId !== undefined ? { secondarySlotId } : {}),
        ...(secondaryAnonymousLabel !== undefined
          ? { secondaryAnonymousLabel }
          : {}),
        compareMode,
        updatedAt,
      });
    },
  );
}
