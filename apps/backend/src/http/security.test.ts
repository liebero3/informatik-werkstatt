import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { RoutePolicyBootError } from "./security.js";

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
    const { config, dir } = makeTempConfig();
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
    expect(ideCsp).toContain("script-src 'self'");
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
    expect(controlCsp).toContain("frame-ancestors 'none'");
    expect(controlCsp).not.toContain("unsafe-eval");

    // Zone 3 (embed)
    const embedRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "embed.test.local" },
    });
    const embedCsp = String(embedRes.headers["content-security-policy"] ?? "");
    expect(embedCsp).toContain("frame-ancestors https://docs.test.local");

    // Zone 4 (sandbox)
    const sandboxRes = await backend.app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "sandbox.test.local" },
    });
    const sandboxCsp = String(
      sandboxRes.headers["content-security-policy"] ?? "",
    );
    expect(sandboxCsp).toContain(
      `frame-ancestors ${config.ideOrigin} ${config.embedOrigin}`,
    );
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
});
