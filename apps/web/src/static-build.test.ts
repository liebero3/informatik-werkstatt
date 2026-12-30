import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script, createContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  STATIC_SANDBOX_CSP_META,
  finalizeStaticDist,
  normalizeStaticBase,
} from "../scripts/finalize-static-dist.js";

const STATIC_DIST_DIR = resolve(import.meta.dirname, "../dist-static");

describe("finalize-static-dist & Static Mode build artifacts", () => {
  it("normalizes OIDE_STATIC_BASE and emits index.html, 404.html, hardened sandbox.html, .nojekyll, and manifest", () => {
    expect(normalizeStaticBase(undefined)).toBe("./");
    expect(normalizeStaticBase("/informatik-werkstatt")).toBe("/informatik-werkstatt/");
    expect(normalizeStaticBase("/")).toBe("/");

    const tempDir = mkdtempSync(join(tmpdir(), "oide-static-test-"));
    try {
      const assetsDir = join(tempDir, "assets");
      mkdirSync(assetsDir, { recursive: true });
      writeFileSync(
        join(tempDir, "ide.html"),
        '<!doctype html><html><head><meta charset="UTF-8" /><script type="module" src="./assets/ide.js"></script></head><body></body></html>',
      );
      writeFileSync(join(tempDir, "embed.html"), "<!doctype html><html><head></head><body></body></html>");
      writeFileSync(
        join(tempDir, "sandbox.html"),
        '<!doctype html><html><head><meta charset="UTF-8" /><script type="module" crossorigin src="./assets/sandbox-test123.js"></script><link rel="modulepreload" crossorigin href="./assets/modulepreload-polyfill-abc.js"></head><body></body></html>',
      );
      writeFileSync(
        join(assetsDir, "sandbox-test123.js"),
        'import"./modulepreload-polyfill-abc.js";var ready="oide:sandbox:ready";var keep="$&crossorigin ";console.log(ready,keep);',
      );
      writeFileSync(join(tempDir, "loader.js"), "console.log('loader');\n".repeat(100));
      writeFileSync(join(assetsDir, "ide.js"), "export const x = 'hello';\n".repeat(100));
      writeFileSync(join(assetsDir, "ide.js.map"), '{"version":3}\n'.repeat(100));
      writeFileSync(join(assetsDir, "sql-wasm-browser-abc.wasm"), Buffer.alloc(4096, 1));

      const res = finalizeStaticDist(tempDir, "./");
      expect(res.base).toBe("./");
      expect(res.wasmAssets).toEqual(["assets/sql-wasm-browser-abc.wasm"]);
      expect(res.precompressedCount).toBeGreaterThanOrEqual(3);

      expect(existsSync(join(tempDir, "index.html"))).toBe(true);
      expect(existsSync(join(tempDir, "404.html"))).toBe(true);
      expect(existsSync(join(tempDir, ".nojekyll"))).toBe(true);
      expect(existsSync(join(tempDir, "static-manifest.json"))).toBe(true);

      // 404.html injects <base href="/" /> for relative builds with 0 inline scripts
      const fallbackHtml = readFileSync(join(tempDir, "404.html"), "utf8");
      expect(fallbackHtml).toContain('<base href="/" />');
      expect(fallbackHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);

      // sandbox.html gets strict Zone-4 CSP meta without unsafe-eval AND inlined classic bootstrap (no CORS module fetch)
      const sandboxHtml = readFileSync(join(tempDir, "sandbox.html"), "utf8");
      expect(sandboxHtml).toContain(`content="${STATIC_SANDBOX_CSP_META}"`);
      expect(sandboxHtml).not.toContain("unsafe-eval");
      expect(sandboxHtml).toContain("connect-src 'none'");
      expect(sandboxHtml).toContain("worker-src 'none'");
      const [sandboxBeforeInline, sandboxInlineRest] = sandboxHtml.split(
        '<script>(function(){"use strict";',
      );
      expect(sandboxInlineRest).toBeDefined();
      expect(sandboxBeforeInline).not.toMatch(/<script\b/i);
      expect(sandboxBeforeInline).not.toMatch(/<link\b[^>]*\brel=["']modulepreload["']/i);
      expect(sandboxHtml).toContain("oide:sandbox:ready");
      expect(sandboxHtml).toContain('"$&crossorigin "');

      // Precompressed .br / .gz exist for JS & WASM, NEVER for .map
      expect(existsSync(join(assetsDir, "ide.js.br"))).toBe(true);
      expect(existsSync(join(assetsDir, "ide.js.gz"))).toBe(true);
      expect(existsSync(join(assetsDir, "sql-wasm-browser-abc.wasm.br"))).toBe(true);
      expect(existsSync(join(assetsDir, "ide.js.map.br"))).toBe(false);
      expect(existsSync(join(assetsDir, "ide.js.map.gz"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps 404.html free of root <base> override when OIDE_STATIC_BASE is a subpath", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "oide-static-subpath-"));
    try {
      mkdirSync(join(tempDir, "assets"), { recursive: true });
      const ideHtml =
        '<!doctype html><html><head><meta charset="UTF-8" /><script type="module" src="/schule/assets/ide.js"></script></head><body></body></html>';
      writeFileSync(join(tempDir, "ide.html"), ideHtml);
      writeFileSync(join(tempDir, "embed.html"), "<html></html>");
      writeFileSync(join(tempDir, "sandbox.html"), '<html><head><meta charset="UTF-8" /></head></html>');
      writeFileSync(join(tempDir, "loader.js"), "/* loader */");

      const res = finalizeStaticDist(tempDir, "/schule/");
      expect(res.base).toBe("/schule/");
      const fallbackHtml = readFileSync(join(tempDir, "404.html"), "utf8");
      expect(fallbackHtml).toBe(ideHtml);
      expect(fallbackHtml).not.toContain('<base href="/"');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(STATIC_DIST_DIR))(
    "verifies actual pnpm build:static output in apps/web/dist-static",
    () => {
      for (const file of [
        "index.html",
        "404.html",
        "ide.html",
        "embed.html",
        "sandbox.html",
        "loader.js",
        ".nojekyll",
        "static-manifest.json",
      ]) {
        expect(existsSync(join(STATIC_DIST_DIR, file)), `missing ${file}`).toBe(true);
      }
      // Server-only Cockpit/Beamer entry point must NOT be emitted in static mode
      expect(existsSync(join(STATIC_DIST_DIR, "control.html"))).toBe(false);

      const assets = readdirSync(join(STATIC_DIST_DIR, "assets"));
      const wasmFiles = assets.filter((f) => f.endsWith(".wasm"));
      expect(wasmFiles.length).toBeGreaterThanOrEqual(1);
      expect(wasmFiles.some((f) => f.startsWith("sql-wasm-browser-"))).toBe(true);

      // index.html must NOT eagerly preload sql-wasm or workshops
      const indexHtml = readFileSync(join(STATIC_DIST_DIR, "index.html"), "utf8");
      expect(indexHtml).not.toContain("sql-wasm-browser");
      expect(indexHtml).not.toContain("assets/sql-");
      expect(indexHtml).not.toContain("assets/java-");

      // sandbox.html preserves Zone-4 CSP isolation without unsafe-eval AND works on opaque origin without CORS headers
      const sandboxHtml = readFileSync(join(STATIC_DIST_DIR, "sandbox.html"), "utf8");
      expect(sandboxHtml).toContain("Content-Security-Policy");
      expect(sandboxHtml).toContain("connect-src 'none'");
      expect(sandboxHtml).not.toContain("unsafe-eval");
      const [htmlHead, inlineRest] = sandboxHtml.split('<script>(function(){"use strict";');
      expect(inlineRest).toBeDefined();
      expect(htmlHead).not.toMatch(/<script\b/i);
      expect(htmlHead).not.toMatch(/<link\b[^>]*\brel=["']modulepreload["']/i);
      const inlineBody = `(function(){"use strict";${inlineRest!.split("</script>")[0] ?? ""}`;
      // Verify the inlined bootstrap parses as valid classic (non-module) JavaScript
      expect(() => new Script(inlineBody)).not.toThrow();
      expect(inlineBody).toContain("oide:sandbox:ready");
      expect(inlineBody).toContain("$&crossorigin ");
      expect(inlineBody).not.toContain("</body>crossorigin");

      // Execute emitted dist-static/loader.js in node:vm and verify its default buildEmbedIframeUrl
      // (without explicit staticMode flag) targets <base>/embed.html?module=<mod> instead of /e/<mod>
      const staticLoader = readFileSync(join(STATIC_DIST_DIR, "loader.js"), "utf8");
      const loaderContext = createContext({
        URL,
        URLSearchParams,
        TextEncoder,
        btoa,
        atob,
      }) as {
        OideEmbedLoader?: {
          buildEmbedIframeUrl: (options: {
            readonly origin: string;
            readonly moduleKind: string;
            readonly parentOrigin: string;
          }) => string;
        };
      };
      new Script(staticLoader).runInContext(loaderContext);
      expect(loaderContext.OideEmbedLoader?.buildEmbedIframeUrl).toBeTypeOf("function");
      const builtStaticEmbedUrl = new URL(
        loaderContext.OideEmbedLoader!.buildEmbedIframeUrl({
          origin: "https://org.github.io/repo/",
          moduleKind: "sql",
          parentOrigin: "https://moodle.schule.de",
        }),
      );
      expect(builtStaticEmbedUrl.origin).toBe("https://org.github.io");
      expect(builtStaticEmbedUrl.pathname).toBe("/repo/embed.html");
      expect(builtStaticEmbedUrl.pathname).not.toContain("/e/");
      expect(builtStaticEmbedUrl.searchParams.get("module")).toBe("sql");
      expect(builtStaticEmbedUrl.searchParams.get("parentOrigin")).toBe(
        "https://moodle.schule.de",
      );

      // Emitted sql-wasm JS glue has zero eval/SharedArrayBuffer
      const sqlWasmJs = assets.filter(
        (f) => f.startsWith("sql-wasm-browser-") && f.endsWith(".js"),
      );
      expect(sqlWasmJs.length).toBeGreaterThanOrEqual(1);
      for (const file of sqlWasmJs) {
        const content = readFileSync(join(STATIC_DIST_DIR, "assets", file), "utf8");
        expect(content).not.toMatch(/\beval\s*\(/);
        expect(content).not.toContain("SharedArrayBuffer");
      }
    },
  );
});
