import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createDevPreviewServer } from "./preview-server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Dev-Preview sandbox CORS/CORP and precompressed asset serving", () => {
  it("serves /sandbox.html and its referenced /assets/sandbox-*.js with CORS/CORP, precompression, and 0 Set-Cookie", async () => {
    const dataDir = makeTempDir("oide-preview-sandbox-data-");
    const staticWebDir = makeTempDir("oide-preview-sandbox-web-");
    const assetsDir = path.join(staticWebDir, "assets");
    mkdirSync(assetsDir, { recursive: true });

    const sandboxScript =
      "window.parent.postMessage({ type: 'oide:sandbox:ready' }, '*');\n".repeat(80);

    writeFileSync(path.join(staticWebDir, "ide.html"), "<!doctype html><title>IDE</title>", "utf8");
    writeFileSync(path.join(staticWebDir, "control.html"), "<!doctype html><title>Control</title>", "utf8");
    writeFileSync(path.join(staticWebDir, "embed.html"), "<!doctype html><title>Embed</title>", "utf8");
    writeFileSync(
      path.join(staticWebDir, "sandbox.html"),
      '<!doctype html><script type="module" crossorigin src="/assets/sandbox-dev123.js"></script>',
      "utf8",
    );
    writeFileSync(path.join(assetsDir, "sandbox-dev123.js"), sandboxScript, "utf8");
    writeFileSync(
      path.join(assetsDir, "sandbox-dev123.js.br"),
      brotliCompressSync(Buffer.from(sandboxScript)),
    );
    writeFileSync(
      path.join(assetsDir, "sandbox-dev123.js.gz"),
      gzipSync(Buffer.from(sandboxScript)),
    );
    writeFileSync(path.join(assetsDir, "sandbox-dev123.js.map"), "{}", "utf8");

    const instance = await createDevPreviewServer({
      NODE_ENV: "test",
      OIDE_DEV_AUTH: "1",
      OIDE_PREVIEW_HOST: "127.0.0.1",
      OIDE_PREVIEW_PORT: "5580",
      OIDE_PREVIEW_DATA_DIR: dataDir,
      OIDE_STATIC_WEB_DIR: staticWebDir,
      OIDE_LOG_LEVEL: "silent",
    });

    try {
      const { app } = instance.backend;
      const host = "127.0.0.1:5580";

      const sandboxHtmlRes = await app.inject({
        method: "GET",
        url: "/sandbox.html",
        headers: { host },
      });
      expect(sandboxHtmlRes.statusCode).toBe(200);
      expect(sandboxHtmlRes.headers["set-cookie"]).toBeUndefined();
      expect(sandboxHtmlRes.headers["access-control-allow-origin"]).toBeUndefined();

      const scriptMatch = sandboxHtmlRes.body.match(/src="(\/assets\/sandbox-[^"]+\.js)"/);
      expect(scriptMatch?.[1]).toBe("/assets/sandbox-dev123.js");

      // Opaque-origin <iframe sandbox="allow-scripts"> requests module script with Origin: null
      const scriptBrRes = await app.inject({
        method: "GET",
        url: scriptMatch![1]!,
        headers: {
          host,
          origin: "null",
          "accept-encoding": "gzip, deflate, br",
        },
      });
      expect(scriptBrRes.statusCode).toBe(200);
      expect(scriptBrRes.headers["access-control-allow-origin"]).toBe("*");
      expect(scriptBrRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
      expect(scriptBrRes.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(scriptBrRes.headers["set-cookie"]).toBeUndefined();
      expect(scriptBrRes.headers["content-encoding"]).toBe("br");
      expect(scriptBrRes.headers["vary"]).toBe("Accept-Encoding");
      expect(scriptBrRes.headers["content-type"]).toBe(
        "application/javascript; charset=utf-8",
      );
      expect(brotliDecompressSync(scriptBrRes.rawPayload).toString("utf8")).toBe(
        sandboxScript,
      );

      // Gzip fallback when br;q=0
      const scriptGzRes = await app.inject({
        method: "GET",
        url: scriptMatch![1]!,
        headers: {
          host,
          origin: "null",
          "accept-encoding": "br;q=0, gzip",
        },
      });
      expect(scriptGzRes.statusCode).toBe(200);
      expect(scriptGzRes.headers["content-encoding"]).toBe("gzip");
      expect(scriptGzRes.headers["vary"]).toBe("Accept-Encoding");
      expect(gunzipSync(scriptGzRes.rawPayload).toString("utf8")).toBe(
        sandboxScript,
      );

      // Direct .map, .br, .gz requests MUST return 404
      for (const blocked of [
        "/assets/sandbox-dev123.js.map",
        "/assets/sandbox-dev123.js.br",
        "/assets/sandbox-dev123.js.gz",
      ]) {
        const res = await app.inject({
          method: "GET",
          url: blocked,
          headers: { host },
        });
        expect(res.statusCode, `GET ${blocked} must return 404`).toBe(404);
      }
    } finally {
      await instance.backend.close();
    }
  });
});
