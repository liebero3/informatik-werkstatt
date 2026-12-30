import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { BackendConfig } from "../../config.js";
import type { DatabaseManager } from "../../db/database-manager.js";
import { sha256Hex, type SessionService } from "../../auth/session-service.js";
import { decryptDockSecret } from "../dock-secret.js";
import { extractLti11LaunchGrading } from "../lti-outcomes.js";
import {
  isTrueParameter,
  resolveLtiLaunchIdentityAndBindings,
  UserLockedError,
  type LtiPlatformRow,
} from "../lti-shared.js";

export const LTI11_LAUNCH_PATH = "/dock/lti11/launch";

const OAUTH1A_TIMESTAMP_WINDOW_SECONDS = 300; // 5-minute window
const OAUTH1A_NONCE_TTL_MS = 10 * 60 * 1000; // 10-minute replay memory

export type OAuth1aParamInput =
  | Readonly<Record<string, string | readonly string[]>>
  | readonly (readonly [string, string])[];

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
 * Normalizes a base URL strictly per RFC 5849 Section 3.4.1.2:
 * lowercase scheme & host, strip default ports (:80 for http, :443 for https),
 * exclude query string and fragment.
 */
export function normalizeRfc5849BaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const isDefaultPort =
    (protocol === "http:" && (parsed.port === "" || parsed.port === "80")) ||
    (protocol === "https:" && (parsed.port === "" || parsed.port === "443"));
  const portSuffix = isDefaultPort ? "" : `:${parsed.port}`;
  const pathname = parsed.pathname.length > 0 ? parsed.pathname : "/";
  return `${protocol}//${hostname}${portSuffix}${pathname}`;
}

function toParamPairs(params: OAuth1aParamInput): Array<[string, string]> {
  if (Array.isArray(params)) {
    return params.map(([k, v]) => [k, v]);
  }
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") {
      pairs.push([k, v]);
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string") {
          pairs.push([k, item]);
        }
      }
    }
  }
  return pairs;
}

/**
 * Constructs the RFC 5849 Section 3.4.1 signature base string preserving
 * duplicate keys and sorting by `(encodedKey, encodedValue)`.
 */
export function buildOAuth1aBaseString(
  method: string,
  baseUrl: string,
  params: OAuth1aParamInput,
): string {
  const normalizedBaseUrl = normalizeRfc5849BaseUrl(baseUrl);
  const encodedPairs: Array<[string, string]> = [];
  for (const [k, v] of toParamPairs(params)) {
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
    rfc5849PercentEncode(normalizedBaseUrl),
    rfc5849PercentEncode(normalizedParams),
  ].join("&");
}

/**
 * Computes an RFC 5849 HMAC-SHA1 OAuth 1.0a signature (2-legged: empty token secret).
 */
export function computeOAuth1aSignature(
  method: string,
  baseUrl: string,
  params: OAuth1aParamInput,
  consumerSecret: string,
  tokenSecret = "",
): string {
  const baseString = buildOAuth1aBaseString(method, baseUrl, params);
  const signingKey = `${rfc5849PercentEncode(consumerSecret)}&${rfc5849PercentEncode(tokenSecret)}`;
  return createHmac("sha1", signingKey).update(baseString, "utf8").digest("base64");
}

function getSingleParam(
  pairs: readonly (readonly [string, string])[],
  key: string,
): string | undefined {
  for (const [k, v] of pairs) {
    if (k === key) {
      return v;
    }
  }
  return undefined;
}

export interface VerifyOAuth1aOptions {
  readonly method: string;
  readonly candidateBaseUrls: readonly string[];
  readonly params: OAuth1aParamInput;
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
 * enforcing a 5-minute timestamp window and supporting allowlisted candidate base URLs.
 */
export function verifyOAuth1aSignature(
  options: VerifyOAuth1aOptions,
): VerifyOAuth1aResult {
  const pairs = toParamPairs(options.params);
  const sigMethod = getSingleParam(pairs, "oauth_signature_method");
  if (sigMethod !== "HMAC-SHA1") {
    return {
      valid: false,
      reason: `Unsupported oauth_signature_method '${sigMethod ?? ""}'`,
    };
  }

  const providedSig = getSingleParam(pairs, "oauth_signature");
  if (providedSig === undefined || providedSig.length === 0) {
    return { valid: false, reason: "Missing oauth_signature" };
  }

  const rawTs = getSingleParam(pairs, "oauth_timestamp");
  if (rawTs === undefined || !/^\d+$/.test(rawTs)) {
    return { valid: false, reason: "Missing or invalid oauth_timestamp" };
  }
  const timestamp = Number.parseInt(rawTs, 10);
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > OAUTH1A_TIMESTAMP_WINDOW_SECONDS) {
    return { valid: false, reason: "oauth_timestamp outside 5-minute window" };
  }

  const nonce = getSingleParam(pairs, "oauth_nonce");
  if (nonce === undefined || nonce.trim().length === 0) {
    return { valid: false, reason: "Missing oauth_nonce" };
  }

  const providedBuf = Buffer.from(providedSig, "utf8");
  for (const baseUrl of options.candidateBaseUrls) {
    const normalizedBase = normalizeRfc5849BaseUrl(baseUrl);
    const expected = computeOAuth1aSignature(
      options.method,
      normalizedBase,
      pairs,
      options.consumerSecret,
    );
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      providedBuf.byteLength === expectedBuf.byteLength &&
      timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, matchedBaseUrl: normalizedBase };
    }
  }

  return { valid: false, reason: "Invalid OAuth 1.0a HMAC-SHA1 signature" };
}

function isLocalhostHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

function parseHostHeader(rawHost: string | undefined): {
  readonly hostname: string;
  readonly hostWithPort: string;
} | null {
  if (rawHost === undefined || rawHost.trim().length === 0) {
    return null;
  }
  const trimmed = rawHost.trim().toLowerCase();
  try {
    const parsed = new URL(`https://${trimmed}`);
    return {
      hostname: parsed.hostname.toLowerCase(),
      hostWithPort: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/**
 * Builds strict RFC 5849 candidate base URLs matching ONLY the actual request
 * `Host` header when it is in the allowlist (`ideHost` or `legacyAliasHosts`).
 * Non-localhost production hosts NEVER accept `http://`.
 */
function buildStrictCandidateLaunchUrls(
  requestHostHeader: string | undefined,
  requestUrl: string,
  config: BackendConfig,
): string[] {
  const parsedHost = parseHostHeader(requestHostHeader);
  if (parsedHost === null) {
    return [];
  }

  const isAllowedHost =
    parsedHost.hostname === config.ideHost ||
    config.legacyAliasHosts.includes(parsedHost.hostname) ||
    (isLocalhostHost(config.ideHost) && isLocalhostHost(parsedHost.hostname));

  if (!isAllowedHost) {
    return [];
  }

  const pathOnly = requestUrl.split("?")[0] || LTI11_LAUNCH_PATH;
  const urls = new Set<string>();
  urls.add(normalizeRfc5849BaseUrl(`https://${parsedHost.hostWithPort}${pathOnly}`));

  // Only permit http:// on explicit localhost hosts.
  if (isLocalhostHost(parsedHost.hostname)) {
    urls.add(normalizeRfc5849BaseUrl(`http://${parsedHost.hostWithPort}${pathOnly}`));
  }

  return [...urls];
}

function extractAllRequestParamPairs(
  requestUrl: string,
  rawBody: unknown,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];

  // 1. Include query parameters per RFC 5849 §3.4.1.3.1.
  const qIdx = requestUrl.indexOf("?");
  if (qIdx >= 0) {
    const searchParams = new URLSearchParams(requestUrl.slice(qIdx + 1));
    for (const [k, v] of searchParams.entries()) {
      pairs.push([k, v]);
    }
  }

  // 2. Include form body parameters preserving duplicate keys.
  if (rawBody !== null && typeof rawBody === "object") {
    for (const [k, v] of Object.entries(rawBody as Record<string, unknown>)) {
      if (typeof v === "string") {
        pairs.push([k, v]);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string") {
            pairs.push([k, item]);
          }
        }
      }
    }
  }

  return pairs;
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
    LTI11_LAUNCH_PATH,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const paramPairs = extractAllRequestParamPairs(request.url, request.body);
      const getParam = (key: string): string | undefined =>
        getSingleParam(paramPairs, key)?.trim();

      const ltiMessageType = getParam("lti_message_type");
      const ltiVersion = getParam("lti_version");
      if (
        ltiMessageType !== "basic-lti-launch-request" ||
        ltiVersion !== "LTI-1p0"
      ) {
        return reply.code(400).send({
          code: "invalid_lti11_launch",
          message:
            "Unsupported or missing lti_message_type (expected basic-lti-launch-request) or lti_version (expected LTI-1p0)",
        });
      }

      const consumerKey = getParam("oauth_consumer_key");
      const nonce = getParam("oauth_nonce");
      const timestamp = getParam("oauth_timestamp");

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

      if (
        platform === undefined ||
        platform.secret_enc === null ||
        platform.secret_enc.length === 0
      ) {
        return reply.code(401).send({
          code: "unknown_lti11_consumer",
          message: "Unknown or disabled LTI 1.1 consumer key",
        });
      }

      let consumerSecret: string;
      try {
        consumerSecret = decryptDockSecret(
          platform.secret_enc,
          config.agentTokenMasterKey,
          platform.id,
        );
      } catch {
        request.log.error(
          { platformId: platform.id },
          "Stored LTI 1.1 secret cannot be decrypted; the master key has changed since it was set",
        );
        return reply.code(500).send({
          code: "misconfigured_lti_platform",
          message: "LTI 1.1 platform secret cannot be read; it has to be set again",
        });
      }

      const candidateBaseUrls = buildStrictCandidateLaunchUrls(
        request.headers.host,
        request.url,
        config,
      );

      if (candidateBaseUrls.length === 0) {
        return reply.code(401).send({
          code: "disallowed_launch_host",
          message: "Request host is not allowlisted for LTI 1.1 launch",
        });
      }

      const sigResult = verifyOAuth1aSignature({
        method: request.method,
        candidateBaseUrls,
        params: paramPairs,
        consumerSecret,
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

      const userId = getParam("user_id");
      if (userId === undefined || userId.length === 0) {
        return reply.code(400).send({
          code: "missing_user_id",
          message: "Missing required LTI 1.1 user_id parameter",
        });
      }

      const rawRoles = (getParam("roles") ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r.length > 0);

      const contextId =
        getParam("context_id") || `lti11-context-${platform.id}`;
      const contextTitle = getParam("context_title");
      const contextLabel = getParam("context_label");
      const resourceLinkId = getParam("resource_link_id");
      const resourceLinkTitle = getParam("resource_link_title");

      // Normalize legacy custom_* params to canonical slugs (0 numeric LMS IDs!).
      const assignmentSlug = getParam("custom_assignment_slug");
      const examSlug =
        getParam("custom_exam_slug") ||
        getParam("custom_exam") ||
        getParam("custom_pruefung");
      const templateSlug =
        getParam("custom_template_slug") || getParam("custom_template");
      const continueFromSlug =
        getParam("custom_continue_from_slug") ||
        getParam("custom_continue_from") ||
        getParam("custom_fortsetzen");
      const moduleKind =
        getParam("custom_module_kind") || getParam("custom_typ");
      const sharedDevice = isTrueParameter(getParam("custom_shared_device"));
      const launchGrading = extractLti11LaunchGrading(
        getParam("lis_outcome_service_url"),
        getParam("lis_result_sourcedid"),
      );

      const externalUsername = getParam("ext_user_username");
      const displayName = getParam("lis_person_name_full");
      const firstName = getParam("lis_person_name_given");
      const lastName = getParam("lis_person_name_family");
      const email = getParam("lis_person_contact_email_primary");

      let result;
      try {
        result = resolveLtiLaunchIdentityAndBindings(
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
            ...(examSlug !== undefined && examSlug.length > 0
              ? { examSlug }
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
            sharedDevice,
            launchGrading,
            claimsJson: {
              roles: rawRoles,
              matchedBaseUrl: sigResult.matchedBaseUrl ?? null,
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
