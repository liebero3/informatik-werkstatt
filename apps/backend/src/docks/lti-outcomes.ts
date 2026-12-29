import { createHash, randomBytes, randomUUID } from "node:crypto";
import { importPKCS8, SignJWT } from "jose";
import type { DatabaseManager } from "../db/database-manager.js";
import { decryptDockSecret } from "./dock-secret.js";
import {
  computeOAuth1aSignature,
  rfc5849PercentEncode,
} from "./lti11/lti11-dock.js";
import {
  ensureLti13KeyStore,
  isAllowedPlatformUrl,
  normalizeIssuer,
  type Lti13PlatformConfig,
} from "./lti13/lti13-dock.js";
import type { LtiPlatformRow } from "./lti-shared.js";

export const LTI_AGS_ENDPOINT_CLAIM =
  "https://purl.imsglobal.org/spec/lti-ags/claim/endpoint";
export const LTI_AGS_SCOPE_SCORE =
  "https://purl.imsglobal.org/spec/lti-ags/scope/score";

const MAX_URL_LENGTH = 2048;
const MAX_SOURCED_ID_LENGTH = 2048;
const MAX_SCOPES = 32;
const MAX_SCOPE_LENGTH = 256;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;
const MAX_ERROR_LENGTH = 480;
const OUTBOUND_REQUEST_TIMEOUT_MS = 15_000;

export type Lti11LaunchGrading =
  | {
      readonly kind: "lti11";
      readonly graded: true;
      readonly outcomeServiceUrl: string;
      readonly sourcedId: string;
    }
  | {
      readonly kind: "lti11";
      readonly graded: false;
    };

export type Lti13LaunchGrading =
  | {
      readonly kind: "lti13";
      readonly graded: true;
      readonly lineitem: string;
      readonly lineitems?: string;
      readonly scopes: readonly string[];
      readonly externalSubject: string;
    }
  | {
      readonly kind: "lti13";
      readonly graded: false;
    };

export type LtiLaunchGrading = Lti11LaunchGrading | Lti13LaunchGrading;

export type LtiGradeDeliveryResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly error: string;
      readonly httpStatus?: number;
    };

export interface LtiOutboundUrlOptions {
  readonly allowInsecureLocalhost: boolean;
}

/**
 * Extracts LTI 1.1 Basic Outcomes parameters from a launch request.
 * Unscored/ungraded activities cleanly return `{ kind: "lti11", graded: false }`.
 */
export function extractLti11LaunchGrading(
  rawOutcomeServiceUrl: string | undefined,
  rawSourcedId: string | undefined,
): Lti11LaunchGrading {
  const outcomeServiceUrl = rawOutcomeServiceUrl?.trim() ?? "";
  const sourcedId = rawSourcedId?.trim() ?? "";
  if (
    outcomeServiceUrl.length === 0 ||
    sourcedId.length === 0 ||
    outcomeServiceUrl.length > MAX_URL_LENGTH ||
    sourcedId.length > MAX_SOURCED_ID_LENGTH
  ) {
    return { kind: "lti11", graded: false };
  }
  return {
    kind: "lti11",
    graded: true,
    outcomeServiceUrl,
    sourcedId,
  };
}

/**
 * Extracts LTI 1.3 Advantage AGS endpoint parameters from an `id_token` claim.
 * Unscored/ungraded activities (missing claim, missing lineitem, or missing score scope)
 * cleanly return `{ kind: "lti13", graded: false }`.
 */
export function extractLti13LaunchGrading(
  rawAgsClaim: unknown,
  externalSubject: string,
): Lti13LaunchGrading {
  if (
    typeof rawAgsClaim !== "object" ||
    rawAgsClaim === null ||
    Array.isArray(rawAgsClaim)
  ) {
    return { kind: "lti13", graded: false };
  }
  const claim = rawAgsClaim as Record<string, unknown>;
  const rawLineitem =
    typeof claim["lineitem"] === "string" ? claim["lineitem"].trim() : "";
  const rawLineitems =
    typeof claim["lineitems"] === "string" ? claim["lineitems"].trim() : "";
  const rawScopes = Array.isArray(claim["scope"])
    ? (claim["scope"] as unknown[])
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s.length <= MAX_SCOPE_LENGTH)
        .slice(0, MAX_SCOPES)
    : [];

  if (
    rawLineitem.length === 0 ||
    rawLineitem.length > MAX_URL_LENGTH ||
    externalSubject.trim().length === 0 ||
    !rawScopes.includes(LTI_AGS_SCOPE_SCORE)
  ) {
    return { kind: "lti13", graded: false };
  }

  return {
    kind: "lti13",
    graded: true,
    lineitem: rawLineitem,
    ...(rawLineitems.length > 0 && rawLineitems.length <= MAX_URL_LENGTH
      ? { lineitems: rawLineitems }
      : {}),
    scopes: rawScopes,
    externalSubject: externalSubject.trim(),
  };
}

/**
 * SSRF guard for outbound LTI grade passback requests.
 * Requires `https:` (or localhost `http:` only when `allowInsecureLocalhost` is true),
 * forbids embedded URL credentials, and pins the target origin strictly to the registered
 * platform issuer origin.
 */
export function assertAllowedLtiOutboundUrl(
  targetUrl: string,
  platformIssuer: string,
  options: LtiOutboundUrlOptions,
): URL {
  if (!isAllowedPlatformUrl(targetUrl, options.allowInsecureLocalhost)) {
    throw new Error(
      "Outbound LTI URL is invalid or uses a disallowed scheme (https: required)",
    );
  }
  const parsedTarget = new URL(targetUrl);
  if (parsedTarget.username !== "" || parsedTarget.password !== "") {
    throw new Error("Outbound LTI URL must not contain embedded credentials");
  }

  if (!URL.canParse(platformIssuer)) {
    throw new Error("Registered LTI platform issuer is not a valid URL");
  }
  const parsedIssuer = new URL(platformIssuer);
  if (parsedIssuer.protocol !== "https:" && parsedIssuer.protocol !== "http:") {
    throw new Error("Registered LTI platform issuer must use http(s)");
  }
  if (parsedTarget.origin !== parsedIssuer.origin) {
    throw new Error(
      `Outbound LTI URL origin (${parsedTarget.origin}) does not match registered platform origin (${parsedIssuer.origin})`,
    );
  }

  return parsedTarget;
}

/**
 * Appends `/scores` to an AGS `lineitem` URL path while preserving query parameters
 * (required for Moodle URLs such as `.../lineitems/5/lineitem?type_id=1`).
 */
export function buildAgsScoresUrl(lineitemUrl: string): string {
  const parsed = new URL(lineitemUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmedPath.endsWith("/scores")
    ? trimmedPath
    : `${trimmedPath}/scores`;
  return parsed.toString();
}

/**
 * Resolves the LTI 1.3 OAuth 2.0 token endpoint from platform config or Moodle default.
 */
export function resolveLti13TokenEndpoint(
  platformIssuer: string,
  platformConfig: Lti13PlatformConfig,
): string {
  const configured = platformConfig.tokenEndpoint?.trim() ?? "";
  if (configured.length > 0) {
    return configured;
  }
  const base = normalizeIssuer(platformIssuer);
  return `${base}/mod/lti/token.php`;
}

/**
 * Normalizes a numeric score into the closed interval `[0, 1]` for LTI 1.1 Basic Outcomes.
 */
export function normalizeLti11Score(
  scoreGiven: number,
  scoreMaximum: number,
): number {
  if (!Number.isFinite(scoreGiven) || !Number.isFinite(scoreMaximum) || scoreMaximum <= 0) {
    throw new Error("Invalid score values for LTI 1.1 normalization");
  }
  const ratio = scoreGiven / scoreMaximum;
  return Math.max(0, Math.min(1, ratio));
}

/**
 * Formats a `[0, 1]` score as a plain decimal string without scientific notation.
 */
export function formatLti11ScoreText(normalizedScore: number): string {
  const clamped = Math.max(0, Math.min(1, normalizedScore));
  const fixed = clamped.toFixed(6).replace(/\.?0+$/, "");
  return fixed.length > 0 ? fixed : "0";
}

/**
 * Escapes XML text content and strips disallowed XML 1.0 control characters.
 */
export function escapeXmlText(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Builds an IMS LTI 1.1 Basic Outcomes POX `replaceResultRequest` XML envelope.
 */
export function buildLti11ReplaceResultXml(params: {
  readonly messageIdentifier: string;
  readonly sourcedId: string;
  readonly scoreText: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<imsx_POXEnvelopeRequest xmlns="http://www.imsglobal.org/services/ltiv1p1/xsd/imsoms_v1p0">',
    "  <imsx_POXHeader>",
    "    <imsx_POXRequestHeaderInfo>",
    "      <imsx_version>V1.0</imsx_version>",
    `      <imsx_messageIdentifier>${escapeXmlText(params.messageIdentifier)}</imsx_messageIdentifier>`,
    "    </imsx_POXRequestHeaderInfo>",
    "  </imsx_POXHeader>",
    "  <imsx_POXBody>",
    "    <replaceResultRequest>",
    "      <resultRecord>",
    "        <sourcedGUID>",
    `          <sourcedId>${escapeXmlText(params.sourcedId)}</sourcedId>`,
    "        </sourcedGUID>",
    "        <result>",
    "          <resultScore>",
    "            <language>en</language>",
    `            <textString>${escapeXmlText(params.scoreText)}</textString>`,
    "          </resultScore>",
    "        </result>",
    "      </resultRecord>",
    "    </replaceResultRequest>",
    "  </imsx_POXBody>",
    "</imsx_POXEnvelopeRequest>",
  ].join("\n");
}

/**
 * Computes the OAuth 1.0a Request Body Hash (`oauth_body_hash` = Base64(SHA-1(body))).
 */
export function computeOAuthBodyHash(bodyUtf8: string): string {
  return createHash("sha1").update(bodyUtf8, "utf8").digest("base64");
}

/**
 * Formats an RFC 5849 `Authorization: OAuth ...` header from OAuth parameters.
 */
export function buildOAuth1aAuthorizationHeader(
  oauthParams: readonly (readonly [string, string])[],
): string {
  const parts = oauthParams.map(
    ([k, v]) => `${rfc5849PercentEncode(k)}="${rfc5849PercentEncode(v)}"`,
  );
  return `OAuth realm="", ${parts.join(", ")}`;
}

function unescapeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Parses `imsx_codeMajor` and `imsx_description` from an IMS POX XML response.
 */
export function parseLti11PoxResponse(xml: string): {
  readonly codeMajor: string | null;
  readonly description: string | null;
} {
  const codeMatch =
    /<(?:[a-zA-Z0-9_-]+:)?imsx_codeMajor\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?imsx_codeMajor>/i.exec(
      xml,
    );
  const descMatch =
    /<(?:[a-zA-Z0-9_-]+:)?imsx_description\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?imsx_description>/i.exec(
      xml,
    );
  const codeMajor =
    codeMatch?.[1] !== undefined
      ? unescapeXmlEntities(codeMatch[1]).trim().toLowerCase()
      : null;
  const description =
    descMatch?.[1] !== undefined
      ? unescapeXmlEntities(descMatch[1]).trim()
      : null;
  return {
    codeMajor: codeMajor !== null && codeMajor.length > 0 ? codeMajor : null,
    description:
      description !== null && description.length > 0 ? description : null,
  };
}

function sanitizeErrorText(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_LENGTH);
}

async function readBoundedText(response: Response): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      const remaining = MAX_RESPONSE_BODY_BYTES - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export interface SendLti11OutcomeOptions {
  readonly platform: LtiPlatformRow;
  readonly masterKey: string;
  readonly outcomeServiceUrl: string;
  readonly sourcedId: string;
  readonly scoreGiven: number;
  readonly scoreMaximum: number;
  readonly allowInsecureLocalhost: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
  readonly messageIdentifier?: string;
  readonly nonce?: string;
}

/**
 * Delivers an LTI 1.1 Basic Outcomes POX `replaceResultRequest` signed with
 * OAuth 1.0a `HMAC-SHA1` + `oauth_body_hash`.
 */
export async function sendLti11Outcome(
  options: SendLti11OutcomeOptions,
): Promise<LtiGradeDeliveryResult> {
  let targetUrl: URL;
  try {
    targetUrl = assertAllowedLtiOutboundUrl(
      options.outcomeServiceUrl,
      options.platform.issuer,
      { allowInsecureLocalhost: options.allowInsecureLocalhost },
    );
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: false,
      error: sanitizeErrorText(
        err instanceof Error ? err.message : "Invalid LTI 1.1 outcome URL",
      ),
    };
  }

  if (
    options.platform.secret_enc === null ||
    options.platform.secret_enc.length === 0
  ) {
    return {
      ok: false,
      retryable: false,
      error: "LTI 1.1 platform has no configured shared secret",
    };
  }

  let consumerSecret: string;
  try {
    consumerSecret = decryptDockSecret(
      options.platform.secret_enc,
      options.masterKey,
      options.platform.id,
    );
  } catch {
    return {
      ok: false,
      retryable: false,
      error: "Stored LTI 1.1 platform secret cannot be decrypted",
    };
  }

  let scoreText: string;
  try {
    const normalized = normalizeLti11Score(
      options.scoreGiven,
      options.scoreMaximum,
    );
    scoreText = formatLti11ScoreText(normalized);
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: false,
      error: sanitizeErrorText(
        err instanceof Error ? err.message : "Invalid score values",
      ),
    };
  }

  const xmlBody = buildLti11ReplaceResultXml({
    messageIdentifier: options.messageIdentifier ?? randomUUID(),
    sourcedId: options.sourcedId,
    scoreText,
  });
  const bodyHash = computeOAuthBodyHash(xmlBody);
  const nowSec = String(Math.floor((options.nowMs ?? Date.now()) / 1000));
  const nonce = options.nonce ?? randomBytes(16).toString("hex");

  const oauthParams: Array<[string, string]> = [
    ["oauth_consumer_key", options.platform.client_id],
    ["oauth_signature_method", "HMAC-SHA1"],
    ["oauth_timestamp", nowSec],
    ["oauth_nonce", nonce],
    ["oauth_version", "1.0"],
    ["oauth_body_hash", bodyHash],
  ];

  // RFC 5849 §3.4.1.3.1: include URL query parameters in the signature base string.
  const signatureParams: Array<[string, string]> = [...oauthParams];
  for (const [k, v] of targetUrl.searchParams.entries()) {
    signatureParams.push([k, v]);
  }

  const signature = computeOAuth1aSignature(
    "POST",
    targetUrl.toString(),
    signatureParams,
    consumerSecret,
  );

  const authHeader = buildOAuth1aAuthorizationHeader([
    ...oauthParams,
    ["oauth_signature", signature],
  ]);

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(targetUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        Accept: "application/xml, text/xml;q=0.9, */*;q=0.1",
        Authorization: authHeader,
      },
      body: xmlBody,
      redirect: "manual",
      signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: true,
      error: sanitizeErrorText(
        `LTI 1.1 Outcomes network error: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }

  const responseText = await readBoundedText(response).catch(() => "");

  if (response.status >= 300 && response.status < 400) {
    return {
      ok: false,
      retryable: false,
      httpStatus: response.status,
      error: `LTI 1.1 Outcomes rejected unexpected HTTP ${response.status} redirect`,
    };
  }

  if (!response.ok) {
    const parsed = parseLti11PoxResponse(responseText);
    const detail = parsed.description ?? response.statusText;
    return {
      ok: false,
      retryable: isRetryableHttpStatus(response.status),
      httpStatus: response.status,
      error: sanitizeErrorText(
        `LTI 1.1 Outcomes HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ""}`,
      ),
    };
  }

  const pox = parseLti11PoxResponse(responseText);
  if (pox.codeMajor === "success") {
    return { ok: true };
  }
  if (pox.codeMajor === "processing") {
    return {
      ok: false,
      retryable: true,
      httpStatus: response.status,
      error: sanitizeErrorText(
        `LTI 1.1 Outcomes still processing${pox.description ? `: ${pox.description}` : ""}`,
      ),
    };
  }
  return {
    ok: false,
    retryable: false,
    httpStatus: response.status,
    error: sanitizeErrorText(
      `LTI 1.1 Outcomes POX ${pox.codeMajor ?? "unknown"}${pox.description ? `: ${pox.description}` : ""}`,
    ),
  };
}

/**
 * Signs an RS256 OAuth 2.0 `private_key_jwt` client assertion per IMS Security Framework v1.0.
 */
export async function createLti13ClientAssertion(params: {
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly kid: string;
  readonly privateKeyPem: string;
  readonly nowSeconds?: number;
  readonly jti?: string;
}): Promise<string> {
  const privateKey = await importPKCS8(params.privateKeyPem, "RS256");
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({
      alg: "RS256",
      typ: "JWT",
      kid: params.kid,
    })
    .setIssuer(params.clientId)
    .setSubject(params.clientId)
    .setAudience(params.tokenEndpoint)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + 300)
    .setJti(params.jti ?? randomUUID())
    .sign(privateKey);
}

function parseLti13PlatformConfig(raw: string): Lti13PlatformConfig {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Lti13PlatformConfig;
    }
  } catch {
    // ignore
  }
  return {};
}

export interface SendLti13AgsScoreOptions {
  readonly dbManager: DatabaseManager;
  readonly platform: LtiPlatformRow;
  readonly lineitem: string;
  readonly scopes: readonly string[];
  readonly externalSubject: string;
  readonly scoreGiven: number;
  readonly scoreMaximum: number;
  readonly comment?: string;
  readonly allowInsecureLocalhost: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}

/**
 * Delivers an LTI 1.3 Advantage AGS score:
 * 1. Obtains an OAuth 2.0 client-credentials access token via RS256 `private_key_jwt`.
 * 2. POSTs `application/vnd.ims.lis.v1.score+json` to `${lineitemPath}/scores${search}`.
 */
export async function sendLti13AgsScore(
  options: SendLti13AgsScoreOptions,
): Promise<LtiGradeDeliveryResult> {
  if (!options.scopes.includes(LTI_AGS_SCOPE_SCORE)) {
    return {
      ok: false,
      retryable: false,
      error: "LTI 1.3 AGS launch did not grant score publish scope",
    };
  }

  if (
    !Number.isFinite(options.scoreGiven) ||
    !Number.isFinite(options.scoreMaximum) ||
    options.scoreMaximum <= 0 ||
    options.scoreGiven < 0
  ) {
    return {
      ok: false,
      retryable: false,
      error: "Invalid score values for LTI 1.3 AGS",
    };
  }

  let validatedLineitem: URL;
  try {
    validatedLineitem = assertAllowedLtiOutboundUrl(
      options.lineitem,
      options.platform.issuer,
      { allowInsecureLocalhost: options.allowInsecureLocalhost },
    );
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: false,
      error: sanitizeErrorText(
        err instanceof Error ? err.message : "Invalid LTI 1.3 AGS lineitem URL",
      ),
    };
  }

  const platformConfig = parseLti13PlatformConfig(options.platform.config_json);
  const tokenEndpoint = resolveLti13TokenEndpoint(
    options.platform.issuer,
    platformConfig,
  );
  if (!isAllowedPlatformUrl(tokenEndpoint, options.allowInsecureLocalhost)) {
    return {
      ok: false,
      retryable: false,
      error:
        "LTI 1.3 platform tokenEndpoint is missing or disallowed (https: required)",
    };
  }
  const parsedTokenUrl = new URL(tokenEndpoint);
  if (parsedTokenUrl.username !== "" || parsedTokenUrl.password !== "") {
    return {
      ok: false,
      retryable: false,
      error: "LTI 1.3 platform tokenEndpoint must not contain embedded credentials",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  const keyStore = ensureLti13KeyStore(options.dbManager);
  let assertion: string;
  try {
    assertion = await createLti13ClientAssertion({
      clientId: options.platform.client_id,
      tokenEndpoint,
      kid: keyStore.active.kid,
      privateKeyPem: keyStore.active.privateKeyPem,
      nowSeconds: Math.floor(nowMs / 1000),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: false,
      error: sanitizeErrorText(
        `Failed to sign LTI 1.3 client assertion: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  // Step 1: OAuth 2.0 client_credentials token exchange with private_key_jwt.
  const tokenBody = new URLSearchParams({
    grant_type: "client_credentials",
    client_assertion_type:
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
    scope: LTI_AGS_SCOPE_SCORE,
  });

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: tokenBody.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: true,
      error: sanitizeErrorText(
        `LTI 1.3 token endpoint network error: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }

  const tokenText = await readBoundedText(tokenResponse).catch(() => "");
  if (tokenResponse.status >= 300 && tokenResponse.status < 400) {
    return {
      ok: false,
      retryable: false,
      httpStatus: tokenResponse.status,
      error: `LTI 1.3 token endpoint rejected unexpected HTTP ${tokenResponse.status} redirect`,
    };
  }
  if (!tokenResponse.ok) {
    let oauthErr = "";
    try {
      const errJson = JSON.parse(tokenText) as {
        error?: unknown;
        error_description?: unknown;
      };
      const parts = [
        typeof errJson.error === "string" ? errJson.error : "",
        typeof errJson.error_description === "string"
          ? errJson.error_description
          : "",
      ].filter((s) => s.length > 0);
      oauthErr = parts.join(" — ");
    } catch {
      oauthErr = tokenResponse.statusText;
    }
    return {
      ok: false,
      retryable: isRetryableHttpStatus(tokenResponse.status),
      httpStatus: tokenResponse.status,
      error: sanitizeErrorText(
        `LTI 1.3 token HTTP ${tokenResponse.status}${oauthErr.length > 0 ? `: ${oauthErr}` : ""}`,
      ),
    };
  }

  let accessToken = "";
  try {
    const parsedToken = JSON.parse(tokenText) as { access_token?: unknown };
    if (typeof parsedToken.access_token === "string") {
      accessToken = parsedToken.access_token.trim();
    }
  } catch {
    // handled below
  }
  if (accessToken.length === 0) {
    return {
      ok: false,
      retryable: false,
      httpStatus: tokenResponse.status,
      error: "LTI 1.3 token response did not include an access_token",
    };
  }

  // Step 2: Publish score to AGS lineitem /scores endpoint.
  const scoresUrl = buildAgsScoresUrl(validatedLineitem.toString());
  const scorePayload: Record<string, unknown> = {
    userId: options.externalSubject,
    scoreGiven: options.scoreGiven,
    scoreMaximum: options.scoreMaximum,
    activityProgress: "Completed",
    gradingProgress: "FullyGraded",
    timestamp: new Date(nowMs).toISOString(),
  };
  const trimmedComment = options.comment?.trim() ?? "";
  if (trimmedComment.length > 0) {
    scorePayload["comment"] = trimmedComment.slice(0, 500);
  }

  let scoreResponse: Response;
  try {
    scoreResponse = await fetchFn(scoresUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/vnd.ims.lis.v1.score+json",
        Accept: "application/json",
      },
      body: JSON.stringify(scorePayload),
      redirect: "manual",
      signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      retryable: true,
      error: sanitizeErrorText(
        `LTI 1.3 AGS score network error: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }

  const scoreText = await readBoundedText(scoreResponse).catch(() => "");
  if (scoreResponse.status >= 300 && scoreResponse.status < 400) {
    return {
      ok: false,
      retryable: false,
      httpStatus: scoreResponse.status,
      error: `LTI 1.3 AGS score rejected unexpected HTTP ${scoreResponse.status} redirect`,
    };
  }
  if (!scoreResponse.ok) {
    const detail = scoreText.trim().slice(0, 200) || scoreResponse.statusText;
    return {
      ok: false,
      retryable: isRetryableHttpStatus(scoreResponse.status),
      httpStatus: scoreResponse.status,
      error: sanitizeErrorText(
        `LTI 1.3 AGS score HTTP ${scoreResponse.status}${detail.length > 0 ? `: ${detail}` : ""}`,
      ),
    };
  }

  return { ok: true };
}
