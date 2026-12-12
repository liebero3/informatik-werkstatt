import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  AuthMeResponseSchema,
  OIDE_API_PREFIX,
  OIDE_PROTOCOL_VERSION,
  SchoolRoleSchema,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { OidcAdapter } from "../auth/oidc-adapter.js";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  type SessionService,
} from "../auth/session-service.js";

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
  readonly oidcAdapter?: OidcAdapter;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  options: RegisterAuthRoutesOptions,
): void {
  const { config, sessionService, oidcAdapter } = options;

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
      return reply.code(200).send({
        principal: authCtx.principal,
        protocolVersion: OIDE_PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
        ...(authCtx.authKind === "cookie"
          ? { csrfToken: authCtx.csrfToken }
          : {}),
      });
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
