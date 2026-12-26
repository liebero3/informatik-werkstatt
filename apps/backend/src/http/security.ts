import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AGENT_KEY_PREFIX,
  BEAMER_TOKEN_PREFIX,
  BEARER_SESSION_PREFIX,
  SESSION_COOKIE_NAME,
  type AgentScope,
  type Principal,
  type RouteAuthMode,
  type SchoolRole,
  type ZoneId,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { AgentKeyContext } from "../agent/agent-auth.js";

export interface RoutePolicy {
  readonly zones: readonly ZoneId[];
  readonly auth: RouteAuthMode;
  readonly roles?: readonly SchoolRole[];
  readonly scopes?: readonly AgentScope[];
  readonly csrfRequired?: boolean;
  readonly allowBeamerToken?: boolean;
}

export interface AuthSessionContext {
  readonly sessionIdHash: string;
  readonly principal: Principal;
  readonly csrfToken: string;
  readonly authKind: "bearer" | "cookie";
}

export interface BeamerSessionContext {
  readonly tokenKey: string;
  readonly beamerSessionId: string;
  readonly rawToken: string;
  readonly courseId: number;
  readonly assignmentId: number | null;
  readonly schoolId: number;
  readonly expiresAt: string;
}

export interface AgentAuthenticator {
  authenticateAgentBearer(rawToken: string): AgentKeyContext | null;
}

export interface AuthAuthenticator {
  authenticateBearer(rawToken: string): AuthSessionContext | null;
  authenticateCookie(rawCookieValue: string): AuthSessionContext | null;
  authenticateBeamerToken(rawToken: string): BeamerSessionContext | null;
}

declare module "fastify" {
  interface FastifyContextConfig {
    policy?: RoutePolicy;
  }
  interface FastifyRequest {
    zone: ZoneId;
    authContext: AuthSessionContext | null;
    beamerContext: BeamerSessionContext | null;
    agentContext: AgentKeyContext | null;
  }
}

export class RoutePolicyBootError extends Error {
  readonly invalidRoutes: readonly string[];

  constructor(invalidRoutes: readonly string[]) {
    super(
      `Boot assertion failed: ${invalidRoutes.length} route(s) missing a valid RoutePolicy: ${invalidRoutes.join(", ")}`,
    );
    this.name = "RoutePolicyBootError";
    this.invalidRoutes = invalidRoutes;
  }
}

const VALID_ZONES: ReadonlySet<string> = new Set<ZoneId>([
  "ide",
  "control",
  "embed",
  "sandbox",
]);

const VALID_AUTH_MODES: ReadonlySet<string> = new Set<RouteAuthMode>([
  "public",
  "user",
  "beamer-token",
  "agent-only",
  "dock-signed",
]);

const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const CONTROL_PATH_PREFIXES = [
  "/cockpit",
  "/beamer",
  "/api/v2/cockpit",
  "/api/v2/beamer",
  "/api/v2/admin",
] as const;

function isLocalhost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function extractHostname(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined) {
    return null;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    return closeBracket >= 0 ? trimmed.slice(0, closeBracket + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function isValidPolicy(policy: RoutePolicy | undefined): policy is RoutePolicy {
  if (policy === undefined || typeof policy !== "object") {
    return false;
  }
  if (!Array.isArray(policy.zones) || policy.zones.length === 0) {
    return false;
  }
  for (const zone of policy.zones) {
    if (!VALID_ZONES.has(zone)) {
      return false;
    }
  }
  if (!VALID_AUTH_MODES.has(policy.auth)) {
    return false;
  }
  return true;
}

function parseCookieHeader(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null {
  if (cookieHeader === undefined || cookieHeader.length === 0) {
    return null;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    if (name === cookieName) {
      return pair.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function isControlPath(urlPath: string): boolean {
  const pathOnly = urlPath.split("?")[0] ?? urlPath;
  return CONTROL_PATH_PREFIXES.some(
    (prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`),
  );
}

function isEmbedPath(urlPath: string): boolean {
  const pathOnly = urlPath.split("?")[0] ?? urlPath;
  return (
    pathOnly === "/e" ||
    pathOnly.startsWith("/e/") ||
    pathOnly === "/loader.js" ||
    pathOnly === "/api/v2/embed" ||
    pathOnly.startsWith("/api/v2/embed/")
  );
}

function isSandboxPath(urlPath: string): boolean {
  const pathOnly = urlPath.split("?")[0] ?? urlPath;
  return pathOnly === "/sandbox" || pathOnly === "/sandbox.html";
}

export function resolveRequestZone(
  request: FastifyRequest,
  config: BackendConfig,
  policy: RoutePolicy | undefined,
): ZoneId | null {
  const hostname = extractHostname(request.headers.host);
  if (hostname === null) {
    return null;
  }

  // Allow explicit dev zone override ONLY when devAuthEnabled is true and running on localhost.
  if (config.devAuthEnabled && isLocalhost(hostname)) {
    const devZoneHeader = request.headers["x-oide-dev-zone"];
    if (typeof devZoneHeader === "string" && VALID_ZONES.has(devZoneHeader)) {
      return devZoneHeader as ZoneId;
    }
  }

  // In production (devAuthEnabled === false), enforce 100% strict hostname isolation.
  // In single-host dev mode, guard against embedHost/sandboxHost colliding with ideHost
  // so /app and other IDE routes are not swallowed into Zone 3/4.
  if (
    hostname === config.embedHost &&
    (!config.devAuthEnabled || config.embedHost !== config.ideHost)
  ) {
    return "embed";
  }
  if (
    hostname === config.sandboxHost &&
    (!config.devAuthEnabled || config.sandboxHost !== config.ideHost)
  ) {
    return "sandbox";
  }

  const matchesIdeHost =
    hostname === config.ideHost ||
    config.legacyAliasHosts.includes(hostname) ||
    (isLocalhost(config.ideHost) && isLocalhost(hostname));

  if (matchesIdeHost) {
    // Dev-only single-host path/policy fallback for Zone 3 (embed) and Zone 4 (sandbox).
    // Preserves strict cookieless enforcement and zone-specific CSP on Z3/Z4.
    if (config.devAuthEnabled) {
      const policyEmbedOnly =
        policy !== undefined &&
        policy.zones.includes("embed") &&
        !policy.zones.includes("ide") &&
        !policy.zones.includes("control") &&
        !policy.zones.includes("sandbox");
      if (policyEmbedOnly || isEmbedPath(request.url)) {
        return "embed";
      }

      const policySandboxOnly =
        policy !== undefined &&
        policy.zones.includes("sandbox") &&
        !policy.zones.includes("ide") &&
        !policy.zones.includes("control") &&
        !policy.zones.includes("embed");
      if (policySandboxOnly || isSandboxPath(request.url)) {
        return "sandbox";
      }
    }

    const policyControlOnly =
      policy !== undefined &&
      policy.zones.includes("control") &&
      !policy.zones.includes("ide");
    if (policyControlOnly || isControlPath(request.url)) {
      return "control";
    }
    return "ide";
  }

  return null;
}

export function buildCspHeader(zone: ZoneId, config: BackendConfig): string {
  let frameAncestors: string;
  switch (zone) {
    case "ide": {
      const origins = config.lmsOrigins.filter((o) => o.length > 0);
      frameAncestors =
        origins.length > 0 ? `'self' ${origins.join(" ")}` : "'self'";
      break;
    }
    case "control": {
      frameAncestors = "'none'";
      break;
    }
    case "embed": {
      const ancestors = config.embedAncestors.filter((o) => o.length > 0);
      if (config.devAuthEnabled) {
        const devAncestors = Array.from(new Set(["'self'", ...ancestors]));
        frameAncestors = devAncestors.join(" ");
      } else {
        frameAncestors = ancestors.length > 0 ? ancestors.join(" ") : "'self'";
      }
      break;
    }
    case "sandbox": {
      // Browsers check every ancestor, so an LMS that embeds the IDE must be listed too. LTI 1.1
      // launches keep the IDE on a legacy alias host.
      const ancestors = [
        ...(config.devAuthEnabled ? ["'self'"] : []),
        config.ideOrigin,
        config.embedOrigin,
        ...(config.devAuthEnabled
          ? []
          : config.legacyAliasHosts.map((alias) =>
              config.ideOrigin.replace(config.ideHost, alias),
            )),
        ...config.lmsOrigins,
      ];
      frameAncestors = Array.from(
        new Set(ancestors.filter((o) => o.length > 0)),
      ).join(" ");
      // Zone 4 runs inside an opaque-origin `<iframe sandbox="allow-scripts">`
      // (no `allow-same-origin`, 0 cookies, 0 API access). It permits student inline
      // scripts, importmaps, the console bridge, and `data:` ES modules while
      // strictly forbidding `'unsafe-eval'`, network exfiltration, and workers.
      return [
        "default-src 'none'",
        "script-src 'self' 'unsafe-inline' data:",
        "style-src 'self' 'unsafe-inline' data:",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "media-src data: blob:",
        "connect-src 'none'",
        "worker-src 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        `frame-ancestors ${frameAncestors}`,
      ].join("; ");
    }
  }

  // Only Zone 1 (IDE) may spawn same-origin module Web Workers.
  // Zone 2 (Control) and Zone 3 (Embed) strictly forbid workers.
  const workerSrc = zone === "ide" ? "'self'" : "'none'";
  // The IDE frames nothing but the web preview, which has its own origin in production.
  const frameSrc = zone === "ide" ? (config.sandboxOrigin ?? "'self'") : "'self'";

  // Strictly ZERO 'unsafe-eval' and ZERO COOP/COEP.
  return [
    "default-src 'self'",
    "script-src 'self'",
    `worker-src ${workerSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");
}

export interface RegisterSecurityOptions {
  readonly config: BackendConfig;
  readonly authenticator: AuthAuthenticator;
  readonly agentAuthenticator?: AgentAuthenticator;
  readonly onZoneCookieViolation?: (info: {
    readonly zone: ZoneId;
    readonly url: string;
  }) => void;
}

/**
 * Registers:
 * 1. Declarative `RoutePolicy` boot assertion (`onRoute` + `onReady`).
 * 2. `ZoneFirewall` + authentication/authorization enforcement (`onRequest`).
 * 3. Zone 3/4 hard cookie ban + CSP/security headers (`onSend`).
 */
export function registerSecurityLayer(
  app: FastifyInstance,
  options: RegisterSecurityOptions,
): void {
  const { config, authenticator, agentAuthenticator, onZoneCookieViolation } = options;

  interface TrackedRoute {
    readonly method: string;
    readonly url: string;
    readonly policy: RoutePolicy | undefined;
  }

  const registeredRoutes: TrackedRoute[] = [];

  app.decorateRequest("zone", "ide" as ZoneId);
  app.decorateRequest("authContext", null);
  app.decorateRequest("beamerContext", null);
  app.decorateRequest("agentContext", null);

  app.addHook("onRoute", (routeOptions) => {
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    for (const method of methods) {
      registeredRoutes.push({
        method,
        url: routeOptions.url,
        policy: routeOptions.config?.policy,
      });
    }
  });

  app.addHook("onReady", async () => {
    const invalidRoutes: string[] = [];
    for (const route of registeredRoutes) {
      if (!isValidPolicy(route.policy)) {
        invalidRoutes.push(`${route.method} ${route.url}`);
      }
    }
    if (invalidRoutes.length > 0) {
      throw new RoutePolicyBootError(invalidRoutes);
    }
  });

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    request.authContext = null;
    request.beamerContext = null;
    request.agentContext = null;

    const policy = request.routeOptions.config?.policy;
    const resolvedZone = resolveRequestZone(request, config, policy);
    if (resolvedZone === null) {
      reply.code(404).send({
        code: "not_found",
        message: "Not found",
      });
      return reply;
    }

    request.zone = resolvedZone;

    // Unmatched route (no routeOptions.url) or disallowed zone -> immediate 404.
    if (policy === undefined || !policy.zones.includes(resolvedZone)) {
      reply.code(404).send({
        code: "not_found",
        message: "Not found",
      });
      return reply;
    }

    if (policy.auth === "public") {
      return;
    }

    const rawAuthHeader = request.headers.authorization;
    const hasAuthHeader =
      rawAuthHeader !== undefined &&
      (Array.isArray(rawAuthHeader)
        ? rawAuthHeader.some((v) => v.trim().length > 0)
        : rawAuthHeader.trim().length > 0);

    let bearerToken: string | null = null;
    if (hasAuthHeader) {
      if (Array.isArray(rawAuthHeader)) {
        reply.code(401).send({
          code: "unauthorized",
          message: "Multiple Authorization headers are not allowed",
        });
        return reply;
      }
      const match = /^bearer\s+(\S+)$/i.exec(rawAuthHeader.trim());
      if (match === null || match[1] === undefined) {
        // Fail-closed: NEVER fall back to session cookie when Authorization header is malformed!
        reply.code(401).send({
          code: "unauthorized",
          message: "Malformed Authorization header",
        });
        return reply;
      }
      bearerToken = match[1];
    }

    if (policy.auth === "agent-only") {
      // Hard auth boundary: strictly ignores cookies & CORS, always no-store.
      reply.header("Cache-Control", "no-store");

      if (
        agentAuthenticator === undefined ||
        bearerToken === null ||
        !bearerToken.startsWith(AGENT_KEY_PREFIX)
      ) {
        reply.code(401).send({
          code: "unauthorized",
          message: "Valid Agent-API 2.0 Bearer token required",
        });
        return reply;
      }

      const agentCtx = agentAuthenticator.authenticateAgentBearer(bearerToken);
      if (agentCtx === null) {
        reply.code(401).send({
          code: "unauthorized",
          message: "Invalid, expired, or revoked agent key",
        });
        return reply;
      }

      request.agentContext = agentCtx;

      if (agentCtx.usedRotatedPrevious) {
        reply.header("X-Oide-Key-Rotated", "true");
      }

      if (policy.scopes !== undefined && policy.scopes.length > 0) {
        for (const requiredScope of policy.scopes) {
          if (!agentCtx.scopes.includes(requiredScope)) {
            reply.code(403).send({
              code: "insufficient_scope",
              message: `Missing required agent scope '${requiredScope}'`,
            });
            return reply;
          }
        }
      }

      return;
    }

    if (policy.auth === "beamer-token") {
      if (bearerToken === null || !bearerToken.startsWith(BEAMER_TOKEN_PREFIX)) {
        reply.code(401).send({
          code: "unauthorized",
          message: "Valid beamer token required",
        });
        return reply;
      }
      const beamerCtx = authenticator.authenticateBeamerToken(bearerToken);
      if (beamerCtx === null) {
        reply.code(401).send({
          code: "unauthorized",
          message: "Invalid or expired beamer token",
        });
        return reply;
      }
      request.beamerContext = beamerCtx;
      return;
    }

    if (policy.auth === "user") {
      // Optional beamer token pass-through for dual-auth endpoints (e.g. fetch-SSE 2.0).
      if (
        policy.allowBeamerToken === true &&
        bearerToken !== null &&
        bearerToken.startsWith(BEAMER_TOKEN_PREFIX)
      ) {
        const beamerCtx = authenticator.authenticateBeamerToken(bearerToken);
        if (beamerCtx === null) {
          reply.code(401).send({
            code: "unauthorized",
            message: "Invalid or expired beamer token",
          });
          return reply;
        }
        request.beamerContext = beamerCtx;
        return;
      }

      if (bearerToken !== null) {
        if (!bearerToken.startsWith(BEARER_SESSION_PREFIX)) {
          reply.code(401).send({
            code: "unauthorized",
            message: "Invalid bearer token format",
          });
          return reply;
        }
        const authCtx = authenticator.authenticateBearer(bearerToken);
        if (authCtx === null) {
          reply.code(401).send({
            code: "unauthorized",
            message: "Invalid or expired session token",
          });
          return reply;
        }
        request.authContext = authCtx;
      } else {
        const cookieVal = parseCookieHeader(
          request.headers.cookie,
          SESSION_COOKIE_NAME,
        );
        if (cookieVal === null) {
          reply.code(401).send({
            code: "unauthorized",
            message: "Authentication required",
          });
          return reply;
        }
        const authCtx = authenticator.authenticateCookie(cookieVal);
        if (authCtx === null) {
          reply.code(401).send({
            code: "unauthorized",
            message: "Invalid or expired session cookie",
          });
          return reply;
        }
        request.authContext = authCtx;

        const requiresCsrf =
          policy.csrfRequired === true ||
          (policy.csrfRequired !== false &&
            MUTATING_METHODS.has(request.method.toUpperCase()));
        if (requiresCsrf) {
          const csrfHeader = request.headers["x-csrf-token"];
          if (
            typeof csrfHeader !== "string" ||
            csrfHeader.length === 0 ||
            !safeStringEqual(csrfHeader, authCtx.csrfToken)
          ) {
            reply.code(403).send({
              code: "csrf_invalid",
              message: "Missing or invalid CSRF token",
            });
            return reply;
          }
        }
      }

      if (policy.roles !== undefined && policy.roles.length > 0) {
        const role = request.authContext.principal.schoolRole;
        if (!policy.roles.includes(role)) {
          reply.code(403).send({
            code: "forbidden",
            message: "Insufficient role for this resource",
          });
          return reply;
        }
      }

      return;
    }

    // Fail-closed for unsupported/unconfigured auth modes.
    reply.code(401).send({
      code: "unauthorized",
      message: `Authentication mode '${policy.auth}' is not enabled on this route`,
    });
    return reply;
  });

  app.addHook(
    "onSend",
    async (request: FastifyRequest, reply: FastifyReply, payload) => {
      const zone: ZoneId = request.zone ?? "ide";

      // Hard cookie ban on Zone 3 (embed) and Zone 4 (sandbox).
      if (zone === "embed" || zone === "sandbox") {
        if (reply.getHeader("set-cookie") !== undefined) {
          reply.removeHeader("set-cookie");
          request.log.error(
            { zone, url: request.url },
            "SECURITY_VIOLATION: Attempted to emit Set-Cookie on cookieless zone; header stripped",
          );
          onZoneCookieViolation?.({ zone, url: request.url });
        }
      }

      // Agent-only routes strictly forbid cookies, CORS reflection, and caching.
      if (request.routeOptions.config?.policy?.auth === "agent-only") {
        reply.header("Cache-Control", "no-store");
        reply.removeHeader("set-cookie");
        reply.removeHeader("access-control-allow-origin");
        reply.removeHeader("access-control-allow-credentials");
      }

      // Enforce zero COOP / COEP headers (invariant).
      reply.removeHeader("cross-origin-opener-policy");
      reply.removeHeader("cross-origin-embedder-policy");

      reply.header("Content-Security-Policy", buildCspHeader(zone, config));
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "strict-origin-when-cross-origin");

      return payload;
    },
  );
}
