import { describe, expect, it } from "vitest";
import { ALL_MODULE_KINDS, isModuleKind } from "@oide/contracts";
import {
  WORKSHOP_MODULE_KINDS,
  decideRouteHistoryAction,
  formatIdeRoute,
  hasAuthHandoffQuery,
  ideRoutesEqual,
  isValidRouteSlug,
  isWorkshopModuleKind,
  parseAllowQueryModules,
  parseFocusQueryParam,
  parseIdeRoute,
  preserveAuthHandoffQuery,
  sanitizeAppReturnPath,
  type IdeRoute,
} from "./ide-router.js";

describe("ide-router — pure zero-dep URL parser & formatter", () => {
  it("parses and formats home routes", () => {
    expect(parseIdeRoute("/")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app/")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app/unknown/path")).toEqual({ kind: "home" });
    expect(formatIdeRoute({ kind: "home" })).toBe("/app");
  });

  it("parses and formats all 7 workshop routes", () => {
    expect(WORKSHOP_MODULE_KINDS).toBe(ALL_MODULE_KINDS);
    for (const moduleKind of WORKSHOP_MODULE_KINDS) {
      expect(isWorkshopModuleKind(moduleKind)).toBe(isModuleKind(moduleKind));
      const route: IdeRoute = { kind: "workshop", moduleKind };
      const url = formatIdeRoute(route);
      expect(url).toBe(`/app/werkstatt/${moduleKind}`);
      expect(parseIdeRoute(url)).toEqual(route);
      expect(parseIdeRoute(`/app/frei/${moduleKind}`)).toEqual(route);
    }
    expect(isWorkshopModuleKind("cobol")).toBe(false);

    // Invalid workshop kind falls back safely to home
    expect(parseIdeRoute("/app/werkstatt/cobol")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app/werkstatt/java/extra")).toEqual({ kind: "home" });
  });

  it("parses and formats workspace routes and supports legacy ?workspaceId query links", () => {
    const route: IdeRoute = { kind: "workspace", workspaceId: "ws_42-demo" };
    const url = formatIdeRoute(route);
    expect(url).toBe("/app/workspace/ws_42-demo");
    expect(parseIdeRoute(url)).toEqual(route);
    expect(parseIdeRoute("/app", "?workspaceId=ws_42-demo")).toEqual(route);

    // Unsafe workspace IDs fall back to home
    expect(parseIdeRoute("/app/workspace/../secret")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app", "?workspaceId=../../etc")).toEqual({ kind: "home" });
  });

  it("round-trips assignment routes with multi-segment canonical slugs and rejects numeric LMS IDs", () => {
    const route: IdeRoute = {
      kind: "assignment",
      courseSlug: "2026-27/q1-q2-informatik",
      assignmentSlug: "q1-lds/b2-queue",
    };
    const formatted = formatIdeRoute(route);
    expect(formatted).toBe(
      "/app/kurs/2026-27%2Fq1-q2-informatik/q1-lds%2Fb2-queue",
    );
    expect(parseIdeRoute(formatted)).toEqual(route);

    // Used by LTI launches: a course slug may itself contain the segment "aufgabe".
    expect(parseIdeRoute("/app/kurs/lti%2Faufgabe/q2-automata%2Fdea-u1")).toEqual({
      kind: "assignment",
      courseSlug: "lti/aufgabe",
      assignmentSlug: "q2-automata/dea-u1",
    });

    // Also supports explicit /aufgabe/ separator and ?course=...&task=... cockpit links
    expect(
      parseIdeRoute("/app/kurs/2026-27/q1-q2-informatik/aufgabe/q1-lds/b2-queue"),
    ).toEqual(route);
    expect(
      parseIdeRoute(
        "/app",
        "?course=2026-27%2Fq1-q2-informatik&task=q1-lds%2Fb2-queue",
      ),
    ).toEqual(route);

    // Single-segment non-numeric slugs are valid
    const simple: IdeRoute = {
      kind: "assignment",
      courseSlug: "q1-informatik",
      assignmentSlug: "b2-queue",
    };
    expect(formatIdeRoute(simple)).toBe("/app/kurs/q1-informatik/b2-queue");
    expect(parseIdeRoute("/app/kurs/q1-informatik/b2-queue")).toEqual(simple);

    // Numeric-only LMS IDs must NEVER be accepted as canonical slugs
    expect(isValidRouteSlug("12345")).toBe(false);
    expect(parseIdeRoute("/app/kurs/123/456")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app", "?course=123&task=456")).toEqual({ kind: "home" });

    // Malformed percent-encoding or traversal segments fall back safely to home
    expect(parseIdeRoute("/app/kurs/%E0%A4%A/task")).toEqual({ kind: "home" });
    expect(parseIdeRoute("/app/kurs/..%2Fsecret/task")).toEqual({ kind: "home" });
  });

  it("detects and preserves OIDC/LTI auth handoff query parameters", () => {
    expect(hasAuthHandoffQuery("")).toBe(false);
    expect(hasAuthHandoffQuery("?foo=bar")).toBe(false);
    expect(hasAuthHandoffQuery("?code=abc&state=xyz")).toBe(true);
    expect(hasAuthHandoffQuery("?token=tok_1&lti_launch=1")).toBe(true);

    expect(
      preserveAuthHandoffQuery(
        "/app/werkstatt/java",
        "?code=abc&state=xyz&unrelated=1",
      ),
    ).toBe("/app/werkstatt/java?code=abc&state=xyz");
    expect(
      preserveAuthHandoffQuery("/app", "?token=tok_1&lti_launch=1"),
    ).toBe("/app?token=tok_1&lti_launch=1");
    expect(preserveAuthHandoffQuery("/app/werkstatt/web", "?foo=bar")).toBe(
      "/app/werkstatt/web",
    );
  });

  it("sanitizes internal return paths and blocks open redirects", () => {
    expect(sanitizeAppReturnPath("/app")).toBe("/app");
    expect(sanitizeAppReturnPath("/app/werkstatt/python")).toBe(
      "/app/werkstatt/python",
    );
    expect(
      sanitizeAppReturnPath(
        "/app/kurs/2026-27%2Fq1-q2-informatik/q1-lds%2Fb2-queue",
      ),
    ).toBe("/app/kurs/2026-27%2Fq1-q2-informatik/q1-lds%2Fb2-queue");

    expect(sanitizeAppReturnPath("https://evil.example/app")).toBe("/app");
    expect(sanitizeAppReturnPath("//evil.example/app")).toBe("/app");
    expect(sanitizeAppReturnPath("/cockpit")).toBe("/app");
    expect(sanitizeAppReturnPath("/app/..%2Fcockpit")).toBe("/app");
    expect(sanitizeAppReturnPath("/app//evil")).toBe("/app");
    expect(sanitizeAppReturnPath(null)).toBe("/app");
  });

  it("compares routes for structural equality", () => {
    expect(ideRoutesEqual({ kind: "home" }, { kind: "home" })).toBe(true);
    expect(
      ideRoutesEqual(
        { kind: "workshop", moduleKind: "java" },
        { kind: "workshop", moduleKind: "java" },
      ),
    ).toBe(true);
    expect(
      ideRoutesEqual(
        { kind: "workshop", moduleKind: "java" },
        { kind: "workshop", moduleKind: "python" },
      ),
    ).toBe(false);
    expect(
      ideRoutesEqual(
        { kind: "assignment", courseSlug: "a/b", assignmentSlug: "c/d" },
        { kind: "assignment", courseSlug: "a/b", assignmentSlug: "c/d" },
      ),
    ).toBe(true);
  });

  it("parses and formats direct-link topic focus (?focus=1, ?focus=true, ?allow=...) (#162)", () => {
    expect(parseFocusQueryParam("")).toBe(false);
    expect(parseFocusQueryParam("?focus=0")).toBe(false);
    expect(parseFocusQueryParam("?focus=false")).toBe(false);
    expect(parseFocusQueryParam("?focus=yes")).toBe(false);
    expect(parseFocusQueryParam("?focus=1")).toBe(true);
    expect(parseFocusQueryParam("?focus=true")).toBe(true);
    expect(parseFocusQueryParam("?focus=TRUE")).toBe(true);

    expect(parseAllowQueryModules("?allow=sql")).toEqual(["sql"]);
    expect(parseAllowQueryModules("?allow=sql,cobol,java,sql")).toEqual(["java", "sql"]);

    // Direct-link workshop focus without extra modules
    const sqlFocus: IdeRoute = { kind: "workshop", moduleKind: "sql", focus: true };
    expect(parseIdeRoute("/app/werkstatt/sql", "?focus=1")).toEqual(sqlFocus);
    expect(parseIdeRoute("/app/werkstatt/sql", "?focus=true")).toEqual(sqlFocus);
    expect(parseIdeRoute("/app/frei/sql", "?focus=1")).toEqual(sqlFocus);
    expect(formatIdeRoute(sqlFocus)).toBe("/app/werkstatt/sql?focus=1");
    expect(parseIdeRoute(formatIdeRoute(sqlFocus))).toEqual(sqlFocus);

    // Direct-link workshop focus with optional secondary allowed module (?allow=sql)
    const javaSqlFocus: IdeRoute = {
      kind: "workshop",
      moduleKind: "java",
      focus: true,
      allowedModules: ["java", "sql"],
    };
    expect(parseIdeRoute("/app/werkstatt/java", "?focus=1&allow=sql")).toEqual(javaSqlFocus);
    expect(parseIdeRoute("/app/werkstatt/java", "?focus=1&allow=cobol,sql,java")).toEqual(
      javaSqlFocus,
    );
    expect(formatIdeRoute(javaSqlFocus)).toBe("/app/werkstatt/java?focus=1&allow=sql");
    expect(parseIdeRoute(formatIdeRoute(javaSqlFocus))).toEqual(javaSqlFocus);

    // ?allow without ?focus=1 does NOT activate focus mode
    expect(parseIdeRoute("/app/werkstatt/java", "?allow=sql")).toEqual({
      kind: "workshop",
      moduleKind: "java",
    });

    // Focused home route round-trips cleanly and bare /app?focus=1 without modules stays plain home
    const homeSqlFocus: IdeRoute = { kind: "home", focus: true, focusModules: ["sql"] };
    expect(parseIdeRoute("/app", "?focus=1&allow=sql")).toEqual(homeSqlFocus);
    expect(formatIdeRoute(homeSqlFocus)).toBe("/app?focus=1&allow=sql");
    expect(parseIdeRoute(formatIdeRoute(homeSqlFocus))).toEqual(homeSqlFocus);
    expect(parseIdeRoute("/app", "?focus=1")).toEqual({ kind: "home" });

    // Equality distinguishes focused vs unfocused routes
    expect(ideRoutesEqual(sqlFocus, { kind: "workshop", moduleKind: "sql" })).toBe(false);
    expect(ideRoutesEqual(sqlFocus, { kind: "workshop", moduleKind: "sql", focus: true })).toBe(
      true,
    );
    expect(
      ideRoutesEqual(javaSqlFocus, { kind: "workshop", moduleKind: "java", focus: true }),
    ).toBe(false);

    // Login return path and auth handoff query preservation keep ?focus=1 intact (including /app?focus=1)
    expect(sanitizeAppReturnPath("/app?focus=1&allow=sql")).toBe("/app?focus=1&allow=sql");
    expect(sanitizeAppReturnPath("/app?focus=1&allow=java,sql")).toBe(
      "/app?focus=1&allow=java,sql",
    );
    expect(sanitizeAppReturnPath("/app/werkstatt/sql?focus=1")).toBe("/app/werkstatt/sql?focus=1");
    expect(sanitizeAppReturnPath("/app-evil?focus=1")).toBe("/app");
    expect(sanitizeAppReturnPath("//evil.example/app?focus=1")).toBe("/app");
    expect(sanitizeAppReturnPath("/app/..%2Fcockpit?focus=1")).toBe("/app");
    expect(
      preserveAuthHandoffQuery("/app/werkstatt/sql?focus=1", "?code=abc&state=xyz"),
    ).toBe("/app/werkstatt/sql?focus=1&code=abc&state=xyz");
    expect(
      preserveAuthHandoffQuery("/app?focus=1&allow=sql", "?code=abc&state=xyz"),
    ).toBe("/app?focus=1&allow=sql&code=abc&state=xyz");
  });

  it("decides history actions cleanly for push, replace, and popstate (#162)", () => {
    // popstate keeps alias URLs like /app/frei/python untouched when routes match
    expect(
      decideRouteHistoryAction({
        mode: "popstate",
        currentLocationRoute: parseIdeRoute("/app/frei/python", ""),
        currentPathWithSearch: "/app/frei/python",
        nextRoute: { kind: "workshop", moduleKind: "python" },
        targetPath: "/app/werkstatt/python",
      }),
    ).toBe("none");

    // popstate uses replaceState (never pushState) when topic focus rewrites an unfocused history entry
    expect(
      decideRouteHistoryAction({
        mode: "popstate",
        currentLocationRoute: parseIdeRoute("/app/werkstatt/sql", ""),
        currentPathWithSearch: "/app/werkstatt/sql",
        nextRoute: { kind: "workshop", moduleKind: "sql", focus: true },
        targetPath: "/app/werkstatt/sql?focus=1",
      }),
    ).toBe("replace");

    expect(
      decideRouteHistoryAction({
        mode: "popstate",
        currentLocationRoute: parseIdeRoute("/app", ""),
        currentPathWithSearch: "/app",
        nextRoute: { kind: "home", focus: true, focusModules: ["sql"] },
        targetPath: "/app?focus=1&allow=sql",
      }),
    ).toBe("replace");

    // Normal push still pushes when navigating to a different route, and no-ops when already there
    expect(
      decideRouteHistoryAction({
        mode: "push",
        currentLocationRoute: { kind: "home" },
        currentPathWithSearch: "/app",
        nextRoute: { kind: "workshop", moduleKind: "sql" },
        targetPath: "/app/werkstatt/sql",
      }),
    ).toBe("push");
    expect(
      decideRouteHistoryAction({
        mode: "push",
        currentLocationRoute: { kind: "workshop", moduleKind: "python" },
        currentPathWithSearch: "/app/frei/python",
        nextRoute: { kind: "workshop", moduleKind: "python" },
        targetPath: "/app/werkstatt/python",
      }),
    ).toBe("none");

    // Explicit replace only replaces when path+search differs
    expect(
      decideRouteHistoryAction({
        mode: "replace",
        currentLocationRoute: { kind: "workshop", moduleKind: "python" },
        currentPathWithSearch: "/app/frei/python",
        nextRoute: { kind: "workshop", moduleKind: "python" },
        targetPath: "/app/werkstatt/python",
      }),
    ).toBe("replace");
    expect(
      decideRouteHistoryAction({
        mode: "replace",
        currentLocationRoute: { kind: "home" },
        currentPathWithSearch: "/app",
        nextRoute: { kind: "home" },
        targetPath: "/app",
      }),
    ).toBe("none");
  });
});
