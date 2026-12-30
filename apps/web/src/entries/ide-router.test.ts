import { describe, expect, it } from "vitest";
import {
  WORKSHOP_MODULE_KINDS,
  createPostWipeNavigationState,
  createServerlessTaskHashController,
  formatIdeRoute,
  hasAuthHandoffQuery,
  hasServerlessTaskHash,
  ideRoutesEqual,
  isValidRouteSlug,
  parseFocusMode,
  parseIdeRoute,
  preserveAuthHandoffQuery,
  resolvePopStateAction,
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

  it("consumes initial ?focus=1#s=v1... strictly once so exiting focus preserves student edits (#164)", () => {
    const controller = createServerlessTaskHashController();
    const initialUrl = new URL("https://host/index.html?focus=1#s=v1.abc");

    // Mount decodes initial task once and loads template into editor
    let editorSource = "DEFAULT";
    if (controller.consumeInitial(initialUrl.hash)) {
      editorSource = "SELECT 1; -- template";
    }
    expect(editorSource).toBe("SELECT 1; -- template");

    // Student edits code, then clicks "Fokus beenden" (strips ?focus=1, keeps #s=v1.abc)
    editorSource = "SELECT * FROM users; -- student edit";
    const afterExitFocus = stripFocusFromLocation(
      initialUrl.pathname,
      initialUrl.search,
      initialUrl.hash,
    );
    expect(afterExitFocus).toBe("/index.html#s=v1.abc");

    // Subsequent re-render / effect check must NEVER re-consume initial #s=v1.abc
    if (controller.consumeInitial("#s=v1.abc")) {
      editorSource = "OVERWRITTEN";
    }
    expect(editorSource).toBe("SELECT * FROM users; -- student edit");
  });

  it("preserves #s=v1... and forward history on browser Back popstate without calling pushState (#164)", () => {
    const controller = createServerlessTaskHashController();
    const taskHash = "#s=v1.eyJtIjoic3FsIiwiZiI6W3sicCI6InF1ZXJ5LnNxbCIsImMiOiJTRUxFQ1QgMTsifV19";
    const historyStack: string[] = [`/index.html${taskHash}`];
    let historyIdx = 0;
    let pushCalls = 0;

    // 1. Initial load on #s=v1...
    expect(controller.consumeInitial(taskHash)).toBe(true);

    // 2. User clicks "Startseite" -> pushes cleaned #/ onto history stack (index 1)
    const homeRoute: IdeRoute = { kind: "home" };
    if (shouldPushIdeHistory(parseIdeRoute("/index.html", "", { hash: taskHash }), homeRoute, taskHash)) {
      pushCalls += 1;
      historyStack.splice(historyIdx + 1, historyStack.length, "/index.html#/");
      historyIdx = 1;
    }
    expect(pushCalls).toBe(1);
    expect(historyStack).toEqual([`/index.html${taskHash}`, "/index.html#/"]);

    // 3. User clicks Browser Back -> location becomes index 0 (#s=v1...), popstate fires BEFORE hashchange
    historyIdx = 0;
    const backUrl = new URL(historyStack[historyIdx]!, "https://host");
    const popAction = resolvePopStateAction(backUrl.pathname, backUrl.search, backUrl.hash, {
      basePath: "./",
      staticMode: true,
    });
    expect(popAction).toEqual({ kind: "task-hash", hash: taskHash, focus: false });
    expect(controller.handlePopStateTaskHash(backUrl.hash, 1_000)).toBe(true);
    // Neither pushState nor forward history truncation happened during popstate
    expect(pushCalls).toBe(1);
    expect(historyStack).toHaveLength(2);

    // 4. Follow-up hashchange fired right after popstate is deduplicated
    expect(controller.shouldHandleHashChangeTaskHash(backUrl.hash, 1_005)).toBe(false);

    // 5. User clicks Browser Forward -> popstate resolves regular Home route cleanly
    historyIdx = 1;
    const fwdUrl = new URL(historyStack[historyIdx]!, "https://host");
    expect(
      resolvePopStateAction(fwdUrl.pathname, fwdUrl.search, fwdUrl.hash, {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({ kind: "route", route: { kind: "home" }, focus: false });

    // 6. Later explicit hash paste triggers decode cleanly
    expect(controller.shouldHandleHashChangeTaskHash("#s=v1.another", 2_000)).toBe(true);
  });

  it("synchronizes focusMode bidirectionally across Back/Forward popstate navigation (#164)", () => {
    const taskHash = "#s=v1.eyJtIjoic3FsIiwiZiI6W3sicCI6InF1ZXJ5LnNxbCIsImMiOiJTRUxFQ1QgMTsifV19";

    // Forward onto focus task link -> focus: true
    expect(
      resolvePopStateAction("/index.html", "?focus=1", taskHash, {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({ kind: "task-hash", hash: taskHash, focus: true });

    // Back onto normal Home route -> focus: false (clears stuck focusMode)
    expect(
      resolvePopStateAction("/index.html", "", "#/", {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({ kind: "route", route: { kind: "home" }, focus: false });

    // Forward onto focus hash-route workshop -> focus: true
    expect(
      resolvePopStateAction("/index.html", "", "#/werkstatt/sql?focus=1", {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({
      kind: "route",
      route: { kind: "workshop", moduleKind: "sql" },
      focus: true,
    });

    // Back onto non-focus workshop -> focus: false
    expect(
      resolvePopStateAction("/index.html", "", "#/werkstatt/sql", {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({
      kind: "route",
      route: { kind: "workshop", moduleKind: "sql" },
      focus: false,
    });

    // Back onto task link without ?focus=1 -> focus: false
    expect(
      resolvePopStateAction("/index.html", "", taskHash, {
        basePath: "./",
        staticMode: true,
      }),
    ).toEqual({ kind: "task-hash", hash: taskHash, focus: false });
  });

  it("resets focusMode to false on shared-device wipe/logout so the next user starts unfocused (#164)", () => {
    // Person A starts in focus mode (`?focus=1#s=v1...`)
    let focusMode = parseFocusMode("?focus=1", "#s=v1.abc");
    expect(focusMode).toBe(true);

    // Person A wipes shared device / logs out -> route returns to Home and focusMode clears
    const afterWipe = createPostWipeNavigationState();
    focusMode = afterWipe.focusMode;
    expect(afterWipe.route).toEqual({ kind: "home" });
    expect(focusMode).toBe(false);

    // Person B opens SQL workshop afterwards -> URL has NO ?focus=1
    const nextRouteUrl = formatIdeRoute(
      { kind: "workshop", moduleKind: "sql" },
      { useHashRouting: true },
    );
    const search = focusMode ? "?focus=1" : "";
    const personBUrl = new URL(`/${search}${nextRouteUrl}`, "https://host");
    expect(personBUrl.searchParams.has("focus")).toBe(false);
    expect(parseFocusMode(personBUrl.search, personBUrl.hash)).toBe(false);
  });
});
