import { Type, type Static } from "typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AiFeedbackSettingSchema,
  ApiErrorSchema,
  AuthMeResponseSchema,
  AuthPreferencesResponseSchema,
  OIDE_API_PREFIX,
  OIDE_PROTOCOL_VERSION,
  SESSION_COOKIE_NAME,
  SchoolRoleSchema,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
  TokenHandoffRequestSchema,
  UserUiPreferencesSchema,
  type AiFeedbackSetting,
  type ThemeId,
  type UiProfileId,
  type UserUiPreferences,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { PKCE_TTL_SECONDS, type OidcAdapter } from "../auth/oidc-adapter.js";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  type SessionService,
} from "../auth/session-service.js";
import { parseCookieHeader } from "../http/security.js";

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
  /** The session is marked as shared and never kept in a cookie. */
  sharedDevice: Type.Optional(Type.Literal("true")),
  /** For the iPad app, which needs a token of its own to save while the page sleeps. */
  mode: Type.Optional(Type.Literal("bearer")),
  /** The page needs one certain account back, so nobody is signed in without being asked. */
  prompt: Type.Optional(Type.Literal("login")),
});
type OidcLoginQuery = Static<typeof OidcLoginQuerySchema>;

const OidcCallbackQuerySchema = Type.Object({
  code: Type.Optional(Type.String()),
  state: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});
type OidcCallbackQuery = Static<typeof OidcCallbackQuerySchema>;

/**
 * Holds the `state` of the login this browser started. Only the browser that brings it back gets a
 * session cookie. Otherwise somebody could finish their own login in another browser and leave it
 * signed in to their account. Without the cookie (e.g. in a frame) the one-time code remains.
 */
const LOGIN_STATE_COOKIE_NAME = "__Host-oide_login";
const LOGIN_STATE_COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";

/** Logins return to the IDE or the cockpit; a fragment is dropped, because it can carry a code. */
function toLoginReturnPath(redirectTo: string): string {
  const { pathname = "", search = "" } = URL.parse(redirectTo, "https://oide.invalid") ?? {};
  return pathname === "/cockpit" || pathname === "/app" || pathname.startsWith("/app/")
    ? `${pathname}${search}`
    : "/app";
}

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

  /** Ends the session this browser still keeps in its cookie, if any. */
  const endCookieSession = (request: FastifyRequest): void => {
    const rawToken = parseCookieHeader(request.headers.cookie, SESSION_COOKIE_NAME);
    const current = rawToken !== null ? sessionService.authenticateCookie(rawToken) : null;
    if (current !== null) {
      sessionService.revokeSession(current.sessionIdHash);
    }
  };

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

  // POST /api/v2/auth/handoff — one-time code for a page that shares this Bearer session.
  app.post(
    `${OIDE_API_PREFIX}/auth/handoff`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
          csrfRequired: true,
        },
      },
      schema: {
        body: TokenHandoffRequestSchema,
        response: {
          204: Type.Null(),
          400: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const { authKind, principal } = request.authContext!;
      const { exchangeToken } = request.body as Static<typeof TokenHandoffRequestSchema>;
      const rawToken = /^bearer\s+(\S+)$/i.exec(request.headers.authorization?.trim() ?? "")?.[1];
      if (authKind !== "bearer" || rawToken === undefined) {
        // Pages share the cookie anyway, and scripts must not get at what it holds.
        return reply.code(400).send({
          code: "bearer_session_required",
          message: "Only a Bearer session can be handed over",
        });
      }
      if (
        !sessionService.registerHandoffCode(exchangeToken, rawToken, Number(principal.userId))
      ) {
        return reply.code(409).send({
          code: "exchange_token_taken",
          message: "Exchange token is already in use",
        });
      }
      return reply.code(204).send();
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
      // A page with a Bearer token may share the browser with one that signed in with the cookie.
      endCookieSession(request);
      if (parseCookieHeader(request.headers.cookie, SESSION_COOKIE_NAME) !== null) {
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
      const sharedDevice = query.sharedDevice === "true";
      const bearerOnly = sharedDevice || query.mode === "bearer";
      const { authorizationUrl, state } = oidcAdapter.startLogin(query.redirectTo, {
        sharedDevice,
        bearerOnly,
        // The sign-on server may still know whoever used the device before.
        asksWho: sharedDevice || query.prompt === "login",
      });
      if (!bearerOnly) {
        reply.header(
          "Set-Cookie",
          `${LOGIN_STATE_COOKIE_NAME}=${state}; ${LOGIN_STATE_COOKIE_ATTRIBUTES}; Max-Age=${PKCE_TTL_SECONDS}`,
        );
      }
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
      const { code, state = "", error } = request.query as OidcCallbackQuery;
      const loginState = parseCookieHeader(request.headers.cookie, LOGIN_STATE_COOKIE_NAME);
      if (loginState !== null) {
        reply.header(
          "Set-Cookie",
          `${LOGIN_STATE_COOKIE_NAME}=; ${LOGIN_STATE_COOKIE_ATTRIBUTES}; Max-Age=0`,
        );
      }
      // The browser shows the answer as a page, so every outcome leads back into the app.
      const redirectFailed = (reason: "cancelled" | "failed") =>
        reply.redirect(
          `${toLoginReturnPath(oidcAdapter.findRedirectPath(state))}#login_error=${reason}`,
          303,
        );
      if (error !== undefined || code === undefined) {
        request.log.warn({ error }, "OIDC login ended without a code");
        return redirectFailed(error === "access_denied" ? "cancelled" : "failed");
      }

      try {
        const { userId, sharedDevice, bearerOnly, redirectTo } = await oidcAdapter.handleCallback(
          code,
          state,
        );
        const returnPath = toLoginReturnPath(redirectTo);

        if (loginState === state) {
          const session = sessionService.createSession({ userId, authMethod: "oidc" });
          endCookieSession(request);
          reply.header("Set-Cookie", buildSessionCookieHeader(session.accessToken));
          return reply.redirect(returnPath, 303);
        }

        if (bearerOnly) {
          // Otherwise a reload or a new window would bring back whoever signed in before.
          endCookieSession(request);
          reply.header("Set-Cookie", buildClearSessionCookieHeader());
        }
        const exchange = sessionService.createExchangeCode({
          userId,
          purpose: "tab_handoff",
          authMethod: "oidc",
          sharedDevice,
        });
        const codeParam = `code=${encodeURIComponent(exchange.code)}`;
        return reply.redirect(
          returnPath.startsWith("/cockpit")
            ? `${returnPath}#${codeParam}`
            : `/app/dock-handoff#${codeParam}&next=${encodeURIComponent(returnPath)}`,
          303,
        );
      } catch (err: unknown) {
        request.log.warn({ err }, "OIDC callback verification failed");
        return redirectFailed("failed");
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
            buildSessionCookieHeader(session.accessToken),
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
