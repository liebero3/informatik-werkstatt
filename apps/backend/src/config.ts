import path from "node:path";

export interface OidcGroupMapping {
  readonly teacherGroups: readonly string[];
  readonly schoolAdminGroups: readonly string[];
  readonly systemAdminGroups: readonly string[];
  readonly groupsClaim: string;
}

export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly scopes: readonly string[];
  readonly groupMapping: OidcGroupMapping;
}

export interface BackendConfig {
  readonly dataDir: string;
  readonly port: number;
  readonly host: string;
  readonly ideHost: string;
  readonly embedHost: string;
  readonly sandboxHost: string;
  readonly ideOrigin: string;
  readonly embedOrigin: string;
  readonly lmsOrigins: readonly string[];
  readonly embedAncestors: readonly string[];
  readonly appBuildSha: string;
  readonly pseudonymSecret: string;
  readonly oidcConfig?: OidcConfig;
  readonly staticWebDir?: string;
  readonly devAuthEnabled: boolean;
  readonly sseHeartbeatIntervalMs: number;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
}

function parseOriginList(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port value: '${raw}'`);
  }
  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid boolean value: '${raw}'`);
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new Error("Host configuration value must not be empty.");
  }
  // Strip port if provided (e.g. localhost:5500 -> localhost).
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function parseLogLevel(
  raw: string | undefined,
): BackendConfig["logLevel"] {
  const normalized = (raw ?? "info").trim().toLowerCase();
  switch (normalized) {
    case "fatal":
    case "error":
    case "warn":
    case "info":
    case "debug":
    case "trace":
    case "silent":
      return normalized;
    default:
      throw new Error(`Invalid log level: '${raw}'`);
  }
}

function loadOidcConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): OidcConfig | undefined {
  const issuer = env["OIDE_OIDC_ISSUER"]?.trim();
  const clientId = env["OIDE_OIDC_CLIENT_ID"]?.trim();
  if (issuer === undefined || issuer.length === 0 || clientId === undefined || clientId.length === 0) {
    return undefined;
  }

  const base = issuer.replace(/\/+$/, "");
  const redirectUri =
    env["OIDE_OIDC_REDIRECT_URI"]?.trim() ||
    `https://${env["OIDE_IDE_HOST"]?.trim() || "localhost:5500"}/api/v2/auth/oidc/callback`;
  const authorizationEndpoint =
    env["OIDE_OIDC_AUTH_ENDPOINT"]?.trim() || `${base}/protocol/openid-connect/auth`;
  const tokenEndpoint =
    env["OIDE_OIDC_TOKEN_ENDPOINT"]?.trim() || `${base}/protocol/openid-connect/token`;
  const jwksUri =
    env["OIDE_OIDC_JWKS_URI"]?.trim() || `${base}/protocol/openid-connect/certs`;
  const clientSecret = env["OIDE_OIDC_CLIENT_SECRET"]?.trim();

  const scopes = parseOriginList(env["OIDE_OIDC_SCOPES"]);
  const teacherGroups = parseOriginList(env["OIDE_OIDC_TEACHER_GROUPS"]);
  const schoolAdminGroups = parseOriginList(env["OIDE_OIDC_SCHOOL_ADMIN_GROUPS"]);
  const systemAdminGroups = parseOriginList(env["OIDE_OIDC_SYSTEM_ADMIN_GROUPS"]);

  return {
    issuer,
    clientId,
    ...(clientSecret !== undefined && clientSecret.length > 0 ? { clientSecret } : {}),
    redirectUri,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    scopes: scopes.length > 0 ? scopes : ["openid", "profile", "email"],
    groupMapping: {
      teacherGroups: teacherGroups.length > 0 ? teacherGroups : ["/AlleL", "/FS-Inf"],
      schoolAdminGroups: schoolAdminGroups.length > 0 ? schoolAdminGroups : ["/OideAdmin"],
      systemAdminGroups: systemAdminGroups.length > 0 ? systemAdminGroups : ["/SystemAdmin"],
      groupsClaim: env["OIDE_OIDC_GROUPS_CLAIM"]?.trim() || "groups",
    },
  };
}

/**
 * Loads and validates backend configuration from environment variables.
 * `devAuthEnabled` strictly defaults to `false`.
 */
export function loadConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BackendConfig {
  const port = parsePort(env["OIDE_PORT"] ?? env["PORT"], 5500);
  const host = env["OIDE_HOST"]?.trim() || "127.0.0.1";
  const dataDir = path.resolve(env["OIDE_DATA_DIR"]?.trim() || "./data");

  const ideHost = normalizeHostname(env["OIDE_IDE_HOST"] || "localhost");
  const embedHost = normalizeHostname(env["OIDE_EMBED_HOST"] || "embed.localhost");
  const sandboxHost = normalizeHostname(env["OIDE_SANDBOX_HOST"] || "sandbox.localhost");

  const scheme = ideHost === "localhost" || ideHost === "127.0.0.1" ? "http" : "https";
  const portSuffix =
    scheme === "http" && port !== 80 && port !== 0 ? `:${port}` : "";

  const ideOrigin = env["OIDE_IDE_ORIGIN"]?.trim() || `${scheme}://${ideHost}${portSuffix}`;
  const embedOrigin =
    env["OIDE_EMBED_ORIGIN"]?.trim() || `${scheme}://${embedHost}${portSuffix}`;

  const lmsOrigins = parseOriginList(env["OIDE_LMS_ORIGINS"]);
  const embedAncestors = parseOriginList(env["OIDE_EMBED_ANCESTORS"]);
  const appBuildSha = env["OIDE_APP_BUILD_SHA"]?.trim() || "dev-local";
  const pseudonymSecret =
    env["OIDE_PSEUDONYM_SECRET"]?.trim() || "dev-only-insecure-pseudonym-secret";

  const devAuthEnabled = parseBoolean(env["OIDE_DEV_AUTH_ENABLED"], false);
  const sseHeartbeatRaw = env["OIDE_SSE_HEARTBEAT_MS"];
  const sseHeartbeatIntervalMs =
    sseHeartbeatRaw !== undefined && sseHeartbeatRaw.trim().length > 0
      ? Number.parseInt(sseHeartbeatRaw, 10)
      : 15_000;
  if (!Number.isSafeInteger(sseHeartbeatIntervalMs) || sseHeartbeatIntervalMs < 50) {
    throw new Error(`Invalid OIDE_SSE_HEARTBEAT_MS: '${sseHeartbeatRaw}'`);
  }

  const oidcConfig = loadOidcConfigFromEnv(env);
  const rawStaticWebDir = env["OIDE_STATIC_WEB_DIR"]?.trim();
  const staticWebDir =
    rawStaticWebDir !== undefined && rawStaticWebDir.length > 0
      ? path.resolve(rawStaticWebDir)
      : undefined;

  return {
    dataDir,
    port,
    host,
    ideHost,
    embedHost,
    sandboxHost,
    ideOrigin,
    embedOrigin,
    lmsOrigins,
    embedAncestors,
    appBuildSha,
    pseudonymSecret,
    ...(oidcConfig !== undefined ? { oidcConfig } : {}),
    ...(staticWebDir !== undefined ? { staticWebDir } : {}),
    devAuthEnabled,
    sseHeartbeatIntervalMs,
    logLevel: parseLogLevel(env["OIDE_LOG_LEVEL"]),
  };
}
