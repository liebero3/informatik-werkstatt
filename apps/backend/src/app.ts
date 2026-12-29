import { existsSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { BackendConfig } from "./config.js";
import { DatabaseManager } from "./db/database-manager.js";
import { CasBlobStore } from "./storage/cas-blob-store.js";
import { GitObjectStore } from "./storage/git-object-store.js";
import { ShutdownCoordinator } from "./lifecycle/shutdown-coordinator.js";
import { isBackupOutdated, isStorageFull } from "./lifecycle/storage-health.js";
import { RealtimeBroker } from "./realtime/broker.js";
import { CollabAuthority } from "./realtime/collab-authority.js";
import { HelpQueueService } from "./realtime/help-queue.js";
import { SessionService } from "./auth/session-service.js";
import {
  OidcAdapter,
  type OidcTokenExchanger,
} from "./auth/oidc-adapter.js";
import {
  registerSecurityLayer,
  type RegisterSecurityOptions,
} from "./http/security.js";
import { LOG_SERIALIZERS } from "./http/log-serializers.js";
import { registerStaticZoneRoutes } from "./http/static-zones.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCollabRoutes } from "./routes/collab.js";
import { registerRealtimeRoutes } from "./routes/realtime.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import { registerBugReportRoutes } from "./routes/bug-reports.js";
import { registerCourseRoutes } from "./routes/courses.js";
import { registerBeamerRoutes } from "./routes/beamer.js";
import { registerSqlRoutes, type RegisterSqlRoutesOptions } from "./routes/sql.js";
import {
  registerGraderRoutes,
  type RegisterGraderRoutesOptions,
} from "./routes/grader.js";
import type { UnifiedGraderService } from "./grader/index.js";
import { registerExamRoutes } from "./routes/exams.js";
import { registerHelpQueueRoutes } from "./routes/help-queue.js";
import { AgentAuthService } from "./agent/agent-auth.js";
import { registerAgentAssignmentRoutes } from "./routes/agent-assignments.js";
import { registerAgentRoutes } from "./routes/agent.js";
import { registerAiDraftRoutes } from "./routes/ai-drafts.js";
import {
  registerLti13Dock,
  type Lti13JwksResolver,
} from "./docks/lti13/lti13-dock.js";
import { registerLti11Dock } from "./docks/lti11/lti11-dock.js";
import { LmsGradeOutboxWorker } from "./docks/lms-grade-outbox.js";
import type { JWTVerifyGetKey } from "jose";

export interface CreateAppOverrides {
  readonly oidcJwks?: JWTVerifyGetKey;
  readonly oidcTokenExchanger?: OidcTokenExchanger;
  readonly lti13JwksResolver?: Lti13JwksResolver;
  readonly ltiGradeFetch?: typeof fetch;
  readonly gradeOutboxPollIntervalMs?: number;
  readonly gradeOutboxAutoDrain?: boolean;
  readonly onZoneCookieViolation?: RegisterSecurityOptions["onZoneCookieViolation"];
  /** Receives the log lines instead of stdout. */
  readonly logStream?: { write(line: string): void };
  readonly sqlRoutes?: RegisterSqlRoutesOptions;
  readonly graderRoutes?: Omit<RegisterGraderRoutesOptions, "dbManager">;
  readonly registerExtraRoutes?: (app: FastifyInstance) => void;
}

export interface BackendApp {
  readonly app: FastifyInstance;
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly gitStore: GitObjectStore;
  readonly broker: RealtimeBroker;
  readonly collabAuthority: CollabAuthority;
  readonly helpQueueService: HelpQueueService;
  readonly sessionService: SessionService;
  readonly agentAuthService: AgentAuthService;
  readonly oidcAdapter: OidcAdapter | undefined;
  readonly graderService: UnifiedGraderService;
  readonly gradeOutboxWorker: LmsGradeOutboxWorker;
  readonly shutdownCoordinator: ShutdownCoordinator;
  readonly close: () => Promise<void>;
}

/**
 * Constructs and wires the complete Fastify 5 clean-room backend server.
 */
export function createApp(
  config: BackendConfig,
  overrides?: CreateAppOverrides,
): BackendApp {
  const dbPath = path.join(config.dataDir, "onlineide.db");
  const dbManager = new DatabaseManager({ dbPath });
  dbManager.migrate();

  const casStore = new CasBlobStore({ dataDir: config.dataDir, dbManager });
  const gitStore = new GitObjectStore({
    dataDir: config.dataDir,
    pseudonymSecret: config.pseudonymSecret,
  });
  dbManager.reserveWorkspaceIds(gitStore.highestWorkspaceId());
  const broker = new RealtimeBroker({
    heartbeatIntervalMs: config.sseHeartbeatIntervalMs,
  });
  const collabAuthority = new CollabAuthority({
    dbManager,
    casStore,
    broker,
  });
  const helpQueueService = new HelpQueueService();
  const sessionService = new SessionService(dbManager);
  sessionService.ensureDefaultSchool();
  const agentAuthService = new AgentAuthService(
    dbManager,
    config.agentTokenMasterKey,
  );

  const oidcAdapter =
    config.oidcConfig !== undefined
      ? new OidcAdapter({
          config: config.oidcConfig,
          dbManager,
          sessionService,
          ...(overrides?.oidcJwks !== undefined
            ? { jwks: overrides.oidcJwks }
            : {}),
          ...(overrides?.oidcTokenExchanger !== undefined
            ? { tokenExchanger: overrides.oidcTokenExchanger }
            : {}),
        })
      : undefined;

  const app = Fastify({
    ...(config.trustedProxies !== undefined
      ? { trustProxy: [...config.trustedProxies] }
      : {}),
    logger:
      config.logLevel === "silent"
        ? false
        : {
            level: config.logLevel,
            serializers: LOG_SERIALIZERS,
            ...(overrides?.logStream !== undefined ? { stream: overrides.logStream } : {}),
          },
    // Agents address assignments by slug, which may have 255 characters.
    routerOptions: { maxParamLength: 255 },
    ajv: {
      customOptions: {
        strict: false,
        allErrors: false,
        coerceTypes: false,
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  const shutdownCoordinator = new ShutdownCoordinator({
    dbManager,
    onDrainStreams: () => {
      broker.drainAll(3_000);
    },
    onDrainRequests: async () => {
      await app.close();
    },
    onFlushDirtyWorkspaces: async () => {
      await collabAuthority.drainAll();
    },
    onPhaseError: (phase, err) => {
      app.log.error({ phase, err }, "Shutdown phase failed");
    },
  });

  // Zero-dependency application/x-www-form-urlencoded parser for LTI 1.3 & LTI 1.1 launches.
  // Stores into Object.create(null) and preserves duplicate keys as string[] for RFC 5849.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      try {
        const params = new URLSearchParams(typeof body === "string" ? body : "");
        const parsed: Record<string, string | string[]> = Object.create(null) as Record<
          string,
          string | string[]
        >;
        for (const [k, v] of params.entries()) {
          const existing = parsed[k];
          if (existing === undefined) {
            parsed[k] = v;
          } else if (Array.isArray(existing)) {
            existing.push(v);
          } else {
            parsed[k] = [existing, v];
          }
        }
        done(null, parsed);
      } catch (err) {
        done(err instanceof Error ? err : new Error("Invalid form body"));
      }
    },
  );

  // Register ZoneFirewall, RoutePolicy boot assertion, Auth & Security headers.
  registerSecurityLayer(app, {
    config,
    authenticator: sessionService,
    agentAuthenticator: agentAuthService,
    ...(overrides?.onZoneCookieViolation !== undefined
      ? { onZoneCookieViolation: overrides.onZoneCookieViolation }
      : {}),
  });

  // Health & Readiness endpoints.
  app.get(
    "/health/live",
    {
      config: {
        policy: {
          zones: ["ide", "control", "embed", "sandbox"],
          auth: "public",
        },
      },
    },
    async (_request, reply) => {
      return reply.code(200).send({ status: "ok" });
    },
  );

  app.get(
    "/health/ready",
    {
      config: {
        policy: {
          zones: ["ide", "control", "embed", "sandbox"],
          auth: "public",
        },
      },
    },
    async (_request, reply) => {
      if (shutdownCoordinator.isDraining() || dbManager.isClosed()) {
        return reply.code(503).send({ status: "draining" });
      }
      if (isStorageFull(config.dataDir)) {
        return reply.code(503).send({ status: "storage_full" });
      }
      return reply.code(200).send({
        status: "ready",
        warnings: isBackupOutdated(config.backupDir) ? ["backup_outdated"] : [],
      });
    },
  );

  // Domain API routes.
  registerAuthRoutes(app, {
    config,
    sessionService,
    ...(oidcAdapter !== undefined ? { oidcAdapter } : {}),
  });
  registerRealtimeRoutes(app, { config, dbManager, sessionService, broker });
  registerWorkspaceRoutes(app, { dbManager, casStore, gitStore, broker, collabAuthority });
  registerBugReportRoutes(app, { config, dbManager, casStore, broker });
  registerCourseRoutes(app, { dbManager, gitStore, collabAuthority });
  registerBeamerRoutes(app, { dbManager, sessionService, broker });
  registerSqlRoutes(app, overrides?.sqlRoutes);
  const graderService = registerGraderRoutes(app, {
    dbManager,
    ...overrides?.graderRoutes,
  });
  const gradeOutboxWorker = new LmsGradeOutboxWorker({
    dbManager,
    config,
    ...(overrides?.ltiGradeFetch !== undefined
      ? { fetchImpl: overrides.ltiGradeFetch }
      : {}),
    ...(overrides?.gradeOutboxPollIntervalMs !== undefined
      ? { pollIntervalMs: overrides.gradeOutboxPollIntervalMs }
      : {}),
    ...(overrides?.gradeOutboxAutoDrain !== undefined
      ? { autoDrain: overrides.gradeOutboxAutoDrain }
      : {}),
    log: app.log,
  });
  app.addHook("onReady", async () => {
    gradeOutboxWorker.start();
  });
  app.addHook("preClose", async () => {
    await gradeOutboxWorker.stop();
  });
  registerExamRoutes(app, {
    dbManager,
    casStore,
    gitStore,
    broker,
    collabAuthority,
    gradeOutboxWorker,
  });
  registerCollabRoutes(app, { dbManager, collabAuthority });
  registerHelpQueueRoutes(app, { dbManager, broker, helpQueueService });
  if (config.enabledDocks.includes("agent")) {
    registerAgentRoutes(app, {
      config,
      dbManager,
      casStore,
      agentAuthService,
      collabAuthority,
    });
    registerAgentAssignmentRoutes(app, { config, dbManager });
  }
  registerAiDraftRoutes(app, { config, dbManager });

  // Hexagonal LMS Docks (controlled by config.enabledDocks).
  if (config.enabledDocks.includes("lti13")) {
    registerLti13Dock(app, {
      config,
      dbManager,
      sessionService,
      ...(overrides?.lti13JwksResolver !== undefined
        ? { jwksResolver: overrides.lti13JwksResolver }
        : {}),
    });
  }
  if (config.enabledDocks.includes("lti11")) {
    registerLti11Dock(app, {
      config,
      dbManager,
      sessionService,
    });
  }

  if (config.staticWebDir !== undefined && existsSync(config.staticWebDir)) {
    registerStaticZoneRoutes(app, config.staticWebDir, config);
  }

  if (overrides?.registerExtraRoutes !== undefined) {
    overrides.registerExtraRoutes(app);
  }

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({
      code: "not_found",
      message: "Not found",
    });
  });

  app.setErrorHandler((err, request, reply) => {
    const fastifyErr = err as {
      statusCode?: number;
      code?: string;
      validation?: unknown;
      message?: string;
    };

    if (fastifyErr.validation !== undefined) {
      return reply.code(400).send({
        code: "validation_error",
        message: fastifyErr.message ?? "Request validation failed",
        requestId: request.id,
      });
    }

    const statusCode =
      typeof fastifyErr.statusCode === "number" &&
      fastifyErr.statusCode >= 400 &&
      fastifyErr.statusCode < 600
        ? fastifyErr.statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err }, "Unhandled server error");
    }

    return reply.code(statusCode).send({
      code: fastifyErr.code ?? "internal_error",
      message:
        statusCode >= 500
          ? "Internal server error"
          : (fastifyErr.message ?? "Request error"),
      requestId: request.id,
    });
  });

  return {
    app,
    config,
    dbManager,
    casStore,
    gitStore,
    broker,
    collabAuthority,
    helpQueueService,
    sessionService,
    agentAuthService,
    oidcAdapter,
    graderService,
    gradeOutboxWorker,
    shutdownCoordinator,
    close: async () => {
      await shutdownCoordinator.shutdown();
    },
  };
}
