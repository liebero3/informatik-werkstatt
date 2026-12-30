import {
  ALL_MODULE_KINDS,
  isModuleKind,
  normalizeAllowedModules,
  type ModuleKind,
} from "@oide/contracts";

export type CollabQueryHint = "help" | "join";

export type IdeRoute =
  | {
      readonly kind: "home";
      readonly focus?: true;
      readonly focusModules?: readonly ModuleKind[];
    }
  | {
      readonly kind: "workshop";
      readonly moduleKind: ModuleKind;
      readonly focus?: true;
      /** Normalized allowed workshops when `?focus=1&allow=...` enables multiple modules (#162). */
      readonly allowedModules?: readonly ModuleKind[];
    }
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

export const WORKSHOP_MODULE_KINDS: readonly ModuleKind[] = ALL_MODULE_KINDS;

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
  return isModuleKind(value);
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

/**
 * Parses direct-link topic focus (`?focus=1` or `?focus=true`) from a URL search string (#162).
 */
export function parseFocusQueryParam(search: string): boolean {
  if (search.length === 0) {
    return false;
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = params.get("focus")?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Extracts validated, deduplicated workshop module kinds from `?allow=sql` / `?allow=java,sql`
 * in canonical `WORKSHOP_MODULE_KINDS` order. Unknown tokens are silently ignored.
 */
export function parseAllowQueryModules(search: string): readonly ModuleKind[] {
  if (search.length === 0) {
    return [];
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const found = new Set<ModuleKind>();
  for (const rawValue of params.getAll("allow")) {
    for (const token of rawValue.split(",")) {
      const candidate = token.trim().toLowerCase();
      if (isWorkshopModuleKind(candidate)) {
        found.add(candidate);
      }
    }
  }
  return WORKSHOP_MODULE_KINDS.filter((kind) => found.has(kind));
}

function moduleArraysEqual(
  a: readonly ModuleKind[] | undefined,
  b: readonly ModuleKind[] | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (a === undefined || b === undefined || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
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
  const queryIdx = trimmed.indexOf("?");
  const hashIdx = trimmed.indexOf("#");
  const cutIdx =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : queryIdx >= 0
        ? queryIdx
        : hashIdx;
  const pathname = cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed;
  if (pathname === "/app") {
    return trimmed;
  }
  if (!pathname.startsWith("/app/") || pathname.includes("//")) {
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
 * Pure zero-dependency URL parser for Zone-1 IDE routes.
 *
 * Supported formats:
 * - `/app` (or `/`) -> `{ kind: "home" }`
 * - `/app/werkstatt/:moduleKind` (and `/app/frei/:moduleKind`) -> `{ kind: "workshop", moduleKind }`
 * - `/app/workspace/:workspaceId` or `?workspaceId=...` -> `{ kind: "workspace", workspaceId }`
 * - `/app/kurs/:courseSlug/:assignmentSlug`,
 *   `/app/kurs/<courseSlug>/aufgabe/<assignmentSlug>`,
 *   or `?course=<courseSlug>&task=<assignmentSlug>` -> `{ kind: "assignment", courseSlug, assignmentSlug }`
 */
export function parseIdeRoute(pathname: string, search = ""): IdeRoute {
  let effectivePathname = pathname;
  let effectiveSearch = search;
  if (effectiveSearch.length === 0) {
    const queryIdx = effectivePathname.indexOf("?");
    if (queryIdx >= 0) {
      effectiveSearch = effectivePathname.slice(queryIdx);
      effectivePathname = effectivePathname.slice(0, queryIdx);
    }
  }

  const params = new URLSearchParams(
    effectiveSearch.startsWith("?") ? effectiveSearch.slice(1) : effectiveSearch,
  );
  const collabHint = parseCollabQueryHint(effectiveSearch);
  const focusRequested = parseFocusQueryParam(effectiveSearch);
  const allowModules = focusRequested ? parseAllowQueryModules(effectiveSearch) : [];

  const normalizedPath =
    effectivePathname.length > 1
      ? effectivePathname.replace(/\/+$/, "")
      : effectivePathname;

  const isBaseAppPath =
    normalizedPath === "/" ||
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
    if (focusRequested && allowModules.length > 0) {
      return { kind: "home", focus: true, focusModules: allowModules };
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
      if (!focusRequested) {
        return { kind: "workshop", moduleKind: kindCandidate };
      }
      const allowed = normalizeAllowedModules(kindCandidate, allowModules);
      return {
        kind: "workshop",
        moduleKind: kindCandidate,
        focus: true,
        ...(allowed.length > 1 ? { allowedModules: allowed } : {}),
      };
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

/**
 * Pure zero-dependency URL formatter for Zone-1 IDE routes.
 */
export function formatIdeRoute(route: IdeRoute): string {
  switch (route.kind) {
    case "home": {
      if (
        route.focus === true &&
        route.focusModules !== undefined &&
        route.focusModules.length > 0
      ) {
        const clean = WORKSHOP_MODULE_KINDS.filter((kind) =>
          route.focusModules!.includes(kind),
        );
        if (clean.length > 0) {
          return `/app?focus=1&allow=${clean.join(",")}`;
        }
      }
      return "/app";
    }
    case "workshop": {
      const base = `/app/werkstatt/${route.moduleKind}`;
      if (route.focus !== true) {
        return base;
      }
      const extras =
        route.allowedModules !== undefined
          ? WORKSHOP_MODULE_KINDS.filter(
              (kind) => kind !== route.moduleKind && route.allowedModules!.includes(kind),
            )
          : [];
      return extras.length > 0 ? `${base}?focus=1&allow=${extras.join(",")}` : `${base}?focus=1`;
    }
    case "workspace": {
      const base = `/app/workspace/${encodeURIComponent(route.workspaceId)}`;
      return route.collab !== undefined ? `${base}?collab=${route.collab}` : base;
    }
    case "assignment":
      return `/app/kurs/${encodeURIComponent(route.courseSlug)}/${encodeURIComponent(route.assignmentSlug)}`;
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
      return (
        b.kind === "home" &&
        a.focus === b.focus &&
        moduleArraysEqual(a.focusModules, b.focusModules)
      );
    case "workshop":
      return (
        b.kind === "workshop" &&
        a.moduleKind === b.moduleKind &&
        a.focus === b.focus &&
        moduleArraysEqual(a.allowedModules, b.allowedModules)
      );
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

export type RouteHistoryMode = "push" | "replace" | "popstate";
export type RouteHistoryAction = "none" | "push" | "replace";

export interface RouteHistoryDecisionInput {
  readonly mode: RouteHistoryMode;
  readonly currentLocationRoute: IdeRoute;
  readonly currentPathWithSearch: string;
  readonly nextRoute: IdeRoute;
  readonly targetPath: string;
}

/**
 * Decides whether applying `nextRoute` should call `history.pushState`, `history.replaceState`,
 * or leave browser history untouched:
 * - `"push"`: pushes only when the address bar does not already represent `nextRoute`.
 * - `"replace"`: replaces only when the raw path+query differs from `targetPath`.
 * - `"popstate"`: never pushes (avoiding Back-button loops and Forward-history loss); leaves
 *   history untouched when `currentLocationRoute` already equals `nextRoute` (preserving aliases
 *   such as `/app/frei/python`), and uses `replace` only when topic focus rewrote the popped route.
 */
export function decideRouteHistoryAction(
  input: RouteHistoryDecisionInput,
): RouteHistoryAction {
  const { mode, currentLocationRoute, currentPathWithSearch, nextRoute, targetPath } = input;
  if (mode === "popstate") {
    return ideRoutesEqual(currentLocationRoute, nextRoute) ? "none" : "replace";
  }
  if (mode === "push") {
    return ideRoutesEqual(currentLocationRoute, nextRoute) ? "none" : "push";
  }
  return currentPathWithSearch !== targetPath ? "replace" : "none";
}
