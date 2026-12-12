import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  AssignmentSummarySchema,
  CanonicalSlugSchema,
  CourseSummarySchema,
  CreateCourseRequestSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  PedagogicalPresetSchema,
  WorkspaceDetailSchema,
  type AssignmentSummary,
  type CourseRole,
  type CourseSummary,
  type CreateCourseRequest,
  type ModuleKind,
  type PedagogicalPreset,
  type Principal,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { GitObjectStore } from "../storage/git-object-store.js";
import { sha256Hex } from "../auth/session-service.js";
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
    starterFiles: Type.Optional(
      Type.Array(
        Type.Object(
          {
            path: Type.String({ minLength: 1, maxLength: 256 }),
            content: Type.String(),
          },
          { additionalProperties: false },
        ),
        { maxItems: 30 },
      ),
    ),
  },
  { additionalProperties: false },
);
type CreateCourseAssignmentBody = Static<
  typeof CreateCourseAssignmentBodySchema
>;

interface CourseJoinRow {
  id: number;
  slug: string;
  title: string;
  school_year: string;
  archived_at: string | null;
  updated_at: string;
  role: CourseRole;
}

interface AssignmentRow {
  id: number;
  school_id: number;
  course_id: number;
  block_slug: string;
  slug: string;
  title: string;
  kind: ModuleKind;
  preset: PedagogicalPreset;
  template_slug_ref: string | null;
  continue_from_slug: string | null;
  due_at: string | null;
  config_json: string;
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
  };
}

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

      const allowed =
        isSystemAdmin(principal) ||
        isSchoolAdminInSchool(principal, course.school_id) ||
        (course.school_id === principalSchoolId &&
          dbManager.read((db) => {
            const mem = db
              .prepare(
                "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
              )
              .get(courseId, userId) as { ok: number } | undefined;
            return mem !== undefined;
          }));

      if (!allowed) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      const rows = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT id, school_id, course_id, block_slug, slug, title, kind, preset,
                    template_slug_ref, continue_from_slug, due_at, config_json
               FROM assignments
              WHERE course_id = ?
              ORDER BY position ASC, id ASC`,
          )
          .all(courseId) as unknown as AssignmentRow[];
      });

      return reply.code(200).send(rows.map(mapAssignmentSummary));
    },
  );

  // POST /api/v2/courses/:courseId/assignments (teacher / admin)
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/assignments`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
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
          message: "Not authorized to create assignments in this course",
        });
      }

      const configJson =
        body.starterFiles !== undefined
          ? JSON.stringify({ starterFiles: body.starterFiles })
          : "{}";

      try {
        const created = dbManager.writeTx((db) => {
          const res = db
            .prepare(
              `INSERT INTO assignments (
                 school_id, course_id, block_slug, slug, title, kind,
                 preset, template_slug_ref, continue_from_slug, due_at,
                 config_json, created_by
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              course.school_id,
              courseId,
              body.blockId ?? "",
              body.slug,
              body.title,
              body.moduleKind,
              body.preset ?? "practice",
              body.templateSlug ?? null,
              body.continueFromSlug ?? null,
              body.dueAt ?? null,
              configJson,
              userId,
            );
          const assignmentId = Number(res.lastInsertRowid);
          return db
            .prepare(
              `SELECT id, school_id, course_id, block_slug, slug, title, kind, preset,
                      template_slug_ref, continue_from_slug, due_at, config_json
                 FROM assignments WHERE id = ?`,
            )
            .get(assignmentId) as unknown as AssignmentRow;
        }, "assignments:create");

        return reply.code(201).send(mapAssignmentSummary(created));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE constraint failed")) {
          return reply.code(409).send({
            code: "assignment_slug_exists",
            message: `Assignment with slug '${body.slug}' already exists in this course`,
          });
        }
        throw err;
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

      const assignment = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT id, school_id, course_id, block_slug, slug, title, kind, preset,
                    template_slug_ref, continue_from_slug, due_at, config_json
               FROM assignments WHERE id = ?`,
          )
          .get(assignmentId) as unknown as AssignmentRow | undefined;
      });

      if (assignment === undefined) {
        return reply.code(404).send({
          code: "assignment_not_found",
          message: "Assignment not found",
        });
      }

      const principalSchoolId = Number.parseInt(principal.schoolId, 10);
      const isEnrolled =
        isSystemAdmin(principal) ||
        isSchoolAdminInSchool(principal, assignment.school_id) ||
        (assignment.school_id === principalSchoolId &&
          dbManager.read((db) => {
            const mem = db
              .prepare(
                "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
              )
              .get(assignment.course_id, userId) as { ok: number } | undefined;
            return mem !== undefined;
          }));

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

      // Extract starter files from assignment config_json or fallback defaults.
      let starterFiles = defaultStarterFiles(assignment.kind);
      try {
        const parsedConfig = JSON.parse(assignment.config_json) as {
          starterFiles?: Array<{ path: string; content: string }>;
        };
        if (
          Array.isArray(parsedConfig.starterFiles) &&
          parsedConfig.starterFiles.length > 0
        ) {
          starterFiles = parsedConfig.starterFiles;
        }
      } catch {
        // Use default starter files.
      }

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
}
