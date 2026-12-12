import type { FastifyInstance } from "fastify";
import {
  AGENT_KEY_PREFIX,
  BEAMER_TOKEN_PREFIX,
  BEARER_SESSION_PREFIX,
  OIDE_API_PREFIX,
  REALTIME_TOPIC_PATTERN,
  type Principal,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import type { SessionService } from "../auth/session-service.js";
import { buildCspHeader } from "../http/security.js";
import type { RealtimeBroker } from "../realtime/broker.js";

const TOPIC_RE = new RegExp(REALTIME_TOPIC_PATTERN);
const STRICT_POSITIVE_INT_RE = /^\d+$/;
const MAX_TOPICS_PER_STREAM = 32;
const FORBIDDEN_TOKEN_QUERY_KEYS: ReadonlySet<string> = new Set([
  "token",
  "access_token",
  "bearer",
  "auth",
  "authorization",
]);

const SECRET_TOKEN_PREFIXES = [
  BEARER_SESSION_PREFIX,
  BEAMER_TOKEN_PREFIX,
  AGENT_KEY_PREFIX,
] as const;

export interface RegisterRealtimeRoutesOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly sessionService: SessionService;
  readonly broker: RealtimeBroker;
}

function parseStrictPositiveInt(raw: string): number | null {
  if (!STRICT_POSITIVE_INT_RE.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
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

function containsSecretPrefix(topic: string): boolean {
  return SECRET_TOKEN_PREFIXES.some((prefix) => topic.includes(prefix));
}

function authorizeUserTopic(
  topic: string,
  principal: Principal,
  dbManager: DatabaseManager,
  sessionService: SessionService,
): boolean {
  const colonIdx = topic.indexOf(":");
  if (colonIdx <= 0) {
    return false;
  }
  const prefix = topic.slice(0, colonIdx);
  const target = topic.slice(colonIdx + 1);
  const userId = Number.parseInt(principal.userId, 10);
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);

  if (prefix === "user") {
    const targetUserId = parseStrictPositiveInt(target);
    if (targetUserId === null) {
      return false;
    }
    if (targetUserId === userId || isSystemAdmin(principal)) {
      return true;
    }
    if (principal.schoolRole === "school_admin") {
      return dbManager.read((db) => {
        const row = db
          .prepare("SELECT school_id FROM users WHERE id = ?")
          .get(targetUserId) as { school_id: number } | undefined;
        return row !== undefined && row.school_id === principalSchoolId;
      });
    }
    return false;
  }

  if (prefix === "beamer") {
    const beamerSession = sessionService.findBeamerSessionByPublicId(target);
    if (beamerSession === null) {
      return false;
    }
    if (
      isSystemAdmin(principal) ||
      isSchoolAdminInSchool(principal, beamerSession.schoolId)
    ) {
      return true;
    }
    if (beamerSession.schoolId !== principalSchoolId) {
      return false;
    }
    return dbManager.read((db) => {
      const mem = db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(beamerSession.courseId, userId) as { role: string } | undefined;
      return (
        mem !== undefined &&
        (mem.role === "teacher" ||
          mem.role === "co_teacher" ||
          mem.role === "substitute")
      );
    });
  }

  const numericTarget = parseStrictPositiveInt(target);
  if (numericTarget === null) {
    return false;
  }

  if (prefix === "workspace") {
    if (isSystemAdmin(principal)) {
      return true;
    }
    return dbManager.read((db) => {
      const ws = db
        .prepare(
          `SELECT w.owner_id,
                  w.course_id,
                  w.exam_attempt_id,
                  w.is_readonly,
                  u.school_id AS owner_school_id,
                  a.preset AS assignment_preset
             FROM workspaces w
             JOIN users u ON u.id = w.owner_id
             LEFT JOIN assignments a ON a.id = w.assignment_id
            WHERE w.id = ?`,
        )
        .get(numericTarget) as
        | {
            owner_id: number;
            course_id: number | null;
            exam_attempt_id: number | null;
            is_readonly: number;
            owner_school_id: number;
            assignment_preset: string | null;
          }
        | undefined;
      if (ws === undefined) {
        return false;
      }

      // Check active exam lockdown BEFORE workspace ownership so a student in an
      // active exam cannot subscribe to non-exam/collab workspace feeds.
      const hasSessionExamLock =
        principal.examLockAttemptId !== undefined ||
        principal.sessionScope.kind === "exam_only";
      const activeWritingExam = db
        .prepare(
          `SELECT id
             FROM exam_attempts
            WHERE user_id = ? AND state = 'writing'
            LIMIT 1`,
        )
        .get(userId) as { id: number } | undefined;
      const hasActiveExam = hasSessionExamLock || activeWritingExam !== undefined;

      if (hasActiveExam) {
        // During an active exam, a student may only subscribe to their own active exam workspace.
        if (
          ws.owner_id === userId &&
          ws.exam_attempt_id !== null &&
          (activeWritingExam === undefined ||
            ws.exam_attempt_id === activeWritingExam.id)
        ) {
          return true;
        }
        return false;
      }

      if (ws.owner_id === userId) {
        return true;
      }
      if (isSchoolAdminInSchool(principal, ws.owner_school_id)) {
        return true;
      }
      if (ws.owner_school_id !== principalSchoolId) {
        return false;
      }
      let isCourseMember = false;
      if (ws.course_id !== null) {
        const mem = db
          .prepare(
            `SELECT role FROM course_memberships
              WHERE course_id = ? AND user_id = ?`,
          )
          .get(ws.course_id, userId) as { role: string } | undefined;
        if (mem !== undefined) {
          isCourseMember = true;
          if (
            mem.role === "teacher" ||
            mem.role === "co_teacher" ||
            mem.role === "tutor" ||
            mem.role === "substitute"
          ) {
            return true;
          }
        }
      }
      // Authorize active non-exam collaborators in the same school AND course.
      const isWorkspaceExamLocked =
        ws.exam_attempt_id !== null ||
        ws.is_readonly === 1 ||
        ws.assignment_preset === "exam";
      if (!isWorkspaceExamLocked && ws.course_id !== null && isCourseMember) {
        const collab = db
          .prepare(
            `SELECT 1 AS ok
               FROM workspace_collaborators
              WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
          )
          .get(numericTarget, userId) as { ok: number } | undefined;
        if (collab !== undefined) {
          return true;
        }
      }
      return false;
    });
  }

  if (prefix === "course") {
    if (isSystemAdmin(principal)) {
      return true;
    }
    return dbManager.read((db) => {
      const course = db
        .prepare("SELECT school_id FROM courses WHERE id = ?")
        .get(numericTarget) as { school_id: number } | undefined;
      if (course === undefined) {
        return false;
      }
      if (isSchoolAdminInSchool(principal, course.school_id)) {
        return true;
      }
      if (course.school_id !== principalSchoolId) {
        return false;
      }
      const mem = db
        .prepare(
          "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(numericTarget, userId) as { ok: number } | undefined;
      return mem !== undefined;
    });
  }

  // exam:<id> is strictly a proctor/staff-only feed (never subscribable by students).
  if (prefix === "exam") {
    if (isSystemAdmin(principal)) {
      return true;
    }
    return dbManager.read((db) => {
      const exam = db
        .prepare("SELECT school_id, course_id FROM exams WHERE id = ?")
        .get(numericTarget) as
        | { school_id: number; course_id: number }
        | undefined;
      if (exam === undefined) {
        return false;
      }
      if (isSchoolAdminInSchool(principal, exam.school_id)) {
        return true;
      }
      if (exam.school_id !== principalSchoolId) {
        return false;
      }
      const staffMem = db
        .prepare(
          `SELECT role FROM course_memberships
            WHERE course_id = ? AND user_id = ?`,
        )
        .get(exam.course_id, userId) as { role: string } | undefined;
      return (
        staffMem !== undefined &&
        (staffMem.role === "teacher" ||
          staffMem.role === "co_teacher" ||
          staffMem.role === "substitute")
      );
    });
  }

  return false;
}

export function registerRealtimeRoutes(
  app: FastifyInstance,
  options: RegisterRealtimeRoutesOptions,
): void {
  const { config, dbManager, sessionService, broker } = options;

  app.get(
    `${OIDE_API_PREFIX}/realtime/stream`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          allowBeamerToken: true,
        },
      },
    },
    async (request, reply) => {
      const query = (request.query ?? {}) as Record<string, unknown>;

      // Never accept tokens in query parameters (case-insensitive check!).
      for (const key of Object.keys(query)) {
        if (FORBIDDEN_TOKEN_QUERY_KEYS.has(key.toLowerCase())) {
          return reply.code(400).send({
            code: "token_in_query_forbidden",
            message:
              "Authentication tokens must never be passed in query parameters; use Authorization: Bearer",
          });
        }
      }

      if (broker.isDraining()) {
        return reply.code(503).send({
          code: "server_draining",
          message: "Server is shutting down; retry shortly",
        });
      }

      const rawTopics = query["topics"];
      const topicList =
        typeof rawTopics === "string"
          ? rawTopics
              .split(",")
              .map((t) => t.trim())
              .filter((t) => t.length > 0)
          : Array.isArray(rawTopics)
            ? rawTopics
                .filter((t): t is string => typeof t === "string")
                .map((t) => t.trim())
                .filter((t) => t.length > 0)
            : [];

      if (
        topicList.length === 0 ||
        topicList.length > MAX_TOPICS_PER_STREAM
      ) {
        return reply.code(400).send({
          code: "invalid_topics",
          message: `Provide between 1 and ${MAX_TOPICS_PER_STREAM} valid topics`,
        });
      }

      for (const topic of topicList) {
        if (containsSecretPrefix(topic)) {
          return reply.code(400).send({
            code: "secret_in_topic_forbidden",
            message: "Bearer secrets must never appear in SSE topic names",
          });
        }
        if (!TOPIC_RE.test(topic)) {
          return reply.code(400).send({
            code: "invalid_topic_format",
            message: `Invalid realtime topic: '${topic}'`,
          });
        }
      }

      // Topic Firewall: strictly enforce token-type & resource-level topic boundaries.
      let ownerKey: string;
      let beamerCourseId: number | undefined;

      if (request.beamerContext !== null) {
        const expectedTopic = `beamer:${request.beamerContext.beamerSessionId}`;
        for (const topic of topicList) {
          if (topic !== expectedTopic) {
            return reply.code(403).send({
              code: "topic_forbidden",
              message:
                "Beamer tokens may only subscribe to their own beamer:<sessionId> topic",
            });
          }
        }
        ownerKey = `beamer:${request.beamerContext.tokenKey}`;
        beamerCourseId = request.beamerContext.courseId;
      } else if (request.authContext !== null) {
        const principal = request.authContext.principal;
        for (const topic of topicList) {
          if (!authorizeUserTopic(topic, principal, dbManager, sessionService)) {
            return reply.code(403).send({
              code: "topic_forbidden",
              message: `Not authorized to subscribe to topic '${topic}'`,
            });
          }
        }
        ownerKey = `user:${principal.userId}`;
      } else {
        return reply.code(401).send({
          code: "unauthorized",
          message: "Authentication required",
        });
      }

      const lastEventIdHeader = request.headers["last-event-id"];
      const lastEventId =
        typeof lastEventIdHeader === "string" ? lastEventIdHeader : null;

      reply.hijack();
      broker.subscribe({
        ownerKey,
        topics: topicList,
        res: reply.raw,
        lastEventId,
        ...(beamerCourseId !== undefined ? { beamerCourseId } : {}),
        extraHeaders: {
          "Content-Security-Policy": buildCspHeader(request.zone, config),
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
        },
      });
    },
  );
}
