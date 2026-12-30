import {
  normalizeAllowedModules,
  type ModuleKind,
  type WorkspaceDetail,
} from "@oide/contracts";
import { MODULE_LABELS_DE } from "./home-start-helpers.js";
import { WORKSHOP_MODULE_KINDS, type IdeRoute } from "./ide-router.js";

/**
 * Pure, zero-storage topic-focus resolution for normal lessons (#162).
 *
 * Security & pedagogical invariants:
 * - Exam Priority Invariant (#112/#212): whenever exam mode or navigation lockdown is active,
 *   exam rules unconditionally take precedence (`source === "exam"`).
 * - Non-Lockdown Invariant (#162): normal topic focus (`assignment` or `direct_link`) ONLY
 *   hides foreign workshops; it NEVER disables Üben, DaZ-Glossar, Partnerarbeit, Verlauf, or Autosave.
 * - Zero Browser Storage: session focus lives strictly in RAM and URL query parameters.
 */

export type TopicFocusSource = "none" | "exam" | "assignment" | "direct_link";

export interface SessionTopicFocus {
  readonly source: "assignment" | "direct_link";
  readonly primaryModule: ModuleKind;
  readonly allowedModules: readonly ModuleKind[];
}

export interface TopicFocusInput {
  readonly examMode: boolean;
  readonly navigationLocked: boolean;
  readonly activeWorkspace:
    | Pick<WorkspaceDetail, "moduleKind" | "assignmentId" | "preset" | "allowedModules">
    | null;
  readonly route: IdeRoute;
  readonly currentModuleKind?: ModuleKind;
  readonly sessionFocus?: SessionTopicFocus | null;
}

export interface ResolvedTopicFocus {
  readonly active: boolean;
  /** `"exam"` unconditionally represents exam priority (#112/#212). */
  readonly source: TopicFocusSource;
  readonly primaryModule: ModuleKind | null;
  /** Deduplicated, non-empty list of permitted workshops (all 7 when unfocused). */
  readonly allowedModules: readonly ModuleKind[];
  /** Whether the sidebar "Schnellstart" / allowed-workshops section should be rendered. */
  readonly showSidebarQuickstart: boolean;
  /** Workshops shown in the sidebar section (empty when hidden). */
  readonly sidebarQuickstartModules: readonly ModuleKind[];
  /** Workshops offered as module-switch entries in the Command Palette. */
  readonly commandPaletteWorkshopModules: readonly ModuleKind[];
  /** Workshops visible on `HomeStartView` ("Direkt in Werkstatt" & "Freie Werkstätten"). */
  readonly homeWorkshopModules: readonly ModuleKind[];
}

export const UNFOCUSED_TOPIC_FOCUS: ResolvedTopicFocus = {
  active: false,
  source: "none",
  primaryModule: null,
  allowedModules: WORKSHOP_MODULE_KINDS,
  showSidebarQuickstart: true,
  sidebarQuickstartModules: WORKSHOP_MODULE_KINDS,
  commandPaletteWorkshopModules: WORKSHOP_MODULE_KINDS,
  homeWorkshopModules: WORKSHOP_MODULE_KINDS,
};

function buildFocusedState(
  source: "assignment" | "direct_link",
  primaryModule: ModuleKind,
  rawAllowed: readonly ModuleKind[] | undefined,
  isHomeRoute: boolean,
): ResolvedTopicFocus {
  const allowed = normalizeAllowedModules(primaryModule, rawAllowed);
  const hasMultiple = allowed.length > 1;
  return {
    active: true,
    source,
    primaryModule,
    allowedModules: allowed,
    showSidebarQuickstart: hasMultiple,
    sidebarQuickstartModules: hasMultiple ? allowed : [],
    commandPaletteWorkshopModules: isHomeRoute ? allowed : hasMultiple ? allowed : [],
    homeWorkshopModules: allowed,
  };
}

function sameModuleSet(
  a: readonly ModuleKind[],
  b: readonly ModuleKind[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const setB = new Set(b);
  return a.every((kind) => setB.has(kind));
}

function matchesAssignmentSessionFocus(
  routeAllowed: readonly ModuleKind[],
  sessionFocus: SessionTopicFocus | null | undefined,
): boolean {
  if (sessionFocus === undefined || sessionFocus === null || sessionFocus.source !== "assignment") {
    return false;
  }
  const sessionAllowed = normalizeAllowedModules(
    sessionFocus.primaryModule,
    sessionFocus.allowedModules,
  );
  return sameModuleSet(routeAllowed, sessionAllowed);
}

/**
 * Computes the RAM-only `SessionTopicFocus` to store when a saved workspace finishes loading:
 * - Course assignments establish an `"assignment"` focus.
 * - Free saved workspaces (`assignmentId === undefined`) clear any prior focus (including direct links).
 */
export function resolveSessionFocusForLoadedWorkspace(
  workspace: Pick<WorkspaceDetail, "moduleKind" | "assignmentId" | "allowedModules">,
): SessionTopicFocus | null {
  if (workspace.assignmentId === undefined) {
    return null;
  }
  return {
    source: "assignment",
    primaryModule: workspace.moduleKind,
    allowedModules: normalizeAllowedModules(workspace.moduleKind, workspace.allowedModules),
  };
}

/**
 * Extracts an initial RAM-only `SessionTopicFocus` from a direct-link route (`?focus=1`), or `null`.
 */
export function extractDirectLinkFocus(route: IdeRoute): SessionTopicFocus | null {
  if (route.kind === "workshop" && route.focus === true) {
    return {
      source: "direct_link",
      primaryModule: route.moduleKind,
      allowedModules: normalizeAllowedModules(route.moduleKind, route.allowedModules),
    };
  }
  if (
    route.kind === "home" &&
    route.focus === true &&
    route.focusModules !== undefined &&
    route.focusModules.length > 0
  ) {
    const primary = route.focusModules[0]!;
    return {
      source: "direct_link",
      primaryModule: primary,
      allowedModules: normalizeAllowedModules(primary, route.focusModules),
    };
  }
  return null;
}

/**
 * Resolves the active topic-focus state across exam mode, course assignments, free workspaces,
 * direct links (`?focus=1`), and ephemeral in-tab session focus.
 */
export function resolveTopicFocus(input: TopicFocusInput): ResolvedTopicFocus {
  const isExamAuthoritative =
    input.examMode ||
    input.navigationLocked ||
    input.activeWorkspace?.preset === "exam";

  if (isExamAuthoritative) {
    const primary =
      input.activeWorkspace?.moduleKind ??
      (input.route.kind === "workshop"
        ? input.route.moduleKind
        : (input.currentModuleKind ?? null));
    return {
      active: true,
      source: "exam",
      primaryModule: primary,
      allowedModules: primary !== null ? [primary] : [],
      showSidebarQuickstart: false,
      sidebarQuickstartModules: [],
      commandPaletteWorkshopModules: [],
      homeWorkshopModules: [],
    };
  }

  if (input.activeWorkspace !== null) {
    if (input.activeWorkspace.assignmentId !== undefined) {
      return buildFocusedState(
        "assignment",
        input.activeWorkspace.moduleKind,
        input.activeWorkspace.allowedModules,
        false,
      );
    }
    // Free saved workspaces without a course assignment never inherit a stale session focus.
    return UNFOCUSED_TOPIC_FOCUS;
  }

  if (input.route.kind === "workshop" && input.route.focus === true) {
    const routeAllowed = normalizeAllowedModules(
      input.route.moduleKind,
      input.route.allowedModules,
    );
    const source = matchesAssignmentSessionFocus(routeAllowed, input.sessionFocus)
      ? "assignment"
      : "direct_link";
    return buildFocusedState(source, input.route.moduleKind, routeAllowed, false);
  }

  if (
    input.route.kind === "home" &&
    input.route.focus === true &&
    input.route.focusModules !== undefined &&
    input.route.focusModules.length > 0
  ) {
    const primary = input.route.focusModules[0]!;
    const routeAllowed = normalizeAllowedModules(primary, input.route.focusModules);
    const source = matchesAssignmentSessionFocus(routeAllowed, input.sessionFocus)
      ? "assignment"
      : "direct_link";
    return buildFocusedState(source, primary, routeAllowed, true);
  }

  if (
    input.sessionFocus !== undefined &&
    input.sessionFocus !== null &&
    input.sessionFocus.allowedModules.length > 0
  ) {
    return buildFocusedState(
      input.sessionFocus.source,
      input.sessionFocus.primaryModule,
      input.sessionFocus.allowedModules,
      input.route.kind === "home",
    );
  }

  return UNFOCUSED_TOPIC_FOCUS;
}

export function isModuleAllowedInFocus(
  moduleKind: ModuleKind,
  focus: ResolvedTopicFocus,
): boolean {
  if (!focus.active) {
    return true;
  }
  return focus.allowedModules.includes(moduleKind);
}

/**
 * Derives the initial workshop module for `IdeApp` from the parsed startup route so a focused
 * non-Java start page (e.g. `/app?focus=1&allow=sql`) never initializes to `"java"` (#162).
 */
export function resolveInitialWorkshopKind(route: IdeRoute): ModuleKind {
  if (route.kind === "workshop") {
    return route.moduleKind;
  }
  if (
    route.kind === "home" &&
    route.focus === true &&
    route.focusModules !== undefined &&
    route.focusModules.length > 0
  ) {
    return route.focusModules[0]!;
  }
  return "java";
}

/**
 * Resolves the workshop module for practice exercises (PRIMM & Parsons) so a focused
 * non-Java route (e.g. `/app?focus=1&allow=sql`) never falls back to foreign Java practice (#162).
 */
export function resolvePracticeModuleKind(
  currentModuleKind: ModuleKind,
  focus: ResolvedTopicFocus,
): ModuleKind {
  if (focus.active && !isModuleAllowedInFocus(currentModuleKind, focus)) {
    return focus.primaryModule ?? focus.allowedModules[0] ?? currentModuleKind;
  }
  return currentModuleKind;
}

/**
 * Filters sidebar workshop entries according to the active topic focus.
 */
export function filterSidebarWorkshops<T extends { readonly kind: ModuleKind }>(
  items: readonly T[],
  focus: ResolvedTopicFocus,
): readonly T[] {
  if (!focus.showSidebarQuickstart) {
    return [];
  }
  const allowed = new Set(focus.sidebarQuickstartModules);
  return items.filter((item) => allowed.has(item.kind));
}

/**
 * Filters Command Palette workshop-switching items according to the active topic focus.
 */
export function filterCommandPaletteWorkshops<T extends { readonly kind: ModuleKind }>(
  items: readonly T[],
  focus: ResolvedTopicFocus,
): readonly T[] {
  const allowed = new Set(focus.commandPaletteWorkshopModules);
  return items.filter((item) => allowed.has(item.kind));
}

/**
 * Filters `HomeStartView` free workshop cards / quick pills according to the active topic focus.
 */
export function filterHomeWorkshopCards<T extends { readonly kind: ModuleKind }>(
  cards: readonly T[],
  focus: ResolvedTopicFocus,
): readonly T[] {
  if (!focus.active) {
    return cards;
  }
  const allowed = new Set(focus.homeWorkshopModules);
  return cards.filter((card) => allowed.has(card.kind));
}

/**
 * Formats a concise human-readable German list of allowed workshops (e.g. `SQL` or `Java 21 + SQL`).
 */
export function formatAllowedModulesSummaryDe(modules: readonly ModuleKind[]): string {
  return modules.map((kind) => MODULE_LABELS_DE[kind]).join(" + ");
}

function formatGermanList(labels: readonly string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? "";
  }
  if (labels.length === 2) {
    return `${labels[0]} und ${labels[1]}`;
  }
  return `${labels.slice(0, -1).join(", ")} und ${labels.at(-1)}`;
}

/**
 * Builds a calm, non-alarming German hint explaining why a foreign workshop was not opened.
 */
export function formatTopicFocusBlockedNoticeDe(
  focus: ResolvedTopicFocus,
  attemptedModule?: ModuleKind,
): string {
  const allowedLabels = focus.allowedModules.map((kind) => MODULE_LABELS_DE[kind]);
  const scopeLabel =
    focus.source === "exam"
      ? "dieser Klausur"
      : focus.source === "assignment"
        ? "dieser Aufgabe"
        : "dieser fokussierten Sitzung";
  const attemptedPrefix =
    attemptedModule !== undefined ? `„${MODULE_LABELS_DE[attemptedModule]}“ ist ausgeblendet. ` : "";
  if (allowedLabels.length === 0) {
    return `Themen-Fokus aktiv: ${attemptedPrefix}In ${scopeLabel} ist ein Werkstattwechsel nicht freigeschaltet.`;
  }
  if (allowedLabels.length === 1) {
    return `Themen-Fokus aktiv: ${attemptedPrefix}In ${scopeLabel} ist nur ${allowedLabels[0]} freigeschaltet.`;
  }
  return `Themen-Fokus aktiv: ${attemptedPrefix}In ${scopeLabel} sind nur ${formatGermanList(allowedLabels)} freigeschaltet.`;
}

/**
 * Attaches `?focus=1` (and `&allow=...` when multiple modules are permitted) to workshop or
 * direct-link home targets so focus survives internal navigation cleanly.
 */
export function buildRouteWithTopicFocus(
  target: IdeRoute,
  focus: ResolvedTopicFocus,
): IdeRoute {
  if (!focus.active) {
    return target;
  }
  if (target.kind === "workshop") {
    const allowed = normalizeAllowedModules(target.moduleKind, focus.allowedModules);
    return {
      kind: "workshop",
      moduleKind: target.moduleKind,
      focus: true,
      ...(allowed.length > 1 ? { allowedModules: allowed } : {}),
    };
  }
  if (target.kind === "home" && focus.source === "direct_link" && focus.allowedModules.length > 0) {
    const canonicalModules = WORKSHOP_MODULE_KINDS.filter((kind) =>
      focus.allowedModules.includes(kind),
    );
    return {
      kind: "home",
      focus: true,
      focusModules: canonicalModules,
    };
  }
  return target;
}

export type FocusedRouteDecision =
  | { readonly allowed: true; readonly route: IdeRoute }
  | {
      readonly allowed: false;
      readonly fallbackRoute: IdeRoute;
      readonly noticeDe: string;
    };

/**
 * Guards route transitions while Topic Focus is active:
 * - Allows course assignment and workspace routes (the target assignment's own focus takes over).
 * - Preserves `?focus=1` on allowed workshop and direct-link home transitions.
 * - Redirects / stays within the focused workshop with a calm German hint when a disallowed
 *   workshop is requested.
 */
export function evaluateFocusedRouteNavigation(
  target: IdeRoute,
  focus: ResolvedTopicFocus,
  currentRoute: IdeRoute,
): FocusedRouteDecision {
  if (!focus.active) {
    return { allowed: true, route: target };
  }

  if (target.kind === "assignment" || target.kind === "workspace") {
    return { allowed: true, route: target };
  }

  if (target.kind === "home") {
    return {
      allowed: true,
      route: buildRouteWithTopicFocus(target, focus),
    };
  }

  // target.kind === "workshop"
  if (isModuleAllowedInFocus(target.moduleKind, focus)) {
    return {
      allowed: true,
      route: buildRouteWithTopicFocus(target, focus),
    };
  }

  const fallbackRoute: IdeRoute =
    currentRoute.kind === "assignment" || currentRoute.kind === "workspace"
      ? currentRoute
      : focus.primaryModule !== null
        ? buildRouteWithTopicFocus(
            { kind: "workshop", moduleKind: focus.primaryModule },
            focus,
          )
        : buildRouteWithTopicFocus({ kind: "home" }, focus);

  return {
    allowed: false,
    fallbackRoute,
    noticeDe: formatTopicFocusBlockedNoticeDe(focus, target.moduleKind),
  };
}
