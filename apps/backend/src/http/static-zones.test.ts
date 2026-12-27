import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { parseAcceptEncoding } from "./static-zones.js";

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
      '<!doctype html><head><title>IDE</title><script type="module" src="/assets/ide-abc123.js"></script></head>',
    );
    writeFileSync(path.join(staticDir, "control.html"), "<!doctype html><title>CONTROL</title>");
    writeFileSync(path.join(staticDir, "embed.html"), "<!doctype html><title>EMBED</title>");
    writeFileSync(
      path.join(staticDir, "loader.js"),
      "customElements.define('oide-embed',class extends HTMLElement{});\n".repeat(40),
    );
    writeFileSync(
      path.join(staticDir, "loader.js.br"),
      brotliCompressSync(
        Buffer.from(
          "customElements.define('oide-embed',class extends HTMLElement{});\n".repeat(40),
        ),
      ),
    );
    writeFileSync(
      path.join(staticDir, "loader.js.gz"),
      gzipSync(
        Buffer.from(
          "customElements.define('oide-embed',class extends HTMLElement{});\n".repeat(40),
        ),
      ),
    );
    writeFileSync(
      path.join(staticDir, "sandbox.html"),
      '<!doctype html><title>SANDBOX</title><script type="module" crossorigin src="/assets/sandbox-xyz987.js"></script>',
    );
    const ideJsPayload = "console.log('ok');\n".repeat(120);
    const sandboxJsPayload = "window.parent.postMessage({ type: 'oide:sandbox:ready' }, '*');\n".repeat(60);
    writeFileSync(path.join(assetsDir, "ide-abc123.js"), ideJsPayload);
    writeFileSync(path.join(assetsDir, "ide-abc123.js.br"), brotliCompressSync(Buffer.from(ideJsPayload)));
    writeFileSync(path.join(assetsDir, "ide-abc123.js.gz"), gzipSync(Buffer.from(ideJsPayload)));
    writeFileSync(path.join(assetsDir, "ide-abc123.js.map"), '{"version":3,"mappings":""}');
    writeFileSync(path.join(assetsDir, "ide-abc123.js.map.br"), brotliCompressSync(Buffer.from("{}")));
    writeFileSync(path.join(assetsDir, "ide-abc123.js.map.gz"), gzipSync(Buffer.from("{}")));
    writeFileSync(path.join(assetsDir, "sandbox-xyz987.js"), sandboxJsPayload);
    writeFileSync(path.join(assetsDir, "sandbox-xyz987.js.br"), brotliCompressSync(Buffer.from(sandboxJsPayload)));
    writeFileSync(path.join(assetsDir, "sandbox-xyz987.js.gz"), gzipSync(Buffer.from(sandboxJsPayload)));
    writeFileSync(path.join(assetsDir, "style-abc123.css"), "body { color: #000; }\n");
    writeFileSync(outsideFile, "TOP_SECRET");
    symlinkSync(outsideFile, path.join(assetsDir, "escape.js"));
    writeFileSync(path.join(assetsDir, "symlink-variant.js"), "console.log('identity');\n");
    symlinkSync(outsideFile, path.join(assetsDir, "symlink-variant.js.br"));

    const config = loadConfigFromEnv({
      OIDE_DATA_DIR: dataDir,
      OIDE_STATIC_WEB_DIR: staticDir,
      OIDE_LOG_LEVEL: "silent",
      OIDE_IDE_HOST: "ide.localhost",
      OIDE_EMBED_HOST: "embed.localhost",
      OIDE_SANDBOX_HOST: "sandbox.localhost",
      OIDE_SANDBOX_ORIGIN: "http://sandbox.localhost:5500",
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

    for (const url of [
      "/",
      "/app",
      "/app/",
      "/app/werkstatt/java",
      "/app/werkstatt/web",
      "/app/kurs/2026-27/q1-q2-informatik/aufgabe/q1-lds/b2-queue",
      "/app/workspace/42",
      "/app/dock-handoff",
    ]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>IDE</title>");
      expect(res.body).toContain('src="/assets/ide-abc123.js"');
      expect(res.body).not.toContain('src="./assets/');
      expect(res.body).toContain(
        '<meta name="oide-sandbox-origin" content="http://sandbox.localhost:5500" /></head>',
      );
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["content-type"]).toContain("text/html");
      const csp = String(res.headers["content-security-policy"] ?? "");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-eval");
      expect(res.headers["cross-origin-opener-policy"]).toBeUndefined();
      expect(res.headers["cross-origin-embedder-policy"]).toBeUndefined();
    }

    // Unsafe /app/* subpaths (traversal, hidden sourcemaps, precompressed artifacts, control chars) must return 404.
    for (const unsafeUrl of [
      "/app/../secret",
      "/app/%2e%2e/secret",
      "/app/foo.map",
      "/app/foo.map.br",
      "/app/foo.gz",
      "/app/foo%00bar",
      "/app/foo%0d%0abar",
      "/app/foo%1fbar",
      "/app/foo%5cbar",
    ]) {
      const res = await backend.app.inject({
        method: "GET",
        url: unsafeUrl,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode, `GET ${unsafeUrl} must be 404`).toBe(404);
    }

    // /app/* is Zone 1 only (must be 404 on embed and sandbox hosts).
    for (const host of ["embed.localhost", "sandbox.localhost"]) {
      const res = await backend.app.inject({
        method: "GET",
        url: "/app/werkstatt/java",
        headers: { host },
      });
      expect(res.statusCode, `GET /app/werkstatt/java on ${host} must be 404`).toBe(404);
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

    // Embed links lead to the IDE origin, never to a caller-supplied target.
    for (const [url, target] of [
      ["/e/werkbank", "https://ide.localhost/app"],
      ["/e/werkbank/java", "https://ide.localhost/app/werkstatt/java"],
      ["/e/werkbank/%2F%2Fevil.example", "https://ide.localhost/app"],
    ] as const) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "embed.localhost" },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers["location"]).toBe(target);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }

    // Zone 3 must NOT serve Zone 2 /cockpit.
    const forbidden = await backend.app.inject({
      method: "GET",
      url: "/cockpit",
      headers: { host: "embed.localhost" },
    });
    expect(forbidden.statusCode).toBe(404);
  });

  it("serves sandbox.html on Zone 4 (sandboxHost) and its module script with opaque-origin CORS/CORP and 0 Set-Cookie", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    for (const url of ["/", "/sandbox", "/sandbox.html"]) {
      const res = await backend.app.inject({
        method: "GET",
        url,
        headers: { host: "sandbox.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<title>SANDBOX</title>");
      expect(res.body).toContain('src="/assets/sandbox-xyz987.js"');
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }

    // Opaque-origin <iframe sandbox="allow-scripts"> sends Origin: null for <script type="module">.
    const scriptRes = await backend.app.inject({
      method: "GET",
      url: "/assets/sandbox-xyz987.js",
      headers: {
        host: "sandbox.localhost",
        origin: "null",
        "accept-encoding": "gzip, deflate, br",
      },
    });
    expect(scriptRes.statusCode).toBe(200);
    expect(scriptRes.headers["access-control-allow-origin"]).toBe("*");
    expect(scriptRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(scriptRes.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(scriptRes.headers["set-cookie"]).toBeUndefined();
    expect(scriptRes.headers["content-encoding"]).toBe("br");
    expect(scriptRes.headers["vary"]).toBe("Accept-Encoding");
    expect(scriptRes.headers["content-type"]).toContain("application/javascript");
    const decoded = brotliDecompressSync(scriptRes.rawPayload).toString("utf8");
    expect(decoded).toContain("oide:sandbox:ready");
  });

  it("parses Accept-Encoding q-values and priority br > gzip > identity accurately", () => {
    expect(parseAcceptEncoding(undefined)).toEqual([]);
    expect(parseAcceptEncoding("")).toEqual([]);
    expect(parseAcceptEncoding("identity")).toEqual([]);
    expect(parseAcceptEncoding("gzip, deflate, br")).toEqual(["br", "gzip"]);
    expect(parseAcceptEncoding("gzip;q=1.0, br;q=0.5")).toEqual(["gzip", "br"]);
    expect(parseAcceptEncoding("br;q=0, gzip")).toEqual(["gzip"]);
    expect(parseAcceptEncoding("br;q=0, gzip;q=0")).toEqual([]);
    expect(parseAcceptEncoding("br;q=0, *;q=1")).toEqual(["gzip"]);
    expect(parseAcceptEncoding("*")).toEqual(["br", "gzip"]);
    expect(parseAcceptEncoding("x-gzip")).toEqual(["gzip"]);
  });

  it("negotiates precompressed .br / .gz assets, blocks direct .br/.gz/.map.* requests, and prevents symlink escapes", async () => {
    const { backend } = setupAppWithStaticFixtures();
    await backend.app.ready();

    // 1. Brotli preferred over gzip when both accepted
    const brRes = await backend.app.inject({
      method: "GET",
      url: "/assets/ide-abc123.js",
      headers: {
        host: "ide.localhost",
        "accept-encoding": "gzip, deflate, br",
      },
    });
    expect(brRes.statusCode).toBe(200);
    expect(brRes.headers["content-encoding"]).toBe("br");
    expect(brRes.headers["vary"]).toBe("Accept-Encoding");
    expect(brRes.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(brRes.headers["access-control-allow-origin"]).toBe("*");
    expect(brRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(brRes.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(brotliDecompressSync(brRes.rawPayload).toString("utf8")).toContain("console.log('ok')");

    // 2. Gzip fallback when br;q=0
    const gzRes = await backend.app.inject({
      method: "GET",
      url: "/assets/ide-abc123.js",
      headers: {
        host: "ide.localhost",
        "accept-encoding": "br;q=0, gzip",
      },
    });
    expect(gzRes.statusCode).toBe(200);
    expect(gzRes.headers["content-encoding"]).toBe("gzip");
    expect(gzRes.headers["vary"]).toBe("Accept-Encoding");
    expect(gzRes.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(gunzipSync(gzRes.rawPayload).toString("utf8")).toContain("console.log('ok')");

    // 3. Identity fallback when compression rejected
    const identityRes = await backend.app.inject({
      method: "GET",
      url: "/assets/ide-abc123.js",
      headers: {
        host: "ide.localhost",
        "accept-encoding": "identity",
      },
    });
    expect(identityRes.statusCode).toBe(200);
    expect(identityRes.headers["content-encoding"]).toBeUndefined();
    expect(identityRes.headers["vary"]).toBe("Accept-Encoding");
    expect(identityRes.body).toContain("console.log('ok')");

    // 4. /loader.js also negotiates .br with CORS/CORP and 0 Set-Cookie
    const loaderBr = await backend.app.inject({
      method: "GET",
      url: "/loader.js",
      headers: {
        host: "embed.localhost",
        "accept-encoding": "br, gzip",
      },
    });
    expect(loaderBr.statusCode).toBe(200);
    expect(loaderBr.headers["content-encoding"]).toBe("br");
    expect(loaderBr.headers["vary"]).toBe("Accept-Encoding");
    expect(loaderBr.headers["access-control-allow-origin"]).toBe("*");
    expect(loaderBr.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(loaderBr.headers["set-cookie"]).toBeUndefined();
    expect(brotliDecompressSync(loaderBr.rawPayload).toString("utf8")).toContain("oide-embed");

    // 5. Direct requests for .map, .map.br, .map.gz, .br, .gz MUST return 404 without CORS
    for (const forbiddenUrl of [
      "/assets/ide-abc123.js.map",
      "/assets/ide-abc123.js.map.br",
      "/assets/ide-abc123.js.map.gz",
      "/assets/ide-abc123.js.br",
      "/assets/ide-abc123.js.gz",
    ]) {
      const res = await backend.app.inject({
        method: "GET",
        url: forbiddenUrl,
        headers: { host: "ide.localhost" },
      });
      expect(res.statusCode, `GET ${forbiddenUrl} must be 404`).toBe(404);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }

    // 6. Precompressed sibling symlink escaping assets root must be ignored (never leak outside file)
    const symlinkRes = await backend.app.inject({
      method: "GET",
      url: "/assets/symlink-variant.js",
      headers: {
        host: "ide.localhost",
        "accept-encoding": "br",
      },
    });
    expect(symlinkRes.statusCode).toBe(200);
    expect(symlinkRes.headers["content-encoding"]).toBeUndefined();
    expect(symlinkRes.body).toContain("console.log('identity')");
    expect(symlinkRes.body).not.toContain("TOP_SECRET");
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
