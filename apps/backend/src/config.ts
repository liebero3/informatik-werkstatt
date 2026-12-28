import { isIP } from "node:net";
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

export type DockId = "standalone" | "lti13" | "lti11" | "embed" | "agent";

const ALL_DOCK_IDS: readonly DockId[] = [
  "standalone",
  "lti13",
  "lti11",
  "embed",
  "agent",
];

const VALID_DOCK_SET: ReadonlySet<string> = new Set(ALL_DOCK_IDS);

export interface BackendConfig {
  readonly dataDir: string;
  /** Target of the nightly backup (database, blobs, Git snapshots). */
  readonly backupDir: string;
  readonly port: number;
  readonly host: string;
  readonly ideHost: string;
  readonly embedHost: string;
  readonly sandboxHost: string;
  readonly ideOrigin: string;
  readonly embedOrigin: string;
  /**
   * Origin of the web preview (`/sandbox.html`) that the IDE loads into an iframe.
   * Unset means single-host dev mode, where the IDE host serves the sandbox itself.
   */
  readonly sandboxOrigin?: string;
  readonly lmsOrigins: readonly string[];
  readonly embedAncestors: readonly string[];
  readonly enabledDocks: readonly DockId[];
  readonly legacyAliasHosts: readonly string[];
  readonly appBuildSha: string;
  readonly pseudonymSecret: string;
  readonly agentTokenMasterKey: string;
  readonly oidcConfig?: OidcConfig;
  readonly staticWebDir?: string;
  /**
   * Reverse-proxy addresses whose `X-Forwarded-For` is trusted when resolving the client IP.
   * Unset means the socket address is used and forwarded headers are ignored.
   */
  readonly trustedProxies?: readonly string[];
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

/** Accepts only a bare http(s) origin, because the value ends up in the CSP and in `ide.html`. */
function parseSandboxOrigin(raw: string, sandboxHost: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (
    url === undefined ||
    !/^https?:\/\/[\w.:[\]-]+$/.test(url.origin) ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error(`Invalid OIDE_SANDBOX_ORIGIN: '${raw}'`);
  }
  if (url.hostname !== sandboxHost) {
    throw new Error(
      `OIDE_SANDBOX_ORIGIN ('${raw}') must use the host from OIDE_SANDBOX_HOST ('${sandboxHost}').`,
    );
  }
  return url.origin;
}

/** Origin of another host behind the same proxy: it shares scheme and port with `origin`. */
export function originOnHost(origin: string, hostname: string): string {
  const { protocol, port } = URL.canParse(origin)
    ? new URL(origin)
    : { protocol: "https:", port: "" };
  return `${protocol}//${hostname}${port === "" ? "" : `:${port}`}`;
}

function deriveSandboxOrigin(ideOrigin: string, sandboxHost: string): string {
  const origin = originOnHost(ideOrigin, sandboxHost);
  try {
    return parseSandboxOrigin(origin, sandboxHost);
  } catch {
    throw new Error(
      `Cannot derive the web preview origin '${origin}' from OIDE_SANDBOX_HOST and OIDE_IDE_ORIGIN. ` +
        "Write non-ASCII host names in Punycode.",
    );
  }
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

const PROXY_RANGE_NAMES: ReadonlySet<string> = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * Accepts only explicit addresses, CIDR ranges and named private ranges. Blanket values such
 * as `true` or `*` are rejected: they would let any client forge its IP.
 */
function parseTrustedProxies(raw: string | undefined): string[] {
  return parseOriginList(raw).map((entry) => {
    const [address = "", prefix, ...rest] = entry.split("/");
    const family = isIP(address);
    const maxPrefix = family === 6 ? 128 : 32;
    const validPrefix =
      prefix === undefined ||
      (/^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= maxPrefix);
    if (!PROXY_RANGE_NAMES.has(entry) && (family === 0 || !validPrefix || rest.length > 0)) {
      throw new Error(`Invalid entry in OIDE_TRUST_PROXY: '${entry}'`);
    }
    return entry;
  });
}

/** Recognizes the placeholders from `deploy/env.example` and the development default below. */
export function isPublicSecret(secret: string): boolean {
  return secret.startsWith("CHANGE_ME") || secret.startsWith("dev-only-insecure");
}

/** Refuses settings that anyone who knows this repository could exploit. Never prints a secret. */
function assertProductionSafe(
  config: Pick<BackendConfig, "pseudonymSecret" | "agentTokenMasterKey" | "devAuthEnabled">,
): void {
  const publicSecrets = [
    ...(isPublicSecret(config.pseudonymSecret) ? ["OIDE_PSEUDONYM_SECRET"] : []),
    ...(isPublicSecret(config.agentTokenMasterKey) ? ["OIDE_AGENT_TOKEN_MASTER_KEY"] : []),
  ];
  if (publicSecrets.length > 0) {
    throw new Error(
      `${publicSecrets.join(" and ")} must be set to a random value of your own in production, ` +
        "not left empty or on the placeholder. Generate one for each with: openssl rand -hex 32",
    );
  }
  if (config.devAuthEnabled) {
    throw new Error(
      "OIDE_DEV_AUTH_ENABLED must be off in production: it lets anyone sign in without a password.",
    );
  }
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

  const backupDir = path.resolve(env["OIDE_BACKUP_DIR"]?.trim() || path.join(dataDir, "backup"));

  const ideHost = normalizeHostname(env["OIDE_IDE_HOST"] || "localhost");
  const embedHost = normalizeHostname(env["OIDE_EMBED_HOST"] || "embed.localhost");
  const sandboxHost = normalizeHostname(env["OIDE_SANDBOX_HOST"] || "sandbox.localhost");

  const scheme = ideHost === "localhost" || ideHost === "127.0.0.1" ? "http" : "https";
  const portSuffix =
    scheme === "http" && port !== 80 && port !== 0 ? `:${port}` : "";

  const ideOrigin = env["OIDE_IDE_ORIGIN"]?.trim() || `${scheme}://${ideHost}${portSuffix}`;
  const embedOrigin =
    env["OIDE_EMBED_ORIGIN"]?.trim() || `${scheme}://${embedHost}${portSuffix}`;

  const devAuthEnabled = parseBoolean(env["OIDE_DEV_AUTH_ENABLED"], false);
  const rawSandboxOrigin = env["OIDE_SANDBOX_ORIGIN"]?.trim();
  const sandboxOrigin = rawSandboxOrigin
    ? parseSandboxOrigin(rawSandboxOrigin, sandboxHost)
    : devAuthEnabled
      ? undefined
      : deriveSandboxOrigin(ideOrigin, sandboxHost);

  const lmsOrigins = parseOriginList(env["OIDE_LMS_ORIGINS"]);
  const embedAncestors = parseOriginList(env["OIDE_EMBED_ANCESTORS"]);

  const rawDocks = parseOriginList(env["OIDE_DOCKS"]);
  const dockSet = new Set<DockId>(
    rawDocks.length > 0
      ? rawDocks.map((d) => {
          const normalized = d.toLowerCase();
          if (!VALID_DOCK_SET.has(normalized)) {
            throw new Error(`Invalid dock in OIDE_DOCKS: '${d}'`);
          }
          return normalized as DockId;
        })
      : ALL_DOCK_IDS,
  );
  if (env["OIDE_DOCK_LTI11"] !== undefined && env["OIDE_DOCK_LTI11"].trim().length > 0) {
    const lti11Enabled = parseBoolean(env["OIDE_DOCK_LTI11"], true);
    if (lti11Enabled) {
      dockSet.add("lti11");
    } else {
      dockSet.delete("lti11");
    }
  }
  const enabledDocks: DockId[] = [...dockSet];

  const legacyAliasHosts = parseOriginList(
    env["APP_LEGACY_ALIAS_HOSTS"] ?? env["OIDE_LEGACY_ALIAS_HOSTS"],
  ).map((h) => normalizeHostname(h));

  const appBuildSha = env["OIDE_APP_BUILD_SHA"]?.trim() || "dev-local";
  const pseudonymSecret =
    env["OIDE_PSEUDONYM_SECRET"]?.trim() || "dev-only-insecure-pseudonym-secret";
  const agentTokenMasterKey =
    env["OIDE_AGENT_TOKEN_MASTER_KEY"]?.trim() ||
    `${pseudonymSecret}:agent-token-master-v2`;
  if (env["NODE_ENV"] === "production") {
    assertProductionSafe({ pseudonymSecret, agentTokenMasterKey, devAuthEnabled });
  }

  const sseHeartbeatRaw = env["OIDE_SSE_HEARTBEAT_MS"];
  const sseHeartbeatIntervalMs =
    sseHeartbeatRaw !== undefined && sseHeartbeatRaw.trim().length > 0
      ? Number.parseInt(sseHeartbeatRaw, 10)
      : 15_000;
  if (!Number.isSafeInteger(sseHeartbeatIntervalMs) || sseHeartbeatIntervalMs < 50) {
    throw new Error(`Invalid OIDE_SSE_HEARTBEAT_MS: '${sseHeartbeatRaw}'`);
  }

  const oidcConfig = loadOidcConfigFromEnv(env);
  const trustedProxies = parseTrustedProxies(env["OIDE_TRUST_PROXY"]);
  const rawStaticWebDir = env["OIDE_STATIC_WEB_DIR"]?.trim();
  const staticWebDir =
    rawStaticWebDir !== undefined && rawStaticWebDir.length > 0
      ? path.resolve(rawStaticWebDir)
      : undefined;

  return {
    dataDir,
    backupDir,
    port,
    host,
    ideHost,
    embedHost,
    sandboxHost,
    ideOrigin,
    embedOrigin,
    ...(sandboxOrigin !== undefined ? { sandboxOrigin } : {}),
    lmsOrigins,
    embedAncestors,
    enabledDocks,
    legacyAliasHosts,
    appBuildSha,
    pseudonymSecret,
    agentTokenMasterKey,
    ...(oidcConfig !== undefined ? { oidcConfig } : {}),
    ...(staticWebDir !== undefined ? { staticWebDir } : {}),
    ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
    devAuthEnabled,
    sseHeartbeatIntervalMs,
    logLevel: parseLogLevel(env["OIDE_LOG_LEVEL"]),
  };
}
