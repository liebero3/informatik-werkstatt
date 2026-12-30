import type { ModuleKind } from "@oide/contracts";

export type CollabQueryHint = "help" | "join";

export type IdeRoute =
  | { readonly kind: "home" }
  | { readonly kind: "workshop"; readonly moduleKind: ModuleKind }
  | {
      readonly kind: "workspace";
      readonly workspaceId: string;
      readonly collab?: CollabQueryHint;
    }
  | {
      readonly kind: "assignment";
      readonly courseSlug: string;
      readonly assignmentSlug: string;
    };

export const WORKSHOP_MODULE_KINDS: readonly ModuleKind[] = [
  "java",
  "python",
  "sql",
  "blocks",
  "web",
  "automata",
  "struktogramm",
] as const;

const WORKSHOP_MODULE_SET: ReadonlySet<string> = new Set(WORKSHOP_MODULE_KINDS);

/**
 * Query parameters used by OIDC and LTI login/launch handoffs that must never
 * be clobbered before the initial auth exchange completes.
 */
export const AUTH_HANDOFF_QUERY_KEYS = [
  "code",
  "state",
  "token",
  "lti_launch",
] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NUMERIC_ONLY_RE = /^\d+$/;
const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * Type guard checking whether a string is one of the seven supported workshop module kinds.
 */
export function isWorkshopModuleKind(value: string): value is ModuleKind {
  return WORKSHOP_MODULE_SET.has(value);
}

/**
 * Validates a canonical slug used in `/app/kurs/...` routes.
 * Rejects empty strings, pure numeric LMS IDs, traversal segments, backslashes,
 * and control characters.
 */
export function isValidRouteSlug(slug: string): boolean {
  const trimmed = slug.trim();
  if (trimmed.length === 0 || trimmed.length > 255) {
    return false;
  }
  if (trimmed !== slug) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(slug) || slug.includes("\\")) {
    return false;
  }
  if (NUMERIC_ONLY_RE.test(slug)) {
    return false;
  }
  const segments = slug.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Validates a workspace identifier for `/app/workspace/:workspaceId`.
 */
export function isValidWorkspaceId(value: string): boolean {
  return WORKSPACE_ID_RE.test(value);
}

/**
 * Extracts a validated realtime collaboration deep-link hint (`?collab=help` or
 * `?collab=join`) from a URL search string. Rejects any unknown value.
 */
export function parseCollabQueryHint(search: string): CollabQueryHint | null {
  if (search.length === 0) {
    return null;
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = params.get("collab")?.trim().toLowerCase();
  if (raw === "help" || raw === "join") {
    return raw;
  }
  return null;
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Checks whether the given URL search string contains OIDC/LTI handoff parameters
 * (`code`, `state`, `token`, `lti_launch`).
 */
export function hasAuthHandoffQuery(search: string): boolean {
  if (search.length === 0) {
    return false;
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return AUTH_HANDOFF_QUERY_KEYS.some((key) => {
    const val = params.get(key);
    return val !== null && val.length > 0;
  });
}

/**
 * Preserves OIDC/LTI handoff query parameters (`code`, `state`, `token`, `lti_launch`)
 * from `currentSearch` onto `targetUrl` without clobbering them.
 */
export function preserveAuthHandoffQuery(
  targetUrl: string,
  currentSearch: string,
): string {
  if (currentSearch.length === 0) {
    return targetUrl;
  }
  const sourceParams = new URLSearchParams(
    currentSearch.startsWith("?") ? currentSearch.slice(1) : currentSearch,
  );
  const preserved = new URLSearchParams();
  for (const key of AUTH_HANDOFF_QUERY_KEYS) {
    const val = sourceParams.get(key);
    if (val !== null && val.length > 0) {
      preserved.set(key, val);
    }
  }
  const query = preserved.toString();
  if (query.length === 0) {
    return targetUrl;
  }
  return targetUrl.includes("?") ? `${targetUrl}&${query}` : `${targetUrl}?${query}`;
}

/**
 * Sanitizes an internal post-login `next` / `redirectTo` path to prevent open redirects.
 * Only allows `/app` or safe `/app/...` paths without protocol-relative prefixes or traversal.
 */
export function sanitizeAppReturnPath(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) {
    return "/app";
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.startsWith("//")
  ) {
    return "/app";
  }
  if (trimmed === "/app") {
    return "/app";
  }
  if (!trimmed.startsWith("/app/")) {
    return "/app";
  }
  const queryIdx = trimmed.indexOf("?");
  const hashIdx = trimmed.indexOf("#");
  const cutIdx =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : queryIdx >= 0
        ? queryIdx
        : hashIdx;
  const pathname = cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed;
  if (pathname.includes("//")) {
    return "/app";
  }
  const rawSegments = pathname.slice("/app/".length).split("/");
  for (const rawSeg of rawSegments) {
    const decoded = safeDecodeSegment(rawSeg);
    if (decoded === null || decoded.includes("\\")) {
      return "/app";
    }
    for (const part of decoded.split("/")) {
      if (part === "." || part === "..") {
        return "/app";
      }
    }
  }
  return trimmed;
}

/**
 * Checks whether Themen-Fokus (`?focus=1` or `?focus=true`) is enabled via URL search
 * or hash-route query parameters (e.g. `?focus=1#s=v1...` or `#/werkstatt/java?focus=1`).
 */
export function parseFocusMode(search: string, hash = ""): boolean {
  const isTruthyFocus = (raw: string | null): boolean => {
    const val = (raw ?? "").trim().toLowerCase();
    return val === "1" || val === "true";
  };

  if (search.length > 0) {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    if (isTruthyFocus(params.get("focus"))) {
      return true;
    }
  }

  const cleanHash = hash.startsWith("#") ? hash.slice(1) : hash;
  const qIdx = cleanHash.indexOf("?");
  if (qIdx >= 0) {
    const hashParams = new URLSearchParams(cleanHash.slice(qIdx + 1));
    if (isTruthyFocus(hashParams.get("focus"))) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a URL hash contains a serverless `#s=v1...` task payload (either plain
 * `#s=v1...` or inside a hash-route query like `#/werkstatt/sql?s=v1...`).
 */
export function hasServerlessTaskHash(hash: string): boolean {
  return /(?:^#|[?&])s=v1\./.test(hash);
}

/**
 * Determines whether `showRoute(..., "push")` must write a new history entry.
 * In addition to route changes, returning to Home (or navigating anywhere) after booting
 * from a `#s=v1...` task link MUST push the cleaned URL so `#s=v1...` does not stick in
 * the address bar and reopen the task on reload.
 */
export function shouldPushIdeHistory(
  currentRoute: IdeRoute,
  nextRoute: IdeRoute,
  currentHash: string,
): boolean {
  return !ideRoutesEqual(currentRoute, nextRoute) || hasServerlessTaskHash(currentHash);
}

export type PopStateAction =
  | { readonly kind: "task-hash"; readonly hash: string; readonly focus: boolean }
  | { readonly kind: "route"; readonly route: IdeRoute; readonly focus: boolean };

/**
 * Classifies a browser `popstate` navigation so Back/Forward onto a `#s=v1...` task link
 * NEVER triggers `pushState` (which would wipe `#s=v1...` and forward history), carries
 * the bidirectional `focus` state (`?focus=1` on/off), and hands off cleanly to either
 * the serverless task-hash decoder or regular route sync.
 */
export function resolvePopStateAction(
  pathname: string,
  search: string,
  hash: string,
  options?: { readonly basePath?: string; readonly staticMode?: boolean },
): PopStateAction {
  const focus = parseFocusMode(search, hash);
  if (hasServerlessTaskHash(hash)) {
    return { kind: "task-hash", hash, focus };
  }
  return {
    kind: "route",
    focus,
    route: parseIdeRoute(pathname, search, {
      ...(options?.basePath !== undefined ? { basePath: options.basePath } : {}),
      ...(options?.staticMode ? { hash } : {}),
    }),
  };
}

export interface ServerlessTaskHashController {
  /** Returns `true` strictly once for the initial boot `#s=v1...` hash. */
  consumeInitial(hash: string): boolean;
  /** Records a `#s=v1...` hash handled during `popstate` so the subsequent `hashchange` is deduplicated. */
  handlePopStateTaskHash(hash: string, nowMs?: number): boolean;
  /** Returns `true` when `hashchange` should decode `hash` (skipping immediate `popstate` duplicates). */
  shouldHandleHashChangeTaskHash(hash: string, nowMs?: number): boolean;
}

const POPSTATE_HASHCHANGE_DEDUP_MS = 100;

export function createServerlessTaskHashController(): ServerlessTaskHashController {
  let initialConsumed = false;
  let lastPopState: { readonly hash: string; readonly ts: number } | null = null;

  return {
    consumeInitial(hash: string): boolean {
      if (initialConsumed || !hasServerlessTaskHash(hash)) {
        return false;
      }
      initialConsumed = true;
      return true;
    },
    handlePopStateTaskHash(hash: string, nowMs = Date.now()): boolean {
      if (!hasServerlessTaskHash(hash)) {
        return false;
      }
      lastPopState = { hash, ts: nowMs };
      return true;
    },
    shouldHandleHashChangeTaskHash(hash: string, nowMs = Date.now()): boolean {
      if (!hasServerlessTaskHash(hash)) {
        return false;
      }
      if (
        lastPopState !== null &&
        lastPopState.hash === hash &&
        nowMs - lastPopState.ts <= POPSTATE_HASHCHANGE_DEDUP_MS
      ) {
        lastPopState = null;
        return false;
      }
      return true;
    },
  };
}

/**
 * Removes the `focus` query parameter from both `search` AND any query part inside `hash`
 * (e.g. `?focus=1#s=v1...` or `#/werkstatt/sql?focus=1&s=v1...`), preserving all other
 * query parameters, hash routes, and `#s=v1...` payloads intact.
 */
export function stripFocusFromLocation(
  pathname: string,
  search: string,
  hash: string,
): string {
  const searchParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  searchParams.delete("focus");
  const nextSearch = searchParams.toString();
  const searchPart = nextSearch.length > 0 ? `?${nextSearch}` : "";

  let hashPart = hash;
  if (hash.startsWith("#")) {
    const cleanHash = hash.slice(1);
    const qIdx = cleanHash.indexOf("?");
    if (qIdx >= 0) {
      const hashBase = cleanHash.slice(0, qIdx);
      const hashParams = new URLSearchParams(cleanHash.slice(qIdx + 1));
      hashParams.delete("focus");
      const nextHashQuery = hashParams.toString();
      hashPart = nextHashQuery.length > 0 ? `#${hashBase}?${nextHashQuery}` : `#${hashBase}`;
    }
  }

  return `${pathname}${searchPart}${hashPart}`;
}

export interface ParseIdeRouteOptions {
  /** Optional static deployment base prefix (e.g. `"/informatik-werkstatt/"`). */
  readonly basePath?: string;
  /** Optional URL hash fragment for static hash routing (`#/werkstatt/java`). */
  readonly hash?: string;
}

function stripBasePathPrefix(pathname: string, basePath?: string): string {
  if (basePath === undefined || basePath === "/" || basePath === "./" || basePath.length === 0) {
    return pathname;
  }
  const normalizedBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (normalizedBase.length === 0) {
    return pathname;
  }
  if (pathname === normalizedBase) {
    return "/";
  }
  if (pathname.startsWith(`${normalizedBase}/`)) {
    return pathname.slice(normalizedBase.length);
  }
  return pathname;
}

/**
 * Pure zero-dependency URL parser for Zone-1 IDE routes.
 *
 * Supported formats:
 * - `/app` (or `/`, `/index.html`, `/ide.html`) -> `{ kind: "home" }`
 * - `/app/werkstatt/:moduleKind` (and `/app/frei/:moduleKind`) -> `{ kind: "workshop", moduleKind }`
 * - `/app/workspace/:workspaceId` or `?workspaceId=...` -> `{ kind: "workspace", workspaceId }`
 * - `/app/kurs/:courseSlug/:assignmentSlug`,
 *   `/app/kurs/<courseSlug>/aufgabe/<assignmentSlug>`,
 *   or `?course=<courseSlug>&task=<assignmentSlug>` -> `{ kind: "assignment", courseSlug, assignmentSlug }`
 * - Static hash routes: `#/`, `#/werkstatt/:moduleKind`, `#/app/werkstatt/:moduleKind`
 */
export function parseIdeRoute(
  pathname: string,
  search = "",
  options?: ParseIdeRouteOptions,
): IdeRoute {
  // Static hash routing (`#/werkstatt/java`, `#/app/werkstatt/sql`, `#/`) takes precedence
  // when present, without interfering with `#code=...` OIDC handoffs or `#s=v1...` task links.
  if (options?.hash !== undefined && options.hash.startsWith("#/")) {
    const hashBody = options.hash.slice(1);
    const qIdx = hashBody.indexOf("?");
    const hashPath = qIdx >= 0 ? hashBody.slice(0, qIdx) : hashBody;
    const hashSearch = qIdx >= 0 ? hashBody.slice(qIdx) : search;
    const normalizedHashPath =
      hashPath === "/" || hashPath.startsWith("/app") ? hashPath : `/app${hashPath}`;
    return parseIdeRoute(normalizedHashPath, hashSearch);
  }

  const strippedPathname = stripBasePathPrefix(pathname, options?.basePath);
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const collabHint = parseCollabQueryHint(search);

  const normalizedPath =
    strippedPathname.length > 1 ? strippedPathname.replace(/\/+$/, "") : strippedPathname;

  const isBaseAppPath =
    normalizedPath === "/" ||
    normalizedPath === "/index.html" ||
    normalizedPath === "/ide.html" ||
    normalizedPath === "/app" ||
    normalizedPath === "/app/dock-handoff";

  if (isBaseAppPath) {
    const queryWorkspaceId = (params.get("workspaceId") ?? params.get("workspace"))?.trim() ?? "";
    if (queryWorkspaceId.length > 0 && isValidWorkspaceId(queryWorkspaceId)) {
      return {
        kind: "workspace",
        workspaceId: queryWorkspaceId,
        ...(collabHint !== null ? { collab: collabHint } : {}),
      };
    }
    const queryCourse = params.get("course")?.trim() ?? "";
    const queryTask = params.get("task")?.trim() ?? "";
    if (
      queryCourse.length > 0 &&
      queryTask.length > 0 &&
      isValidRouteSlug(queryCourse) &&
      isValidRouteSlug(queryTask)
    ) {
      return {
        kind: "assignment",
        courseSlug: queryCourse,
        assignmentSlug: queryTask,
      };
    }
    return { kind: "home" };
  }

  if (!normalizedPath.startsWith("/app/")) {
    return { kind: "home" };
  }

  const rawSegments = normalizedPath
    .slice("/app/".length)
    .split("/")
    .filter((segment) => segment.length > 0);

  if (rawSegments.length === 0) {
    return { kind: "home" };
  }

  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    const decoded = safeDecodeSegment(rawSeg);
    if (decoded === null) {
      return { kind: "home" };
    }
    decodedSegments.push(decoded);
  }

  const head = decodedSegments[0]!.toLowerCase();

  if ((head === "werkstatt" || head === "frei") && decodedSegments.length === 2) {
    const kindCandidate = decodedSegments[1]!.toLowerCase();
    if (isWorkshopModuleKind(kindCandidate)) {
      return { kind: "workshop", moduleKind: kindCandidate };
    }
    return { kind: "home" };
  }

  if (head === "workspace" && decodedSegments.length === 2) {
    const wsId = decodedSegments[1]!;
    if (isValidWorkspaceId(wsId)) {
      return {
        kind: "workspace",
        workspaceId: wsId,
        ...(collabHint !== null ? { collab: collabHint } : {}),
      };
    }
    return { kind: "home" };
  }

  if (head === "kurs") {
    const rest = decodedSegments.slice(1);
    const sepIdx = rest.indexOf("aufgabe");
    if (sepIdx > 0 && sepIdx < rest.length - 1) {
      const courseSlug = rest.slice(0, sepIdx).join("/");
      const assignmentSlug = rest.slice(sepIdx + 1).join("/");
      if (isValidRouteSlug(courseSlug) && isValidRouteSlug(assignmentSlug)) {
        return { kind: "assignment", courseSlug, assignmentSlug };
      }
      return { kind: "home" };
    }

    if (rest.length === 2) {
      const courseSlug = rest[0]!;
      const assignmentSlug = rest[1]!;
      if (isValidRouteSlug(courseSlug) && isValidRouteSlug(assignmentSlug)) {
        return { kind: "assignment", courseSlug, assignmentSlug };
      }
    }
    return { kind: "home" };
  }

  return { kind: "home" };
}

export interface FormatIdeRouteOptions {
  /** Emit hash-based static SPA routes (`#/`, `#/werkstatt/java`). */
  readonly useHashRouting?: boolean;
  /** Optional subpath prefix for static deployments (e.g. `"/informatik-werkstatt/"`). */
  readonly basePath?: string;
}

/**
 * Canonical navigation state after a shared-device wipe or logout so a previous user's
 * `?focus=1` lock never leaks into the next learner's session on a shared iPad/PC.
 */
export function createPostWipeNavigationState(): {
  readonly route: IdeRoute;
  readonly focusMode: false;
} {
  return {
    route: { kind: "home" },
    focusMode: false,
  };
}

/**
 * Pure zero-dependency URL formatter for Zone-1 IDE routes.
 */
export function formatIdeRoute(route: IdeRoute, options?: FormatIdeRouteOptions): string {
  if (options?.useHashRouting === true) {
    switch (route.kind) {
      case "home":
        return "#/";
      case "workshop":
        return `#/werkstatt/${route.moduleKind}`;
      case "workspace":
      case "assignment":
        return "#/";
    }
  }

  const prefix =
    options?.basePath !== undefined &&
    options.basePath.startsWith("/") &&
    options.basePath !== "/"
      ? options.basePath.replace(/\/+$/, "")
      : "";

  switch (route.kind) {
    case "home":
      return `${prefix}/app`;
    case "workshop":
      return `${prefix}/app/werkstatt/${route.moduleKind}`;
    case "workspace": {
      const base = `${prefix}/app/workspace/${encodeURIComponent(route.workspaceId)}`;
      return route.collab !== undefined ? `${base}?collab=${route.collab}` : base;
    }
    case "assignment":
      return `${prefix}/app/kurs/${encodeURIComponent(route.courseSlug)}/${encodeURIComponent(route.assignmentSlug)}`;
  }
}

/**
 * Compares two IDE routes for structural equality.
 */
export function ideRoutesEqual(a: IdeRoute, b: IdeRoute): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "home":
      return true;
    case "workshop":
      return b.kind === "workshop" && a.moduleKind === b.moduleKind;
    case "workspace":
      return (
        b.kind === "workspace" &&
        a.workspaceId === b.workspaceId &&
        a.collab === b.collab
      );
    case "assignment":
      return (
        b.kind === "assignment" &&
        a.courseSlug === b.courseSlug &&
        a.assignmentSlug === b.assignmentSlug
      );
  }
}
