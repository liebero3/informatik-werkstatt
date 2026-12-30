import { describe, expect, it } from "vitest";
import type { ModuleKind } from "@oide/contracts";
import { resolveEffectiveUiConfig } from "@oide/ui";
import {
  WORKSHOP_MODULE_KINDS,
  formatIdeRoute,
  ideRoutesEqual,
  parseIdeRoute,
  type IdeRoute,
} from "./ide-router.js";
import {
  buildRouteWithTopicFocus,
  evaluateFocusedRouteNavigation,
  extractDirectLinkFocus,
  filterCommandPaletteWorkshops,
  filterHomeWorkshopCards,
  filterSidebarWorkshops,
  formatAllowedModulesSummaryDe,
  formatTopicFocusBlockedNoticeDe,
  isModuleAllowedInFocus,
  resolveInitialWorkshopKind,
  resolvePracticeModuleKind,
  resolveSessionFocusForLoadedWorkspace,
  resolveTopicFocus,
  type SessionTopicFocus,
} from "./topic-focus.js";

const ALL_WORKSHOP_ITEMS = WORKSHOP_MODULE_KINDS.map((kind) => ({ kind }));

describe("topic-focus resolution & distraction-free UI (#162)", () => {
  it("keeps all 7 workshops visible when unfocused (free workshop or fresh home)", () => {
    const focusHome = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "home" },
    });
    expect(focusHome.active).toBe(false);
    expect(focusHome.source).toBe("none");
    expect(focusHome.showSidebarQuickstart).toBe(true);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, focusHome)).toHaveLength(7);
    expect(filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, focusHome)).toHaveLength(7);
    expect(filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, focusHome)).toHaveLength(7);

    // Free saved workspace (without course assignmentId) stays unfocused even if a stale sessionFocus exists
    const staleAssignmentFocus: SessionTopicFocus = {
      source: "assignment",
      primaryModule: "java",
      allowedModules: ["java"],
    };
    const focusFreeWs = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: { moduleKind: "python" },
      route: { kind: "workspace", workspaceId: "ws_1" },
      sessionFocus: staleAssignmentFocus,
    });
    expect(focusFreeWs.active).toBe(false);
    expect(focusFreeWs.source).toBe("none");
    expect(focusFreeWs.showSidebarQuickstart).toBe(true);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, focusFreeWs)).toHaveLength(7);

    const staleDirectLinkFocus: SessionTopicFocus = {
      source: "direct_link",
      primaryModule: "sql",
      allowedModules: ["sql"],
    };
    const focusFreeWsAfterDirectLink = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: { moduleKind: "python" },
      route: { kind: "workspace", workspaceId: "ws_2" },
      sessionFocus: staleDirectLinkFocus,
    });
    expect(focusFreeWsAfterDirectLink.active).toBe(false);
    expect(focusFreeWsAfterDirectLink.source).toBe("none");
    expect(focusFreeWsAfterDirectLink.showSidebarQuickstart).toBe(true);

    // Full transition: direct-link SQL -> free saved workspace clears sessionFocus ->
    // switching to another free workshop (/app/werkstatt/web) must NOT inherit stale SQL focus.
    const initialDirectLink = extractDirectLinkFocus({
      kind: "workshop",
      moduleKind: "sql",
      focus: true,
    });
    expect(initialDirectLink?.source).toBe("direct_link");
    const clearedSession = resolveSessionFocusForLoadedWorkspace({
      moduleKind: "python",
    });
    expect(clearedSession).toBeNull();
    const afterSwitchingToWeb = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "workshop", moduleKind: "web" },
      sessionFocus: clearedSession,
    });
    expect(afterSwitchingToWeb.active).toBe(false);
    expect(afterSwitchingToWeb.source).toBe("none");
    expect(afterSwitchingToWeb.showSidebarQuickstart).toBe(true);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, afterSwitchingToWeb)).toHaveLength(7);
  });

  it("defaults every course assignment to its own workshop only WITHOUT triggering exam lockdown", () => {
    const focus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: {
        moduleKind: "java",
        assignmentId: "42",
        preset: "practice",
      },
      route: {
        kind: "assignment",
        courseSlug: "2026-27/q1-inf",
        assignmentSlug: "q1/queue",
      },
    });

    expect(focus.active).toBe(true);
    expect(focus.source).toBe("assignment");
    expect(focus.primaryModule).toBe("java");
    expect(focus.allowedModules).toEqual(["java"]);

    // Sidebar Schnellstart box and Command Palette foreign workshops are hidden
    expect(focus.showSidebarQuickstart).toBe(false);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, focus)).toEqual([]);
    expect(filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, focus)).toEqual([]);

    // HomeStartView only allows the assignment's own workshop
    expect(filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, focus).map((x) => x.kind)).toEqual(["java"]);
    expect(isModuleAllowedInFocus("java", focus)).toBe(true);
    expect(isModuleAllowedInFocus("python", focus)).toBe(false);
    expect(isModuleAllowedInFocus("blocks", focus)).toBe(false);

    // Non-lockdown check: resolveEffectiveUiConfig stays in normal practice mode!
    const uiConfig = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "practice",
      sharedDevice: true,
      hostKind: "standalone",
    });
    expect(uiConfig.examMode).toBe(false);
    expect(uiConfig.allowLocalStorage).toBe(false);
  });

  it("supports secondary allowed workshops (e.g. Java + SQL) while hiding the other 5", () => {
    const focus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: {
        moduleKind: "java",
        assignmentId: "43",
        preset: "practice",
        allowedModules: ["sql", "java", "sql"],
      },
      route: {
        kind: "assignment",
        courseSlug: "2026-27/q1-inf",
        assignmentSlug: "q1/java-sql",
      },
    });

    expect(focus.active).toBe(true);
    expect(focus.source).toBe("assignment");
    expect(focus.allowedModules).toEqual(["java", "sql"]);
    expect(focus.showSidebarQuickstart).toBe(true);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, focus).map((x) => x.kind)).toEqual([
      "java",
      "sql",
    ]);
    expect(filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, focus).map((x) => x.kind)).toEqual([
      "java",
      "sql",
    ]);
    expect(filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, focus).map((x) => x.kind)).toEqual([
      "java",
      "sql",
    ]);
    expect(formatAllowedModulesSummaryDe(focus.allowedModules)).toBe("Java 21 + SQL");
  });

  it("resolves direct-link focus (?focus=1 and ?focus=1&allow=sql) without a course", () => {
    const sqlRoute: IdeRoute = { kind: "workshop", moduleKind: "sql", focus: true };
    const sqlFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: sqlRoute,
    });

    expect(sqlFocus.active).toBe(true);
    expect(sqlFocus.source).toBe("direct_link");
    expect(sqlFocus.allowedModules).toEqual(["sql"]);
    expect(sqlFocus.showSidebarQuickstart).toBe(false);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, sqlFocus)).toEqual([]);
    expect(filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, sqlFocus)).toEqual([]);
    expect(filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, sqlFocus).map((x) => x.kind)).toEqual([
      "sql",
    ]);

    expect(extractDirectLinkFocus(sqlRoute)).toEqual({
      source: "direct_link",
      primaryModule: "sql",
      allowedModules: ["sql"],
    });

    const javaSqlRoute: IdeRoute = {
      kind: "workshop",
      moduleKind: "java",
      focus: true,
      allowedModules: ["java", "sql"],
    };
    const javaSqlFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: javaSqlRoute,
    });
    expect(javaSqlFocus.showSidebarQuickstart).toBe(true);
    expect(
      filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, javaSqlFocus).map((x) => x.kind),
    ).toEqual(["java", "sql"]);
  });

  it("enforces Exam Priority Invariant (#112/#212): exam mode ALWAYS overrides topic focus", () => {
    const examOverAssignment = resolveTopicFocus({
      examMode: true,
      navigationLocked: false,
      activeWorkspace: {
        moduleKind: "java",
        assignmentId: "99",
        preset: "exam",
        allowedModules: ["java", "sql"],
      },
      route: {
        kind: "assignment",
        courseSlug: "2026-27/q1-inf",
        assignmentSlug: "q1/klausur-1",
      },
    });

    expect(examOverAssignment.active).toBe(true);
    expect(examOverAssignment.source).toBe("exam");
    expect(examOverAssignment.allowedModules).toEqual(["java"]);
    expect(examOverAssignment.showSidebarQuickstart).toBe(false);
    expect(filterSidebarWorkshops(ALL_WORKSHOP_ITEMS, examOverAssignment)).toEqual([]);
    expect(filterCommandPaletteWorkshops(ALL_WORKSHOP_ITEMS, examOverAssignment)).toEqual([]);
    expect(filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, examOverAssignment)).toEqual([]);

    // Even a direct-link ?focus=1&allow=sql cannot weaken an active exam lock
    const examOverDirectLink = resolveTopicFocus({
      examMode: true,
      navigationLocked: true,
      activeWorkspace: null,
      route: { kind: "workshop", moduleKind: "java", focus: true, allowedModules: ["java", "sql"] },
    });
    expect(examOverDirectLink.source).toBe("exam");
    expect(examOverDirectLink.allowedModules).toEqual(["java"]);
    expect(examOverDirectLink.commandPaletteWorkshopModules).toEqual([]);
    expect(examOverDirectLink.homeWorkshopModules).toEqual([]);
    expect(formatTopicFocusBlockedNoticeDe(examOverDirectLink, "sql")).toContain("dieser Klausur");
    const examWithoutPrimary = resolveTopicFocus({
      examMode: true,
      navigationLocked: true,
      activeWorkspace: null,
      route: { kind: "home" },
    });
    expect(formatTopicFocusBlockedNoticeDe(examWithoutPrimary, "python")).toContain(
      "dieser Klausur",
    );
  });

  it("preserves ?focus=1 across internal navigation and blocks disallowed workshop URL attempts calmly", () => {
    const sqlRoute: IdeRoute = { kind: "workshop", moduleKind: "sql", focus: true };
    const sqlFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: sqlRoute,
    });

    // Navigating to Startseite from direct-link preserves ?focus=1&allow=sql
    const toHome = evaluateFocusedRouteNavigation({ kind: "home" }, sqlFocus, sqlRoute);
    expect(toHome).toEqual({
      allowed: true,
      route: { kind: "home", focus: true, focusModules: ["sql"] },
    });
    if (toHome.allowed) {
      expect(formatIdeRoute(toHome.route)).toBe("/app?focus=1&allow=sql");
    }

    // Attempting to navigate directly to a disallowed workshop (Python) stays in SQL with a calm German hint
    const toPython = evaluateFocusedRouteNavigation(
      { kind: "workshop", moduleKind: "python" },
      sqlFocus,
      sqlRoute,
    );
    expect(toPython.allowed).toBe(false);
    if (!toPython.allowed) {
      expect(toPython.fallbackRoute).toEqual(sqlRoute);
      expect(formatIdeRoute(toPython.fallbackRoute)).toBe("/app/werkstatt/sql?focus=1");
      expect(toPython.noticeDe).toContain("Themen-Fokus aktiv");
      expect(toPython.noticeDe).toContain("Python");
      expect(toPython.noticeDe).toContain("SQL");
    }

    // Multi-module focus (Java + SQL): switching to SQL preserves focus & allow list
    const javaSqlFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: {
        kind: "workshop",
        moduleKind: "java",
        focus: true,
        allowedModules: ["java", "sql"],
      },
    });
    const toSql = evaluateFocusedRouteNavigation(
      { kind: "workshop", moduleKind: "sql" },
      javaSqlFocus,
      { kind: "workshop", moduleKind: "java", focus: true, allowedModules: ["java", "sql"] },
    );
    expect(toSql.allowed).toBe(true);
    if (toSql.allowed) {
      expect(formatIdeRoute(toSql.route)).toBe("/app/werkstatt/sql?focus=1&allow=java");
    }

    // Disallowed Web attempt in Java+SQL stays focused and names both allowed topics
    const toWeb = evaluateFocusedRouteNavigation(
      { kind: "workshop", moduleKind: "web" },
      javaSqlFocus,
      { kind: "workshop", moduleKind: "java", focus: true, allowedModules: ["java", "sql"] },
    );
    expect(toWeb.allowed).toBe(false);
    if (!toWeb.allowed) {
      expect(toWeb.noticeDe).toContain("Java 21 und SQL");
    }

    // Navigating to Startseite from /app/werkstatt/sql?focus=1&allow=java emits canonical module order
    // so route formatting and parsing round-trip cleanly (ideRoutesEqual holds).
    const sqlJavaRoute: IdeRoute = {
      kind: "workshop",
      moduleKind: "sql",
      focus: true,
      allowedModules: ["sql", "java"],
    };
    const sqlJavaFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: sqlJavaRoute,
    });
    const toHomeFromSqlJava = evaluateFocusedRouteNavigation(
      { kind: "home" },
      sqlJavaFocus,
      sqlJavaRoute,
    );
    expect(toHomeFromSqlJava).toEqual({
      allowed: true,
      route: { kind: "home", focus: true, focusModules: ["java", "sql"] },
    });
    if (toHomeFromSqlJava.allowed) {
      const roundTripped = parseIdeRoute(formatIdeRoute(toHomeFromSqlJava.route));
      expect(roundTripped).toEqual(toHomeFromSqlJava.route);
      expect(ideRoutesEqual(toHomeFromSqlJava.route, roundTripped)).toBe(true);
    }
  });

  it("aligns initial workshop and practice exercises to the focused module and guards Java Parsons handoff (#162)", () => {
    const focusedSqlHomeRoute: IdeRoute = { kind: "home", focus: true, focusModules: ["sql"] };
    expect(resolveInitialWorkshopKind(focusedSqlHomeRoute)).toBe("sql");
    expect(resolveInitialWorkshopKind({ kind: "workshop", moduleKind: "python", focus: true })).toBe(
      "python",
    );
    expect(resolveInitialWorkshopKind({ kind: "home" })).toBe("java");

    const focusedSqlHome = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: focusedSqlHomeRoute,
    });

    // Even if current moduleKind state is still "java", practice resolves to "sql"
    expect(resolvePracticeModuleKind("java", focusedSqlHome)).toBe("sql");
    expect(isModuleAllowedInFocus("java", focusedSqlHome)).toBe(false);
    expect(isModuleAllowedInFocus("sql", focusedSqlHome)).toBe(true);

    // Multi-module focus (Java + SQL) keeps whichever allowed workshop is currently selected
    const focusedJavaSql = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "home", focus: true, focusModules: ["java", "sql"] },
    });
    expect(resolvePracticeModuleKind("sql", focusedJavaSql)).toBe("sql");
    expect(resolvePracticeModuleKind("java", focusedJavaSql)).toBe("java");
    expect(resolvePracticeModuleKind("python", focusedJavaSql)).toBe("java");

    // Unfocused mode preserves the active workshop unchanged
    const unfocused = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "home" },
    });
    expect(resolvePracticeModuleKind("java", unfocused)).toBe("java");
    expect(resolvePracticeModuleKind("python", unfocused)).toBe("python");
  });

  it("keeps Home URL clean (/app) for course-assignment session focus while hiding foreign workshops on HomeStartView", () => {
    const assignRoute: IdeRoute = {
      kind: "assignment",
      courseSlug: "2026-27/q1-inf",
      assignmentSlug: "q1/queue",
    };
    const assignFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: {
        moduleKind: "java",
        assignmentId: "7",
        preset: "practice",
        allowedModules: ["java"],
      },
      route: assignRoute,
    });

    // Going to Startseite keeps canonical /app URL (no ?focus=1 polluter)
    const toHome = evaluateFocusedRouteNavigation({ kind: "home" }, assignFocus, assignRoute);
    expect(toHome).toEqual({ allowed: true, route: { kind: "home" } });
    expect(formatIdeRoute(buildRouteWithTopicFocus({ kind: "home" }, assignFocus))).toBe("/app");

    // Ephemeral RAM sessionFocus carries the assignment focus onto HomeStartView (0 bytes storage)
    const sessionFocus: SessionTopicFocus = {
      source: "assignment",
      primaryModule: "java",
      allowedModules: ["java"],
    };
    const homeWithSessionFocus = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "home" },
      sessionFocus,
    });
    expect(homeWithSessionFocus.active).toBe(true);
    expect(homeWithSessionFocus.source).toBe("assignment");
    expect(
      filterHomeWorkshopCards(ALL_WORKSHOP_ITEMS, homeWithSessionFocus).map((x) => x.kind),
    ).toEqual(["java"]);

    // Opening another course assignment via canonical slugs is always permitted
    const otherAssignment: IdeRoute = {
      kind: "assignment",
      courseSlug: "2026-27/q1-inf",
      assignmentSlug: "q1/instahub-select",
    };
    expect(
      evaluateFocusedRouteNavigation(otherAssignment, homeWithSessionFocus, { kind: "home" }),
    ).toEqual({
      allowed: true,
      route: otherAssignment,
    });

    // Disallowed workshop attempt while inside an assignment stays on the assignment route
    const toBlocks = evaluateFocusedRouteNavigation(
      { kind: "workshop", moduleKind: "blocks" as ModuleKind },
      assignFocus,
      assignRoute,
    );
    expect(toBlocks.allowed).toBe(false);
    if (!toBlocks.allowed) {
      expect(toBlocks.fallbackRoute).toEqual(assignRoute);
      expect(formatTopicFocusBlockedNoticeDe(assignFocus, "blocks")).toContain("dieser Aufgabe");
    }

    // Switching from a Java+SQL course assignment into the allowed secondary SQL workshop
    // preserves `source: "assignment"` so Startseite stays `/app` and notices say "dieser Aufgabe".
    const javaSqlSession = resolveSessionFocusForLoadedWorkspace({
      moduleKind: "java",
      assignmentId: "43",
      allowedModules: ["java", "sql"],
    });
    expect(javaSqlSession).toEqual({
      source: "assignment",
      primaryModule: "java",
      allowedModules: ["java", "sql"],
    });
    const secondarySqlRoute: IdeRoute = {
      kind: "workshop",
      moduleKind: "sql",
      focus: true,
      allowedModules: ["sql", "java"],
    };
    const inSecondarySql = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: secondarySqlRoute,
      sessionFocus: javaSqlSession,
    });
    expect(inSecondarySql.source).toBe("assignment");
    const homeFromSecondarySql = evaluateFocusedRouteNavigation(
      { kind: "home" },
      inSecondarySql,
      secondarySqlRoute,
    );
    expect(homeFromSecondarySql).toEqual({ allowed: true, route: { kind: "home" } });
    if (homeFromSecondarySql.allowed) {
      expect(formatIdeRoute(homeFromSecondarySql.route)).toBe("/app");
    }
    const pythonFromSecondarySql = evaluateFocusedRouteNavigation(
      { kind: "workshop", moduleKind: "python" },
      inSecondarySql,
      secondarySqlRoute,
    );
    expect(pythonFromSecondarySql.allowed).toBe(false);
    if (!pythonFromSecondarySql.allowed) {
      expect(pythonFromSecondarySql.fallbackRoute).toEqual(secondarySqlRoute);
      expect(pythonFromSecondarySql.noticeDe).toContain("dieser Aufgabe");
    }

    // A direct link with a DIFFERENT module set still resolves as `direct_link`, not `assignment`.
    const unrelatedDirectLink = resolveTopicFocus({
      examMode: false,
      navigationLocked: false,
      activeWorkspace: null,
      route: { kind: "workshop", moduleKind: "sql", focus: true },
      sessionFocus: javaSqlSession,
    });
    expect(unrelatedDirectLink.source).toBe("direct_link");
    expect(formatTopicFocusBlockedNoticeDe(unrelatedDirectLink, "python")).toContain(
      "dieser fokussierten Sitzung",
    );
  });
});
