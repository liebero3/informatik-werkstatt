/**
 * Runtime feature capabilities & Static-/Serverless-Mode (`OIDE_STATIC_MODE=1`) helpers.
 *
 * In default server mode (`OIDE_STATIC_MODE` off), every server capability stays enabled
 * and existing school-server behavior is 100 % unchanged.
 *
 * In static mode (`OIDE_STATIC_MODE=1`), all server-only features are cleanly disabled and
 * ZERO `/api/...` background requests are ever issued (0 401/404 console errors).
 */

export interface RuntimeCapabilities {
  /** `true` when running as a 100 % static/serverless browser bundle (`OIDE_STATIC_MODE=1`). */
  readonly staticMode: boolean;
  /** `true` when a Fastify school backend is expected on the same origin. */
  readonly hasBackend: boolean;
  /** OIDC / LTI 1.3 / Dev school login flows. */
  readonly schoolAuth: boolean;
  /** Course enrollment lists, assignments, due dates, continue-work summary. */
  readonly coursesAndAssignments: boolean;
  /** Server-side SaveEngine autosave, conflict resolution, and dirty journal sync. */
  readonly cloudAutosave: boolean;
  /** Server Git commit/snapshot history modal. */
  readonly serverGitHistory: boolean;
  /** Real-time pair programming (CRDT / SSE / collab API). */
  readonly pairProgramming: boolean;
  /** Quiet live help queue ("Hand heben"). */
  readonly liveHelpQueue: boolean;
  /** Server-side grading (`POST /api/v2/workspaces/:id/grade`) & hidden tests. */
  readonly serverGrader: boolean;
  /** Teacher Cockpit (`/cockpit`) & Beamer opt-out links/toggles. */
  readonly cockpitAndBeamerLinks: boolean;
  /** Uploading bug repro bundles to the backend. */
  readonly bugReportUpload: boolean;
  /** Client-side MIT SQLite-WASM (`sql.js`) execution for SQL & Java+SQL. */
  readonly clientSqlWasm: boolean;
  /** Client-side file download & upload (single file + `.oide-project.json`). */
  readonly localFileExchange: boolean;
  /** Stateless `#s=v1...` task distribution links (combinable with `?focus=1`). */
  readonly serverlessTaskLinks: boolean;
  /** Ephemeral in-RAM session checkpoints ("Stand merken", 0 browser storage). */
  readonly ramCheckpoints: boolean;
}

export interface StaticBuildEnvLike {
  readonly VITE_OIDE_STATIC_MODE?: string;
  readonly VITE_OIDE_STATIC_BASE?: string;
  readonly BASE_URL?: string;
}

export class StaticModeUnavailableError extends Error {
  readonly code = "static_mode_no_backend";

  constructor(path?: string) {
    super(
      path !== undefined && path.length > 0
        ? `Server-API (${path}) ist im Static-Modus nicht verfügbar.`
        : "Server-API ist im Static-Modus nicht verfügbar.",
    );
    this.name = "StaticModeUnavailableError";
  }
}

/**
 * Normalizes `OIDE_STATIC_BASE` for Vite static builds and router prefix stripping.
 * Accepts `"./"`, `"/"`, or subpath prefixes like `"/informatik-werkstatt/"`.
 */
export function normalizeStaticBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "./") {
    return "./";
  }
  if (trimmed === "/") {
    return "/";
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

/**
 * Reads the compile-time `OIDE_STATIC_MODE=1` flag (`import.meta.env.VITE_OIDE_STATIC_MODE`).
 */
export function isBuildStaticMode(env?: StaticBuildEnvLike): boolean {
  const source =
    env ??
    (typeof import.meta !== "undefined"
      ? (import.meta.env as StaticBuildEnvLike | undefined)
      : undefined);
  return source?.VITE_OIDE_STATIC_MODE === "1";
}

/**
 * Resolves the configured base path for static deployments (`"./"`, `"/"`, or `"/repo/"`).
 */
export function resolveStaticBasePath(env?: StaticBuildEnvLike): string {
  const source =
    env ??
    (typeof import.meta !== "undefined"
      ? (import.meta.env as StaticBuildEnvLike | undefined)
      : undefined);
  if (source?.VITE_OIDE_STATIC_BASE !== undefined && source.VITE_OIDE_STATIC_BASE.length > 0) {
    return normalizeStaticBasePath(source.VITE_OIDE_STATIC_BASE);
  }
  if (source?.BASE_URL !== undefined && source.BASE_URL.length > 0) {
    return normalizeStaticBasePath(source.BASE_URL);
  }
  return "./";
}

/**
 * Computes the complete, frozen `RuntimeCapabilities` matrix for either server mode
 * (default) or static/serverless mode (`OIDE_STATIC_MODE=1`).
 */
export function resolveRuntimeCapabilities(options?: {
  readonly staticMode?: boolean;
}): RuntimeCapabilities {
  const staticMode = options?.staticMode ?? isBuildStaticMode();
  const hasBackend = !staticMode;
  return Object.freeze({
    staticMode,
    hasBackend,
    schoolAuth: hasBackend,
    coursesAndAssignments: hasBackend,
    cloudAutosave: hasBackend,
    serverGitHistory: hasBackend,
    pairProgramming: hasBackend,
    liveHelpQueue: hasBackend,
    serverGrader: hasBackend,
    cockpitAndBeamerLinks: hasBackend,
    bugReportUpload: hasBackend,
    clientSqlWasm: staticMode,
    localFileExchange: true,
    serverlessTaskLinks: true,
    ramCheckpoints: true,
  });
}

/**
 * Fail-closed `apiFetch` replacement for Static Mode: guarantees ZERO network requests
 * to `/api/...` ever leave the browser (preventing 401/404 console noise).
 */
export function createStaticModeApiFetch(): (
  path: string,
  init?: RequestInit,
) => Promise<Response> {
  return (path: string) => Promise.reject(new StaticModeUnavailableError(path));
}

export interface SqlExecuteBodyInput {
  readonly sql: string;
  readonly profile: "abitur-nrw" | "sqlite-standard";
  readonly seedSql?: string;
}

/**
 * Builds the request payload for SQL execution (both Static SQLite-WASM and Server
 * `POST /api/v2/sql/execute`), consistently forwarding custom `seedSql` when present.
 */
export function buildSqlExecutePayload(input: SqlExecuteBodyInput): {
  readonly sql: string;
  readonly profile: "abitur-nrw" | "sqlite-standard";
  readonly dataset: "instahub";
  readonly seedSql?: string;
} {
  return {
    sql: input.sql,
    profile: input.profile,
    dataset: "instahub",
    ...(input.seedSql !== undefined && input.seedSql.trim().length > 0
      ? { seedSql: input.seedSql }
      : {}),
  };
}

const VIRTUAL_APP_PATH_RE = /(?:^|\/)app(?:\/|$)/i;

/**
 * Resolves the real static entry pathname (HTTP 200) for static deployments so virtual
 * `404.html` SPA paths (`/app/werkstatt/...`) never stick before `#/...` or `?focus=1#s=v1...`.
 */
export function resolveStaticEntryPathname(options: {
  readonly currentPathname: string;
  readonly currentOrigin?: string;
  readonly basePath?: string;
  readonly documentBaseUri?: string;
}): string {
  const normalizedBase =
    options.basePath !== undefined && options.basePath.trim().length > 0
      ? normalizeStaticBasePath(options.basePath)
      : undefined;

  if (normalizedBase !== undefined && normalizedBase.startsWith("/")) {
    if (
      options.currentPathname === `${normalizedBase}index.html` ||
      options.currentPathname === `${normalizedBase}ide.html`
    ) {
      return options.currentPathname;
    }
    return normalizedBase;
  }

  const docBase =
    options.documentBaseUri !== undefined
      ? options.documentBaseUri.trim()
      : typeof document !== "undefined" && typeof document.baseURI === "string"
        ? document.baseURI.trim()
        : "";
  if (docBase.length > 0) {
    try {
      const docUrl = new URL(docBase);
      const sameOrigin =
        options.currentOrigin === undefined || docUrl.origin === options.currentOrigin;
      if (
        (docUrl.protocol === "http:" || docUrl.protocol === "https:") &&
        sameOrigin &&
        !VIRTUAL_APP_PATH_RE.test(docUrl.pathname)
      ) {
        return docUrl.pathname;
      }
    } catch {
      // Fall through to pathname normalization below.
    }
  }

  if (VIRTUAL_APP_PATH_RE.test(options.currentPathname)) {
    const stripped = options.currentPathname.replace(/\/app(?:\/.*)?$/i, "");
    return stripped.length > 0 ? `${stripped.replace(/\/+$/, "")}/` : "/";
  }

  return options.currentPathname;
}

/**
 * Resolves the target URL after a shared-device wipe or logout (respecting static hash
 * routing, `404.html` deep-link `<base href="/" />`, and `OIDE_STATIC_BASE`).
 */
export function resolveStaticHomeLocationUrl(options: {
  readonly staticMode: boolean;
  readonly useHashRouting: boolean;
  readonly basePath: string;
  readonly currentPathname: string;
  readonly currentOrigin?: string;
  readonly documentBaseUri?: string;
}): string {
  if (!options.staticMode) {
    return "/app";
  }
  if (options.useHashRouting) {
    const entryPathname = resolveStaticEntryPathname({
      currentPathname: options.currentPathname,
      basePath: options.basePath,
      ...(options.currentOrigin !== undefined ? { currentOrigin: options.currentOrigin } : {}),
      ...(options.documentBaseUri !== undefined
        ? { documentBaseUri: options.documentBaseUri }
        : {}),
    });
    return `${entryPathname}#/`;
  }
  const normalized = normalizeStaticBasePath(options.basePath);
  if (normalized === "/") {
    return "/app";
  }
  return `${normalized.replace(/\/+$/, "")}/app`;
}

export interface StaticSandboxDocumentLike {
  readonly querySelector: Document["querySelector"];
  readonly baseURI?: string;
}

/**
 * Resolves the Zone-4 `sandbox.html` URL cleanly for static deployments (root, GitHub Pages
 * subpaths, relative `./` builds, `404.html` deep-links with `<base href="/" />`, or an
 * explicit `<meta name="oide-sandbox-origin">`).
 */
export function resolveStaticSandboxUrl(options?: {
  readonly doc?: StaticSandboxDocumentLike | null;
  readonly locationHref?: string;
  readonly basePath?: string;
}): string {
  const doc =
    options?.doc !== undefined
      ? options.doc
      : typeof document !== "undefined"
        ? document
        : null;
  const meta = doc?.querySelector<HTMLMetaElement>('meta[name="oide-sandbox-origin"]');
  const metaOrigin = meta?.content?.trim() ?? "";
  if (metaOrigin.length > 0) {
    return `${metaOrigin.replace(/\/+$/, "")}/sandbox.html`;
  }

  const basePath = options?.basePath ?? resolveStaticBasePath();
  if (basePath.startsWith("/")) {
    return `${basePath}sandbox.html`;
  }

  // Prefer `document.baseURI` so `404.html` deep-links with `<base href="/" />` resolve
  // `/sandbox.html` at the site root instead of under `/app/werkstatt/sandbox.html`.
  const docBaseUri = typeof doc?.baseURI === "string" ? doc.baseURI.trim() : "";
  const href =
    docBaseUri.length > 0
      ? docBaseUri
      : (options?.locationHref ??
        (typeof window !== "undefined" ? window.location.href : "http://localhost/"));
  try {
    return new URL("sandbox.html", href).toString();
  } catch {
    return "/sandbox.html";
  }
}
