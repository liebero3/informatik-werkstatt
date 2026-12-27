import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  AiFeedbackSettingSchema,
  ApiErrorSchema,
  AuthMeResponseSchema,
  AuthPreferencesResponseSchema,
  OIDE_API_PREFIX,
  OIDE_PROTOCOL_VERSION,
  SchoolRoleSchema,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
  UserUiPreferencesSchema,
  type AiFeedbackSetting,
  type ThemeId,
  type UiProfileId,
  type UserUiPreferences,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import type { OidcAdapter } from "../auth/oidc-adapter.js";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  type SessionService,
} from "../auth/session-service.js";

const MAX_APP_STATE_JSON_BYTES = 4096;
const VALID_THEMES = new Set<ThemeId>(["light", "dark", "hc-light", "hc-dark"]);
const VALID_PROFILES = new Set<UiProfileId>(["explorer", "workshop", "sek2"]);
const ALLOWED_PREFERENCE_KEYS = new Set<string>([
  "theme",
  "profile",
  "editorFontSizePx",
  "editorWordWrap",
  "editorTabSize",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeUserPreferences(raw: unknown): UserUiPreferences {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: {
    theme?: ThemeId;
    profile?: UiProfileId;
    editorFontSizePx?: number;
    editorWordWrap?: boolean;
    editorTabSize?: 2 | 4;
  } = {};

  if (typeof raw["theme"] === "string" && VALID_THEMES.has(raw["theme"] as ThemeId)) {
    result.theme = raw["theme"] as ThemeId;
  }
  if (
    typeof raw["profile"] === "string" &&
    VALID_PROFILES.has(raw["profile"] as UiProfileId)
  ) {
    result.profile = raw["profile"] as UiProfileId;
  }
  if (
    typeof raw["editorFontSizePx"] === "number" &&
    Number.isInteger(raw["editorFontSizePx"]) &&
    raw["editorFontSizePx"] >= 12 &&
    raw["editorFontSizePx"] <= 24
  ) {
    result.editorFontSizePx = raw["editorFontSizePx"];
  }
  if (typeof raw["editorWordWrap"] === "boolean") {
    result.editorWordWrap = raw["editorWordWrap"];
  }
  if (raw["editorTabSize"] === 2 || raw["editorTabSize"] === 4) {
    result.editorTabSize = raw["editorTabSize"];
  }

  return result;
}

function parseAppStateJson(rawJson: string | undefined): Record<string, unknown> {
  if (rawJson === undefined || rawJson.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (isPlainRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Fallback to empty object on malformed legacy JSON.
  }
  return {};
}

function readUserPreferences(
  dbManager: DatabaseManager,
  userId: number,
): UserUiPreferences | undefined {
  const row = dbManager.read((db) => {
    return db
      .prepare("SELECT app_state_json FROM users WHERE id = ?")
      .get(userId) as { app_state_json: string } | undefined;
  });
  if (row === undefined) {
    return undefined;
  }
  const appState = parseAppStateJson(row.app_state_json);
  const prefs = sanitizeUserPreferences(appState["uiPreferences"]);
  return Object.keys(prefs).length > 0 ? prefs : undefined;
}

function resolveDbManager(
  options: RegisterAuthRoutesOptions,
): DatabaseManager | undefined {
  if (options.dbManager !== undefined) {
    return options.dbManager;
  }
  return (
    options.sessionService as unknown as {
      readonly dbManager?: DatabaseManager;
    }
  ).dbManager;
}

const DevLoginRequestSchema = Type.Object(
  {
    username: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    role: Type.Optional(SchoolRoleSchema),
    sharedDevice: Type.Optional(Type.Boolean()),
    mode: Type.Optional(
      Type.Union([Type.Literal("bearer"), Type.Literal("cookie")]),
    ),
  },
  { additionalProperties: false },
);
type DevLoginRequest = Static<typeof DevLoginRequestSchema>;

const OidcLoginQuerySchema = Type.Object({
  redirectTo: Type.Optional(Type.String({ maxLength: 512 })),
});
type OidcLoginQuery = Static<typeof OidcLoginQuerySchema>;

const OidcCallbackQuerySchema = Type.Object({
  code: Type.String({ minLength: 1 }),
  state: Type.String({ minLength: 1 }),
});
type OidcCallbackQuery = Static<typeof OidcCallbackQuerySchema>;

export interface RegisterAuthRoutesOptions {
  readonly config: BackendConfig;
  readonly sessionService: SessionService;
  readonly dbManager?: DatabaseManager;
  readonly oidcAdapter?: OidcAdapter;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  options: RegisterAuthRoutesOptions,
): void {
  const { config, sessionService, oidcAdapter } = options;
  const dbManager = resolveDbManager(options);

  // POST /api/v2/auth/exchange — Safari-iframe safe one-time code -> Bearer token.
  app.post(
    `${OIDE_API_PREFIX}/auth/exchange`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "public",
        },
      },
      schema: {
        body: TokenExchangeRequestSchema,
        response: {
          200: TokenExchangeResponseSchema,
          401: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as Static<typeof TokenExchangeRequestSchema>;
      const exchanged = sessionService.consumeExchangeCode(
        body.exchangeToken,
        body.deviceKind,
      );
      if (exchanged === null) {
        return reply.code(401).send({
          code: "invalid_exchange_token",
          message: "Exchange token is invalid, expired, or already used",
        });
      }
      return reply.code(200).send(exchanged);
    },
  );

  // GET /api/v2/auth/me
  app.get(
    `${OIDE_API_PREFIX}/auth/me`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        response: {
          200: AuthMeResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const authCtx = request.authContext!;
      const userId = Number(authCtx.principal.userId);
      const preferences =
        !authCtx.principal.sharedDevice &&
        dbManager !== undefined &&
        Number.isSafeInteger(userId)
          ? readUserPreferences(dbManager, userId)
          : undefined;
      return reply.code(200).send({
        principal: authCtx.principal,
        protocolVersion: OIDE_PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
        ...(authCtx.authKind === "cookie"
          ? { csrfToken: authCtx.csrfToken }
          : {}),
        ...(preferences !== undefined ? { preferences } : {}),
      });
    },
  );

  // PATCH /api/v2/auth/preferences — Persist bounded UI/editor preferences in users.app_state_json.
  app.patch(
    `${OIDE_API_PREFIX}/auth/preferences`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          csrfRequired: true,
        },
      },
      schema: {
        body: UserUiPreferencesSchema,
        response: {
          200: AuthPreferencesResponseSchema,
          400: ApiErrorSchema,
          403: ApiErrorSchema,
          413: ApiErrorSchema,
        },
      },
      preValidation: async (request, reply) => {
        if (!isPlainRecord(request.body)) {
          return reply.code(400).send({
            code: "validation_error",
            message: "Preferences payload must be a JSON object",
          });
        }
        for (const key of Object.keys(request.body)) {
          if (!ALLOWED_PREFERENCE_KEYS.has(key)) {
            return reply.code(400).send({
              code: "validation_error",
              message: `Unknown preference property: ${key}`,
            });
          }
        }
      },
    },
    async (request, reply) => {
      const authCtx = request.authContext!;
      if (authCtx.principal.sharedDevice) {
        return reply.code(403).send({
          code: "shared_device_persistence_forbidden",
          message: "Preferences cannot be persisted on a shared device",
        });
      }
      if (authCtx.principal.sessionScope.kind === "exam_only") {
        return reply.code(403).send({
          code: "exam_mode_persistence_forbidden",
          message: "Preferences cannot be persisted during an exam session",
        });
      }
      const userId = Number(authCtx.principal.userId);
      if (dbManager === undefined || !Number.isSafeInteger(userId)) {
        return reply.code(400).send({
          code: "invalid_user_id",
          message: "Authenticated user identifier is invalid",
        });
      }

      const patch = request.body as UserUiPreferences;
      const result = dbManager.writeTx((db) => {
        const row = db
          .prepare("SELECT app_state_json FROM users WHERE id = ?")
          .get(userId) as { app_state_json: string } | undefined;
        if (row === undefined) {
          return { ok: false as const, reason: "user_not_found" as const };
        }
        const existingState = parseAppStateJson(row.app_state_json);
        const existingPrefs = sanitizeUserPreferences(
          existingState["uiPreferences"],
        );
        const merged: UserUiPreferences = {
          ...existingPrefs,
          ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
          ...(patch.profile !== undefined ? { profile: patch.profile } : {}),
          ...(patch.editorFontSizePx !== undefined
            ? { editorFontSizePx: patch.editorFontSizePx }
            : {}),
          ...(patch.editorWordWrap !== undefined
            ? { editorWordWrap: patch.editorWordWrap }
            : {}),
          ...(patch.editorTabSize !== undefined
            ? { editorTabSize: patch.editorTabSize }
            : {}),
        };
        const nextState: Record<string, unknown> = {
          ...existingState,
          uiPreferences: merged,
        };
        const nextJson = JSON.stringify(nextState);
        if (Buffer.byteLength(nextJson, "utf8") > MAX_APP_STATE_JSON_BYTES) {
          return { ok: false as const, reason: "payload_too_large" as const };
        }
        db.prepare(
          "UPDATE users SET app_state_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
        ).run(nextJson, userId);
        return { ok: true as const, preferences: merged };
      }, "auth:update-preferences");

      if (!result.ok) {
        if (result.reason === "payload_too_large") {
          return reply.code(413).send({
            code: "app_state_too_large",
            message: `Serialized user app_state_json exceeds ${MAX_APP_STATE_JSON_BYTES} bytes`,
          });
        }
        return reply.code(400).send({
          code: "user_not_found",
          message: "Authenticated user record not found",
        });
      }

      return reply.code(200).send({
        preferences: result.preferences,
      });
    },
  );

  // GET + PUT /api/v2/auth/ai-feedback — Objection to AI feedback. Unlike UI preferences it is also
  // available on shared devices, because class tablets are the only device many learners have.
  app.get(
    `${OIDE_API_PREFIX}/auth/ai-feedback`,
    {
      config: { policy: { zones: ["ide", "control"], auth: "user" } },
      schema: { response: { 200: AiFeedbackSettingSchema, 404: ApiErrorSchema } },
    },
    async (request, reply) => {
      const row = dbManager?.read((db) =>
        db
          .prepare("SELECT ai_feedback_opt_out FROM users WHERE id = ?")
          .get(Number(request.authContext!.principal.userId)),
      ) as { ai_feedback_opt_out: number } | undefined;
      if (row === undefined) {
        return reply.code(404).send({ code: "user_not_found", message: "User record not found" });
      }
      return reply.code(200).send({ optOut: row.ai_feedback_opt_out === 1 });
    },
  );

  app.put(
    `${OIDE_API_PREFIX}/auth/ai-feedback`,
    {
      config: { policy: { zones: ["ide", "control"], auth: "user", csrfRequired: true } },
      schema: {
        body: AiFeedbackSettingSchema,
        response: { 200: AiFeedbackSettingSchema, 403: ApiErrorSchema, 404: ApiErrorSchema },
      },
    },
    async (request, reply) => {
      const { principal } = request.authContext!;
      if (principal.sessionScope.kind === "exam_only" || principal.examLockAttemptId !== undefined) {
        return reply.code(403).send({
          code: "exam_mode_persistence_forbidden",
          message: "The objection to AI feedback cannot be changed during an exam session",
        });
      }
      const { optOut } = request.body as AiFeedbackSetting;
      const changes = dbManager?.writeTx(
        (db) =>
          db
            .prepare(
              "UPDATE users SET ai_feedback_opt_out = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
            )
            .run(optOut ? 1 : 0, Number(request.authContext!.principal.userId)).changes,
        "auth:update-ai-feedback",
      );
      if (Number(changes ?? 0) !== 1) {
        return reply.code(404).send({ code: "user_not_found", message: "User record not found" });
      }
      return reply.code(200).send({ optOut });
    },
  );

  // POST /api/v2/auth/logout
  app.post(
    `${OIDE_API_PREFIX}/auth/logout`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          csrfRequired: true,
        },
      },
    },
    async (request, reply) => {
      const authCtx = request.authContext!;
      sessionService.revokeSession(authCtx.sessionIdHash);
      if (authCtx.authKind === "cookie") {
        reply.header("Set-Cookie", buildClearSessionCookieHeader());
      }
      return reply.code(204).send();
    },
  );

  // GET /api/v2/auth/oidc/login
  app.get(
    `${OIDE_API_PREFIX}/auth/oidc/login`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
      schema: {
        querystring: OidcLoginQuerySchema,
      },
    },
    async (request, reply) => {
      if (oidcAdapter === undefined) {
        return reply.code(501).send({
          code: "oidc_not_configured",
          message: "OIDC authentication is not configured on this server",
        });
      }
      const query = request.query as OidcLoginQuery;
      const { authorizationUrl } = oidcAdapter.startLogin(query.redirectTo);
      return reply.redirect(authorizationUrl, 302);
    },
  );

  // GET /api/v2/auth/oidc/callback
  app.get(
    `${OIDE_API_PREFIX}/auth/oidc/callback`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
      schema: {
        querystring: OidcCallbackQuerySchema,
      },
    },
    async (request, reply) => {
      if (oidcAdapter === undefined) {
        return reply.code(501).send({
          code: "oidc_not_configured",
          message: "OIDC authentication is not configured on this server",
        });
      }
      const query = request.query as OidcCallbackQuery;
      try {
        const result = await oidcAdapter.handleCallback(
          query.code,
          query.state,
        );
        const handoffUrl = `/app/dock-handoff#code=${encodeURIComponent(result.exchangeCode)}&next=${encodeURIComponent(result.redirectTo)}`;
        return reply.redirect(handoffUrl, 303);
      } catch (err: unknown) {
        request.log.warn({ err }, "OIDC callback verification failed");
        return reply.code(401).send({
          code: "oidc_callback_failed",
          message:
            err instanceof Error ? err.message : "OIDC authentication failed",
        });
      }
    },
  );

  // POST /api/v2/auth/dev-login — STRICTLY opt-in (devAuthEnabled: false by default!).
  if (config.devAuthEnabled) {
    app.post(
      `${OIDE_API_PREFIX}/auth/dev-login`,
      {
        config: {
          policy: {
            zones: ["ide", "control"],
            auth: "public",
          },
        },
        schema: {
          body: DevLoginRequestSchema,
        },
      },
      async (request, reply) => {
        const body = request.body as DevLoginRequest;
        const role = body.role ?? "student";
        const username =
          body.username ?? (role === "teacher" ? "demo-teacher" : "demo-student");
        const displayName =
          body.displayName ??
          (role === "teacher" ? "Demo Teacher" : "Demo Student");
        const sharedDevice = body.sharedDevice === true;

        const userId = sessionService.ensureDemoUser({
          username,
          schoolRole: role,
          displayName,
        });

        const session = sessionService.createSession({
          userId,
          authMethod: "password",
          sharedDevice,
          deviceKind: "web",
        });

        if (body.mode === "cookie") {
          reply.header(
            "Set-Cookie",
            buildSessionCookieHeader(session.accessToken, session.expiresAt),
          );
          return reply.code(200).send({
            accessToken: session.accessToken,
            tokenType: "Bearer",
            expiresAt: session.expiresAt,
            principal: session.principal,
            csrfToken: session.csrfToken,
          });
        }

        return reply.code(200).send({
          accessToken: session.accessToken,
          tokenType: "Bearer",
          expiresAt: session.expiresAt,
          principal: session.principal,
        });
      },
    );
  }
}
