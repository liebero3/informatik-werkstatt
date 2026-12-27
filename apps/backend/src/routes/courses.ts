import { Type, type Static } from "typebox";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  ApiErrorSchema,
  AssignmentDetailSchema,
  AssignmentStarterFilesSchema,
  AssignmentSummarySchema,
  CanonicalSlugSchema,
  CourseSummarySchema,
  CreateCourseRequestSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  PedagogicalPresetSchema,
  UpdateAssignmentRequestSchema,
  WorkspaceDetailSchema,
  type AssignmentDetail,
  type AssignmentSummary,
  type CourseRole,
  type CourseSummary,
  type CreateCourseRequest,
  type ModuleKind,
  type Principal,
  type UpdateAssignmentRequest,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { GitObjectStore } from "../storage/git-object-store.js";
import { sha256Hex } from "../auth/session-service.js";
import {
  assignmentNotAvailableError,
  isLearnerInCourse,
  readCourseRole,
} from "../courses/assignment-access.js";
import {
  ASSIGNMENT_COLUMNS,
  AssignmentWriteError,
  countAssignmentBriefings,
  countAssignmentWorkspaces,
  createAssignment,
  deleteAssignment,
  getAssignment,
  isExamLocked,
  readStarterFiles,
  updateAssignment,
  type AssignmentRow,
} from "../courses/assignment-store.js";
import { loadWorkspaceDetail } from "./workspaces.js";

const CreateCourseAssignmentBodySchema = Type.Object(
  {
    courseId: Type.Optional(Type.String({ minLength: 1 })),
    blockId: Type.Optional(Type.String({ minLength: 1 })),
    slug: CanonicalSlugSchema,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    moduleKind: ModuleKindSchema,
    preset: Type.Optional(PedagogicalPresetSchema),
    templateSlug: Type.Optional(CanonicalSlugSchema),
    continueFromSlug: Type.Optional(CanonicalSlugSchema),
    dueAt: Type.Optional(IsoUtcTimestampSchema),
    instructionsMarkdown: Type.Optional(Type.String({ maxLength: 100_000 })),
    starterFiles: Type.Optional(AssignmentStarterFilesSchema),
  },
  { additionalProperties: false },
);
type CreateCourseAssignmentBody = Static<
  typeof CreateCourseAssignmentBodySchema
>;

const DeleteAssignmentQuerySchema = Type.Object({
  expectedUpdatedAt: Type.String({ minLength: 1, maxLength: 64 }),
});
type DeleteAssignmentQuery = Static<typeof DeleteAssignmentQuerySchema>;

const SubmissionFeedbackBodySchema = Type.Object(
  {
    comment: Type.String({ minLength: 1, maxLength: 4000 }),
    targetRef: Type.Optional(
      Type.Object(
        {
          v: Type.Literal(1),
          kind: Type.Union([
            Type.Literal("workspace"),
            Type.Literal("text_range"),
            Type.Literal("struktogramm_node"),
            Type.Literal("automaton_element"),
            Type.Literal("blockly_block"),
          ]),
          path: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
          start_line: Type.Optional(Type.Integer({ minimum: 1 })),
          end_line: Type.Optional(Type.Integer({ minimum: 1 })),
          excerpt: Type.Optional(Type.String({ maxLength: 500 })),
        },
        { additionalProperties: true },
      ),
    ),
    score: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
    scoreMax: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
    status: Type.Optional(
      Type.Union([Type.Literal("reviewed"), Type.Literal("needs_revision")]),
    ),
  },
  { additionalProperties: false },
);
type SubmissionFeedbackBody = Static<typeof SubmissionFeedbackBodySchema>;

interface CourseJoinRow {
  id: number;
  slug: string;
  title: string;
  school_year: string;
  archived_at: string | null;
  updated_at: string;
  role: CourseRole;
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The part of a principal that decides what someone may do in a course. */
export type CourseActor = Pick<Principal, "userId" | "schoolId" | "schoolRole">;

function isSystemAdmin(principal: CourseActor): boolean {
  return principal.schoolRole === "system_admin";
}

function isSchoolAdminInSchool(principal: CourseActor, schoolId: number): boolean {
  return (
    principal.schoolRole === "school_admin" &&
    Number.parseInt(principal.schoolId, 10) === schoolId
  );
}

export function canManageCourse(
  dbManager: DatabaseManager,
  principal: CourseActor,
  courseId: number,
  courseSchoolId: number,
): boolean {
  if (isSystemAdmin(principal)) {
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

function mapCourseSummary(row: CourseJoinRow): CourseSummary {
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    schoolYear: row.school_year,
    role: row.role,
    archived: row.archived_at !== null,
    updatedAt: row.updated_at,
  };
}

function mapAssignmentSummary(row: AssignmentRow): AssignmentSummary {
  return {
    id: String(row.id),
    courseId: String(row.course_id),
    ...(row.block_slug.length > 0 ? { blockId: row.block_slug } : {}),
    slug: row.slug,
    title: row.title,
    moduleKind: row.kind,
    preset: row.preset,
    ...(row.template_slug_ref !== null
      ? { templateSlug: row.template_slug_ref }
      : {}),
    ...(row.continue_from_slug !== null
      ? { continueFromSlug: row.continue_from_slug }
      : {}),
    ...(row.due_at !== null ? { dueAt: row.due_at } : {}),
    ...(row.instructions_md.trim().length > 0
      ? { instructionsMarkdown: row.instructions_md }
      : {}),
    visibility: row.visibility,
  };
}

function readAssignmentDetail(db: DatabaseSync, row: AssignmentRow): AssignmentDetail {
  return {
    ...mapAssignmentSummary(row),
    visibility: row.visibility,
    starterFiles: [...readStarterFiles(row)],
    workspaceCount: countAssignmentWorkspaces(db, row.id),
    briefingCount: countAssignmentBriefings(db, row.id),
    examLocked: isExamLocked(db, row),
    updatedAt: row.updated_at,
  };
}

/** Answers a rejected assignment change; anything unexpected is rethrown. */
function sendAssignmentWriteError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AssignmentWriteError) {
    return reply.code(err.statusCode).send({ code: err.code, message: err.message });
  }
  throw err;
}

const NOT_ALLOWED_TO_EDIT_DE =
  "Du darfst die Aufgaben dieses Kurses nicht bearbeiten.";

function defaultStarterFiles(
  kind: ModuleKind,
): Array<{ readonly path: string; readonly content: string }> {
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

export interface RegisterCourseRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly gitStore: GitObjectStore;
}

export function registerCourseRoutes(
  app: FastifyInstance,
  options: RegisterCourseRoutesOptions,
): void {
  const { dbManager, gitStore } = options;

  // GET /api/v2/courses
  app.get(
    `${OIDE_API_PREFIX}/courses`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: Type.Array(CourseSummarySchema),
        },
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const schoolId = Number.parseInt(principal.schoolId, 10);

      const rows = dbManager.read((db) => {
        if (isSystemAdmin(principal)) {
          return db
            .prepare(
              `SELECT c.id, c.slug, c.title, c.school_year, c.archived_at, c.updated_at,
                      COALESCE(cm.role, 'teacher') AS role
                 FROM courses c
                 LEFT JOIN course_memberships cm ON cm.course_id = c.id AND cm.user_id = ?
                ORDER BY c.updated_at DESC, c.id DESC`,
            )
            .all(userId) as unknown as CourseJoinRow[];
        }
        if (principal.schoolRole === "school_admin") {
          return db
            .prepare(
              `SELECT c.id, c.slug, c.title, c.school_year, c.archived_at, c.updated_at,
                      COALESCE(cm.role, 'teacher') AS role
                 FROM courses c
                 LEFT JOIN course_memberships cm ON cm.course_id = c.id AND cm.user_id = ?
                WHERE c.school_id = ?
                ORDER BY c.updated_at DESC, c.id DESC`,
            )
            .all(userId, schoolId) as unknown as CourseJoinRow[];
        }
        return db
          .prepare(
            `SELECT c.id, c.slug, c.title, c.school_year, c.archived_at, c.updated_at,
                    cm.role
               FROM courses c
               JOIN course_memberships cm ON cm.course_id = c.id
              WHERE cm.user_id = ? AND c.school_id = ?
              ORDER BY c.updated_at DESC, c.id DESC`,
          )
          .all(userId, schoolId) as unknown as CourseJoinRow[];
      });

      return reply.code(200).send(rows.map(mapCourseSummary));
    },
  );

  // GET /api/v2/courses/home-summary — Authorized continue-work & due-task overview for the signed-in user (#118)
  app.get(
    `${OIDE_API_PREFIX}/courses/home-summary`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const schoolId = Number.parseInt(principal.schoolId, 10);

      type ConfirmedWorkStatus =
        | "open"
        | "in_progress"
        | "submitted"
        | "reviewed"
        | "needs_revision";

      interface UserWorkspaceRow {
        workspace_id: number;
        assignment_id: number;
        assignment_slug: string;
        assignment_title: string;
        assignment_due_at: string | null;
        course_id: number;
        course_slug: string;
        course_title: string;
        kind: ModuleKind;
        is_readonly: number;
        updated_at: string;
        exam_attempt_state: string | null;
      }

      interface DueAssignmentRow {
        assignment_id: number;
        assignment_slug: string;
        assignment_title: string;
        due_at: string;
        kind: ModuleKind;
        course_id: number;
        course_slug: string;
        course_title: string;
      }

      const summary = dbManager.read((db) => {
        const isAdmin =
          isSystemAdmin(principal) || principal.schoolRole === "school_admin";

        const authorizedCourses = (
          isSystemAdmin(principal)
            ? db
                .prepare("SELECT id, 'teacher' AS role FROM courses WHERE archived_at IS NULL")
                .all()
            : principal.schoolRole === "school_admin"
              ? db
                  .prepare(
                    "SELECT id, 'teacher' AS role FROM courses WHERE school_id = ? AND archived_at IS NULL",
                  )
                  .all(schoolId)
              : db
                  .prepare(
                    `SELECT c.id, cm.role
                       FROM courses c
                       JOIN course_memberships cm ON cm.course_id = c.id
                      WHERE cm.user_id = ? AND c.school_id = ? AND c.archived_at IS NULL`,
                  )
                  .all(userId, schoolId)
        ) as Array<{ id: number; role: CourseRole }>;

        if (authorizedCourses.length === 0) {
          return {
            latestItem: null,
            upcomingDue: [],
            assignmentStatuses: [],
          };
        }

        const placeholders = authorizedCourses.map(() => "?").join(", ");
        const courseIdParams = authorizedCourses.map((c) => c.id);

        const visibilityJoin = isAdmin
          ? ""
          : "JOIN course_memberships cm ON cm.course_id = c.id AND cm.user_id = ?";
        const visibilityFilter = isAdmin
          ? ""
          : "AND (cm.role != 'student' OR a.visibility = 'visible')";

        const wsRows = db
          .prepare(
            `SELECT w.id AS workspace_id,
                    w.assignment_id,
                    a.slug AS assignment_slug,
                    a.title AS assignment_title,
                    a.due_at AS assignment_due_at,
                    c.id AS course_id,
                    c.slug AS course_slug,
                    c.title AS course_title,
                    w.kind,
                    w.is_readonly,
                    w.updated_at,
                    ea.state AS exam_attempt_state
               FROM workspaces w
               JOIN assignments a ON a.id = w.assignment_id
               JOIN courses c ON c.id = a.course_id
               ${visibilityJoin}
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
              WHERE w.owner_id = ?
                AND w.is_folder = 0
                AND w.assignment_id IS NOT NULL
                AND c.id IN (${placeholders})
                ${visibilityFilter}
              ORDER BY w.updated_at DESC, w.id DESC`,
          )
          .all(
            ...(isAdmin ? [userId, ...courseIdParams] : [userId, userId, ...courseIdParams]),
          ) as unknown as UserWorkspaceRow[];

        // Keep only the most recent workspace per assignment before batch-loading status metadata.
        const dedupedWsRows: UserWorkspaceRow[] = [];
        const seenAssignmentIds = new Set<number>();
        for (const row of wsRows) {
          if (seenAssignmentIds.has(row.assignment_id)) {
            continue;
          }
          seenAssignmentIds.add(row.assignment_id);
          dedupedWsRows.push(row);
        }

        const assessmentByWsId = new Map<
          number,
          { readonly status: string; readonly rubric_json: string }
        >();
        const frozenWsIds = new Set<number>();

        if (dedupedWsRows.length > 0) {
          const wsIds = dedupedWsRows.map((r) => r.workspace_id);
          const wsPlaceholders = wsIds.map(() => "?").join(", ");

          const assessmentRows = db
            .prepare(
              `SELECT wa.workspace_id, wa.status, wa.rubric_json
                 FROM workspace_assessments wa
                 JOIN (
                   SELECT workspace_id, MAX(id) AS max_id
                     FROM workspace_assessments
                    WHERE workspace_id IN (${wsPlaceholders})
                    GROUP BY workspace_id
                 ) latest ON latest.max_id = wa.id`,
            )
            .all(...wsIds) as Array<{
            workspace_id: number;
            status: string;
            rubric_json: string;
          }>;
          for (const aRow of assessmentRows) {
            assessmentByWsId.set(aRow.workspace_id, {
              status: aRow.status,
              rubric_json: aRow.rubric_json,
            });
          }

          const frozenRows = db
            .prepare(
              `SELECT DISTINCT workspace_id
                 FROM snapshots
                WHERE workspace_id IN (${wsPlaceholders})
                  AND ref = 'refs/oide/exam-frozen'`,
            )
            .all(...wsIds) as Array<{ workspace_id: number }>;
          for (const fRow of frozenRows) {
            frozenWsIds.add(fRow.workspace_id);
          }
        }

        const statusByAssignmentId = new Map<
          number,
          {
            readonly workspaceId: string;
            readonly updatedAt: string;
            readonly status: Exclude<ConfirmedWorkStatus, "open">;
          }
        >();

        let latestItem: {
          readonly workspaceId: string;
          readonly assignmentId: string;
          readonly assignmentSlug: string;
          readonly assignmentTitle: string;
          readonly courseId: string;
          readonly courseSlug: string;
          readonly courseTitle: string;
          readonly moduleKind: ModuleKind;
          readonly dueAt?: string;
          readonly updatedAt: string;
          readonly status: Exclude<ConfirmedWorkStatus, "open">;
        } | null = null;

        for (const row of dedupedWsRows) {
          const latestAssessment = assessmentByWsId.get(row.workspace_id);

          let confirmedStatus: Exclude<ConfirmedWorkStatus, "open"> = "in_progress";
          if (latestAssessment !== undefined) {
            let reviewStatus: string | undefined;
            try {
              const parsed = JSON.parse(latestAssessment.rubric_json) as {
                reviewStatus?: string;
              };
              reviewStatus = parsed.reviewStatus;
            } catch {
              reviewStatus = undefined;
            }
            if (reviewStatus === "needs_revision") {
              confirmedStatus = "needs_revision";
            } else if (
              reviewStatus === "reviewed" ||
              latestAssessment.status === "final" ||
              latestAssessment.status === "released"
            ) {
              confirmedStatus = "reviewed";
            }
          }

          if (confirmedStatus === "in_progress") {
            const isSubmitted =
              row.is_readonly === 1 ||
              row.exam_attempt_state === "submitted" ||
              row.exam_attempt_state === "frozen" ||
              row.exam_attempt_state === "archived" ||
              frozenWsIds.has(row.workspace_id);
            if (isSubmitted) {
              confirmedStatus = "submitted";
            }
          }

          statusByAssignmentId.set(row.assignment_id, {
            workspaceId: String(row.workspace_id),
            updatedAt: row.updated_at,
            status: confirmedStatus,
          });

          if (latestItem === null) {
            latestItem = {
              workspaceId: String(row.workspace_id),
              assignmentId: String(row.assignment_id),
              assignmentSlug: row.assignment_slug,
              assignmentTitle: row.assignment_title,
              courseId: String(row.course_id),
              courseSlug: row.course_slug,
              courseTitle: row.course_title,
              moduleKind: row.kind,
              ...(row.assignment_due_at !== null
                ? { dueAt: row.assignment_due_at }
                : {}),
              updatedAt: row.updated_at,
              status: confirmedStatus,
            };
          }
        }

        const dueRows = db
          .prepare(
            `SELECT a.id AS assignment_id,
                    a.slug AS assignment_slug,
                    a.title AS assignment_title,
                    a.due_at,
                    a.kind,
                    c.id AS course_id,
                    c.slug AS course_slug,
                    c.title AS course_title
               FROM assignments a
               JOIN courses c ON c.id = a.course_id
               ${visibilityJoin}
              WHERE c.id IN (${placeholders})
                AND a.due_at IS NOT NULL
                AND a.visibility != 'archived'
                ${visibilityFilter}
              ORDER BY a.due_at ASC, a.id ASC
              LIMIT 8`,
          )
          .all(
            ...(isAdmin ? courseIdParams : [userId, ...courseIdParams]),
          ) as unknown as DueAssignmentRow[];

        const upcomingDue = dueRows.map((row) => {
          const existing = statusByAssignmentId.get(row.assignment_id);
          return {
            assignmentId: String(row.assignment_id),
            assignmentSlug: row.assignment_slug,
            assignmentTitle: row.assignment_title,
            courseId: String(row.course_id),
            courseSlug: row.course_slug,
            courseTitle: row.course_title,
            moduleKind: row.kind,
            dueAt: row.due_at,
            status: (existing?.status ?? "open") as ConfirmedWorkStatus,
            ...(existing !== undefined ? { workspaceId: existing.workspaceId } : {}),
          };
        });

        const assignmentStatuses = [...statusByAssignmentId.entries()].map(
          ([assignmentId, info]) => ({
            assignmentId: String(assignmentId),
            workspaceId: info.workspaceId,
            updatedAt: info.updatedAt,
            status: info.status,
          }),
        );

        return {
          latestItem,
          upcomingDue,
          assignmentStatuses,
        };
      });

      return reply.code(200).send(summary);
    },
  );

  // POST /api/v2/courses (teacher / admin)
  app.post(
    `${OIDE_API_PREFIX}/courses`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        body: CreateCourseRequestSchema,
        response: {
          201: CourseSummarySchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const schoolId = Number.parseInt(principal.schoolId, 10);
      const body = request.body as CreateCourseRequest;

      try {
        const created = dbManager.writeTx((db) => {
          const res = db
            .prepare(
              `INSERT INTO courses (school_id, slug, title, school_year)
               VALUES (?, ?, ?, ?)`,
            )
            .run(schoolId, body.slug, body.title, body.schoolYear);
          const courseId = Number(res.lastInsertRowid);

          db.prepare(
            `INSERT INTO course_memberships (course_id, user_id, role, source)
             VALUES (?, ?, 'teacher', 'manual')`,
          ).run(courseId, userId);

          return db
            .prepare(
              `SELECT id, slug, title, school_year, archived_at, updated_at, 'teacher' AS role
                 FROM courses WHERE id = ?`,
            )
            .get(courseId) as unknown as CourseJoinRow;
        }, "courses:create");

        return reply.code(201).send(mapCourseSummary(created));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE constraint failed")) {
          return reply.code(409).send({
            code: "course_slug_exists",
            message: `Course with slug '${body.slug}' already exists`,
          });
        }
        throw err;
      }
    },
  );

  // GET /api/v2/courses/:courseId/assignments
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/assignments`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: Type.Array(AssignmentSummarySchema),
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
      const userId = Number.parseInt(principal.userId, 10);
      const principalSchoolId = Number.parseInt(principal.schoolId, 10);

      const courseRole = readCourseRole(dbManager, courseId, userId);
      const allowed =
        isSystemAdmin(principal) ||
        isSchoolAdminInSchool(principal, course.school_id) ||
        (course.school_id === principalSchoolId && courseRole !== undefined);

      if (!allowed) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      const learner = isLearnerInCourse(principal, courseRole);
      const rows = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT ${ASSIGNMENT_COLUMNS},
                    EXISTS (SELECT 1 FROM workspaces w
                             WHERE w.assignment_id = a.id AND w.owner_id = ?) AS has_own_work
               FROM assignments a
              WHERE a.course_id = ?
              ORDER BY a.position ASC, a.id ASC`,
          )
          .all(userId, courseId) as unknown as Array<
          AssignmentRow & { has_own_work: number }
        >;
      });

      const visible = rows.flatMap((row): AssignmentSummary[] => {
        if (!learner || row.visibility === "visible" || row.has_own_work === 1) {
          return [mapAssignmentSummary(row)];
        }
        if (row.visibility !== "archived") {
          return [];
        }
        // Without its content, so that an old link can say "archived" instead of "missing".
        return [
          {
            ...mapAssignmentSummary({ ...row, instructions_md: "", due_at: null }),
            startable: false,
          },
        ];
      });
      return reply.code(200).send(visible);
    },
  );

  // POST /api/v2/courses/:courseId/assignments (course teacher / admin)
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/assignments`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          // No school role required: teachers from an LTI launch only hold the course role, which
          // `canManageCourse` checks below.
        },
      },
      schema: {
        body: CreateCourseAssignmentBodySchema,
        response: {
          201: AssignmentSummarySchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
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

      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);
      const body = request.body as CreateCourseAssignmentBody;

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

      if (!canManageCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: NOT_ALLOWED_TO_EDIT_DE,
        });
      }

      try {
        const created = dbManager.writeTx(
          (db) =>
            createAssignment(
              db,
              { courseId, schoolId: course.school_id, actorUserId: userId },
              body,
            ),
          "assignments:create",
        );
        return reply.code(201).send(mapAssignmentSummary(created));
      } catch (err: unknown) {
        return sendAssignmentWriteError(reply, err);
      }
    },
  );

  type ManagedAssignment =
    | { readonly ok: true; readonly assignment: AssignmentRow }
    | {
        readonly ok: false;
        readonly status: 400 | 403 | 404;
        readonly code: string;
        readonly message: string;
      };

  /** Loads an assignment for someone who may edit it (school role or course role, e.g. from LTI). */
  const loadManagedAssignment = (
    principal: Principal,
    rawAssignmentId: string,
  ): ManagedAssignment => {
    const assignmentId = parsePositiveIntId(rawAssignmentId);
    if (assignmentId === null) {
      return {
        ok: false,
        status: 400,
        code: "invalid_assignment_id",
        message: "Invalid assignmentId",
      };
    }
    const assignment = dbManager.read((db) => getAssignment(db, assignmentId));
    if (assignment === undefined) {
      return {
        ok: false,
        status: 404,
        code: "assignment_not_found",
        message: "Diese Aufgabe gibt es nicht mehr.",
      };
    }
    if (
      !canManageCourse(
        dbManager,
        principal,
        assignment.course_id,
        assignment.school_id,
      )
    ) {
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: NOT_ALLOWED_TO_EDIT_DE,
      };
    }
    return { ok: true, assignment };
  };

  // GET /api/v2/assignments/:assignmentId — Editable view including starter files (course staff)
  app.get(
    `${OIDE_API_PREFIX}/assignments/:assignmentId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: AssignmentDetailSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const managed = loadManagedAssignment(
        request.authContext!.principal,
        (request.params as { assignmentId: string }).assignmentId,
      );
      if (!managed.ok) {
        return reply
          .code(managed.status)
          .send({ code: managed.code, message: managed.message });
      }
      const { assignment } = managed;
      const detail = dbManager.read((db) => readAssignmentDetail(db, assignment));
      return reply.code(200).send(detail);
    },
  );

  // PATCH /api/v2/assignments/:assignmentId — Change, archive or restore (course staff)
  app.patch(
    `${OIDE_API_PREFIX}/assignments/:assignmentId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: UpdateAssignmentRequestSchema,
        response: {
          200: AssignmentDetailSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const managed = loadManagedAssignment(
        request.authContext!.principal,
        (request.params as { assignmentId: string }).assignmentId,
      );
      if (!managed.ok) {
        return reply
          .code(managed.status)
          .send({ code: managed.code, message: managed.message });
      }
      const { expectedUpdatedAt, slug, ...patch } =
        request.body as UpdateAssignmentRequest;
      try {
        const detail = dbManager.writeTx((db) => {
          const { assignment } = managed;
          if (slug !== undefined && slug !== assignment.slug) {
            throw new AssignmentWriteError(
              "assignment_slug_immutable",
              "Die Kennung einer Aufgabe lässt sich nicht ändern, weil Links aus dem Lernsystem darüber laufen.",
            );
          }
          const updated = updateAssignment(db, assignment, patch, {
            expectedUpdatedAt,
          });
          return readAssignmentDetail(db, updated.assignment);
        }, "assignments:update");
        return reply.code(200).send(detail);
      } catch (err: unknown) {
        return sendAssignmentWriteError(reply, err);
      }
    },
  );

  // DELETE /api/v2/assignments/:assignmentId?expectedUpdatedAt=... — Only without any work (course staff)
  app.delete(
    `${OIDE_API_PREFIX}/assignments/:assignmentId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        querystring: DeleteAssignmentQuerySchema,
        response: {
          204: Type.Null(),
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const managed = loadManagedAssignment(
        request.authContext!.principal,
        (request.params as { assignmentId: string }).assignmentId,
      );
      if (!managed.ok) {
        return reply
          .code(managed.status)
          .send({ code: managed.code, message: managed.message });
      }
      const { expectedUpdatedAt } = request.query as DeleteAssignmentQuery;
      try {
        dbManager.writeTx(
          (db) =>
            deleteAssignment(db, managed.assignment, { expectedUpdatedAt }),
          "assignments:delete",
        );
        return reply.code(204).send(null);
      } catch (err: unknown) {
        return sendAssignmentWriteError(reply, err);
      }
    },
  );

  // POST /api/v2/assignments/:assignmentId/open — Open or create student workspace + refs/oide/baseline
  app.post(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/open`,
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
          201: WorkspaceDetailSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { assignmentId: string };
      const assignmentId = parsePositiveIntId(params.assignmentId);
      if (assignmentId === null) {
        return reply.code(400).send({
          code: "invalid_assignment_id",
          message: "Invalid assignmentId",
        });
      }

      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);

      const assignment = dbManager.read((db) => getAssignment(db, assignmentId));

      if (assignment === undefined) {
        return reply.code(404).send({
          code: "assignment_not_found",
          message: "Assignment not found",
        });
      }

      const principalSchoolId = Number.parseInt(principal.schoolId, 10);
      const courseRole = readCourseRole(dbManager, assignment.course_id, userId);
      const isEnrolled =
        isSystemAdmin(principal) ||
        isSchoolAdminInSchool(principal, assignment.school_id) ||
        (assignment.school_id === principalSchoolId && courseRole !== undefined);

      if (!isEnrolled) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in the assignment's course",
        });
      }

      // Return existing workspace if already opened by this user.
      const existingWs = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT id FROM workspaces
              WHERE owner_id = ? AND assignment_id = ?
              ORDER BY id ASC LIMIT 1`,
          )
          .get(userId, assignmentId) as { id: number } | undefined;
      });

      if (existingWs !== undefined) {
        const detail = loadWorkspaceDetail(
          dbManager,
          existingWs.id,
          principal.schoolRole !== "student",
        )!;
        return reply.code(200).send(detail);
      }

      if (
        assignment.visibility !== "visible" &&
        isLearnerInCourse(principal, courseRole)
      ) {
        return reply.code(403).send(assignmentNotAvailableError(assignment.visibility));
      }

      // Extract starter files from assignment config_json or fallback defaults.
      const ownStarterFiles = readStarterFiles(assignment);
      const starterFiles =
        ownStarterFiles.length > 0
          ? ownStarterFiles
          : defaultStarterFiles(assignment.kind);

      const preparedFiles = starterFiles.map((f) => ({
        path: f.path,
        name: f.path.split("/").pop() || f.path,
        content: f.content,
        sha256: sha256Hex(f.content),
        sizeBytes: Buffer.byteLength(f.content, "utf8"),
      }));

      const newWsId = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT INTO workspaces (
               owner_id, course_id, assignment_id, kind, name, origin_source
             ) VALUES (?, ?, ?, ?, ?, 'template')`,
          )
          .run(
            userId,
            assignment.course_id,
            assignmentId,
            assignment.kind,
            assignment.title,
          );
        const wsId = Number(res.lastInsertRowid);

        const insertFile = db.prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, content_text, content_sha256, size_bytes
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        let order = 0;
        for (const f of preparedFiles) {
          insertFile.run(
            wsId,
            f.path,
            f.name,
            order++,
            f.content,
            f.sha256,
            f.sizeBytes,
          );
        }

        return wsId;
      }, "assignments:open-workspace");

      // Initialize immutable refs/oide/baseline in bare Git store OUTSIDE writeTx!
      const fileMap = new Map<string, string>();
      for (const f of preparedFiles) {
        fileMap.set(f.path, f.content);
      }
      const baselineCommit = await gitStore.commitSnapshot({
        workspaceId: newWsId,
        ref: "refs/oide/baseline",
        files: fileMap,
        message: `Baseline for assignment ${assignment.slug}`,
        author: { kind: "system" },
      });

      const nowIso = new Date().toISOString();
      dbManager.writeTx((db) => {
        db.prepare(
          `INSERT OR IGNORE INTO snapshots (
             workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
             changed_files, created_at
           ) VALUES (?, 'refs/oide/baseline', ?, NULL, ?, 'baseline', ?, ?, ?)`,
        ).run(
          newWsId,
          baselineCommit.oid,
          baselineCommit.treeOid,
          `Baseline for assignment ${assignment.slug}`,
          preparedFiles.length,
          nowIso,
        );
      }, "assignments:record-baseline");

      const detail = loadWorkspaceDetail(
        dbManager,
        newWsId,
        principal.schoolRole !== "student",
      )!;
      return reply.code(201).send(detail);
    },
  );

  // GET /api/v2/courses/:courseId/submissions?assignmentId=...&blind=0|1 (SpeedGrader 2.0, staff only)
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/submissions`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { courseId: string };
      const query = request.query as {
        assignmentId?: string;
        blind?: string;
      };
      const courseId = parsePositiveIntId(params.courseId);
      if (courseId === null) {
        return reply.code(400).send({
          code: "invalid_course_id",
          message: "Invalid courseId",
        });
      }

      const assignmentId =
        query.assignmentId !== undefined && query.assignmentId.length > 0
          ? parsePositiveIntId(query.assignmentId)
          : null;
      if (
        query.assignmentId !== undefined &&
        query.assignmentId.length > 0 &&
        assignmentId === null
      ) {
        return reply.code(400).send({
          code: "invalid_assignment_id",
          message: "Invalid assignmentId",
        });
      }

      const blind = query.blind === "1" || query.blind === "true";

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
          message: "Not authorized to grade submissions in this course",
        });
      }

      interface SubmissionRow {
        workspace_id: number;
        assignment_id: number | null;
        assignment_title: string | null;
        workspace_name: string;
        kind: ModuleKind;
        updated_at: string;
        showcase_opt_out: number;
        owner_id: number;
        username: string;
        display_name: string;
        email: string | null;
      }

      const rows = dbManager.read((db) => {
        const sql =
          assignmentId !== null
            ? `SELECT w.id AS workspace_id, w.assignment_id, a.title AS assignment_title,
                      w.name AS workspace_name, w.kind, w.updated_at, w.showcase_opt_out,
                      u.id AS owner_id, u.username, u.display_name, u.email
                 FROM workspaces w
                 JOIN users u ON u.id = w.owner_id
                 LEFT JOIN assignments a ON a.id = w.assignment_id
                WHERE w.course_id = ? AND w.assignment_id = ? AND w.is_folder = 0
                ORDER BY w.id ASC`
            : `SELECT w.id AS workspace_id, w.assignment_id, a.title AS assignment_title,
                      w.name AS workspace_name, w.kind, w.updated_at, w.showcase_opt_out,
                      u.id AS owner_id, u.username, u.display_name, u.email
                 FROM workspaces w
                 JOIN users u ON u.id = w.owner_id
                 LEFT JOIN assignments a ON a.id = w.assignment_id
                WHERE w.course_id = ? AND w.is_folder = 0
                ORDER BY w.id ASC`;
        const wsRows = (
          assignmentId !== null
            ? db.prepare(sql).all(courseId, assignmentId)
            : db.prepare(sql).all(courseId)
        ) as unknown as SubmissionRow[];

        // In blind mode, deterministically shuffle by SHA-256(courseId:workspaceId) so ordering never leaks student names.
        const orderedRows = blind
          ? [...wsRows].sort((a, b) =>
              sha256Hex(`${courseId}:${a.workspace_id}`).localeCompare(
                sha256Hex(`${courseId}:${b.workspace_id}`),
              ),
            )
          : wsRows;

        return orderedRows.map((row, index) => {
          const files = db
            .prepare(
              `SELECT id, path, name, content_text, size_bytes
                 FROM workspace_files
                WHERE workspace_id = ? AND is_folder = 0 AND is_hidden_test = 0
                ORDER BY sorting_order ASC, id ASC`,
            )
            .all(row.workspace_id) as Array<{
            id: number;
            path: string;
            name: string;
            content_text: string;
            size_bytes: number;
          }>;

          const issues = db
            .prepare(
              `SELECT id, number, body, target_ref_json, status, author_name, created_at
                 FROM workspace_issues
                WHERE workspace_id = ? AND author_kind = 'teacher'
                ORDER BY id DESC`,
            )
            .all(row.workspace_id) as Array<{
            id: number;
            number: number;
            body: string;
            target_ref_json: string;
            status: string;
            author_name: string;
            created_at: string;
          }>;

          const latestAssessment = db
            .prepare(
              `SELECT status, score_points, score_max, summary_comment, rubric_json, updated_at
                 FROM workspace_assessments
                WHERE workspace_id = ?
                ORDER BY id DESC
                LIMIT 1`,
            )
            .get(row.workspace_id) as
            | {
                status: string;
                score_points: number | null;
                score_max: number | null;
                summary_comment: string;
                rubric_json: string;
                updated_at: string;
              }
            | undefined;

          let submissionStatus: "pending" | "reviewed" | "needs_revision" =
            "pending";
          if (latestAssessment !== undefined) {
            try {
              const parsedRubric = JSON.parse(latestAssessment.rubric_json) as {
                reviewStatus?: string;
              };
              if (parsedRubric.reviewStatus === "needs_revision") {
                submissionStatus = "needs_revision";
              } else if (
                parsedRubric.reviewStatus === "reviewed" ||
                latestAssessment.status === "final" ||
                latestAssessment.status === "released"
              ) {
                submissionStatus = "reviewed";
              }
            } catch {
              if (
                latestAssessment.status === "final" ||
                latestAssessment.status === "released"
              ) {
                submissionStatus = "reviewed";
              }
            }
          }

          const blindLabel = `Abgabe #${index + 1}`;
          const normalLabel =
            row.display_name.length > 0 ? row.display_name : row.username;

          return {
            workspaceId: String(row.workspace_id),
            ...(row.assignment_id !== null
              ? { assignmentId: String(row.assignment_id) }
              : {}),
            assignmentTitle:
              row.assignment_title ??
              (blind ? "Freie Abgabe" : row.workspace_name),
            moduleKind: row.kind,
            updatedAt: row.updated_at,
            showcaseOptOut: row.showcase_opt_out === 1,
            blind,
            studentLabel: blind ? blindLabel : normalLabel,
            ...(!blind
              ? {
                  student: {
                    userId: String(row.owner_id),
                    username: row.username,
                    displayName: normalLabel,
                    ...(row.email !== null ? { email: row.email } : {}),
                  },
                }
              : {}),
            submissionStatus,
            ...(latestAssessment !== undefined
              ? {
                  score: latestAssessment.score_points,
                  scoreMax: latestAssessment.score_max,
                }
              : {}),
            files: files.map((f) => ({
              id: String(f.id),
              path: f.path,
              name: f.name,
              content: f.content_text,
              sizeBytes: f.size_bytes,
            })),
            feedback: issues.map((iss) => {
              let parsedRef: unknown = { v: 1, kind: "workspace" };
              try {
                parsedRef = JSON.parse(iss.target_ref_json);
              } catch {
                // default workspace target ref
              }
              return {
                id: String(iss.id),
                number: iss.number,
                body: iss.body,
                targetRef: parsedRef,
                status: iss.status,
                authorName: iss.author_name,
                createdAt: iss.created_at,
              };
            }),
          };
        });
      });

      return reply.code(200).send(rows);
    },
  );

  // POST /api/v2/courses/:courseId/submissions/:workspaceId/feedback (SpeedGrader 2.0, staff + CSRF)
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/submissions/:workspaceId/feedback`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
          csrfRequired: true,
        },
      },
      schema: {
        body: SubmissionFeedbackBodySchema,
      },
    },
    async (request, reply) => {
      const params = request.params as {
        courseId: string;
        workspaceId: string;
      };
      const courseId = parsePositiveIntId(params.courseId);
      const workspaceId = parsePositiveIntId(params.workspaceId);
      if (courseId === null || workspaceId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid courseId or workspaceId",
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
          message: "Not authorized to submit feedback in this course",
        });
      }

      const workspace = dbManager.read((db) => {
        return db
          .prepare("SELECT id, course_id FROM workspaces WHERE id = ?")
          .get(workspaceId) as
          | { id: number; course_id: number | null }
          | undefined;
      });
      if (workspace === undefined || workspace.course_id !== courseId) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Submission workspace not found in this course",
        });
      }

      const body = request.body as SubmissionFeedbackBody;
      const teacherUserId = Number.parseInt(principal.userId, 10);
      const targetRef = body.targetRef ?? { v: 1 as const, kind: "workspace" as const };
      const targetRefJson = JSON.stringify(targetRef);
      const reviewStatus = body.status ?? "reviewed";
      const nowIso = new Date().toISOString();

      const saved = dbManager.writeTx((db) => {
        const wsRow = db
          .prepare("SELECT next_issue_number FROM workspaces WHERE id = ?")
          .get(workspaceId) as { next_issue_number: number };
        const issueNumber = wsRow.next_issue_number;

        db.prepare(
          "UPDATE workspaces SET next_issue_number = next_issue_number + 1 WHERE id = ?",
        ).run(workspaceId);

        const issueRes = db
          .prepare(
            `INSERT INTO workspace_issues (
               workspace_id, number, target_ref_json, orig_target_ref_json,
               category, visibility, body, author_kind, author_user_id,
               author_name, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'student_visible', ?, 'teacher', ?, ?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            issueNumber,
            targetRefJson,
            targetRefJson,
            reviewStatus === "needs_revision" ? "requirement" : "hint",
            body.comment,
            teacherUserId,
            principal.displayName,
            reviewStatus === "reviewed" ? "resolved" : "open",
            nowIso,
            nowIso,
          );
        const issueId = Number(issueRes.lastInsertRowid);

        db.prepare(
          `INSERT INTO workspace_assessments (
             workspace_id, assessment_type, assessor_kind, assessor_user_id,
             status, score_points, score_max, rubric_json, summary_comment,
             created_at, updated_at
           ) VALUES (?, 'rubric', 'teacher', ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          workspaceId,
          teacherUserId,
          reviewStatus === "reviewed" ? "final" : "draft",
          body.score ?? null,
          body.scoreMax ?? null,
          JSON.stringify({ reviewStatus }),
          body.comment,
          nowIso,
          nowIso,
        );

        return { issueId, issueNumber };
      }, "speedgrader:feedback");

      return reply.code(201).send({
        issueId: String(saved.issueId),
        issueNumber: saved.issueNumber,
        workspaceId: String(workspaceId),
        comment: body.comment,
        targetRef,
        ...(body.score !== undefined ? { score: body.score } : {}),
        ...(body.scoreMax !== undefined ? { scoreMax: body.scoreMax } : {}),
        status: reviewStatus,
        createdAt: nowIso,
      });
    },
  );
}
