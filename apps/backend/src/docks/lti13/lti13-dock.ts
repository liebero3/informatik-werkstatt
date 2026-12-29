import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  createRemoteJWKSet,
  exportJWK,
  importSPKI,
  jwtVerify,
  type JWK,
  type JWTVerifyGetKey,
} from "jose";
import type { BackendConfig } from "../../config.js";
import type { DatabaseManager } from "../../db/database-manager.js";
import { sha256Hex, type SessionService } from "../../auth/session-service.js";
import {
  extractLti13LaunchGrading,
  LTI_AGS_ENDPOINT_CLAIM,
} from "../lti-outcomes.js";
import {
  isTrueParameter,
  resolveLtiLaunchIdentityAndBindings,
  UserLockedError,
  type LtiPlatformRow,
} from "../lti-shared.js";

export const LTI13_JWKS_PATH = "/.well-known/jwks.json";
export const LTI13_LOGIN_PATH = "/dock/lti13/login";
export const LTI13_LAUNCH_PATH = "/dock/lti13/launch";

const SECRET_NAME_LTI13_JWKS = "lti13_rs256_jwks";
const LTI_LOGIN_STATE_TTL_MS = 120 * 1000; // 120s TTL per CR2-03

const LTI_CLAIM_MESSAGE_TYPE =
  "https://purl.imsglobal.org/spec/lti/claim/message_type";
const LTI_CLAIM_VERSION = "https://purl.imsglobal.org/spec/lti/claim/version";
const LTI_CLAIM_DEPLOYMENT_ID =
  "https://purl.imsglobal.org/spec/lti/claim/deployment_id";
const LTI_CLAIM_ROLES = "https://purl.imsglobal.org/spec/lti/claim/roles";
const LTI_CLAIM_CONTEXT = "https://purl.imsglobal.org/spec/lti/claim/context";
const LTI_CLAIM_RESOURCE_LINK =
  "https://purl.imsglobal.org/spec/lti/claim/resource_link";
const LTI_CLAIM_CUSTOM = "https://purl.imsglobal.org/spec/lti/claim/custom";

export interface StoredRsaKeyEntry {
  readonly kid: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly createdAt: string;
}

export interface Lti13KeyStorePayload {
  readonly active: StoredRsaKeyEntry;
  readonly previous?: StoredRsaKeyEntry;
}

export interface Lti13PlatformConfig {
  readonly authEndpoint?: string;
  readonly jwksUri?: string;
  readonly tokenEndpoint?: string;
}

export type Lti13JwksResolver = (
  platform: LtiPlatformRow,
  platformConfig: Lti13PlatformConfig,
) => JWTVerifyGetKey;

export interface RegisterLti13DockOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly sessionService: SessionService;
  readonly jwksResolver?: Lti13JwksResolver;
}

function generateRsaKeyEntry(): StoredRsaKeyEntry {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const kid = createHash("sha256")
    .update(publicKey, "utf8")
    .digest("base64url")
    .slice(0, 16);
  return {
    kid,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Loads or creates the tool's persisted RS256 JWKS keypair(s) in `server_secrets`.
 */
export function ensureLti13KeyStore(
  dbManager: DatabaseManager,
): Lti13KeyStorePayload {
  const existing = dbManager.read((db) => {
    return db
      .prepare("SELECT value_enc FROM server_secrets WHERE name = ?")
      .get(SECRET_NAME_LTI13_JWKS) as { value_enc: string } | undefined;
  });

  if (existing !== undefined) {
    const parsed = JSON.parse(existing.value_enc) as Partial<Lti13KeyStorePayload>;
    if (
      parsed.active !== undefined &&
      typeof parsed.active.kid === "string" &&
      typeof parsed.active.publicKeyPem === "string"
    ) {
      return parsed as Lti13KeyStorePayload;
    }
  }

  const fresh: Lti13KeyStorePayload = { active: generateRsaKeyEntry() };

  return dbManager.writeTx((db) => {
    const raced = db
      .prepare("SELECT value_enc FROM server_secrets WHERE name = ?")
      .get(SECRET_NAME_LTI13_JWKS) as { value_enc: string } | undefined;
    if (raced !== undefined) {
      return JSON.parse(raced.value_enc) as Lti13KeyStorePayload;
    }
    db.prepare(
      "INSERT INTO server_secrets (name, value_enc) VALUES (?, ?)",
    ).run(SECRET_NAME_LTI13_JWKS, JSON.stringify(fresh));
    return fresh;
  }, "lti13:ensure-rs256-keys");
}

function parsePlatformConfig(raw: string): Lti13PlatformConfig {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Lti13PlatformConfig;
    }
  } catch {
    // ignore
  }
  return {};
}

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

/**
 * One spelling for LMS base addresses: host names are case-insensitive, and a default port or a
 * trailing slash does not make a different LMS.
 */
export function normalizeIssuer(raw: string): string {
  if (!URL.canParse(raw)) {
    return raw;
  }
  const url = new URL(raw);
  // Anything else, such as `moodle.example.org:443`, has no origin that tells hosts apart.
  if (!/^https?:$/.test(url.protocol)) {
    return raw;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

export function isAllowedPlatformUrl(
  rawUrl: string | undefined,
  allowInsecureLocalhost: boolean,
): boolean {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") {
      return true;
    }
    if (
      parsed.protocol === "http:" &&
      allowInsecureLocalhost &&
      isLocalhostHostname(parsed.hostname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getStringField(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return undefined;
}

/**
 * Registers the LTI 1.3 Advantage Hexagonal Dock:
 * - `GET /.well-known/jwks.json`
 * - `GET /dock/lti13/login` & `POST /dock/lti13/login`
 * - `POST /dock/lti13/launch`
 */
export function registerLti13Dock(
  app: FastifyInstance,
  options: RegisterLti13DockOptions,
): void {
  const { config, dbManager, sessionService, jwksResolver } = options;

  const remoteJwksCache = new Map<string, JWTVerifyGetKey>();
  const resolveJwks: Lti13JwksResolver =
    jwksResolver ??
    ((_platform, platformConfig) => {
      if (
        !isAllowedPlatformUrl(platformConfig.jwksUri, config.devAuthEnabled) ||
        platformConfig.jwksUri === undefined
      ) {
        throw new Error(
          "LTI 1.3 platform has missing or disallowed jwksUri (https: required)",
        );
      }
      let cached = remoteJwksCache.get(platformConfig.jwksUri);
      if (cached === undefined) {
        cached = createRemoteJWKSet(new URL(platformConfig.jwksUri));
        remoteJwksCache.set(platformConfig.jwksUri, cached);
      }
      return cached;
    });

  // GET /.well-known/jwks.json — Tool's public RS256 JWK Set (with rotation support).
  app.get(
    LTI13_JWKS_PATH,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (_request, reply) => {
      const store = ensureLti13KeyStore(dbManager);
      const entries: StoredRsaKeyEntry[] = [store.active];
      if (store.previous !== undefined) {
        entries.push(store.previous);
      }

      const keys: JWK[] = [];
      for (const entry of entries) {
        const keyObj = await importSPKI(entry.publicKeyPem, "RS256");
        const jwk = await exportJWK(keyObj);
        keys.push({
          ...jwk,
          kid: entry.kid,
          alg: "RS256",
          use: "sig",
        });
      }

      return reply
        .code(200)
        .header("Cache-Control", "public, max-age=300")
        .send({ keys });
    },
  );

  // Shared OIDC third-party initiated login handler (GET & POST /dock/lti13/login).
  const handleLogin = async (
    params: Record<string, unknown>,
  ): Promise<
    | { readonly ok: true; readonly redirectUrl: string }
    | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
  > => {
    const iss = getStringField(params, "iss");
    const loginHint = getStringField(params, "login_hint");
    const targetLinkUri = getStringField(params, "target_link_uri");
    const ltiMessageHint = getStringField(params, "lti_message_hint");
    const clientId = getStringField(params, "client_id");
    const deploymentId = getStringField(params, "lti_deployment_id");

    if (iss === undefined || loginHint === undefined) {
      return {
        ok: false,
        status: 400,
        code: "invalid_lti_login",
        message: "Missing required LTI 1.3 login parameters (iss, login_hint)",
      };
    }

    const wantedIssuer = normalizeIssuer(iss);
    const candidates = dbManager
      .read(
        (db) =>
          db
            .prepare(
              `SELECT * FROM dock_platforms
                WHERE dock_kind = 'lti13' AND enabled = 1 AND (? IS NULL OR client_id = ?)
                ORDER BY id`,
            )
            .all(clientId ?? null, clientId ?? null) as unknown as LtiPlatformRow[],
      )
      .filter((row) => normalizeIssuer(row.issuer) === wantedIssuer);
    if (clientId === undefined && candidates.length > 1) {
      return {
        ok: false,
        status: 400,
        code: "ambiguous_lti_platform",
        message:
          "Multiple LTI 1.3 platforms match this issuer; client_id is required",
      };
    }

    const platform = candidates[0];
    if (platform === undefined) {
      return {
        ok: false,
        status: 401,
        code: "unknown_lti_platform",
        message: "Unknown or disabled LTI 1.3 platform",
      };
    }

    const platformConfig = parsePlatformConfig(platform.config_json);
    if (
      !isAllowedPlatformUrl(platformConfig.authEndpoint, config.devAuthEnabled) ||
      platformConfig.authEndpoint === undefined
    ) {
      return {
        ok: false,
        status: 500,
        code: "misconfigured_lti_platform",
        message:
          "LTI 1.3 platform has missing or disallowed authEndpoint (https: required)",
      };
    }

    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const tokenKey = sha256Hex(`lti13_state:${state}`);
    const expiresAt = new Date(Date.now() + LTI_LOGIN_STATE_TTL_MS).toISOString();

    dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO ephemeral_tokens (token_key, purpose, payload_json, expires_at)
         VALUES (?, 'lti_nonce', ?, ?)`,
      ).run(
        tokenKey,
        JSON.stringify({
          platformId: platform.id,
          // As sent, because the id_token has to repeat exactly this spelling.
          issuer: iss,
          clientId: platform.client_id,
          deploymentId: deploymentId ?? platform.deployment_id,
          nonce,
          targetLinkUri: targetLinkUri ?? `${config.ideOrigin}${LTI13_LAUNCH_PATH}`,
        }),
        expiresAt,
      );
    }, "lti13:save-login-state");

    const authUrl = new URL(platformConfig.authEndpoint);
    authUrl.searchParams.set("scope", "openid");
    authUrl.searchParams.set("response_type", "id_token");
    authUrl.searchParams.set("response_mode", "form_post");
    authUrl.searchParams.set("prompt", "none");
    authUrl.searchParams.set("client_id", platform.client_id);
    authUrl.searchParams.set(
      "redirect_uri",
      `${config.ideOrigin}${LTI13_LAUNCH_PATH}`,
    );
    authUrl.searchParams.set("login_hint", loginHint);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    if (ltiMessageHint !== undefined) {
      authUrl.searchParams.set("lti_message_hint", ltiMessageHint);
    }

    return { ok: true, redirectUrl: authUrl.toString() };
  };

  app.get(
    LTI13_LOGIN_PATH,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const result = await handleLogin(
        (request.query ?? {}) as Record<string, unknown>,
      );
      if (!result.ok) {
        return reply
          .code(result.status)
          .send({ code: result.code, message: result.message });
      }
      return reply.redirect(result.redirectUrl, 302);
    },
  );

  app.post(
    LTI13_LOGIN_PATH,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const body =
        request.body !== null && typeof request.body === "object"
          ? (request.body as Record<string, unknown>)
          : {};
      const result = await handleLogin(body);
      if (!result.ok) {
        return reply
          .code(result.status)
          .send({ code: result.code, message: result.message });
      }
      return reply.redirect(result.redirectUrl, 302);
    },
  );

  // POST /dock/lti13/launch — Verifies RS256 id_token, consumes single-use state/nonce, 303 to /app/dock-handoff#code=...
  app.post(
    LTI13_LAUNCH_PATH,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const body =
        request.body !== null && typeof request.body === "object"
          ? (request.body as Record<string, unknown>)
          : {};

      const idToken = getStringField(body, "id_token");
      const state = getStringField(body, "state");
      if (idToken === undefined || state === undefined) {
        return reply.code(400).send({
          code: "invalid_lti_launch",
          message: "Missing required id_token or state parameter",
        });
      }

      // Atomically consume single-use state + nonce from ephemeral_tokens.
      const tokenKey = sha256Hex(`lti13_state:${state}`);
      const nowIso = new Date().toISOString();
      const consumed = dbManager.writeTx((db) => {
        const upd = db
          .prepare(
            `UPDATE ephemeral_tokens
                SET consumed_at = ?
              WHERE token_key = ?
                AND purpose = 'lti_nonce'
                AND consumed_at IS NULL
                AND expires_at > ?`,
          )
          .run(nowIso, tokenKey, nowIso);
        if (Number(upd.changes) !== 1) {
          return null;
        }

        const row = db
          .prepare(
            `SELECT payload_json
               FROM ephemeral_tokens
              WHERE token_key = ? AND purpose = 'lti_nonce'`,
          )
          .get(tokenKey) as { payload_json: string } | undefined;
        if (row === undefined) {
          return null;
        }

        return JSON.parse(row.payload_json) as {
          platformId: number;
          issuer: string;
          clientId: string;
          deploymentId?: string;
          nonce: string;
        };
      }, "lti13:consume-login-state");

      if (consumed === null) {
        return reply.code(401).send({
          code: "invalid_or_replayed_state",
          message: "LTI 1.3 login state is invalid, expired, or already used",
        });
      }

      const platform = dbManager.read((db) => {
        return db
          .prepare(
            "SELECT * FROM dock_platforms WHERE id = ? AND dock_kind = 'lti13' AND enabled = 1",
          )
          .get(consumed.platformId) as unknown as LtiPlatformRow | undefined;
      });
      if (platform === undefined) {
        return reply.code(401).send({
          code: "unknown_lti_platform",
          message: "LTI 1.3 platform is no longer enabled",
        });
      }

      const platformConfig = parsePlatformConfig(platform.config_json);
      let payload: Record<string, unknown>;
      try {
        const jwks = resolveJwks(platform, platformConfig);
        const verified = await jwtVerify(idToken, jwks, {
          issuer: consumed.issuer,
          audience: platform.client_id,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "iat", "sub", "nonce"],
        });
        payload = verified.payload as Record<string, unknown>;
      } catch (err: unknown) {
        return reply.code(401).send({
          code: "invalid_id_token",
          message:
            err instanceof Error
              ? err.message
              : "LTI 1.3 id_token verification failed",
        });
      }

      // Per OIDC Core §3.1.3.7: if aud is a multi-element array, azp MUST match client_id.
      if (Array.isArray(payload["aud"]) && payload["aud"].length > 1) {
        if (payload["azp"] !== platform.client_id) {
          return reply.code(401).send({
            code: "invalid_azp",
            message: "LTI 1.3 id_token with multiple audiences must have matching azp",
          });
        }
      }

      // Verify exact nonce match.
      if (payload["nonce"] !== consumed.nonce) {
        return reply.code(401).send({
          code: "invalid_nonce",
          message: "LTI 1.3 id_token nonce mismatch",
        });
      }

      const messageType = payload[LTI_CLAIM_MESSAGE_TYPE];
      const version = payload[LTI_CLAIM_VERSION];
      const deploymentId = getStringField(payload, LTI_CLAIM_DEPLOYMENT_ID);
      const sub = getStringField(payload, "sub");

      if (
        messageType !== "LtiResourceLinkRequest" ||
        version !== "1.3.0" ||
        sub === undefined ||
        deploymentId === undefined
      ) {
        return reply.code(400).send({
          code: "invalid_lti_claims",
          message: "Invalid or missing required LTI 1.3 message claims",
        });
      }

      if (
        (platform.deployment_id.length > 0 &&
          deploymentId !== platform.deployment_id) ||
        (consumed.deploymentId !== undefined &&
          consumed.deploymentId.length > 0 &&
          deploymentId !== consumed.deploymentId)
      ) {
        return reply.code(401).send({
          code: "invalid_deployment_id",
          message: "LTI 1.3 deployment_id mismatch",
        });
      }

      const rawRoles = Array.isArray(payload[LTI_CLAIM_ROLES])
        ? (payload[LTI_CLAIM_ROLES] as unknown[]).filter(
            (r): r is string => typeof r === "string",
          )
        : [];

      const contextClaim =
        typeof payload[LTI_CLAIM_CONTEXT] === "object" &&
        payload[LTI_CLAIM_CONTEXT] !== null
          ? (payload[LTI_CLAIM_CONTEXT] as Record<string, unknown>)
          : {};
      const resourceLinkClaim =
        typeof payload[LTI_CLAIM_RESOURCE_LINK] === "object" &&
        payload[LTI_CLAIM_RESOURCE_LINK] !== null
          ? (payload[LTI_CLAIM_RESOURCE_LINK] as Record<string, unknown>)
          : {};
      const customClaim =
        typeof payload[LTI_CLAIM_CUSTOM] === "object" &&
        payload[LTI_CLAIM_CUSTOM] !== null
          ? (payload[LTI_CLAIM_CUSTOM] as Record<string, unknown>)
          : {};

      const contextId =
        getStringField(contextClaim, "id") ?? `default-context-${platform.id}`;
      const contextTitle = getStringField(contextClaim, "title");
      const contextLabel = getStringField(contextClaim, "label");
      const resourceLinkId = getStringField(resourceLinkClaim, "id");
      const resourceLinkTitle = getStringField(resourceLinkClaim, "title");

      const assignmentSlug = getStringField(customClaim, "assignment_slug");
      const examSlug =
        getStringField(customClaim, "exam_slug") ??
        getStringField(customClaim, "exam") ??
        getStringField(customClaim, "pruefung");
      const templateSlug =
        getStringField(customClaim, "template_slug") ??
        getStringField(customClaim, "template");
      const continueFromSlug =
        getStringField(customClaim, "continue_from_slug") ??
        getStringField(customClaim, "continue_from");
      const moduleKind =
        getStringField(customClaim, "module_kind") ??
        getStringField(customClaim, "typ");
      const sharedDevice = isTrueParameter(getStringField(customClaim, "shared_device"));
      const launchGrading = extractLti13LaunchGrading(
        payload[LTI_AGS_ENDPOINT_CLAIM],
        sub,
      );

      const externalUsername = getStringField(payload, "preferred_username");
      const displayName = getStringField(payload, "name");
      const firstName = getStringField(payload, "given_name");
      const lastName = getStringField(payload, "family_name");
      const email = getStringField(payload, "email");
      const emailVerified =
        typeof payload["email_verified"] === "boolean"
          ? payload["email_verified"]
          : undefined;

      let result;
      try {
        result = resolveLtiLaunchIdentityAndBindings(
          dbManager,
          sessionService,
          {
            platform,
            dockKind: "lti13",
            externalSubject: sub,
            ...(externalUsername !== undefined ? { externalUsername } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(firstName !== undefined ? { firstName } : {}),
            ...(lastName !== undefined ? { lastName } : {}),
            ...(email !== undefined ? { email } : {}),
            ...(emailVerified !== undefined ? { emailVerified } : {}),
            rawRoles,
            contextId,
            ...(contextTitle !== undefined ? { contextTitle } : {}),
            ...(contextLabel !== undefined ? { contextLabel } : {}),
            ...(resourceLinkId !== undefined ? { resourceLinkId } : {}),
            ...(resourceLinkTitle !== undefined ? { resourceLinkTitle } : {}),
            ...(assignmentSlug !== undefined ? { assignmentSlug } : {}),
            ...(examSlug !== undefined ? { examSlug } : {}),
            ...(templateSlug !== undefined ? { templateSlug } : {}),
            ...(continueFromSlug !== undefined ? { continueFromSlug } : {}),
            ...(moduleKind !== undefined ? { moduleKind } : {}),
            sharedDevice,
            launchGrading,
            claimsJson: {
              roles: rawRoles,
              deploymentId,
            },
          },
        );
      } catch (err: unknown) {
        if (err instanceof UserLockedError) {
          return reply.code(403).send({
            code: "account_locked",
            message: "User account is locked",
          });
        }
        throw err;
      }

      // Safari-ITP safe: 303 See Other to fragment URL (#code=...), 0 Set-Cookie headers.
      return reply.redirect(result.handoffUrl, 303);
    },
  );
}
