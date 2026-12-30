import { randomInt, timingSafeEqual } from "node:crypto";
import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  hasEditableProgram,
  CanonicalSlugSchema,
  ExamLifecycleStateSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  type AssignmentStarterFile,
  type ExamLifecycleState,
  type ModuleKind,
  type Principal,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import {
  ImmutableRefError,
  type GitObjectStore,
} from "../storage/git-object-store.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import type { CollabAuthority } from "../realtime/collab-authority.js";
import {
  initialWorkspaceFiles,
  insertWorkspaceFiles,
  NO_EDITABLE_FILE_ERROR,
  readStarterFiles,
} from "../courses/assignment-files.js";
import { getAssignment } from "../courses/assignment-store.js";
import {
  buildExamArchive,
  ensureExamSigningKeypair,
  type ExamArchiveAttemptInput,
} from "../exams/archive-builder.js";
import {
  countOutboxStatuses,
  listExamOutboxEntries,
  purgeUnsentAttemptOutboxEntries,
  readLatestOutboxByAttempt,
  releaseExamAttemptGrades,
  resolveAttemptLmsPassback,
  retryExamOutboxEntry,
  retryFailedExamOutboxEntries,
  type LmsGradeOutboxWorker,
} from "../docks/lms-grade-outbox.js";

const MAX_START_CODE_FAILURES = 5;
const START_CODE_LOCKOUT_MS = 5 * 60 * 1000;

const VALID_STATE_TRANSITIONS: Readonly<
  Record<ExamLifecycleState, readonly ExamLifecycleState[]>
> = {
  preparing: ["preparing", "running", "closed"],
  running: ["running", "collecting", "closed"],
  collecting: ["collecting", "closed"],
  closed: ["closed", "archived"],
  archived: ["archived"],
};

const ExamModeSchema = Type.Union([
  Type.Literal("test"),
  Type.Literal("klausur"),
]);
type ExamMode = Static<typeof ExamModeSchema>;

const CreateExamRequestSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 200 }),
    moduleKind: ModuleKindSchema,
    examMode: Type.Optional(ExamModeSchema),
    durationMinutes: Type.Integer({ minimum: 1, maximum: 360 }),
    startCode: Type.Optional(Type.String({ pattern: "^[0-9]{4}$" })),
    examSlug: Type.Optional(CanonicalSlugSchema),
    assignmentId: Type.Optional(Type.String({ minLength: 1 })),
    assignmentSlug: Type.Optional(CanonicalSlugSchema),
    templateASlug: Type.Optional(CanonicalSlugSchema),
    templateBSlug: Type.Optional(CanonicalSlugSchema),
    checkAllowed: Type.Optional(Type.Boolean()),
    retentionDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 3650 })),
    sourceMode: Type.Optional(
      Type.Union([Type.Literal("template"), Type.Literal("student_workspace")]),
    ),
    sourceAssignmentSlug: Type.Optional(CanonicalSlugSchema),
    starterFiles: Type.Optional(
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
type CreateExamRequest = Static<typeof CreateExamRequestSchema>;

const TransitionExamStateRequestSchema = Type.Object(
  {
    state: ExamLifecycleStateSchema,
  },
  { additionalProperties: false },
);
type TransitionExamStateRequest = Static<
  typeof TransitionExamStateRequestSchema
>;

const EnterExamRequestSchema = Type.Object(
  {
    startCode: Type.String({ minLength: 1, maxLength: 16 }),
    sourceWorkspaceId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
type EnterExamRequest = Static<typeof EnterExamRequestSchema>;

const GradeExamAttemptRequestSchema = Type.Object(
  {
    points: Type.Number({ minimum: 0, maximum: 10_000 }),
    pointsMax: Type.Number({ exclusiveMinimum: 0, maximum: 10_000 }),
    message: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { additionalProperties: false },
);
type GradeExamAttemptRequest = Static<typeof GradeExamAttemptRequestSchema>;

const ReleaseExamGradesRequestSchema = Type.Object(
  {
    attemptIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 32 }), {
        maxItems: 500,
      }),
    ),
  },
  { additionalProperties: false },
);
type ReleaseExamGradesRequest = Static<typeof ReleaseExamGradesRequestSchema>;

interface ExamRow {
  id: number;
  school_id: number;
  course_id: number;
  assignment_id: number | null;
  title: string;
  kind: ModuleKind;
  exam_mode: ExamMode;
  state: ExamLifecycleState;
  duration_minutes: number;
  start_code: string | null;
  template_a_id: number | null;
  template_b_id: number | null;
  proctor_user_ids_json: string;
  check_allowed: number;
  retention_days: number;
  settings_json: string;
  opened_at: string | null;
  collected_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ExamAttemptRow {
  id: number;
  exam_id: number;
  user_id: number;
  variant: string;
  workspace_id: number | null;
  state: string;
  source_spec_json: string;
  start_code_failures: number;
  code_locked_until: string | null;
  started_at: string | null;
  deadline_at: string | null;
  allowance_minutes: number;
  remaining_ms: number | null;
  submitted_at: string | null;
  frozen_at: string | null;
  frozen_commit_oid: string | null;
  receipt_sha256: string | null;
}

interface ExamSettingsJson {
  examSlug?: string;
  templateASlug?: string;
  templateBSlug?: string;
  sourceMode?: "template" | "student_workspace";
  sourceAssignmentSlug?: string;
  starterFiles?: Array<{ path: string; content: string }>;
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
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

function canManageCourse(
  dbManager: DatabaseManager,
  principal: Principal,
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

function isProctorOrStaff(
  dbManager: DatabaseManager,
  principal: Principal,
  exam: ExamRow,
): boolean {
  if (canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
    return true;
  }
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (exam.school_id !== principalSchoolId) {
    return false;
  }
  try {
    const proctors = JSON.parse(exam.proctor_user_ids_json) as unknown[];
    const userId = Number.parseInt(principal.userId, 10);
    return proctors.includes(userId) || proctors.includes(principal.userId);
  } catch {
    return false;
  }
}

function isEnrolledInCourse(
  dbManager: DatabaseManager,
  principal: Principal,
  courseId: number,
  courseSchoolId: number,
): boolean {
  if (isSystemAdmin(principal) || isSchoolAdminInSchool(principal, courseSchoolId)) {
    return true;
  }
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);
  if (courseSchoolId !== principalSchoolId) {
    return false;
  }
  const userId = Number.parseInt(principal.userId, 10);
  return dbManager.read((db) => {
    const mem = db
      .prepare(
        "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
      )
      .get(courseId, userId) as { ok: number } | undefined;
    return mem !== undefined;
  });
}

function parseExamSettings(raw: string): ExamSettingsJson {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as ExamSettingsJson;
    }
  } catch {
    // ignore malformed settings
  }
  return {};
}

function formatExamResponse(
  exam: ExamRow,
  includeStaffFields: boolean,
  assignmentSlug?: string | null,
) {
  const settings = parseExamSettings(exam.settings_json);
  return {
    id: String(exam.id),
    courseId: String(exam.course_id),
    ...(exam.assignment_id !== null
      ? { assignmentId: String(exam.assignment_id) }
      : {}),
    ...(assignmentSlug !== undefined && assignmentSlug !== null
      ? { assignmentSlug }
      : {}),
    ...(settings.examSlug !== undefined ? { examSlug: settings.examSlug } : {}),
    title: exam.title,
    moduleKind: exam.kind,
    examMode: exam.exam_mode,
    state: exam.state,
    durationMinutes: exam.duration_minutes,
    checkAllowed: exam.check_allowed === 1,
    retentionDays: exam.retention_days,
    ...(settings.templateASlug !== undefined
      ? { templateASlug: settings.templateASlug }
      : {}),
    ...(settings.templateBSlug !== undefined
      ? { templateBSlug: settings.templateBSlug }
      : {}),
    ...(includeStaffFields && exam.start_code !== null
      ? { startCode: exam.start_code }
      : {}),
    ...(exam.opened_at !== null ? { openedAt: exam.opened_at } : {}),
    ...(exam.collected_at !== null ? { collectedAt: exam.collected_at } : {}),
    ...(exam.closed_at !== null ? { closedAt: exam.closed_at } : {}),
    createdAt: exam.created_at,
    updatedAt: exam.updated_at,
  };
}

export interface RegisterExamRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly gitStore: GitObjectStore;
  readonly broker: RealtimeBroker;
  readonly collabAuthority?: CollabAuthority;
  readonly gradeOutboxWorker?: LmsGradeOutboxWorker;
}

export function registerExamRoutes(
  app: FastifyInstance,
  options: RegisterExamRoutesOptions,
): void {
  const {
    dbManager,
    casStore,
    gitStore,
    broker,
    collabAuthority,
    gradeOutboxWorker,
  } = options;

  // POST /api/v2/courses/:courseId/exams — Create test or klausur exam (staff only).
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/exams`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CreateExamRequestSchema,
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
      if (!canManageCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to create exams in this course",
        });
      }

      const body = request.body as CreateExamRequest;
      const startCode =
        body.startCode ?? String(randomInt(0, 10000)).padStart(4, "0");
      const examMode: ExamMode = body.examMode ?? "test";
      const checkAllowed = body.checkAllowed === false ? 0 : 1;
      const retentionDays = body.retentionDays ?? 14;
      const userId = Number.parseInt(principal.userId, 10);

      const settings: ExamSettingsJson = {
        ...(body.examSlug !== undefined ? { examSlug: body.examSlug } : {}),
        ...(body.templateASlug !== undefined
          ? { templateASlug: body.templateASlug }
          : {}),
        ...(body.templateBSlug !== undefined
          ? { templateBSlug: body.templateBSlug }
          : {}),
        ...(body.sourceMode !== undefined ? { sourceMode: body.sourceMode } : {}),
        ...(body.sourceAssignmentSlug !== undefined
          ? { sourceAssignmentSlug: body.sourceAssignmentSlug }
          : {}),
        ...(body.starterFiles !== undefined
          ? { starterFiles: body.starterFiles }
          : {}),
      };

      const createTxResult = dbManager.writeTx((db) => {
        let linkedAssignmentId: number | null = null;
        let linkedAssignmentSlug: string | null = null;

        if (body.assignmentId !== undefined) {
          const parsedAssignId = parsePositiveIntId(body.assignmentId);
          if (parsedAssignId === null) {
            return {
              kind: "error" as const,
              status: 400,
              code: "invalid_assignment_id",
              message: "Invalid assignmentId",
            };
          }
          const assign = db
            .prepare(
              "SELECT id, slug FROM assignments WHERE id = ? AND course_id = ?",
            )
            .get(parsedAssignId, course.id) as
            | { id: number; slug: string }
            | undefined;
          if (assign === undefined) {
            return {
              kind: "error" as const,
              status: 404,
              code: "assignment_not_found",
              message: "Assignment not found in this course",
            };
          }
          linkedAssignmentId = assign.id;
          linkedAssignmentSlug = assign.slug;
        } else if (body.assignmentSlug !== undefined) {
          const assign = db
            .prepare(
              "SELECT id, slug FROM assignments WHERE slug = ? AND course_id = ?",
            )
            .get(body.assignmentSlug, course.id) as
            | { id: number; slug: string }
            | undefined;
          if (assign === undefined) {
            return {
              kind: "error" as const,
              status: 404,
              code: "assignment_not_found",
              message: "Assignment not found in this course",
            };
          }
          linkedAssignmentId = assign.id;
          linkedAssignmentSlug = assign.slug;
        }

        if (linkedAssignmentId !== null) {
          const existingLinked = db
            .prepare("SELECT id FROM exams WHERE assignment_id = ? LIMIT 1")
            .get(linkedAssignmentId) as { id: number } | undefined;
          if (existingLinked !== undefined) {
            return {
              kind: "error" as const,
              status: 409,
              code: "assignment_already_linked",
              message: "This assignment is already linked to another exam",
            };
          }
        }

        if (body.examSlug !== undefined) {
          const slugConflict = db
            .prepare(
              `SELECT id FROM exams
                WHERE course_id = ?
                  AND state != 'archived'
                  AND json_extract(settings_json, '$.examSlug') = ?
                LIMIT 1`,
            )
            .get(course.id, body.examSlug) as { id: number } | undefined;
          if (slugConflict !== undefined) {
            return {
              kind: "error" as const,
              status: 409,
              code: "exam_slug_taken",
              message: `Exam slug '${body.examSlug}' is already used in this course`,
            };
          }
        }

        const templateAId =
          body.templateASlug !== undefined
            ? ((
                db
                  .prepare(
                    "SELECT id FROM templates WHERE school_id = ? AND slug = ? LIMIT 1",
                  )
                  .get(course.school_id, body.templateASlug) as
                  | { id: number }
                  | undefined
              )?.id ?? null)
            : null;
        const templateBId =
          body.templateBSlug !== undefined
            ? ((
                db
                  .prepare(
                    "SELECT id FROM templates WHERE school_id = ? AND slug = ? LIMIT 1",
                  )
                  .get(course.school_id, body.templateBSlug) as
                  | { id: number }
                  | undefined
              )?.id ?? null)
            : null;

        const res = db
          .prepare(
            `INSERT INTO exams (
               school_id, course_id, assignment_id, title, kind, exam_mode, state,
               duration_minutes, start_code, template_a_id, template_b_id,
               check_allowed, retention_days, settings_json, created_by
             ) VALUES (?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            course.school_id,
            course.id,
            linkedAssignmentId,
            body.title,
            body.moduleKind,
            examMode,
            body.durationMinutes,
            startCode,
            templateAId,
            templateBId,
            checkAllowed,
            retentionDays,
            JSON.stringify(settings),
            userId,
          );
        const examId = Number(res.lastInsertRowid);
        const row = db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow;
        return { kind: "ok" as const, row, linkedAssignmentSlug };
      }, "exams:create");

      if (createTxResult.kind === "error") {
        return reply.code(createTxResult.status).send({
          code: createTxResult.code,
          message: createTxResult.message,
        });
      }

      return reply
        .code(201)
        .send(
          formatExamResponse(
            createTxResult.row,
            true,
            createTxResult.linkedAssignmentSlug,
          ),
        );
    },
  );

  // GET /api/v2/courses/:courseId/exams — List exams in a course.
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/exams`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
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
      const isStaff = canManageCourse(
        dbManager,
        principal,
        course.id,
        course.school_id,
      );
      if (
        !isStaff &&
        !isEnrolledInCourse(dbManager, principal, course.id, course.school_id)
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      const rows = dbManager.read((db) => {
        const exams = db
          .prepare(
            `SELECT e.*, a.slug AS linked_assignment_slug
               FROM exams e
               LEFT JOIN assignments a ON a.id = e.assignment_id
              WHERE e.course_id = ?
              ORDER BY e.created_at DESC, e.id DESC`,
          )
          .all(courseId) as unknown as Array<
          ExamRow & { linked_assignment_slug: string | null }
        >;

        return exams.map((exam) => {
          const stats = db
            .prepare(
              `SELECT COUNT(*) AS total,
                      SUM(CASE WHEN state = 'writing' THEN 1 ELSE 0 END) AS writing,
                      SUM(CASE WHEN state IN ('submitted','frozen','checking','checked','sent','error') THEN 1 ELSE 0 END) AS submitted,
                      SUM(CASE WHEN result_points IS NOT NULL AND result_points_max IS NOT NULL THEN 1 ELSE 0 END) AS graded,
                      SUM(CASE WHEN result_points IS NOT NULL AND result_points_max IS NOT NULL AND released_at IS NULL THEN 1 ELSE 0 END) AS ready_to_release,
                      SUM(CASE WHEN released_at IS NOT NULL THEN 1 ELSE 0 END) AS released
                 FROM exam_attempts
                WHERE exam_id = ? AND state != 'archived'`,
            )
            .get(exam.id) as {
            total: number;
            writing: number | null;
            submitted: number | null;
            graded: number | null;
            ready_to_release: number | null;
            released: number | null;
          };

          let gradeSummary:
            | {
                readonly graded: number;
                readonly readyToRelease: number;
                readonly released: number;
                readonly outboxPending: number;
                readonly outboxSent: number;
                readonly outboxRetrying: number;
                readonly outboxFailed: number;
              }
            | undefined;

          if (isStaff) {
            const latestOutbox = readLatestOutboxByAttempt(db, exam.id);
            const counts = countOutboxStatuses(latestOutbox.values());
            gradeSummary = {
              graded: stats.graded ?? 0,
              readyToRelease: stats.ready_to_release ?? 0,
              released: stats.released ?? 0,
              outboxPending: counts.pending,
              outboxSent: counts.sent,
              outboxRetrying: counts.retrying,
              outboxFailed: counts.failed,
            };
          }

          return {
            ...formatExamResponse(exam, isStaff, exam.linked_assignment_slug),
            attemptSummary: {
              total: stats.total,
              writing: stats.writing ?? 0,
              submitted: stats.submitted ?? 0,
            },
            ...(gradeSummary !== undefined ? { gradeSummary } : {}),
          };
        });
      });

      return reply.code(200).send(rows);
    },
  );

  // GET /api/v2/exams/:examId — Inspect single exam + attempts summary.
  app.get(
    `${OIDE_API_PREFIX}/exams/:examId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const examRecord = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT e.*, a.slug AS linked_assignment_slug
               FROM exams e
               LEFT JOIN assignments a ON a.id = e.assignment_id
              WHERE e.id = ?`,
          )
          .get(examId) as unknown as
          | (ExamRow & { linked_assignment_slug: string | null })
          | undefined;
      });
      if (examRecord === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }
      const exam = examRecord;

      const principal = request.authContext!.principal;
      const isStaff = isProctorOrStaff(dbManager, principal, exam);
      const canGrade = canManageCourse(
        dbManager,
        principal,
        exam.course_id,
        exam.school_id,
      );
      if (
        !isStaff &&
        !isEnrolledInCourse(dbManager, principal, exam.course_id, exam.school_id)
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to view this exam",
        });
      }

      const userId = Number.parseInt(principal.userId, 10);
      interface DetailedAttemptRow {
        id: number;
        user_id: number;
        username: string;
        display_name: string;
        state: string;
        variant: string;
        workspace_id: number | null;
        allowance_minutes: number;
        started_at: string | null;
        deadline_at: string | null;
        submitted_at: string | null;
        frozen_at: string | null;
        frozen_commit_oid: string | null;
        receipt_sha256: string | null;
        checked_at: string | null;
        result_passed: number | null;
        result_overall: number | null;
        result_points: number | null;
        result_points_max: number | null;
        result_message: string | null;
        released_at: string | null;
        sent_at: string | null;
        sent_score: number | null;
        error_text: string | null;
      }

      const detailData = dbManager.read((db) => {
        const attempts = (
          isStaff
            ? db
                .prepare(
                  `SELECT ea.id, ea.user_id, u.username, u.display_name,
                          ea.state, ea.variant, ea.workspace_id,
                          ea.allowance_minutes, ea.started_at, ea.deadline_at,
                          ea.submitted_at, ea.frozen_at, ea.frozen_commit_oid, ea.receipt_sha256,
                          ea.checked_at, ea.result_passed, ea.result_overall,
                          ea.result_points, ea.result_points_max, ea.result_message,
                          ea.released_at, ea.sent_at, ea.sent_score, ea.error_text
                     FROM exam_attempts ea
                     JOIN users u ON u.id = ea.user_id
                    WHERE ea.exam_id = ?
                    ORDER BY ea.id ASC`,
                )
                .all(examId)
            : db
                .prepare(
                  `SELECT ea.id, ea.user_id, u.username, u.display_name,
                          ea.state, ea.variant, ea.workspace_id,
                          ea.allowance_minutes, ea.started_at, ea.deadline_at,
                          ea.submitted_at, ea.frozen_at, ea.frozen_commit_oid, ea.receipt_sha256,
                          ea.checked_at, ea.result_passed, ea.result_overall,
                          ea.result_points, ea.result_points_max, ea.result_message,
                          ea.released_at, ea.sent_at, ea.sent_score, ea.error_text
                     FROM exam_attempts ea
                     JOIN users u ON u.id = ea.user_id
                    WHERE ea.exam_id = ? AND ea.user_id = ?
                    ORDER BY ea.id ASC`,
                )
                .all(examId, userId)
        ) as unknown as DetailedAttemptRow[];

        if (!isStaff) {
          return {
            formattedAttempts: attempts.map((a) => ({
              attemptId: String(a.id),
              userId: String(a.user_id),
              username: a.username,
              displayName:
                a.display_name.length > 0 ? a.display_name : a.username,
              state: a.state,
              variant: a.variant,
              ...(a.workspace_id !== null
                ? { workspaceId: String(a.workspace_id) }
                : {}),
              allowanceMinutes: a.allowance_minutes,
              ...(a.started_at !== null ? { startedAt: a.started_at } : {}),
              ...(a.deadline_at !== null ? { deadlineAt: a.deadline_at } : {}),
              ...(a.submitted_at !== null ? { submittedAt: a.submitted_at } : {}),
              ...(a.frozen_at !== null ? { frozenAt: a.frozen_at } : {}),
              ...(a.frozen_commit_oid !== null
                ? { frozenCommitOid: a.frozen_commit_oid }
                : {}),
              ...(a.receipt_sha256 !== null
                ? { receiptSha256: a.receipt_sha256 }
                : {}),
              // Learners only see points & feedback once explicitly released by the teacher.
              ...(a.released_at !== null
                ? {
                    releasedAt: a.released_at,
                    ...(a.result_points !== null
                      ? { resultPoints: a.result_points }
                      : {}),
                    ...(a.result_points_max !== null
                      ? { resultPointsMax: a.result_points_max }
                      : {}),
                    ...(a.result_message !== null
                      ? { resultMessage: a.result_message }
                      : {}),
                  }
                : {}),
            })),
            ltiSummary: undefined,
          };
        }

        const latestOutbox = readLatestOutboxByAttempt(db, examId);
        const outboxCounts = countOutboxStatuses(latestOutbox.values());
        let readyToReleaseCount = 0;
        let ungradedCount = 0;
        let hasGradedLtiBindings = false;

        const formattedAttempts = attempts.map((a) => {
          const passback = resolveAttemptLmsPassback(
            db,
            exam.id,
            exam.assignment_id,
            a.user_id,
          );
          const outbox = latestOutbox.get(a.id);

          if (passback.mode === "lti11" || passback.mode === "lti13") {
            hasGradedLtiBindings = true;
          } else if (passback.mode === "ungraded") {
            ungradedCount += 1;
          }

          if (
            a.result_points !== null &&
            a.result_points_max !== null &&
            a.released_at === null
          ) {
            readyToReleaseCount += 1;
          }

          return {
            attemptId: String(a.id),
            userId: String(a.user_id),
            username: a.username,
            displayName: a.display_name.length > 0 ? a.display_name : a.username,
            state: a.state,
            variant: a.variant,
            ...(a.workspace_id !== null
              ? { workspaceId: String(a.workspace_id) }
              : {}),
            allowanceMinutes: a.allowance_minutes,
            ...(a.started_at !== null ? { startedAt: a.started_at } : {}),
            ...(a.deadline_at !== null ? { deadlineAt: a.deadline_at } : {}),
            ...(a.submitted_at !== null ? { submittedAt: a.submitted_at } : {}),
            ...(a.frozen_at !== null ? { frozenAt: a.frozen_at } : {}),
            ...(a.frozen_commit_oid !== null
              ? { frozenCommitOid: a.frozen_commit_oid }
              : {}),
            ...(a.receipt_sha256 !== null
              ? { receiptSha256: a.receipt_sha256 }
              : {}),
            ...(a.checked_at !== null ? { checkedAt: a.checked_at } : {}),
            ...(a.result_passed !== null
              ? { resultPassed: a.result_passed }
              : {}),
            ...(a.result_overall !== null
              ? { resultOverall: a.result_overall }
              : {}),
            ...(a.result_points !== null
              ? { resultPoints: a.result_points }
              : {}),
            ...(a.result_points_max !== null
              ? { resultPointsMax: a.result_points_max }
              : {}),
            ...(a.result_message !== null
              ? { resultMessage: a.result_message }
              : {}),
            ...(a.released_at !== null ? { releasedAt: a.released_at } : {}),
            ...(a.sent_at !== null ? { sentAt: a.sent_at } : {}),
            ...(a.sent_score !== null ? { sentScore: a.sent_score } : {}),
            ...(a.error_text !== null ? { errorText: a.error_text } : {}),
            lmsPassback: {
              mode: passback.mode,
              ...(outbox !== undefined
                ? {
                    outboxId: outbox.outboxId,
                    outboxStatus: outbox.status,
                    attempts: outbox.attempts,
                    nextRetryAt: outbox.nextRetryAt,
                    ...(outbox.lastError !== undefined
                      ? { lastError: outbox.lastError }
                      : {}),
                    ...(outbox.sentAt !== undefined
                      ? { sentAt: outbox.sentAt }
                      : {}),
                  }
                : {}),
            },
          };
        });

        return {
          formattedAttempts,
          ltiSummary: {
            hasGradedLtiBindings,
            readyToReleaseCount,
            pendingCount: outboxCounts.pending,
            sentCount: outboxCounts.sent,
            retryableCount: outboxCounts.retrying,
            failedCount: outboxCounts.failed,
            ungradedCount,
          },
        };
      });

      return reply.code(200).send({
        ...formatExamResponse(exam, isStaff, exam.linked_assignment_slug),
        canManage: canGrade,
        attempts: detailData.formattedAttempts,
        ...(detailData.ltiSummary !== undefined
          ? { ltiSummary: detailData.ltiSummary }
          : {}),
      });
    },
  );

  // POST /api/v2/exams/:examId/state — Transition exam lifecycle & emit exam.state SSE.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/state`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: TransitionExamStateRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!isProctorOrStaff(dbManager, principal, exam)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to change exam state",
        });
      }

      const body = request.body as TransitionExamStateRequest;
      const nowIso = new Date().toISOString();
      const txResult = dbManager.writeTx((db) => {
        const current = db
          .prepare("SELECT state FROM exams WHERE id = ?")
          .get(examId) as { state: ExamLifecycleState } | undefined;
        if (current === undefined) {
          return { kind: "not_found" as const };
        }
        const allowedNext = VALID_STATE_TRANSITIONS[current.state];
        if (!allowedNext.includes(body.state)) {
          return {
            kind: "invalid" as const,
            fromState: current.state,
          };
        }
        const upd = db
          .prepare(
            `UPDATE exams
                SET state = ?,
                    opened_at = CASE WHEN ? = 'running' AND opened_at IS NULL THEN ? ELSE opened_at END,
                    collected_at = CASE WHEN ? = 'collecting' AND collected_at IS NULL THEN ? ELSE collected_at END,
                    closed_at = CASE WHEN ? = 'closed' AND closed_at IS NULL THEN ? ELSE closed_at END,
                    updated_at = ?
              WHERE id = ? AND state = ?`,
          )
          .run(
            body.state,
            body.state,
            nowIso,
            body.state,
            nowIso,
            body.state,
            nowIso,
            nowIso,
            examId,
            current.state,
          );
        if (Number(upd.changes) !== 1) {
          return { kind: "conflict" as const };
        }
        const updatedRow = db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow;
        return { kind: "ok" as const, updated: updatedRow };
      }, "exams:transition-state");

      if (txResult.kind === "not_found") {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }
      if (txResult.kind === "invalid") {
        return reply.code(409).send({
          code: "invalid_state_transition",
          message: `Cannot transition exam from '${txResult.fromState}' to '${body.state}'`,
        });
      }
      if (txResult.kind === "conflict") {
        return reply.code(409).send({
          code: "state_transition_conflict",
          message: "Concurrent exam state transition detected",
        });
      }
      const updated = txResult.updated;

      const endsAt =
        updated.state === "running" && updated.opened_at !== null
          ? new Date(
              Date.parse(updated.opened_at) +
                updated.duration_minutes * 60 * 1000,
            ).toISOString()
          : undefined;

      broker.publish(`exam:${examId}`, {
        type: "exam.state",
        examId: String(examId),
        state: updated.state,
        ...(endsAt !== undefined ? { endsAt } : {}),
      });

      return reply.code(200).send(formatExamResponse(updated, true));
    },
  );

  // POST /api/v2/exams/:examId/enter — Student enters running exam with 4-digit startCode.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/enter`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
        },
      },
      schema: {
        body: EnterExamRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const authCtx = request.authContext!;
      const principal = authCtx.principal;
      if (!isEnrolledInCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in the exam's course",
        });
      }

      if (exam.state !== "running") {
        return reply.code(409).send({
          code: "exam_not_running",
          message: `Exam is currently in state '${exam.state}' and cannot be entered`,
        });
      }

      const userId = Number.parseInt(principal.userId, 10);
      const body = request.body as EnterExamRequest;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const existingAttempt = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT * FROM exam_attempts
              WHERE exam_id = ? AND user_id = ? AND state != 'archived'
              LIMIT 1`,
          )
          .get(examId, userId) as unknown as ExamAttemptRow | undefined;
      });

      if (existingAttempt !== undefined) {
        if (existingAttempt.state === "writing" && existingAttempt.workspace_id !== null) {
          // Ensure current session is locked to the resumed active attempt.
          dbManager.writeTx((db) => {
            db.prepare(
              "UPDATE sessions SET exam_lock_attempt_id = ? WHERE id = ?",
            ).run(existingAttempt.id, authCtx.sessionIdHash);
          }, "exams:resume-session-lock");

          // Evict the student from any active collaboration sessions immediately on exam resume.
          await collabAuthority?.evictUserFromAllSessions(userId);

          const deadlineMs =
            existingAttempt.deadline_at !== null
              ? Date.parse(existingAttempt.deadline_at)
              : nowMs;
          const remainingMs = Math.max(0, deadlineMs - nowMs);
          return reply.code(200).send({
            attemptId: String(existingAttempt.id),
            workspaceId: String(existingAttempt.workspace_id),
            state: "writing",
            startedAt: existingAttempt.started_at,
            deadlineAt: existingAttempt.deadline_at,
            remainingMs,
            allowanceMinutes: existingAttempt.allowance_minutes,
          });
        }
        if (existingAttempt.state !== "waiting") {
          return reply.code(409).send({
            code: "attempt_already_submitted",
            message: `Exam attempt is already in state '${existingAttempt.state}'`,
          });
        }
        if (
          existingAttempt.code_locked_until !== null &&
          existingAttempt.code_locked_until > nowIso
        ) {
          return reply.code(429).send({
            code: "start_code_locked",
            message: "Too many invalid start code attempts; temporarily locked",
          });
        }
      }

      // Verify 4-digit startCode with brute-force lockout tracking.
      if (exam.start_code !== null && !safeEqual(body.startCode.trim(), exam.start_code)) {
        const failureResult = dbManager.writeTx((db) => {
          const row = db
            .prepare(
              `SELECT id, start_code_failures
                 FROM exam_attempts
                WHERE exam_id = ? AND user_id = ? AND state != 'archived'
                LIMIT 1`,
            )
            .get(examId, userId) as
            | { id: number; start_code_failures: number }
            | undefined;

          const nextFailures = (row?.start_code_failures ?? 0) + 1;
          const lockUntil =
            nextFailures >= MAX_START_CODE_FAILURES
              ? new Date(nowMs + START_CODE_LOCKOUT_MS).toISOString()
              : null;

          if (row === undefined) {
            db.prepare(
              `INSERT INTO exam_attempts (
                 exam_id, user_id, state, start_code_failures, code_locked_until
               ) VALUES (?, ?, 'waiting', ?, ?)`,
            ).run(examId, userId, nextFailures, lockUntil);
          } else {
            db.prepare(
              `UPDATE exam_attempts
                  SET start_code_failures = ?,
                      code_locked_until = ?,
                      updated_at = ?
                WHERE id = ?`,
            ).run(nextFailures, lockUntil, nowIso, row.id);
          }

          return { nextFailures, locked: lockUntil !== null };
        }, "exams:record-start-code-failure");

        if (failureResult.locked) {
          return reply.code(429).send({
            code: "start_code_locked",
            message: "Too many invalid start code attempts; temporarily locked",
          });
        }
        return reply.code(403).send({
          code: "invalid_start_code",
          message: "Invalid exam start code",
        });
      }

      // Compute student's accommodation allowances (course-specific overrides global).
      const allowance = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT extra_time_percent, extra_time_minutes
               FROM student_allowances
              WHERE user_id = ?
                AND (course_id = ? OR course_id IS NULL)
                AND (valid_until IS NULL OR valid_until > ?)
              ORDER BY CASE WHEN course_id = ? THEN 0 ELSE 1 END ASC
              LIMIT 1`,
          )
          .get(userId, exam.course_id, nowIso, exam.course_id) as
          | { extra_time_percent: number; extra_time_minutes: number }
          | undefined;
      });

      const extraPercentMinutes =
        allowance !== undefined && allowance.extra_time_percent > 0
          ? Math.ceil((exam.duration_minutes * allowance.extra_time_percent) / 100)
          : 0;
      const allowanceMinutes =
        extraPercentMinutes + (allowance?.extra_time_minutes ?? 0);
      const totalMinutes = exam.duration_minutes + allowanceMinutes;
      const remainingMs = totalMinutes * 60 * 1000;
      const deadlineAt = new Date(nowMs + remainingMs).toISOString();

      // Determine workspace starter files: standard template OR 10-min modification task cloning student's prior workspace.
      const settings = parseExamSettings(exam.settings_json);
      let sourceWorkspaceId: number | null = null;
      let starterFiles: readonly AssignmentStarterFile[];
      let originSource: "exam" | "predecessor" = "exam";
      let sourceSpec: Record<string, unknown> = { kind: "template" };

      if (
        body.sourceWorkspaceId !== undefined &&
        settings.sourceMode !== "student_workspace"
      ) {
        return reply.code(400).send({
          code: "source_workspace_not_allowed",
          message:
            "sourceWorkspaceId is only permitted for exams configured with sourceMode='student_workspace'",
        });
      }

      if (settings.sourceMode === "student_workspace") {
        if (body.sourceWorkspaceId !== undefined) {
          const parsedWsId = parsePositiveIntId(body.sourceWorkspaceId);
          if (parsedWsId === null) {
            return reply.code(400).send({
              code: "invalid_workspace_id",
              message: "Invalid sourceWorkspaceId",
            });
          }
          const owned = dbManager.read((db) => {
            return db
              .prepare(
                `SELECT w.id, w.owner_id, w.course_id, w.exam_attempt_id,
                        a.slug AS assignment_slug
                   FROM workspaces w
                   LEFT JOIN assignments a ON a.id = w.assignment_id
                  WHERE w.id = ?`,
              )
              .get(parsedWsId) as
              | {
                  id: number;
                  owner_id: number;
                  course_id: number | null;
                  exam_attempt_id: number | null;
                  assignment_slug: string | null;
                }
              | undefined;
          });
          if (owned === undefined) {
            return reply.code(404).send({
              code: "source_workspace_not_found",
              message: "Source workspace not found",
            });
          }
          if (
            owned.owner_id !== userId ||
            owned.course_id !== exam.course_id ||
            owned.exam_attempt_id !== null ||
            (settings.sourceAssignmentSlug !== undefined &&
              owned.assignment_slug !== settings.sourceAssignmentSlug)
          ) {
            return reply.code(403).send({
              code: "forbidden",
              message:
                "Source workspace must belong to the student in this course, must not be an exam workspace, and must match the configured assignment",
            });
          }
          sourceWorkspaceId = owned.id;
        } else if (settings.sourceAssignmentSlug !== undefined) {
          const sourceAssignmentSlug = settings.sourceAssignmentSlug;
          const priorWs = dbManager.read((db) => {
            return db
              .prepare(
                `SELECT w.id
                   FROM workspaces w
                   JOIN assignments a ON a.id = w.assignment_id
                  WHERE w.owner_id = ?
                    AND a.course_id = ?
                    AND a.slug = ?
                  ORDER BY w.updated_at DESC, w.id DESC
                  LIMIT 1`,
              )
              .get(userId, exam.course_id, sourceAssignmentSlug) as
              | { id: number }
              | undefined;
          });
          if (priorWs === undefined) {
            return reply.code(404).send({
              code: "source_workspace_not_found",
              message: `No prior workspace found for assignment '${settings.sourceAssignmentSlug}'`,
            });
          }
          sourceWorkspaceId = priorWs.id;
        }

        if (sourceWorkspaceId !== null) {
          const resolvedSourceWsId = sourceWorkspaceId;
          const clonedFiles = dbManager.read((db) => {
            return db
              .prepare(
                `SELECT path, content_text, is_locked
                   FROM workspace_files
                  WHERE workspace_id = ? AND is_hidden_test = 0
                  ORDER BY sorting_order ASC, id ASC`,
              )
              .all(resolvedSourceWsId) as Array<{
              path: string;
              content_text: string;
              is_locked: number;
            }>;
          });
          starterFiles = clonedFiles.map((f) => ({
            path: f.path,
            content: f.content_text,
            mode: f.is_locked === 1 ? ("readonly" as const) : ("editable" as const),
          }));
          originSource = "predecessor";
          sourceSpec = {
            kind: "student_workspace",
            sourceWorkspaceId,
          };
        } else {
          starterFiles = settings.starterFiles ?? [];
        }
      } else if (
        (settings.starterFiles === undefined || settings.starterFiles.length === 0) &&
        exam.assignment_id !== null
      ) {
        const linkedAssignmentId = exam.assignment_id;
        starterFiles = dbManager.read((db) => {
          const linked = getAssignment(db, linkedAssignmentId);
          return linked !== undefined ? readStarterFiles(linked) : [];
        });
      } else {
        starterFiles = settings.starterFiles ?? [];
      }
      const initialFiles = initialWorkspaceFiles(exam.kind, starterFiles);
      if (!hasEditableProgram(exam.kind, initialFiles)) {
        return reply.code(409).send(NO_EDITABLE_FILE_ERROR);
      }

      const created = dbManager.writeTx((db) => {
        let attemptId: number;
        const currentAttempt = db
          .prepare(
            `SELECT id FROM exam_attempts
              WHERE exam_id = ? AND user_id = ? AND state != 'archived'
              LIMIT 1`,
          )
          .get(examId, userId) as { id: number } | undefined;

        if (currentAttempt === undefined) {
          const attemptRes = db
            .prepare(
              `INSERT INTO exam_attempts (
                 exam_id, user_id, template_id, state, source_spec_json,
                 start_code_failures, code_locked_until,
                 started_at, deadline_at, allowance_minutes, remaining_ms
               ) VALUES (?, ?, ?, 'writing', ?, 0, NULL, ?, ?, ?, ?)`,
            )
            .run(
              examId,
              userId,
              exam.template_a_id,
              JSON.stringify(sourceSpec),
              nowIso,
              deadlineAt,
              allowanceMinutes,
              remainingMs,
            );
          attemptId = Number(attemptRes.lastInsertRowid);
        } else {
          attemptId = currentAttempt.id;
          db.prepare(
            `UPDATE exam_attempts
                SET template_id = ?,
                    state = 'writing',
                    source_spec_json = ?,
                    start_code_failures = 0,
                    code_locked_until = NULL,
                    started_at = ?,
                    deadline_at = ?,
                    allowance_minutes = ?,
                    remaining_ms = ?,
                    updated_at = ?
              WHERE id = ?`,
          ).run(
            exam.template_a_id,
            JSON.stringify(sourceSpec),
            nowIso,
            deadlineAt,
            allowanceMinutes,
            remainingMs,
            nowIso,
            attemptId,
          );
        }

        const wsRes = db
          .prepare(
            `INSERT INTO workspaces (
               owner_id, course_id, template_id, exam_attempt_id, kind, name,
               origin_source, continue_from_workspace_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            userId,
            exam.course_id,
            exam.template_a_id,
            attemptId,
            exam.kind,
            `Exam: ${exam.title}`,
            originSource,
            sourceWorkspaceId,
          );
        const workspaceId = Number(wsRes.lastInsertRowid);

        insertWorkspaceFiles(db, workspaceId, initialFiles);

        db.prepare(
          "UPDATE exam_attempts SET workspace_id = ?, updated_at = ? WHERE id = ?",
        ).run(workspaceId, nowIso, attemptId);

        // Lock current session to this exam attempt.
        db.prepare(
          "UPDATE sessions SET exam_lock_attempt_id = ? WHERE id = ?",
        ).run(attemptId, authCtx.sessionIdHash);

        db.prepare(
          `INSERT INTO exam_events (attempt_id, kind, at, detail_json)
           VALUES (?, 'entered', ?, ?)`,
        ).run(attemptId, nowIso, JSON.stringify(sourceSpec));

        return { attemptId, workspaceId };
      }, "exams:enter");

      // Evict the student from any active collaboration sessions immediately on exam entry.
      await collabAuthority?.evictUserFromAllSessions(userId);

      // Commit immutable refs/oide/baseline OUTSIDE writeTx!
      const fileMap = new Map(initialFiles.map((f) => [f.path, f.content]));
      const baselineCommit = await gitStore.commitSnapshot({
        workspaceId: created.workspaceId,
        ref: "refs/oide/baseline",
        files: fileMap,
        message:
          sourceWorkspaceId !== null
            ? `Exam baseline cloned from workspace ${sourceWorkspaceId}`
            : `Exam baseline for exam ${examId}`,
        author: { kind: "system" },
      });

      dbManager.writeTx((db) => {
        db.prepare(
          `INSERT OR IGNORE INTO snapshots (
             workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
             changed_files, created_at
           ) VALUES (?, 'refs/oide/baseline', ?, NULL, ?, 'exam_baseline', ?, ?, ?)`,
        ).run(
          created.workspaceId,
          baselineCommit.oid,
          baselineCommit.treeOid,
          `Exam baseline for exam ${examId}`,
          initialFiles.length,
          nowIso,
        );
      }, "exams:record-baseline");

      return reply.code(200).send({
        attemptId: String(created.attemptId),
        workspaceId: String(created.workspaceId),
        state: "writing",
        startedAt: nowIso,
        deadlineAt,
        remainingMs,
        allowanceMinutes,
        baselineCommitOid: baselineCommit.oid,
      });
    },
  );

  // POST /api/v2/exams/:examId/submit — Freeze attempt and seal refs/oide/exam-frozen with Oide-Receipt-Sha256.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/submit`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const authCtx = request.authContext!;
      const userId = Number.parseInt(authCtx.principal.userId, 10);
      const submitNowIso = new Date().toISOString();

      // Step 1 (atomic short writeTx, 0 disk I/O): transition writing -> submitted,
      // mark workspace readonly, and snapshot workspace_files to eliminate submit/save races.
      const claimResult = dbManager.writeTx((db) => {
        const attempt = db
          .prepare(
            `SELECT * FROM exam_attempts
              WHERE exam_id = ? AND user_id = ? AND state != 'archived'
              LIMIT 1`,
          )
          .get(examId, userId) as unknown as ExamAttemptRow | undefined;

        if (attempt === undefined || attempt.workspace_id === null) {
          return { kind: "not_found" as const };
        }

        if (
          attempt.state === "frozen" &&
          attempt.frozen_commit_oid !== null &&
          attempt.receipt_sha256 !== null
        ) {
          return {
            kind: "already_frozen" as const,
            attemptId: attempt.id,
            frozenCommitOid: attempt.frozen_commit_oid,
            receiptSha256: attempt.receipt_sha256,
          };
        }

        const claim = db
          .prepare(
            `UPDATE exam_attempts
                SET state = 'submitted',
                    submitted_at = COALESCE(submitted_at, ?),
                    ended_by = 'submit',
                    remaining_ms = 0,
                    updated_at = ?
              WHERE id = ? AND state = 'writing'`,
          )
          .run(submitNowIso, submitNowIso, attempt.id);

        if (Number(claim.changes) === 0) {
          return {
            kind: "conflict" as const,
            state: attempt.state,
          };
        }

        db.prepare(
          "UPDATE workspaces SET is_readonly = 1, updated_at = ? WHERE id = ?",
        ).run(submitNowIso, attempt.workspace_id);

        const wsFiles = db
          .prepare(
            `SELECT path, content_text
               FROM workspace_files
              WHERE workspace_id = ? AND is_hidden_test = 0
              ORDER BY path ASC`,
          )
          .all(attempt.workspace_id) as Array<{
          path: string;
          content_text: string;
        }>;

        return {
          kind: "claimed" as const,
          attemptId: attempt.id,
          workspaceId: attempt.workspace_id,
          wsFiles,
        };
      }, "exams:submit-claim");

      if (claimResult.kind === "not_found") {
        return reply.code(404).send({
          code: "attempt_not_found",
          message: "No active exam attempt found for this user",
        });
      }
      if (claimResult.kind === "already_frozen") {
        return reply.code(200).send({
          attemptId: String(claimResult.attemptId),
          state: "frozen",
          frozenCommitOid: claimResult.frozenCommitOid,
          receiptSha256: claimResult.receiptSha256,
        });
      }
      if (claimResult.kind === "conflict") {
        return reply.code(409).send({
          code: "attempt_not_submittable",
          message: `Cannot submit attempt in state '${claimResult.state}'`,
        });
      }

      const fileMap = new Map<string, string>();
      for (const f of claimResult.wsFiles) {
        fileMap.set(f.path, f.content_text);
      }

      const baselineOid = await gitStore.readRef(
        claimResult.workspaceId,
        "refs/oide/baseline",
      );

      // Step 2 (outside writeTx): seal immutable refs/oide/exam-frozen in GitObjectStore.
      let frozenCommit;
      try {
        frozenCommit = await gitStore.commitSnapshot({
          workspaceId: claimResult.workspaceId,
          ref: "refs/oide/exam-frozen",
          files: fileMap,
          parentOid: baselineOid,
          message: `Exam submission freeze for exam ${examId}, attempt ${claimResult.attemptId}`,
          author: { kind: "student", userId },
        });
      } catch (err: unknown) {
        if (err instanceof ImmutableRefError) {
          const raced = dbManager.read((db) => {
            return db
              .prepare(
                "SELECT id, state, frozen_commit_oid, receipt_sha256 FROM exam_attempts WHERE id = ?",
              )
              .get(claimResult.attemptId) as
              | {
                  id: number;
                  state: string;
                  frozen_commit_oid: string | null;
                  receipt_sha256: string | null;
                }
              | undefined;
          });
          if (
            raced !== undefined &&
            raced.state === "frozen" &&
            raced.frozen_commit_oid !== null &&
            raced.receipt_sha256 !== null
          ) {
            return reply.code(200).send({
              attemptId: String(raced.id),
              state: "frozen",
              frozenCommitOid: raced.frozen_commit_oid,
              receiptSha256: raced.receipt_sha256,
            });
          }
          return reply.code(409).send({
            code: "attempt_already_frozen",
            message: "Exam attempt has already been frozen",
          });
        }
        throw err;
      }

      const receiptSha256 = frozenCommit.receiptSha256!;
      const frozenNowIso = new Date().toISOString();

      // Step 3 (short writeTx): finalize frozen metadata & unlock session.
      dbManager.writeTx((db) => {
        db.prepare(
          `INSERT OR IGNORE INTO snapshots (
             workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
             changed_files, created_at
           ) VALUES (?, 'refs/oide/exam-frozen', ?, ?, ?, 'exam_submit', ?, ?, ?)`,
        ).run(
          claimResult.workspaceId,
          frozenCommit.oid,
          baselineOid,
          frozenCommit.treeOid,
          `Exam submission freeze for exam ${examId}`,
          claimResult.wsFiles.length,
          frozenNowIso,
        );

        db.prepare(
          `UPDATE exam_attempts
              SET state = 'frozen',
                  frozen_at = ?,
                  frozen_commit_oid = ?,
                  receipt_sha256 = ?,
                  updated_at = ?
            WHERE id = ?`,
        ).run(
          frozenNowIso,
          frozenCommit.oid,
          receiptSha256,
          frozenNowIso,
          claimResult.attemptId,
        );

        db.prepare(
          "UPDATE sessions SET exam_lock_attempt_id = NULL WHERE id = ?",
        ).run(authCtx.sessionIdHash);

        db.prepare(
          `INSERT INTO exam_events (attempt_id, kind, at, commit_oid, detail_json)
           VALUES (?, 'submitted', ?, ?, ?)`,
        ).run(
          claimResult.attemptId,
          frozenNowIso,
          frozenCommit.oid,
          JSON.stringify({ receiptSha256 }),
        );
      }, "exams:submit-freeze");

      return reply.code(200).send({
        attemptId: String(claimResult.attemptId),
        state: "frozen",
        frozenCommitOid: frozenCommit.oid,
        receiptSha256,
      });
    },
  );

  // PUT /api/v2/exams/:examId/attempts/:attemptId/grade — Teacher sets/updates attempt score (NEVER auto-pushes!).
  app.put(
    `${OIDE_API_PREFIX}/exams/:examId/attempts/:attemptId/grade`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: GradeExamAttemptRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string; attemptId: string };
      const examId = parsePositiveIntId(params.examId);
      const attemptId = parsePositiveIntId(params.attemptId);
      if (examId === null || attemptId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid examId or attemptId",
        });
      }

      const body = request.body as GradeExamAttemptRequest;
      if (
        !Number.isFinite(body.points) ||
        !Number.isFinite(body.pointsMax) ||
        body.points > body.pointsMax
      ) {
        return reply.code(400).send({
          code: "invalid_score",
          message: "points must be between 0 and pointsMax",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to grade attempts in this exam",
        });
      }

      const nowIso = new Date().toISOString();
      const gradableStates = new Set([
        "submitted",
        "frozen",
        "checking",
        "checked",
        "sent",
        "error",
      ]);
      if (exam.state === "collecting" || exam.state === "closed") {
        gradableStates.add("writing");
      }

      const txResult = dbManager.writeTx((db) => {
        const attempt = db
          .prepare(
            `SELECT id, state, workspace_id, result_message
               FROM exam_attempts
              WHERE id = ? AND exam_id = ?`,
          )
          .get(attemptId, examId) as
          | {
              id: number;
              state: string;
              workspace_id: number | null;
              result_message: string | null;
            }
          | undefined;

        if (attempt === undefined) {
          return { kind: "not_found" as const };
        }
        if (!gradableStates.has(attempt.state)) {
          return { kind: "not_gradable" as const, state: attempt.state };
        }

        const nextMessage =
          body.message !== undefined ? body.message.trim() : attempt.result_message;

        db.prepare(
          `UPDATE exam_attempts
              SET state = 'checked',
                  check_generation = check_generation + 1,
                  checked_at = ?,
                  result_points = ?,
                  result_points_max = ?,
                  result_message = ?,
                  released_at = NULL,
                  error_text = NULL,
                  updated_at = ?
            WHERE id = ? AND exam_id = ?`,
        ).run(
          nowIso,
          body.points,
          body.pointsMax,
          nextMessage !== null && nextMessage.length > 0 ? nextMessage : null,
          nowIso,
          attemptId,
          examId,
        );

        // Freeze the exam workspace and lift any session lock when grading an unsubmitted writing attempt.
        if (attempt.state === "writing") {
          if (attempt.workspace_id !== null) {
            db.prepare(
              "UPDATE workspaces SET is_readonly = 1, updated_at = ? WHERE id = ?",
            ).run(nowIso, attempt.workspace_id);
          }
          db.prepare(
            "UPDATE sessions SET exam_lock_attempt_id = NULL WHERE exam_lock_attempt_id = ?",
          ).run(attempt.id);
        }

        // Discard any unsent or failed outbox rows from previous grading revisions so they can
        // never be retried or transmitted over this new, unreleased score.
        purgeUnsentAttemptOutboxEntries(db, attempt.id);

        return {
          kind: "ok" as const,
          checkedAt: nowIso,
          message:
            nextMessage !== null && nextMessage.length > 0 ? nextMessage : undefined,
        };
      }, "exams:grade-attempt");

      if (txResult.kind === "not_found") {
        return reply.code(404).send({
          code: "attempt_not_found",
          message: "Exam attempt not found",
        });
      }
      if (txResult.kind === "not_gradable") {
        return reply.code(409).send({
          code: "attempt_not_gradable",
          message: `Cannot grade attempt in state '${txResult.state}'`,
        });
      }

      return reply.code(200).send({
        attemptId: String(attemptId),
        examId: String(examId),
        state: "checked",
        resultPoints: body.points,
        resultPointsMax: body.pointsMax,
        ...(txResult.message !== undefined ? { resultMessage: txResult.message } : {}),
        checkedAt: txResult.checkedAt,
        releasedAt: null,
      });
    },
  );

  // POST /api/v2/exams/:examId/grades/release — Explicit teacher gate: releases grades & enqueues LTI passback.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/grades/release`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: Type.Optional(ReleaseExamGradesRequestSchema),
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to release grades for this exam",
        });
      }

      const body = (request.body ?? {}) as ReleaseExamGradesRequest;
      let parsedAttemptIds: number[] | undefined;
      if (body.attemptIds !== undefined) {
        parsedAttemptIds = [];
        for (const rawId of body.attemptIds) {
          const parsed = parsePositiveIntId(rawId);
          if (parsed === null) {
            return reply.code(400).send({
              code: "invalid_attempt_id",
              message: `Invalid attemptId '${rawId}'`,
            });
          }
          parsedAttemptIds.push(parsed);
        }
      }

      const released = releaseExamAttemptGrades(dbManager, {
        examId,
        ...(parsedAttemptIds !== undefined
          ? { attemptIds: parsedAttemptIds }
          : {}),
      });

      if (released.enqueuedCount > 0) {
        gradeOutboxWorker?.scheduleImmediateDrain();
      }

      return reply.code(200).send({
        examId: String(examId),
        ...released,
      });
    },
  );

  // GET /api/v2/exams/:examId/grades/outbox — Inspect LMS grade delivery queue & failure reasons.
  app.get(
    `${OIDE_API_PREFIX}/exams/:examId/grades/outbox`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to inspect grade passback outbox for this exam",
        });
      }

      const outbox = listExamOutboxEntries(dbManager, examId);
      return reply.code(200).send({
        examId: String(examId),
        summary: outbox.summary,
        items: outbox.items,
      });
    },
  );

  // POST /api/v2/exams/:examId/grades/outbox/:outboxId/retry — Requeue one failed outbox item.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/grades/outbox/:outboxId/retry`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string; outboxId: string };
      const examId = parsePositiveIntId(params.examId);
      const outboxId = parsePositiveIntId(params.outboxId);
      if (examId === null || outboxId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid examId or outboxId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to retry grade passback for this exam",
        });
      }

      const result = retryExamOutboxEntry(dbManager, examId, outboxId);
      if (result.kind === "not_found") {
        return reply.code(404).send({
          code: "outbox_entry_not_found",
          message: "Grade outbox entry not found for this exam",
        });
      }
      if (result.kind === "already_sent") {
        return reply.code(409).send({
          code: "outbox_already_sent",
          message: "Grade has already been delivered to the LMS",
        });
      }
      if (result.kind === "in_progress") {
        return reply.code(409).send({
          code: "outbox_in_progress",
          message: "Grade delivery is currently in progress",
        });
      }
      if (result.kind === "stale") {
        return reply.code(409).send({
          code: "outbox_entry_stale",
          message:
            "This outbox entry belongs to an older or unreleased grading revision and cannot be retried",
        });
      }

      gradeOutboxWorker?.scheduleImmediateDrain();
      return reply.code(200).send({
        retried: true,
        outboxId: result.outboxId,
        status: "pending",
      });
    },
  );

  // POST /api/v2/exams/:examId/grades/outbox/retry-failed — Requeue all failed/retryable items for an exam.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/grades/outbox/retry-failed`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to retry grade passback for this exam",
        });
      }

      const { retriedIds } = retryFailedExamOutboxEntries(dbManager, examId);
      if (retriedIds.length > 0) {
        gradeOutboxWorker?.scheduleImmediateDrain();
      }
      return reply.code(200).send({
        examId: String(examId),
        retriedCount: retriedIds.length,
        retriedIds,
      });
    },
  );

  // POST /api/v2/exams/:examId/export — Build Ed25519-signed Klausur ZIP archive & store in CAS.
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/export`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const examData = dbManager.read((db) => {
        const exam = db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
        if (exam === undefined) {
          return undefined;
        }
        const course = db
          .prepare("SELECT slug FROM courses WHERE id = ?")
          .get(exam.course_id) as { slug: string } | undefined;
        const attempts = db
          .prepare(
            `SELECT ea.id, ea.user_id, u.username, u.display_name,
                    ea.state, ea.variant, ea.workspace_id,
                    ea.allowance_minutes, ea.started_at, ea.deadline_at,
                    ea.submitted_at, ea.frozen_at, ea.frozen_commit_oid, ea.receipt_sha256
               FROM exam_attempts ea
               JOIN users u ON u.id = ea.user_id
              WHERE ea.exam_id = ? AND ea.state != 'waiting'
              ORDER BY ea.id ASC`,
          )
          .all(examId) as Array<{
          id: number;
          user_id: number;
          username: string;
          display_name: string;
          state: string;
          variant: string;
          workspace_id: number | null;
          allowance_minutes: number;
          started_at: string | null;
          deadline_at: string | null;
          submitted_at: string | null;
          frozen_at: string | null;
          frozen_commit_oid: string | null;
          receipt_sha256: string | null;
        }>;
        return { exam, courseSlug: course?.slug ?? `course-${exam.course_id}`, attempts };
      });

      if (examData === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (
        !canManageCourse(
          dbManager,
          principal,
          examData.exam.course_id,
          examData.exam.school_id,
        )
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to export this exam",
        });
      }

      // Read frozen files from GitObjectStore outside writeTx. Without a recorded commit the saved
      // files count: a frozen ref alone may be left over from another workspace after a restore.
      const archiveAttempts: ExamArchiveAttemptInput[] = [];
      for (const a of examData.attempts) {
        let files = new Map<string, Buffer>();
        if (a.workspace_id !== null) {
          if (a.frozen_commit_oid !== null) {
            files = await gitStore.readCommitFiles(a.workspace_id, a.frozen_commit_oid);
          } else {
            const dbFiles = dbManager.read((db) => {
              return db
                .prepare(
                  "SELECT path, content_text FROM workspace_files WHERE workspace_id = ? AND is_hidden_test = 0 ORDER BY path ASC",
                )
                .all(a.workspace_id) as Array<{
                path: string;
                content_text: string;
              }>;
            });
            for (const f of dbFiles) {
              files.set(f.path, Buffer.from(f.content_text, "utf8"));
            }
          }
        }

        archiveAttempts.push({
          attemptId: a.id,
          userId: a.user_id,
          username: a.username,
          displayName: a.display_name.length > 0 ? a.display_name : a.username,
          state: a.state,
          variant: a.variant,
          allowanceMinutes: a.allowance_minutes,
          startedAt: a.started_at,
          deadlineAt: a.deadline_at,
          submittedAt: a.submitted_at,
          frozenAt: a.frozen_at,
          frozenCommitOid: a.frozen_commit_oid,
          receiptSha256: a.receipt_sha256,
          files,
        });
      }

      const keypair = ensureExamSigningKeypair(dbManager);
      const exportedAt = new Date().toISOString();
      const built = buildExamArchive({
        examId: examData.exam.id,
        courseId: examData.exam.course_id,
        courseSlug: examData.courseSlug,
        title: examData.exam.title,
        kind: examData.exam.kind,
        examMode: examData.exam.exam_mode,
        state: examData.exam.state,
        durationMinutes: examData.exam.duration_minutes,
        exportedAt,
        attempts: archiveAttempts,
        keypair,
      });

      // Store ZIP in CAS (0 BLOBs in SQLite!).
      const blobRecord = await casStore.put(built.zipBuffer, {
        mimeType: "application/zip",
      });

      const userId = Number.parseInt(principal.userId, 10);
      const exportId = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT INTO exam_exports (
               exam_id, export_kind, blob_sha256, manifest_sha256,
               signature_ed25519, attempt_count, exported_by
             ) VALUES (?, 'archive_zip', ?, ?, ?, ?, ?)`,
          )
          .run(
            examId,
            blobRecord.sha256,
            built.manifestSha256,
            built.signatureEd25519,
            built.attemptCount,
            userId,
          );
        return Number(res.lastInsertRowid);
      }, "exams:record-export");

      return reply.code(201).send({
        exportId: String(exportId),
        blobSha256: blobRecord.sha256,
        manifestSha256: built.manifestSha256,
        signatureEd25519: built.signatureEd25519,
        publicKeyPem: built.publicKeyPem,
        attemptCount: built.attemptCount,
      });
    },
  );

  // POST /api/v2/exams/:examId/exports/:exportId/confirm — Confirms archive_zip (unlocks Klausur delete guards).
  app.post(
    `${OIDE_API_PREFIX}/exams/:examId/exports/:exportId/confirm`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string; exportId: string };
      const examId = parsePositiveIntId(params.examId);
      const exportId = parsePositiveIntId(params.exportId);
      if (examId === null || exportId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid examId or exportId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to confirm exam exports",
        });
      }

      const nowIso = new Date().toISOString();
      const confirmedAt = dbManager.writeTx((db) => {
        const existing = db
          .prepare(
            "SELECT id, confirmed_at FROM exam_exports WHERE id = ? AND exam_id = ?",
          )
          .get(exportId, examId) as
          | { id: number; confirmed_at: string | null }
          | undefined;
        if (existing === undefined) {
          return null;
        }
        if (existing.confirmed_at !== null) {
          return existing.confirmed_at;
        }
        db.prepare(
          "UPDATE exam_exports SET confirmed_at = ? WHERE id = ?",
        ).run(nowIso, exportId);
        return nowIso;
      }, "exams:confirm-export");

      if (confirmedAt === null) {
        return reply.code(404).send({
          code: "export_not_found",
          message: "Exam export not found",
        });
      }

      return reply.code(200).send({
        exportId: String(exportId),
        examId: String(examId),
        confirmedAt,
      });
    },
  );

  // GET /api/v2/exams/:examId/exports/:exportId/download — Streams signed ZIP archive from CAS.
  app.get(
    `${OIDE_API_PREFIX}/exams/:examId/exports/:exportId/download`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string; exportId: string };
      const examId = parsePositiveIntId(params.examId);
      const exportId = parsePositiveIntId(params.exportId);
      if (examId === null || exportId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid examId or exportId",
        });
      }

      const record = dbManager.read((db) => {
        const exam = db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
        if (exam === undefined) {
          return undefined;
        }
        const exp = db
          .prepare(
            "SELECT id, blob_sha256 FROM exam_exports WHERE id = ? AND exam_id = ?",
          )
          .get(exportId, examId) as
          | { id: number; blob_sha256: string }
          | undefined;
        return { exam, exp };
      });

      if (record === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (
        !canManageCourse(
          dbManager,
          principal,
          record.exam.course_id,
          record.exam.school_id,
        )
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to download exam exports",
        });
      }

      if (record.exp === undefined) {
        return reply.code(404).send({
          code: "export_not_found",
          message: "Exam export not found",
        });
      }

      const { data } = await casStore.get(record.exp.blob_sha256);
      return reply
        .code(200)
        .header("Content-Type", "application/zip")
        .header(
          "Content-Disposition",
          `attachment; filename="exam-${examId}-export-${exportId}.zip"`,
        )
        .header("Cache-Control", "no-store")
        .send(data);
    },
  );

  // DELETE /api/v2/exams/:examId — Blocked with HTTP 409 by SQLite trigger for unconfirmed Klausur!
  app.delete(
    `${OIDE_API_PREFIX}/exams/:examId`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { examId: string };
      const examId = parsePositiveIntId(params.examId);
      if (examId === null) {
        return reply.code(400).send({
          code: "invalid_exam_id",
          message: "Invalid examId",
        });
      }

      const exam = dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM exams WHERE id = ?")
          .get(examId) as unknown as ExamRow | undefined;
      });
      if (exam === undefined) {
        return reply.code(404).send({
          code: "exam_not_found",
          message: "Exam not found",
        });
      }

      const principal = request.authContext!.principal;
      if (!canManageCourse(dbManager, principal, exam.course_id, exam.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to delete this exam",
        });
      }

      try {
        dbManager.writeTx((db) => {
          db.prepare("DELETE FROM exams WHERE id = ?").run(examId);
        }, "exams:delete");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("KLAUSUR_")) {
          return reply.code(409).send({
            code: "klausur_delete_blocked",
            message:
              "Klausur exam cannot be deleted until an archive_zip export has been confirmed",
          });
        }
        throw err;
      }

      return reply.code(204).send();
    },
  );
}
