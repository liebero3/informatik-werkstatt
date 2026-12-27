import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { registerPreviewStaticRoutes } from "../dev/preview-server.js";
import { buildCspHeader, RoutePolicyBootError } from "./security.js";

function makeTempConfig(
  overrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-sec-test-"));
  const base = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.test.local",
    OIDE_EMBED_HOST: "embed.test.local",
    OIDE_SANDBOX_HOST: "sandbox.test.local",
    OIDE_LMS_ORIGINS: "https://lms.test.local",
    OIDE_EMBED_ANCESTORS: "https://docs.test.local",
    OIDE_LOG_LEVEL: "silent",
    OIDE_DEV_AUTH_ENABLED: String(overrides.devAuthEnabled ?? false),
  });
  return {
    dir,
    config: {
      ...base,
      ...overrides,
    },
  };
}

describe("ZoneFirewall, RoutePolicy Boot-Assertion & Security Headers", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      const inst = openApps.pop()!;
      await inst.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("throws RoutePolicyBootError at startup if any route omits policy", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);

    const backend = createApp(config, {
      registerExtraRoutes: (app) => {
        app.get("/api/v2/unprotected-oops", async () => ({ ok: true }));
      },
    });
    openApps.push(backend);

    await expect(backend.app.ready()).rejects.toThrow(RoutePolicyBootError);
  });

  it("returns 404 for /api/v2/auth/* and /api/v2/cockpit/* on embed. host", async () => {
    const { config, dir } = makeTempConfig({ devAuthEnabled: true });
    cleanupDirs.push(dir);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const authRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: { host: "embed.test.local" },
    });
    expect(authRes.statusCode).toBe(404);

    const cockpitRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/cockpit/bug-clusters",
      headers: { host: "embed.test.local" },
    });
    expect(cockpitRes.statusCode).toBe(404);

    // Unknown host also fails closed with 404.
    const unknownHostRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "evil.example.org" },
    });
    expect(unknownHostRes.statusCode).toBe(404);
  });

  it("strips Set-Cookie on Zone 3 (embed) and Zone 4 (sandbox) and logs violation", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);

    const violations: Array<{ zone: string; url: string }> = [];
    const backend = createApp(config, {
      onZoneCookieViolation: (info) => {
        violations.push(info);
      },
      registerExtraRoutes: (app) => {
        app.get(
          "/e/test-cookie-leak",
          {
            config: {
              policy: {
                zones: ["embed", "sandbox"],
                auth: "public",
              },
            },
          },
          async (_req, reply) => {
            reply.header("Set-Cookie", "evil=1; Path=/");
            return { ok: true };
          },
        );
      },
    });
    openApps.push(backend);
    await backend.app.ready();

    const embedRes = await backend.app.inject({
      method: "GET",
      url: "/e/test-cookie-leak",
      headers: { host: "embed.test.local" },
    });
    expect(embedRes.statusCode).toBe(200);
    expect(embedRes.headers["set-cookie"]).toBeUndefined();

    const sandboxRes = await backend.app.inject({
      method: "GET",
      url: "/e/test-cookie-leak",
      headers: { host: "sandbox.test.local" },
    });
    expect(sandboxRes.statusCode).toBe(200);
    expect(sandboxRes.headers["set-cookie"]).toBeUndefined();

    expect(violations).toEqual([
      { zone: "embed", url: "/e/test-cookie-leak" },
      { zone: "sandbox", url: "/e/test-cookie-leak" },
    ]);
  });

  it("enforces zero unsafe-eval, zero COOP/COEP, and zone-specific frame-ancestors", async () => {
    const { config, dir } = makeTempConfig({ legacyAliasHosts: ["legacy.test.local"] });
    cleanupDirs.push(dir);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    // Zone 1 (ide)
    const ideRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "ide.test.local" },
    });
    expect(ideRes.statusCode).toBe(200);
    const ideCsp = String(ideRes.headers["content-security-policy"] ?? "");
    expect(ideCsp).not.toContain("unsafe-eval");
    expect(ideCsp).toContain("script-src 'self';");
    expect(ideCsp).toContain("worker-src 'self'");
    expect(ideCsp).toContain("frame-src https://sandbox.test.local;");
    expect(ideCsp).toContain("frame-ancestors 'self' https://lms.test.local");
    expect(ideRes.headers["cross-origin-opener-policy"]).toBeUndefined();
    expect(ideRes.headers["cross-origin-embedder-policy"]).toBeUndefined();
    expect(ideRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(ideRes.headers["referrer-policy"]).toBe(
      "strict-origin-when-cross-origin",
    );

    // Zone 2 (control)
    const controlRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/cockpit/bug-clusters",
      headers: { host: "ide.test.local" },
    });
    expect(controlRes.statusCode).toBe(401);
    const controlCsp = String(
      controlRes.headers["content-security-policy"] ?? "",
    );
    expect(controlCsp).toContain("script-src 'self';");
    expect(controlCsp).toContain("frame-ancestors 'none'");
    expect(controlCsp).toContain("worker-src 'none'");
    expect(controlCsp).not.toContain("unsafe-eval");
    expect(controlRes.headers["cross-origin-opener-policy"]).toBeUndefined();
    expect(controlRes.headers["cross-origin-embedder-policy"]).toBeUndefined();

    // Zone 3 (embed)
    const embedRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "embed.test.local" },
    });
    const embedCsp = String(embedRes.headers["content-security-policy"] ?? "");
    expect(embedCsp).toContain("script-src 'self';");
    expect(embedCsp).toContain("frame-ancestors https://docs.test.local");
    expect(embedCsp).toContain("worker-src 'none'");
    expect(embedCsp).not.toContain("unsafe-eval");
    expect(embedRes.headers["cross-origin-opener-policy"]).toBeUndefined();
    expect(embedRes.headers["cross-origin-embedder-policy"]).toBeUndefined();

    // Zone 4 (sandbox)
    const sandboxRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "sandbox.test.local" },
    });
    const sandboxCsp = String(
      sandboxRes.headers["content-security-policy"] ?? "",
    );
    expect(sandboxCsp).not.toContain("unsafe-eval");
    expect(sandboxCsp).toContain("default-src 'none'");
    expect(sandboxCsp).toContain("script-src 'self' 'unsafe-inline' data:");
    expect(sandboxCsp).toContain("style-src 'self' 'unsafe-inline' data:");
    expect(sandboxCsp).toContain("img-src 'self' data: blob:");
    expect(sandboxCsp).toContain("font-src 'self' data:");
    expect(sandboxCsp).toContain("media-src data: blob:");
    expect(sandboxCsp).toContain("connect-src 'none'");
    expect(sandboxCsp).toContain("worker-src 'none'");
    expect(sandboxCsp).toContain("object-src 'none'");
    expect(sandboxCsp).toContain("form-action 'none'");
    expect(sandboxCsp).toContain("base-uri 'none'");
    expect(sandboxCsp).toMatch(
      /; frame-ancestors https:\/\/ide\.test\.local https:\/\/embed\.test\.local https:\/\/legacy\.test\.local https:\/\/lms\.test\.local$/,
    );
    expect(sandboxRes.headers["cross-origin-opener-policy"]).toBeUndefined();
    expect(sandboxRes.headers["cross-origin-embedder-policy"]).toBeUndefined();
  });

  it("lets legacy alias hosts embed the sandbox even if OIDE_IDE_ORIGIN does not contain ideHost literally", () => {
    for (const [ideOrigin, aliasOrigin] of [
      ["https://IDE.test.local", "https://legacy.test.local"],
      ["http://127.0.0.1:5500", "http://legacy.test.local:5500"],
      ["https://ide.test.local:8443/", "https://legacy.test.local:8443"],
    ] as const) {
      const { config, dir } = makeTempConfig({ ideOrigin, legacyAliasHosts: ["legacy.test.local"] });
      cleanupDirs.push(dir);
      expect(buildCspHeader("sandbox", config).split(" ")).toContain(aliasOrigin);
    }
  });

  it("flips /health/ready to 503 immediately when shutdownCoordinator is draining", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const readyBefore = await backend.app.inject({
      method: "GET",
      url: "/health/ready",
      headers: { host: "ide.test.local" },
    });
    expect(readyBefore.statusCode).toBe(200);

    // Phase 1 flips isDraining() synchronously before app.close() completes.
    const shutdownPromise = backend.shutdownCoordinator.shutdown();
    expect(backend.shutdownCoordinator.isDraining()).toBe(true);
    const readyDuringDrain = await backend.app.inject({
      method: "GET",
      url: "/health/ready",
      headers: { host: "ide.test.local" },
    });
    expect(readyDuringDrain.statusCode).toBe(503);
    expect(readyDuringDrain.json()).toEqual({ status: "draining" });
    await shutdownPromise;
  });

  it("preserves strict hostname isolation in production (devAuthEnabled: false) for /api/v2/embed/sql/execute and embed/sandbox routes", async () => {
    const { config, dir } = makeTempConfig({ devAuthEnabled: false });
    cleanupDirs.push(dir);

    const staticDir = path.join(dir, "web-dist");
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(staticDir, "ide.html"), "<!doctype html><title>IDE</title>");
    writeFileSync(path.join(staticDir, "control.html"), "<!doctype html><title>CONTROL</title>");
    writeFileSync(path.join(staticDir, "embed.html"), "<!doctype html><title>EMBED</title>");
    writeFileSync(path.join(staticDir, "sandbox.html"), "<!doctype html><title>SANDBOX</title>");
    writeFileSync(path.join(staticDir, "loader.js"), "console.log('loader');");

    const backend = createApp(config, {
      registerExtraRoutes: (app) => {
        registerPreviewStaticRoutes(app, staticDir);
      },
    });
    openApps.push(backend);
    await backend.app.ready();

    // Production: POST /api/v2/embed/sql/execute on ideHost MUST return 404.
    const embedSqlOnIde = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "ide.test.local" },
      payload: { sql: "SELECT 1 AS answer" },
    });
    expect(embedSqlOnIde.statusCode).toBe(404);

    // Production: Zone 3/4 static routes on ideHost MUST return 404.
    for (const url of ["/e/sql", "/loader.js", "/sandbox.html"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "ide.test.local" },
      });
      expect(res.statusCode, `GET ${url} on ideHost must be 404 in prod`).toBe(404);
    }

    // Production: Zone 3 embedHost still serves /api/v2/embed/sql/execute with 0 Set-Cookie.
    const embedSqlOnEmbed = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.test.local" },
      payload: { sql: "SELECT 1 AS answer" },
    });
    expect(embedSqlOnEmbed.statusCode).toBe(200);
    expect(embedSqlOnEmbed.headers["set-cookie"]).toBeUndefined();
  });

  it.each([
    {
      label: "distinct embed/sandbox hostnames",
      embedHost: "embed.local",
      sandboxHost: "sandbox.local",
    },
    {
      label: "all hostnames equal to Tailscale IP (collision guard)",
      embedHost: "100.64.0.10",
      sandboxHost: "100.64.0.10",
    },
  ])(
    "routes all 4 zones cleanly on single-host Dev Preview ($label) with zero Set-Cookie on Z3/Z4",
    async ({ embedHost, sandboxHost }) => {
      const origin = "http://100.64.0.10:5580";
      const { config, dir } = makeTempConfig({
        devAuthEnabled: true,
        ideHost: "100.64.0.10",
        embedHost,
        sandboxHost,
        ideOrigin: origin,
        embedOrigin: origin,
        lmsOrigins: [origin],
        embedAncestors: ["'self'", origin],
      });
      cleanupDirs.push(dir);

      const staticDir = path.join(dir, "web-dist");
      mkdirSync(staticDir, { recursive: true });
      writeFileSync(path.join(staticDir, "ide.html"), "<!doctype html><title>IDE</title>");
      writeFileSync(path.join(staticDir, "control.html"), "<!doctype html><title>CONTROL</title>");
      writeFileSync(path.join(staticDir, "embed.html"), "<!doctype html><title>EMBED</title>");
      writeFileSync(path.join(staticDir, "sandbox.html"), "<!doctype html><title>SANDBOX</title>");
      writeFileSync(path.join(staticDir, "loader.js"), "console.log('loader');");

      const violations: Array<{ zone: string; url: string }> = [];
      const backend = createApp(config, {
        onZoneCookieViolation: (info) => {
          violations.push(info);
        },
        registerExtraRoutes: (app) => {
          registerPreviewStaticRoutes(app, staticDir);
          app.get(
            "/e/cookie-probe",
            {
              config: {
                policy: {
                  zones: ["embed"],
                  auth: "public",
                },
              },
            },
            async (_req, reply) => {
              reply.header("Set-Cookie", "leak=1; Path=/");
              return { ok: true };
            },
          );
          app.get(
            "/sandbox-cookie-probe",
            {
              config: {
                policy: {
                  zones: ["sandbox"],
                  auth: "public",
                },
              },
            },
            async (_req, reply) => {
              reply.header("Set-Cookie", "leak=2; Path=/");
              return { ok: true };
            },
          );
        },
      });
      openApps.push(backend);
      await backend.app.ready();

      const hostHeaders = { host: "100.64.0.10:5580" };

      // Zone 1 (ide): GET /app
      const appRes = await backend.app.inject({
        method: "GET",
        url: "/app",
        headers: hostHeaders,
      });
      expect(appRes.statusCode).toBe(200);
      expect(appRes.body).toContain("<title>IDE</title>");
      const appCsp = String(appRes.headers["content-security-policy"] ?? "");
      expect(appCsp).not.toContain("unsafe-eval");
      expect(appCsp).toContain("worker-src 'self'");
      expect(appCsp).toContain("frame-src 'self';");
      expect(appCsp).toContain(`frame-ancestors 'self' ${origin}`);
      expect(appRes.headers["cross-origin-opener-policy"]).toBeUndefined();
      expect(appRes.headers["cross-origin-embedder-policy"]).toBeUndefined();

      // Zone 2 (control): GET /cockpit
      const cockpitRes = await backend.app.inject({
        method: "GET",
        url: "/cockpit",
        headers: hostHeaders,
      });
      expect(cockpitRes.statusCode).toBe(200);
      expect(cockpitRes.body).toContain("<title>CONTROL</title>");
      const cockpitCsp = String(cockpitRes.headers["content-security-policy"] ?? "");
      expect(cockpitCsp).toContain("frame-ancestors 'none'");
      expect(cockpitCsp).toContain("worker-src 'none'");
      expect(cockpitCsp).not.toContain("unsafe-eval");

      // Zone 3 (embed): GET /e/sql
      const embedPageRes = await backend.app.inject({
        method: "GET",
        url: "/e/sql",
        headers: hostHeaders,
      });
      expect(embedPageRes.statusCode).toBe(200);
      expect(embedPageRes.body).toContain("<title>EMBED</title>");
      expect(embedPageRes.headers["set-cookie"]).toBeUndefined();
      const embedPageCsp = String(embedPageRes.headers["content-security-policy"] ?? "");
      expect(embedPageCsp).toContain(`frame-ancestors 'self' ${origin}`);
      expect(embedPageCsp).toContain("worker-src 'none'");
      expect(embedPageCsp).not.toContain("unsafe-eval");
      expect(embedPageRes.headers["cross-origin-opener-policy"]).toBeUndefined();
      expect(embedPageRes.headers["cross-origin-embedder-policy"]).toBeUndefined();

      // Zone 3 (embed): POST /api/v2/embed/sql/execute
      const embedSqlRes = await backend.app.inject({
        method: "POST",
        url: "/api/v2/embed/sql/execute",
        headers: hostHeaders,
        payload: { sql: "SELECT 1 AS answer" },
      });
      expect(embedSqlRes.statusCode).toBe(200);
      expect(embedSqlRes.headers["set-cookie"]).toBeUndefined();
      const embedSqlCsp = String(embedSqlRes.headers["content-security-policy"] ?? "");
      expect(embedSqlCsp).toContain(`frame-ancestors 'self' ${origin}`);

      // Zone 3 (embed): GET /loader.js
      const loaderRes = await backend.app.inject({
        method: "GET",
        url: "/loader.js",
        headers: hostHeaders,
      });
      expect(loaderRes.statusCode).toBe(200);
      expect(loaderRes.headers["set-cookie"]).toBeUndefined();
      expect(loaderRes.headers["content-type"]).toContain("application/javascript");
      const loaderCsp = String(loaderRes.headers["content-security-policy"] ?? "");
      expect(loaderCsp).toContain(`frame-ancestors 'self' ${origin}`);

      // Zone 4 (sandbox): GET /sandbox.html
      const sandboxRes = await backend.app.inject({
        method: "GET",
        url: "/sandbox.html",
        headers: hostHeaders,
      });
      expect(sandboxRes.statusCode).toBe(200);
      expect(sandboxRes.body).toContain("<title>SANDBOX</title>");
      expect(sandboxRes.headers["set-cookie"]).toBeUndefined();
      const sandboxCsp = String(sandboxRes.headers["content-security-policy"] ?? "");
      expect(sandboxCsp).toContain(`frame-ancestors 'self' ${origin}`);
      expect(sandboxCsp).toContain("worker-src 'none'");
      expect(sandboxCsp).not.toContain("unsafe-eval");
      expect(sandboxRes.headers["cross-origin-opener-policy"]).toBeUndefined();
      expect(sandboxRes.headers["cross-origin-embedder-policy"]).toBeUndefined();

      // Verify Zone 3/4 hard cookie ban still strips Set-Cookie on single-host dev preview.
      const embedCookieRes = await backend.app.inject({
        method: "GET",
        url: "/e/cookie-probe",
        headers: hostHeaders,
      });
      expect(embedCookieRes.statusCode).toBe(200);
      expect(embedCookieRes.headers["set-cookie"]).toBeUndefined();

      const sandboxCookieRes = await backend.app.inject({
        method: "GET",
        url: "/sandbox-cookie-probe",
        headers: hostHeaders,
      });
      expect(sandboxCookieRes.statusCode).toBe(200);
      expect(sandboxCookieRes.headers["set-cookie"]).toBeUndefined();

      expect(violations).toEqual([
        { zone: "embed", url: "/e/cookie-probe" },
        { zone: "sandbox", url: "/sandbox-cookie-probe" },
      ]);
    },
  );
});
