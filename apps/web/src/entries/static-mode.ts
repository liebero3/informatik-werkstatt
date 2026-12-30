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

/**
 * Resolves the Zone-4 `sandbox.html` URL cleanly for static deployments (root, GitHub Pages
 * subpaths, relative `./` builds, or an explicit `<meta name="oide-sandbox-origin">`).
 */
export function resolveStaticSandboxUrl(options?: {
  readonly doc?: Pick<Document, "querySelector"> | null;
  readonly locationHref?: string;
  readonly basePath?: string;
}): string {
  const doc = options?.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
  const meta = doc?.querySelector<HTMLMetaElement>('meta[name="oide-sandbox-origin"]');
  const metaOrigin = meta?.content?.trim() ?? "";
  if (metaOrigin.length > 0) {
    return `${metaOrigin.replace(/\/+$/, "")}/sandbox.html`;
  }

  const basePath = options?.basePath ?? resolveStaticBasePath();
  if (basePath.startsWith("/")) {
    return `${basePath}sandbox.html`;
  }

  const href =
    options?.locationHref ??
    (typeof window !== "undefined" ? window.location.href : "http://localhost/");
  try {
    return new URL("sandbox.html", href).toString();
  } catch {
    return "/sandbox.html";
  }
}
