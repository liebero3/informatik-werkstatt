import type { FastifyInstance, FastifyReply } from "fastify";
import { Type } from "typebox";
import {
  CollabHandoverRespondRequestSchema,
  CollabJoinRequestSchema,
  CollabPresenceRequestSchema,
  CollabPushUpdatesRequestSchema,
  CollabRoleUpdateRequestSchema,
  CollabSessionNoteRequestSchema,
  OIDE_API_PREFIX,
  type CollabHandoverRespondRequest,
  type CollabJoinRequest,
  type CollabPresenceRequest,
  type CollabPushUpdatesRequest,
  type CollabRoleUpdateRequest,
  type CollabSessionNoteRequest,
  type Principal,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  CollabError,
  type CollabAuthority,
} from "../realtime/collab-authority.js";

const STRICT_POSITIVE_INT_RE = /^\d+$/;

const STAFF_COURSE_ROLES: ReadonlySet<string> = new Set([
  "teacher",
  "co_teacher",
  "tutor",
  "substitute",
]);

export interface RegisterCollabRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly collabAuthority: CollabAuthority;
}

interface WorkspaceCollabAccessRow {
  readonly id: number;
  readonly owner_id: number;
  readonly course_id: number | null;
  readonly assignment_id: number | null;
  readonly exam_attempt_id: number | null;
  readonly is_readonly: number;
  readonly owner_school_id: number;
  readonly assignment_preset: string | null;
  readonly course_school_id: number | null;
}

interface AuthorizedCollabContext {
  readonly workspaceId: number;
  readonly userId: number;
  readonly isWorkspaceOwner: boolean;
  readonly isTeacherGuest: boolean;
}

function parsePositiveIntId(raw: string): number | null {
  if (!STRICT_POSITIVE_INT_RE.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function sendCollabError(reply: FastifyReply, err: unknown) {
  if (err instanceof CollabError) {
    return reply.code(err.statusCode).send({
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  throw err;
}

/**
 * Enforces Exam-Mode Hard Lockdown (FAIL-CLOSED) and strict School + Course
 * isolation for every collaborative workspace endpoint.
 */
function authorizeCollabAccess(
  dbManager: DatabaseManager,
  principal: Principal,
  workspaceId: number,
):
  | { readonly ok: true; readonly ctx: AuthorizedCollabContext }
  | { readonly ok: false; readonly statusCode: number; readonly code: string; readonly message: string } {
  // 1. Fail-closed Principal / Session Exam Lock check (before any DB access).
  if (
    principal.examLockAttemptId !== undefined ||
    principal.sessionScope.kind === "exam_only"
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: "exam_collab_forbidden",
      message: "Collaboration is strictly forbidden during an exam session",
    };
  }

  const userId = parsePositiveIntId(principal.userId);
  const principalSchoolId = parsePositiveIntId(principal.schoolId);
  if (userId === null || principalSchoolId === null) {
    return {
      ok: false,
      statusCode: 403,
      code: "collab_forbidden",
      message: "Invalid principal identity",
    };
  }

  // 1b. Fail-closed DB check: block ANY user with an active writing exam attempt
  // (even across separate sessions/tabs before workspace ownership is checked).
  const activeExamAttempt = dbManager.read((db) => {
    return db
      .prepare(
        `SELECT 1 AS ok
           FROM exam_attempts
          WHERE user_id = ? AND state = 'writing'
          LIMIT 1`,
      )
      .get(userId) as { ok: number } | undefined;
  });
  if (activeExamAttempt !== undefined) {
    return {
      ok: false,
      statusCode: 403,
      code: "exam_collab_forbidden",
      message: "Collaboration is strictly forbidden during an active exam attempt",
    };
  }

  const row = dbManager.read((db) => {
    return db
      .prepare(
        `SELECT w.id,
                w.owner_id,
                w.course_id,
                w.assignment_id,
                w.exam_attempt_id,
                w.is_readonly,
                u.school_id AS owner_school_id,
                a.preset AS assignment_preset,
                c.school_id AS course_school_id
           FROM workspaces w
           JOIN users u ON u.id = w.owner_id
           LEFT JOIN assignments a ON a.id = w.assignment_id
           LEFT JOIN courses c ON c.id = w.course_id
          WHERE w.id = ? AND w.is_folder = 0`,
      )
      .get(workspaceId) as WorkspaceCollabAccessRow | undefined;
  });

  if (row === undefined) {
    return {
      ok: false,
      statusCode: 404,
      code: "workspace_not_found",
      message: `Workspace ${workspaceId} not found`,
    };
  }

  // 2. Fail-closed Workspace / Assignment / Read-Only Exam Lockdown.
  if (
    row.exam_attempt_id !== null ||
    row.assignment_preset === "exam" ||
    row.is_readonly === 1
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: "exam_collab_forbidden",
      message:
        "Collaboration is strictly forbidden for exam or read-only workspaces",
    };
  }

  // 3. Strict School Isolation.
  if (
    row.owner_school_id !== principalSchoolId ||
    (row.course_school_id !== null && row.course_school_id !== principalSchoolId)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: "collab_school_forbidden",
      message: "Collaboration is restricted to members of the same school",
    };
  }

  const isWorkspaceOwner = row.owner_id === userId;

  // 4. Strict Course Isolation.
  if (row.course_id === null) {
    if (!isWorkspaceOwner) {
      return {
        ok: false,
        statusCode: 403,
        code: "collab_course_forbidden",
        message: "Only course workspaces may be shared with collaborators",
      };
    }
    return {
      ok: true,
      ctx: {
        workspaceId,
        userId,
        isWorkspaceOwner: true,
        isTeacherGuest: false,
      },
    };
  }

  const membership = dbManager.read((db) => {
    return db
      .prepare(
        `SELECT role
           FROM course_memberships
          WHERE course_id = ? AND user_id = ?`,
      )
      .get(row.course_id!, userId) as { role: string } | undefined;
  });

  if (membership === undefined) {
    return {
      ok: false,
      statusCode: 403,
      code: "collab_course_forbidden",
      message: "Collaboration is restricted to members of the same course",
    };
  }

  const isTeacherGuest =
    !isWorkspaceOwner && STAFF_COURSE_ROLES.has(membership.role);

  return {
    ok: true,
    ctx: {
      workspaceId,
      userId,
      isWorkspaceOwner,
      isTeacherGuest,
    },
  };
}

export function registerCollabRoutes(
  app: FastifyInstance,
  options: RegisterCollabRoutesOptions,
): void {
  const { dbManager, collabAuthority } = options;

  // POST /api/v2/workspaces/:wsId/collab/join
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/join`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: Type.Optional(CollabJoinRequestSchema),
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      const body = (request.body ?? {}) as CollabJoinRequest;
      try {
        const result = collabAuthority.join({
          workspaceId: wsId,
          userId: auth.ctx.userId,
          displayName: principal.displayName,
          isTeacherGuest: auth.ctx.isTeacherGuest,
          isWorkspaceOwner: auth.ctx.isWorkspaceOwner,
          ...(body.preferredRole !== undefined
            ? { preferredRole: body.preferredRole }
            : {}),
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/leave
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/leave`,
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
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      try {
        const result = await collabAuthority.leave(wsId, auth.ctx.userId);
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/role
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/role`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CollabRoleUpdateRequestSchema,
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      if (!auth.ctx.isWorkspaceOwner && !auth.ctx.isTeacherGuest) {
        return reply.code(403).send({
          code: "collab_role_switch_forbidden",
          message:
            "Only the workspace owner or course teacher can switch collaborator roles",
        });
      }

      const body = request.body as CollabRoleUpdateRequest;
      const targetUserId = parsePositiveIntId(body.targetUserId);
      if (targetUserId === null) {
        return reply.code(400).send({
          code: "invalid_target_user_id",
          message: "Invalid targetUserId",
        });
      }

      try {
        const result = collabAuthority.updateRole({
          workspaceId: wsId,
          targetUserId,
          role: body.role,
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // GET /api/v2/workspaces/:wsId/collab/files/:fileId/state
  app.get(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/files/:fileId/state`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        querystring: Type.Object({
          since: Type.Optional(Type.String({ pattern: STRICT_POSITIVE_INT_RE.source, maxLength: 15 })),
        }),
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string; fileId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const fileId = parsePositiveIntId(params.fileId);
      if (wsId === null || fileId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or fileId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      // Require active collaborator membership (or workspace owner / course staff) to read file state.
      if (
        !auth.ctx.isWorkspaceOwner &&
        !auth.ctx.isTeacherGuest &&
        !collabAuthority.isActiveCollaborator(wsId, auth.ctx.userId)
      ) {
        return reply.code(403).send({
          code: "collab_not_joined",
          message: "Join the collaboration session before reading file state",
        });
      }

      try {
        const { since } = request.query as { since?: string };
        const state = collabAuthority.getFileState(wsId, fileId, {
          isStaff: auth.ctx.isTeacherGuest,
          ...(since !== undefined ? { since: Number(since) } : {}),
        });
        return reply.code(200).send(state);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/files/:fileId/updates
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/files/:fileId/updates`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CollabPushUpdatesRequestSchema,
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string; fileId: string };
      const wsId = parsePositiveIntId(params.wsId);
      const fileId = parsePositiveIntId(params.fileId);
      if (wsId === null || fileId === null) {
        return reply.code(400).send({
          code: "invalid_id",
          message: "Invalid workspaceId or fileId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      const body = request.body as CollabPushUpdatesRequest;
      try {
        await collabAuthority.whenWritable(wsId);
        const result = collabAuthority.pushUpdates({
          workspaceId: wsId,
          fileId,
          userId: auth.ctx.userId,
          isStaff: auth.ctx.isTeacherGuest,
          clientVersion: body.version,
          updates: body.updates,
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/presence
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/presence`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CollabPresenceRequestSchema,
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      const body = request.body as CollabPresenceRequest;
      const fileId = parsePositiveIntId(body.fileId);
      if (fileId === null) {
        return reply.code(400).send({
          code: "invalid_file_id",
          message: "Invalid fileId",
        });
      }

      try {
        const result = collabAuthority.publishPresence({
          workspaceId: wsId,
          fileId,
          userId: auth.ctx.userId,
          isStaff: auth.ctx.isTeacherGuest,
          anchor: body.anchor,
          head: body.head,
          ...(body.filePath !== undefined ? { filePath: body.filePath } : {}),
          ...(body.line !== undefined ? { line: body.line } : {}),
          ...(body.column !== undefined ? { column: body.column } : {}),
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/handover/request
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/handover/request`,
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
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      try {
        const result = collabAuthority.requestHandover({
          workspaceId: wsId,
          userId: auth.ctx.userId,
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/handover/respond
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/handover/respond`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CollabHandoverRespondRequestSchema,
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      const body = request.body as CollabHandoverRespondRequest;
      let requesterUserId: number | undefined;
      if (body.requesterUserId !== undefined) {
        const parsed = parsePositiveIntId(body.requesterUserId);
        if (parsed === null) {
          return reply.code(400).send({
            code: "invalid_requester_user_id",
            message: "Invalid requesterUserId",
          });
        }
        requesterUserId = parsed;
      }

      try {
        const result = collabAuthority.respondHandover({
          workspaceId: wsId,
          actorUserId: auth.ctx.userId,
          isWorkspaceOwner: auth.ctx.isWorkspaceOwner,
          isTeacherGuest: auth.ctx.isTeacherGuest,
          accept: body.accept,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );

  // POST /api/v2/workspaces/:wsId/collab/note
  app.post(
    `${OIDE_API_PREFIX}/workspaces/:wsId/collab/note`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CollabSessionNoteRequestSchema,
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const params = request.params as { wsId: string };
      const wsId = parsePositiveIntId(params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Invalid workspaceId",
        });
      }

      const auth = authorizeCollabAccess(dbManager, principal, wsId);
      if (!auth.ok) {
        return reply.code(auth.statusCode).send({
          code: auth.code,
          message: auth.message,
        });
      }

      const body = request.body as CollabSessionNoteRequest;
      try {
        const result = collabAuthority.setSessionNote({
          workspaceId: wsId,
          userId: auth.ctx.userId,
          note: body.note,
        });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        return sendCollabError(reply, err);
      }
    },
  );
}
