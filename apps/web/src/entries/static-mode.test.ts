import { describe, expect, it, vi } from "vitest";
import {
  StaticModeUnavailableError,
  buildSqlExecutePayload,
  createStaticModeApiFetch,
  isBuildStaticMode,
  normalizeStaticBasePath,
  resolveRuntimeCapabilities,
  resolveStaticBasePath,
  resolveStaticEntryPathname,
  resolveStaticHomeLocationUrl,
  resolveStaticSandboxUrl,
} from "./static-mode.js";

describe("static-mode — RuntimeCapabilities & zero-API fail-closed guard", () => {
  it("normalizes OIDE_STATIC_BASE values cleanly", () => {
    expect(normalizeStaticBasePath(undefined)).toBe("./");
    expect(normalizeStaticBasePath("")).toBe("./");
    expect(normalizeStaticBasePath(".")).toBe("./");
    expect(normalizeStaticBasePath("./")).toBe("./");
    expect(normalizeStaticBasePath("/")).toBe("/");
    expect(normalizeStaticBasePath("informatik-werkstatt")).toBe("/informatik-werkstatt/");
    expect(normalizeStaticBasePath("/informatik-werkstatt")).toBe("/informatik-werkstatt/");
    expect(normalizeStaticBasePath("/informatik-werkstatt/")).toBe("/informatik-werkstatt/");
  });

  it("reads compile-time static mode flag and base path from env", () => {
    expect(isBuildStaticMode({})).toBe(false);
    expect(isBuildStaticMode({ VITE_OIDE_STATIC_MODE: "0" })).toBe(false);
    expect(isBuildStaticMode({ VITE_OIDE_STATIC_MODE: "1" })).toBe(true);

    expect(resolveStaticBasePath({})).toBe("./");
    expect(resolveStaticBasePath({ VITE_OIDE_STATIC_BASE: "/repo" })).toBe("/repo/");
    expect(resolveStaticBasePath({ BASE_URL: "/" })).toBe("/");
  });

  it("preserves 100 % server capabilities by default (OIDE_STATIC_MODE off)", () => {
    const caps = resolveRuntimeCapabilities({ staticMode: false });
    expect(caps).toEqual({
      staticMode: false,
      hasBackend: true,
      schoolAuth: true,
      coursesAndAssignments: true,
      cloudAutosave: true,
      serverGitHistory: true,
      pairProgramming: true,
      liveHelpQueue: true,
      serverGrader: true,
      cockpitAndBeamerLinks: true,
      bugReportUpload: true,
      clientSqlWasm: false,
      localFileExchange: true,
      serverlessTaskLinks: true,
      ramCheckpoints: true,
    });
    expect(Object.isFrozen(caps)).toBe(true);
  });

  it("disables all server-only features and enables client SQLite-WASM in static mode", () => {
    const caps = resolveRuntimeCapabilities({ staticMode: true });
    expect(caps).toEqual({
      staticMode: true,
      hasBackend: false,
      schoolAuth: false,
      coursesAndAssignments: false,
      cloudAutosave: false,
      serverGitHistory: false,
      pairProgramming: false,
      liveHelpQueue: false,
      serverGrader: false,
      cockpitAndBeamerLinks: false,
      bugReportUpload: false,
      clientSqlWasm: true,
      localFileExchange: true,
      serverlessTaskLinks: true,
      ramCheckpoints: true,
    });
  });

  it("blocks every /api/... call in static mode with ZERO network fetch calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const staticApiFetch = createStaticModeApiFetch();
      await expect(staticApiFetch("/api/v2/auth/me")).rejects.toBeInstanceOf(
        StaticModeUnavailableError,
      );
      await expect(staticApiFetch("/api/v2/courses")).rejects.toThrow(/Static-Modus/);
      await expect(staticApiFetch("/api/v2/sql/execute", { method: "POST" })).rejects.toThrow(
        /\/api\/v2\/sql\/execute/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("resolves Zone-4 sandbox.html cleanly across root, subpath, relative, and dedicated sandbox origin", () => {
    expect(
      resolveStaticSandboxUrl({
        doc: null,
        basePath: "/",
        locationHref: "https://school.example.org/app/werkstatt/web",
      }),
    ).toBe("/sandbox.html");

    expect(
      resolveStaticSandboxUrl({
        doc: null,
        basePath: "/informatik-werkstatt/",
        locationHref: "https://org.github.io/informatik-werkstatt/",
      }),
    ).toBe("/informatik-werkstatt/sandbox.html");

    expect(
      resolveStaticSandboxUrl({
        doc: null,
        basePath: "./",
        locationHref: "https://org.github.io/informatik-werkstatt/index.html#/werkstatt/web",
      }),
    ).toBe("https://org.github.io/informatik-werkstatt/sandbox.html");

    const fakeDoc = {
      querySelector: () =>
        ({ content: "https://sandbox.school.example.org/" }) as unknown as HTMLMetaElement,
    } as unknown as Pick<Document, "querySelector">;
    expect(resolveStaticSandboxUrl({ doc: fakeDoc, basePath: "./" })).toBe(
      "https://sandbox.school.example.org/sandbox.html",
    );

    // 404.html SPA fallback on deep-link with <base href="/" /> must resolve at site root,
    // NOT relative to window.location.href (/app/werkstatt/sandbox.html -> 404).
    const deepLinkDoc = {
      querySelector: () => null,
      baseURI: "https://host/",
    };
    expect(
      resolveStaticSandboxUrl({
        doc: deepLinkDoc,
        basePath: "./",
        locationHref: "https://host/app/werkstatt/web",
      }),
    ).toBe("https://host/sandbox.html");
  });

  it("forwards custom seedSql consistently for both static and server SQL execution", () => {
    expect(
      buildSqlExecutePayload({
        sql: "SELECT 1;",
        profile: "abitur-nrw",
      }),
    ).toEqual({
      sql: "SELECT 1;",
      profile: "abitur-nrw",
      dataset: "instahub",
    });

    expect(
      buildSqlExecutePayload({
        sql: "SELECT * FROM books;",
        profile: "sqlite-standard",
        seedSql: "   \n  ",
      }),
    ).toEqual({
      sql: "SELECT * FROM books;",
      profile: "sqlite-standard",
      dataset: "instahub",
    });

    expect(
      buildSqlExecutePayload({
        sql: "SELECT * FROM books;",
        profile: "abitur-nrw",
        seedSql: "CREATE TABLE books (id INTEGER PRIMARY KEY);",
      }),
    ).toEqual({
      sql: "SELECT * FROM books;",
      profile: "abitur-nrw",
      dataset: "instahub",
      seedSql: "CREATE TABLE books (id INTEGER PRIMARY KEY);",
    });
  });

  it("resolves shared-device wipe / home target URL without hardcoding /app in static mode", () => {
    expect(
      resolveStaticHomeLocationUrl({
        staticMode: false,
        useHashRouting: false,
        basePath: "/",
        currentPathname: "/app/werkstatt/java",
      }),
    ).toBe("/app");

    expect(
      resolveStaticHomeLocationUrl({
        staticMode: true,
        useHashRouting: true,
        basePath: "./",
        currentPathname: "/index.html",
      }),
    ).toBe("/index.html#/");

    expect(
      resolveStaticHomeLocationUrl({
        staticMode: true,
        useHashRouting: false,
        basePath: "/informatik-werkstatt/",
        currentPathname: "/informatik-werkstatt/app/werkstatt/sql",
      }),
    ).toBe("/informatik-werkstatt/app");

    expect(
      resolveStaticHomeLocationUrl({
        staticMode: true,
        useHashRouting: false,
        basePath: "/",
        currentPathname: "/app/werkstatt/web",
      }),
    ).toBe("/app");

    // 404.html deep-link under relative `./` hash routing normalizes virtual `/app/...`
    // via `document.baseURI` back to the real root entry (`/#/`) so reload returns HTTP 200.
    expect(
      resolveStaticHomeLocationUrl({
        staticMode: true,
        useHashRouting: true,
        basePath: "./",
        currentPathname: "/app/werkstatt/sql",
        currentOrigin: "https://host",
        documentBaseUri: "https://host/",
      }),
    ).toBe("/#/");

    expect(
      resolveStaticEntryPathname({
        currentPathname: "/app/werkstatt/sql",
        currentOrigin: "https://host",
        basePath: "./",
        documentBaseUri: "https://host/",
      }),
    ).toBe("/");

    expect(
      resolveStaticEntryPathname({
        currentPathname: "/schule/app/werkstatt/java",
        basePath: "./",
      }),
    ).toBe("/schule/");
  });
});
