import type { FastifyInstance } from "fastify";
import {
  OIDE_API_PREFIX,
  REALTIME_TOPIC_PATTERN,
  type Principal,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { buildCspHeader } from "../http/security.js";
import type { RealtimeBroker } from "../realtime/broker.js";

const TOPIC_RE = new RegExp(REALTIME_TOPIC_PATTERN);
const MAX_TOPICS_PER_STREAM = 32;
const FORBIDDEN_TOKEN_QUERY_KEYS = [
  "token",
  "access_token",
  "bearer",
  "auth",
  "authorization",
] as const;

export interface RegisterRealtimeRoutesOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly broker: RealtimeBroker;
}

function isStaffRole(role: Principal["schoolRole"]): boolean {
  return (
    role === "teacher" || role === "school_admin" || role === "system_admin"
  );
}

function isAdminRole(role: Principal["schoolRole"]): boolean {
  return role === "school_admin" || role === "system_admin";
}

function authorizeUserTopic(
  topic: string,
  principal: Principal,
  dbManager: DatabaseManager,
): boolean {
  const colonIdx = topic.indexOf(":");
  if (colonIdx <= 0) {
    return false;
  }
  const prefix = topic.slice(0, colonIdx);
  const target = topic.slice(colonIdx + 1);
  const userId = Number.parseInt(principal.userId, 10);

  if (prefix === "user") {
    return target === principal.userId || isAdminRole(principal.schoolRole);
  }

  if (prefix === "beamer") {
    return isStaffRole(principal.schoolRole);
  }

  const numericTarget = Number.parseInt(target, 10);
  if (!Number.isSafeInteger(numericTarget) || numericTarget <= 0) {
    return false;
  }

  if (prefix === "workspace") {
    if (isAdminRole(principal.schoolRole)) {
      return true;
    }
    return dbManager.read((db) => {
      const ws = db
        .prepare("SELECT owner_id, course_id FROM workspaces WHERE id = ?")
        .get(numericTarget) as
        | { owner_id: number; course_id: number | null }
        | undefined;
      if (ws === undefined) {
        return false;
      }
      if (ws.owner_id === userId) {
        return true;
      }
      if (ws.course_id !== null) {
        const mem = db
          .prepare(
            `SELECT role FROM course_memberships
              WHERE course_id = ? AND user_id = ?`,
          )
          .get(ws.course_id, userId) as { role: string } | undefined;
        return (
          mem !== undefined &&
          (mem.role === "teacher" ||
            mem.role === "co_teacher" ||
            mem.role === "tutor" ||
            mem.role === "substitute")
        );
      }
      return false;
    });
  }

  if (prefix === "course") {
    if (isAdminRole(principal.schoolRole)) {
      return true;
    }
    return dbManager.read((db) => {
      const mem = db
        .prepare(
          "SELECT 1 AS ok FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(numericTarget, userId) as { ok: number } | undefined;
      return mem !== undefined;
    });
  }

  if (prefix === "exam") {
    if (isAdminRole(principal.schoolRole)) {
      return true;
    }
    return dbManager.read((db) => {
      const exam = db
        .prepare("SELECT course_id FROM exams WHERE id = ?")
        .get(numericTarget) as { course_id: number } | undefined;
      if (exam === undefined) {
        return false;
      }
      const staffMem = db
        .prepare(
          `SELECT role FROM course_memberships
            WHERE course_id = ? AND user_id = ?`,
        )
        .get(exam.course_id, userId) as { role: string } | undefined;
      if (
        staffMem !== undefined &&
        (staffMem.role === "teacher" ||
          staffMem.role === "co_teacher" ||
          staffMem.role === "substitute")
      ) {
        return true;
      }
      const attempt = db
        .prepare(
          "SELECT 1 AS ok FROM exam_attempts WHERE exam_id = ? AND user_id = ?",
        )
        .get(numericTarget, userId) as { ok: number } | undefined;
      return attempt !== undefined;
    });
  }

  return false;
}

export function registerRealtimeRoutes(
  app: FastifyInstance,
  options: RegisterRealtimeRoutesOptions,
): void {
  const { config, dbManager, broker } = options;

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

      // Never accept tokens in query parameters!
      for (const forbiddenKey of FORBIDDEN_TOKEN_QUERY_KEYS) {
        if (query[forbiddenKey] !== undefined) {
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
        const expectedTopic = `beamer:${request.beamerContext.rawToken}`;
        for (const topic of topicList) {
          if (topic !== expectedTopic) {
            return reply.code(403).send({
              code: "topic_forbidden",
              message:
                "Beamer tokens may only subscribe to their own beamer:<token> topic",
            });
          }
        }
        ownerKey = `beamer:${request.beamerContext.tokenKey}`;
        beamerCourseId = request.beamerContext.courseId;
      } else if (request.authContext !== null) {
        const principal = request.authContext.principal;
        for (const topic of topicList) {
          if (!authorizeUserTopic(topic, principal, dbManager)) {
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
