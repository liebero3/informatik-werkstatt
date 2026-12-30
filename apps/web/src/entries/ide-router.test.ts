import { describe, expect, it } from "vitest";
import {
  WORKSHOP_MODULE_KINDS,
  formatIdeRoute,
  hasAuthHandoffQuery,
  hasServerlessTaskHash,
  ideRoutesEqual,
  isValidRouteSlug,
  parseFocusMode,
  parseIdeRoute,
  preserveAuthHandoffQuery,
  sanitizeAppReturnPath,
  shouldPushIdeHistory,
  stripFocusFromLocation,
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
    for (const moduleKind of WORKSHOP_MODULE_KINDS) {
      const route: IdeRoute = { kind: "workshop", moduleKind };
      const url = formatIdeRoute(route);
      expect(url).toBe(`/app/werkstatt/${moduleKind}`);
      expect(parseIdeRoute(url)).toEqual(route);
      expect(parseIdeRoute(`/app/frei/${moduleKind}`)).toEqual(route);
    }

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

  it("supports static hash routes, subpath base stripping, index.html, and ?focus=1 parsing", () => {
    expect(parseIdeRoute("/index.html")).toEqual({ kind: "home" });
    expect(
      parseIdeRoute("/informatik-werkstatt/app/werkstatt/sql", "", {
        basePath: "/informatik-werkstatt/",
      }),
    ).toEqual({ kind: "workshop", moduleKind: "sql" });

    expect(
      parseIdeRoute("/index.html", "", { hash: "#/werkstatt/java" }),
    ).toEqual({ kind: "workshop", moduleKind: "java" });
    expect(
      parseIdeRoute("/index.html", "", { hash: "#/app/werkstatt/python" }),
    ).toEqual({ kind: "workshop", moduleKind: "python" });
    expect(parseIdeRoute("/index.html", "", { hash: "#/" })).toEqual({ kind: "home" });

    expect(formatIdeRoute({ kind: "home" }, { useHashRouting: true })).toBe("#/");
    expect(
      formatIdeRoute({ kind: "workshop", moduleKind: "sql" }, { useHashRouting: true }),
    ).toBe("#/werkstatt/sql");
    expect(
      formatIdeRoute(
        { kind: "workshop", moduleKind: "java" },
        { basePath: "/informatik-werkstatt/" },
      ),
    ).toBe("/informatik-werkstatt/app/werkstatt/java");

    expect(parseFocusMode("?focus=1")).toBe(true);
    expect(parseFocusMode("?focus=true")).toBe(true);
    expect(parseFocusMode("?focus=0")).toBe(false);
    expect(parseFocusMode("", "#/werkstatt/sql?focus=1")).toBe(true);
    expect(parseFocusMode("", "#s=v1.abc")).toBe(false);

    expect(stripFocusFromLocation("/app/werkstatt/sql", "?focus=1", "")).toBe(
      "/app/werkstatt/sql",
    );
    expect(
      stripFocusFromLocation("/app/werkstatt/sql", "?focus=1&other=2", "#s=v1.abc"),
    ).toBe("/app/werkstatt/sql?other=2#s=v1.abc");
    expect(
      stripFocusFromLocation("/index.html", "", "#/werkstatt/sql?focus=1"),
    ).toBe("/index.html#/werkstatt/sql");
    expect(
      stripFocusFromLocation("/index.html", "?focus=1", "#/werkstatt/sql?focus=1&s=v1.abc"),
    ).toBe("/index.html#/werkstatt/sql?s=v1.abc");

    // Returning to Home after opening a `#s=v1...` task link must push the cleaned URL
    // even though `parseIdeRoute("/index.html", "", { hash: "#s=v1.abc" })` is already `home`.
    expect(hasServerlessTaskHash("#s=v1.abc")).toBe(true);
    expect(hasServerlessTaskHash("#/werkstatt/sql?s=v1.abc")).toBe(true);
    expect(hasServerlessTaskHash("#/")).toBe(false);
    expect(shouldPushIdeHistory({ kind: "home" }, { kind: "home" }, "")).toBe(false);
    expect(shouldPushIdeHistory({ kind: "home" }, { kind: "home" }, "#/")).toBe(false);
    expect(shouldPushIdeHistory({ kind: "home" }, { kind: "home" }, "#s=v1.abc")).toBe(true);
    expect(
      shouldPushIdeHistory({ kind: "workshop", moduleKind: "sql" }, { kind: "home" }, "#/werkstatt/sql"),
    ).toBe(true);
  });
});
