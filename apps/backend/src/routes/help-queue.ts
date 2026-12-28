import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  ModuleKindSchema,
  OIDE_API_PREFIX,
  type ModuleKind,
  type Principal,
  type RealtimeEvent,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import {
  HelpQueueCapacityError,
  MAX_HELP_NOTE_LENGTH,
  type HelpQueueService,
} from "../realtime/help-queue.js";

const HelpTopicTagSchema = Type.Union([
  Type.Literal("syntax"),
  Type.Literal("logic"),
  Type.Literal("pointers"),
  Type.Literal("sql"),
  Type.Literal("understanding"),
  Type.Literal("other"),
]);

const RaiseHandBodySchema = Type.Object(
  {
    topicTag: HelpTopicTagSchema,
    note: Type.Optional(Type.String({ maxLength: MAX_HELP_NOTE_LENGTH })),
    workspaceId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
type RaiseHandBody = Static<typeof RaiseHandBodySchema>;

const UpdateHelpRequestBodySchema = Type.Object(
  {
    status: Type.Union([Type.Literal("claimed"), Type.Literal("resolved")]),
  },
  { additionalProperties: false },
);
type UpdateHelpRequestBody = Static<typeof UpdateHelpRequestBodySchema>;

const HelpRequestItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    courseId: Type.String({ minLength: 1 }),
    studentUserId: Type.String({ minLength: 1 }),
    studentDisplayName: Type.String({ minLength: 1 }),
    topicTag: HelpTopicTagSchema,
    note: Type.Optional(Type.String({ maxLength: MAX_HELP_NOTE_LENGTH })),
    workspaceId: Type.Optional(Type.String({ minLength: 1 })),
    workspaceKind: Type.Optional(ModuleKindSchema),
    status: Type.Union([
      Type.Literal("open"),
      Type.Literal("claimed"),
      Type.Literal("resolved"),
    ]),
    claimedByUserId: Type.Optional(Type.String({ minLength: 1 })),
    claimedByDisplayName: Type.Optional(Type.String({ minLength: 1 })),
    createdAt: Type.String({ minLength: 1 }),
    updatedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const OwnHelpRequestResponseSchema = Type.Object(
  {
    request: Type.Union([
      Type.Null(),
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          status: Type.Union([Type.Literal("open"), Type.Literal("claimed")]),
          topicTag: HelpTopicTagSchema,
          note: Type.Optional(Type.String({ maxLength: MAX_HELP_NOTE_LENGTH })),
          position: Type.Optional(Type.Integer({ minimum: 1 })),
        },
        { additionalProperties: false },
      ),
    ]),
  },
  { additionalProperties: false },
);

const HelpClusterAlertSchema = Type.Object(
  {
    topicTag: HelpTopicTagSchema,
    count: Type.Integer({ minimum: 1 }),
    messageDe: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const CourseHelpQueueResponseSchema = Type.Object(
  {
    requests: Type.Array(HelpRequestItemSchema),
    clusterAlerts: Type.Array(HelpClusterAlertSchema),
  },
  { additionalProperties: false },
);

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

function isEnrolledInCourse(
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
  if (isSchoolAdminInSchool(principal, courseSchoolId)) {
    return true;
  }
  const userId = Number.parseInt(principal.userId, 10);
  return dbManager.read((db) => {
    const row = db
      .prepare(
        "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
      )
      .get(courseId, userId) as { ok: number } | undefined;
    return row !== undefined;
  });
}

function canManageCourseHelpQueue(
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
        mem.role === "substitute" ||
        mem.role === "tutor")
    );
  });
}

function publishCourseHelpSignal(
  broker: RealtimeBroker,
  courseId: number,
  activeCount: number,
  clusterAlertCount: number,
): void {
  // Publish aggregate-only signal (zero student PII or notes) on course:<courseId>.
  // Staff clients re-fetch the full queue via staff-only GET /help-requests.
  const event = {
    type: "help.queue_updated",
    courseId: String(courseId),
    activeCount,
    clusterAlertCount,
  } as unknown as RealtimeEvent;
  broker.publish(`course:${courseId}`, event);
}

export interface RegisterHelpQueueRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly broker: RealtimeBroker;
  readonly helpQueueService: HelpQueueService;
}

export function registerHelpQueueRoutes(
  app: FastifyInstance,
  options: RegisterHelpQueueRoutesOptions,
): void {
  const { dbManager, broker, helpQueueService } = options;

  // POST /api/v2/courses/:courseId/help-requests (Zone 1 IDE — enrolled student raises hand)
  app.post(
    `${OIDE_API_PREFIX}/courses/:courseId/help-requests`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
          csrfRequired: true,
        },
      },
      schema: {
        body: RaiseHandBodySchema,
        response: {
          200: HelpRequestItemSchema,
          201: HelpRequestItemSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          429: ApiErrorSchema,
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
      if (!isEnrolledInCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      const body = request.body as RaiseHandBody;

      let validatedWorkspace:
        | { readonly workspaceId: string; readonly workspaceKind: ModuleKind }
        | undefined;
      if (body.workspaceId !== undefined) {
        const parsedWorkspaceId = parsePositiveIntId(body.workspaceId);
        if (parsedWorkspaceId === null) {
          return reply.code(400).send({
            code: "invalid_workspace_id",
            message: "Invalid workspaceId",
          });
        }
        const userId = Number.parseInt(principal.userId, 10);
        const ws = dbManager.read((db) => {
          return db
            .prepare(
              "SELECT id, owner_id, course_id, kind FROM workspaces WHERE id = ?",
            )
            .get(parsedWorkspaceId) as
            | { id: number; owner_id: number; course_id: number | null; kind: ModuleKind }
            | undefined;
        });
        if (
          ws === undefined ||
          ws.owner_id !== userId ||
          ws.course_id !== course.id
        ) {
          return reply.code(403).send({
            code: "forbidden",
            message: "Workspace does not belong to this student in this course",
          });
        }
        validatedWorkspace = { workspaceId: String(ws.id), workspaceKind: ws.kind };
      }

      try {
        const result = helpQueueService.raiseHand({
          courseId: String(course.id),
          studentUserId: principal.userId,
          studentDisplayName: principal.displayName,
          topicTag: body.topicTag,
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...validatedWorkspace,
        });

        const snapshot = helpQueueService.listCourseQueue(String(course.id));
        publishCourseHelpSignal(
          broker,
          course.id,
          snapshot.requests.length,
          result.clusterAlerts.length,
        );

        return reply.code(result.updated ? 200 : 201).send(result.request);
      } catch (err: unknown) {
        if (err instanceof HelpQueueCapacityError) {
          return reply.code(429).send({
            code: err.code,
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  // GET /api/v2/courses/:courseId/help-requests/mine (Zone 1 IDE — status of the own request)
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/help-requests/mine`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: OwnHelpRequestResponseSchema,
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
      if (!isEnrolledInCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      return reply.code(200).send({
        request: helpQueueService.getOwnRequest(String(course.id), principal.userId),
      });
    },
  );

  // DELETE /api/v2/courses/:courseId/help-requests/mine (Zone 1 IDE — student lowers own hand)
  app.delete(
    `${OIDE_API_PREFIX}/courses/:courseId/help-requests/mine`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
          csrfRequired: true,
        },
      },
      schema: {
        response: {
          200: Type.Object(
            {
              removed: Type.Boolean(),
            },
            { additionalProperties: false },
          ),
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
      if (!isEnrolledInCourse(dbManager, principal, course.id, course.school_id)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not enrolled in this course",
        });
      }

      const result = helpQueueService.lowerHand(
        String(course.id),
        principal.userId,
      );

      if (result.removed) {
        const snapshot = helpQueueService.listCourseQueue(String(course.id));
        publishCourseHelpSignal(
          broker,
          course.id,
          snapshot.requests.length,
          result.clusterAlerts.length,
        );
      }

      return reply.code(200).send({ removed: result.removed });
    },
  );

  // GET /api/v2/courses/:courseId/help-requests (Zone 2 Control — staff only!)
  app.get(
    `${OIDE_API_PREFIX}/courses/:courseId/help-requests`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        response: {
          200: CourseHelpQueueResponseSchema,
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
      if (
        !canManageCourseHelpQueue(dbManager, principal, course.id, course.school_id)
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to inspect this course's help queue",
        });
      }

      const snapshot = helpQueueService.listCourseQueue(String(course.id));
      return reply.code(200).send(snapshot);
    },
  );

  // PATCH /api/v2/courses/:courseId/help-requests/:requestId (Zone 2 Control — staff claims/resolves)
  app.patch(
    `${OIDE_API_PREFIX}/courses/:courseId/help-requests/:requestId`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
          csrfRequired: true,
        },
      },
      schema: {
        body: UpdateHelpRequestBodySchema,
        response: {
          200: Type.Object(
            {
              request: HelpRequestItemSchema,
              clusterAlerts: Type.Array(HelpClusterAlertSchema),
            },
            { additionalProperties: false },
          ),
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { courseId: string; requestId: string };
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
      if (
        !canManageCourseHelpQueue(dbManager, principal, course.id, course.school_id)
      ) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to update this course's help queue",
        });
      }

      const body = request.body as UpdateHelpRequestBody;
      const updated = helpQueueService.updateStatus({
        courseId: String(course.id),
        requestId: params.requestId,
        status: body.status,
        staffUserId: principal.userId,
        staffDisplayName: principal.displayName,
      });

      if (updated === null) {
        return reply.code(404).send({
          code: "help_request_not_found",
          message: "Help request not found in this course",
        });
      }

      const snapshot = helpQueueService.listCourseQueue(String(course.id));
      publishCourseHelpSignal(
        broker,
        course.id,
        snapshot.requests.length,
        updated.clusterAlerts.length,
      );

      return reply.code(200).send(updated);
    },
  );
}
