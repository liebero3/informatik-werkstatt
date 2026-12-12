import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { BackendConfig } from "../../config.js";
import type { DatabaseManager } from "../../db/database-manager.js";
import { sha256Hex, type SessionService } from "../../auth/session-service.js";
import {
  resolveLtiLaunchIdentityAndBindings,
  type LtiPlatformRow,
} from "../lti-shared.js";

const OAUTH1A_TIMESTAMP_WINDOW_SECONDS = 300; // 5-minute window
const OAUTH1A_NONCE_TTL_MS = 10 * 60 * 1000; // 10-minute replay memory

/**
 * RFC 5849 Section 3.6 percent-encoding.
 */
export function rfc5849PercentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Constructs the RFC 5849 Section 3.4.1 signature base string.
 */
export function buildOAuth1aBaseString(
  method: string,
  baseUrl: string,
  params: Readonly<Record<string, string>>,
): string {
  const encodedPairs: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === "oauth_signature") {
      continue;
    }
    encodedPairs.push([rfc5849PercentEncode(k), rfc5849PercentEncode(v)]);
  }

  encodedPairs.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    if (a[1] !== b[1]) {
      return a[1] < b[1] ? -1 : 1;
    }
    return 0;
  });

  const normalizedParams = encodedPairs
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  return [
    method.toUpperCase(),
    rfc5849PercentEncode(baseUrl),
    rfc5849PercentEncode(normalizedParams),
  ].join("&");
}

/**
 * Computes an RFC 5849 HMAC-SHA1 OAuth 1.0a signature (2-legged: empty token secret).
 */
export function computeOAuth1aSignature(
  method: string,
  baseUrl: string,
  params: Readonly<Record<string, string>>,
  consumerSecret: string,
  tokenSecret = "",
): string {
  const baseString = buildOAuth1aBaseString(method, baseUrl, params);
  const signingKey = `${rfc5849PercentEncode(consumerSecret)}&${rfc5849PercentEncode(tokenSecret)}`;
  return createHmac("sha1", signingKey).update(baseString, "utf8").digest("base64");
}

export interface VerifyOAuth1aOptions {
  readonly method: string;
  readonly candidateBaseUrls: readonly string[];
  readonly params: Readonly<Record<string, string>>;
  readonly consumerSecret: string;
  readonly nowSeconds?: number;
}

export interface VerifyOAuth1aResult {
  readonly valid: boolean;
  readonly matchedBaseUrl?: string;
  readonly reason?: string;
}

/**
 * Verifies an RFC 5849 OAuth 1.0a HMAC-SHA1 signature using `timingSafeEqual`,
 * enforcing a 5-minute timestamp window and supporting multiple candidate base URLs
 * (for `APP_LEGACY_ALIAS_HOSTS` cutover launches).
 */
export function verifyOAuth1aSignature(
  options: VerifyOAuth1aOptions,
): VerifyOAuth1aResult {
  const sigMethod = options.params["oauth_signature_method"];
  if (sigMethod !== "HMAC-SHA1") {
    return {
      valid: false,
      reason: `Unsupported oauth_signature_method '${sigMethod ?? ""}'`,
    };
  }

  const providedSig = options.params["oauth_signature"];
  if (providedSig === undefined || providedSig.length === 0) {
    return { valid: false, reason: "Missing oauth_signature" };
  }

  const rawTs = options.params["oauth_timestamp"];
  if (rawTs === undefined || !/^\d+$/.test(rawTs)) {
    return { valid: false, reason: "Missing or invalid oauth_timestamp" };
  }
  const timestamp = Number.parseInt(rawTs, 10);
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > OAUTH1A_TIMESTAMP_WINDOW_SECONDS) {
    return { valid: false, reason: "oauth_timestamp outside 5-minute window" };
  }

  const nonce = options.params["oauth_nonce"];
  if (nonce === undefined || nonce.trim().length === 0) {
    return { valid: false, reason: "Missing oauth_nonce" };
  }

  const providedBuf = Buffer.from(providedSig, "utf8");
  for (const baseUrl of options.candidateBaseUrls) {
    const expected = computeOAuth1aSignature(
      options.method,
      baseUrl,
      options.params,
      options.consumerSecret,
    );
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      providedBuf.byteLength === expectedBuf.byteLength &&
      timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, matchedBaseUrl: baseUrl };
    }
  }

  return { valid: false, reason: "Invalid OAuth 1.0a HMAC-SHA1 signature" };
}

function coerceStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === null || typeof raw !== "object") {
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (Array.isArray(v) && typeof v[0] === "string") {
      out[k] = v[0];
    }
  }
  return out;
}

function buildCandidateLaunchUrls(
  requestHost: string | undefined,
  requestPath: string,
  config: BackendConfig,
): string[] {
  const pathOnly = requestPath.split("?")[0] || "/dock/lti11/launch";
  const urls = new Set<string>();

  // Primary configured IDE origin.
  urls.add(`${config.ideOrigin.replace(/\/+$/, "")}${pathOnly}`);

  // Current request Host header (both https and http for reverse-proxy/local dev).
  if (requestHost !== undefined && requestHost.trim().length > 0) {
    const hostClean = requestHost.trim().toLowerCase();
    urls.add(`https://${hostClean}${pathOnly}`);
    urls.add(`http://${hostClean}${pathOnly}`);
  }

  // Legacy cutover alias hosts (APP_LEGACY_ALIAS_HOSTS, e.g. online-ide.luisen-gym.de).
  for (const aliasHost of config.legacyAliasHosts) {
    urls.add(`https://${aliasHost}${pathOnly}`);
    urls.add(`http://${aliasHost}${pathOnly}`);
  }

  return [...urls];
}

export interface RegisterLti11DockOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly sessionService: SessionService;
}

/**
 * Registers the isolated LTI 1.1 Compatibility Dock (`POST /dock/lti11/launch`).
 * Cleanly toggleable via `OIDE_DOCK_LTI11=0|1` / `enabledDocks`.
 */
export function registerLti11Dock(
  app: FastifyInstance,
  options: RegisterLti11DockOptions,
): void {
  const { config, dbManager, sessionService } = options;

  app.post(
    "/dock/lti11/launch",
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const params = coerceStringRecord(request.body);
      const consumerKey = params["oauth_consumer_key"]?.trim();
      const nonce = params["oauth_nonce"]?.trim();
      const timestamp = params["oauth_timestamp"]?.trim();

      if (
        consumerKey === undefined ||
        consumerKey.length === 0 ||
        nonce === undefined ||
        nonce.length === 0 ||
        timestamp === undefined ||
        timestamp.length === 0
      ) {
        return reply.code(400).send({
          code: "invalid_lti11_launch",
          message:
            "Missing required OAuth 1.0a parameters (oauth_consumer_key, oauth_nonce, oauth_timestamp)",
        });
      }

      const platform = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT * FROM dock_platforms
              WHERE dock_kind = 'lti11' AND enabled = 1 AND client_id = ?
              LIMIT 1`,
          )
          .get(consumerKey) as unknown as LtiPlatformRow | undefined;
      });

      if (platform === undefined || platform.secret_enc === null || platform.secret_enc.length === 0) {
        return reply.code(401).send({
          code: "unknown_lti11_consumer",
          message: "Unknown or disabled LTI 1.1 consumer key",
        });
      }

      const candidateBaseUrls = buildCandidateLaunchUrls(
        request.headers.host,
        request.url,
        config,
      );

      const sigResult = verifyOAuth1aSignature({
        method: request.method,
        candidateBaseUrls,
        params,
        consumerSecret: platform.secret_enc,
      });

      if (!sigResult.valid) {
        return reply.code(401).send({
          code: "invalid_oauth_signature",
          message: sigResult.reason ?? "Invalid OAuth 1.0a signature",
        });
      }

      // Single-use nonce replay protection in ephemeral_tokens(purpose='lti_nonce').
      const nonceKey = sha256Hex(`lti11:${consumerKey}:${timestamp}:${nonce}`);
      const expiresAt = new Date(Date.now() + OAUTH1A_NONCE_TTL_MS).toISOString();
      const nonceAccepted = dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT OR IGNORE INTO ephemeral_tokens (token_key, purpose, payload_json, expires_at)
             VALUES (?, 'lti_nonce', ?, ?)`,
          )
          .run(
            nonceKey,
            JSON.stringify({ consumerKey, timestamp, nonce }),
            expiresAt,
          );
        return Number(res.changes) > 0;
      }, "lti11:record-nonce");

      if (!nonceAccepted) {
        return reply.code(401).send({
          code: "replayed_oauth_nonce",
          message: "OAuth 1.0a nonce has already been used",
        });
      }

      const userId = params["user_id"]?.trim();
      if (userId === undefined || userId.length === 0) {
        return reply.code(400).send({
          code: "missing_user_id",
          message: "Missing required LTI 1.1 user_id parameter",
        });
      }

      const rawRoles = (params["roles"] ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r.length > 0);

      const contextId =
        params["context_id"]?.trim() || `lti11-context-${platform.id}`;
      const contextTitle = params["context_title"]?.trim();
      const contextLabel = params["context_label"]?.trim();
      const resourceLinkId = params["resource_link_id"]?.trim();
      const resourceLinkTitle = params["resource_link_title"]?.trim();

      // Normalize legacy custom_* params to canonical slugs (0 numeric LMS IDs!).
      const assignmentSlug = params["custom_assignment_slug"]?.trim();
      const templateSlug =
        params["custom_template_slug"]?.trim() ||
        params["custom_template"]?.trim();
      const continueFromSlug =
        params["custom_continue_from_slug"]?.trim() ||
        params["custom_continue_from"]?.trim() ||
        params["custom_fortsetzen"]?.trim();
      const moduleKind =
        params["custom_module_kind"]?.trim() || params["custom_typ"]?.trim();

      const externalUsername = params["ext_user_username"]?.trim();
      const displayName = params["lis_person_name_full"]?.trim();
      const firstName = params["lis_person_name_given"]?.trim();
      const lastName = params["lis_person_name_family"]?.trim();
      const email = params["lis_person_contact_email_primary"]?.trim();

      const result = resolveLtiLaunchIdentityAndBindings(
        dbManager,
        sessionService,
        {
          platform,
          dockKind: "lti11",
          externalSubject: userId,
          ...(externalUsername !== undefined && externalUsername.length > 0
            ? { externalUsername }
            : {}),
          ...(displayName !== undefined && displayName.length > 0
            ? { displayName }
            : {}),
          ...(firstName !== undefined && firstName.length > 0
            ? { firstName }
            : {}),
          ...(lastName !== undefined && lastName.length > 0
            ? { lastName }
            : {}),
          ...(email !== undefined && email.length > 0 ? { email } : {}),
          rawRoles,
          contextId,
          ...(contextTitle !== undefined && contextTitle.length > 0
            ? { contextTitle }
            : {}),
          ...(contextLabel !== undefined && contextLabel.length > 0
            ? { contextLabel }
            : {}),
          ...(resourceLinkId !== undefined && resourceLinkId.length > 0
            ? { resourceLinkId }
            : {}),
          ...(resourceLinkTitle !== undefined && resourceLinkTitle.length > 0
            ? { resourceLinkTitle }
            : {}),
          ...(assignmentSlug !== undefined && assignmentSlug.length > 0
            ? { assignmentSlug }
            : {}),
          ...(templateSlug !== undefined && templateSlug.length > 0
            ? { templateSlug }
            : {}),
          ...(continueFromSlug !== undefined && continueFromSlug.length > 0
            ? { continueFromSlug }
            : {}),
          ...(moduleKind !== undefined && moduleKind.length > 0
            ? { moduleKind }
            : {}),
          claimsJson: {
            roles: rawRoles,
            matchedBaseUrl: sigResult.matchedBaseUrl ?? null,
          },
        },
      );

      // Safari-ITP safe: 303 See Other to fragment URL (#code=...), 0 Set-Cookie headers.
      return reply.redirect(result.handoffUrl, 303);
    },
  );
}
