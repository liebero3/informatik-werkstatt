import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

describe("Backend static 4-zone web serving", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function setupAppWithStaticFixtures(): {
    readonly backend: BackendApp;
    readonly staticDir: string;
  } {
    const baseDir = mkdtempSync(path.join(tmpdir(), "oide-static-zones-"));
    const dataDir = path.join(baseDir, "data");
    const staticDir = path.join(baseDir, "web-dist");
    const assetsDir = path.join(staticDir, "assets");
    const outsideFile = path.join(baseDir, "secret.txt");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(assetsDir, { recursive: true });

    writeFileSync(
      path.join(staticDir, "ide.html"),
      '<!doctype html><title>IDE</title><script type="module" src="/assets/ide-abc123.js"></script>',
    );
    writeFileSync(path.join(staticDir, "control.html"), "<!doctype html><title>CONTROL</title>");
    writeFileSync(path.join(staticDir, "embed.html"), "<!doctype html><title>EMBED</title>");
    writeFileSync(path.join(staticDir, "loader.js"), "customElements.define('oide-embed',class extends HTMLElement{});");
    writeFileSync(path.join(staticDir, "sandbox.html"), "<!doctype html><title>SANDBOX</title>");
    writeFileSync(path.join(assetsDir, "ide-abc123.js"), "console.log('ok');\n");
    writeFileSync(path.join(assetsDir, "ide-abc123.js.map"), '{"version":3,"mappings":""}');
    writeFileSync(path.join(assetsDir, "style-abc123.css"), "body { color: #000; }\n");
    writeFileSync(outsideFile, "TOP_SECRET");
    symlinkSync(outsideFile, path.join(assetsDir, "escape.js"));

    const config = loadConfigFromEnv({
      OIDE_DATA_DIR: dataDir,
      OIDE_STATIC_WEB_DIR: staticDir,
      OIDE_LOG_LEVEL: "silent",
      OIDE_IDE_HOST: "ide.localhost",
      OIDE_EMBED_HOST: "embed.localhost",
      OIDE_SANDBOX_HOST: "sandbox.localhost",
    });

    const backend = createApp(config);
    cleanups.push(async () => {
      await backend.close();
      rmSync(baseDir, { recursive: true, force: true });
    });
    return { backend, staticDir };
  }

  it("serves ide.html on /, /app, and /app/* with Cache-Control: no-cache and 0 'unsafe-eval'", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    for (const url of ["/", "/app", "/app/course/1", "/app/dock-handoff"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>IDE</title>");
      expect(res.body).toContain('src="/assets/ide-abc123.js"');
      expect(res.body).not.toContain('src="./assets/');
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["content-type"]).toContain("text/html");
      const csp = String(res.headers["content-security-policy"] ?? "");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-eval");
      expect(res.headers["cross-origin-opener-policy"]).toBeUndefined();
      expect(res.headers["cross-origin-embedder-policy"]).toBeUndefined();
    }
  });

  it("serves control.html on /cockpit, /cockpit/*, and /beamer with frame-ancestors 'none'", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    for (const url of ["/cockpit", "/cockpit/bugs", "/beamer"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>CONTROL</title>");
      expect(res.headers["cache-control"]).toBe("no-cache");
      const csp = String(res.headers["content-security-policy"] ?? "");
      expect(csp).toContain("frame-ancestors 'none'");
    }
  });

  it("serves embed.html on Zone 3 (embedHost) with 0 Set-Cookie", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    for (const url of ["/", "/e", "/e/demo-slug"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "embed.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>EMBED</title>");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }

    // Zone 3 serves /loader.js (<oide-embed>) with 0 cookies; Zone 1 returns 404.
    const loaderRes = await backend.app.inject({
      method: "GET",
      url: "/loader.js",
      headers: { host: "embed.localhost" },
    });
    expect(loaderRes.statusCode).toBe(200);
    expect(loaderRes.headers["content-type"]).toContain("application/javascript");
    expect(loaderRes.headers["set-cookie"]).toBeUndefined();
    expect(loaderRes.body).toContain("oide-embed");

    const loaderOnIde = await backend.app.inject({
      method: "GET",
      url: "/loader.js",
      headers: { host: "ide.localhost" },
    });
    expect(loaderOnIde.statusCode).toBe(404);

    // Zone 3 must NOT serve Zone 2 /cockpit.
    const forbidden = await backend.app.inject({
      method: "GET",
      url: "/cockpit",
      headers: { host: "embed.localhost" },
    });
    expect(forbidden.statusCode).toBe(404);
  });

  it("serves sandbox.html on Zone 4 (sandboxHost) with 0 Set-Cookie", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    for (const url of ["/", "/sandbox"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "sandbox.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>SANDBOX</title>");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("serves /assets/* with immutable caching, blocks *.map with 404, and rejects path traversal & escaping symlinks", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    const jsRes = await backend.app.inject({
      method: "GET",
      url: "/assets/ide-abc123.js",
      headers: { host: "ide.localhost" },
    });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.body).toContain("console.log('ok')");
    expect(jsRes.headers["content-type"]).toContain("application/javascript");
    expect(jsRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

    const cssRes = await backend.app.inject({
      method: "GET",
      url: "/assets/style-abc123.css",
      headers: { host: "embed.localhost" },
    });
    expect(cssRes.statusCode).toBe(200);
    expect(cssRes.headers["content-type"]).toContain("text/css");

    // Hidden sourcemaps MUST NEVER be served over HTTP!
    const mapRes = await backend.app.inject({
      method: "GET",
      url: "/assets/ide-abc123.js.map",
      headers: { host: "ide.localhost" },
    });
    expect(mapRes.statusCode).toBe(404);

    // Path traversal attempts MUST return 404.
    for (const badUrl of [
      "/assets/../../etc/passwd",
      "/assets/%2e%2e/%2e%2e/etc/passwd",
      "/assets/escape.js",
    ]) {
      const res = await backend.app.inject({
        method: "GET",
        url: badUrl,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode).toBe(404);
    }
  });
});
