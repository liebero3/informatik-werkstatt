import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeStaticBasePath } from "../src/entries/static-mode.ts";
import { precompressDistDir } from "./precompress-dist.ts";

export { normalizeStaticBasePath as normalizeStaticBase };

/**
 * Strict Zone-4 sandbox CSP meta policy for static hosts that cannot inject custom HTTP headers.
 * Strictly 0 `'unsafe-eval'`, 0 network exfiltration (`connect-src 'none'`), 0 workers (`worker-src 'none'`).
 * (`frame-ancestors` is omitted here because browsers ignore it in `<meta>` and log a warning;
 * configure `frame-ancestors` via HTTP response headers when your host supports custom headers.)
 */
export const STATIC_SANDBOX_CSP_META = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' data:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

function injectAfterCharsetMeta(html: string, snippet: string): string {
  const charsetRe = /<meta\s+charset=["']UTF-8["']\s*\/?>/i;
  if (charsetRe.test(html)) {
    return html.replace(charsetRe, (match) => `${match}\n    ${snippet}`);
  }
  return html.replace(/<head>/i, `<head>\n    ${snippet}`);
}

const SANDBOX_MODULE_SCRIPT_RE =
  /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']*assets\/sandbox-[^"']+\.js)["'][^>]*><\/script>\s*/i;
const MODULEPRELOAD_LINK_RE = /<link\b[^>]*\brel=["']modulepreload["'][^>]*>\s*/gi;
const LEADING_POLYFILL_IMPORT_RE =
  /^\s*import\s*["']\.\/modulepreload-polyfill-[^"']+\.js["'];?\s*/;

/**
 * Inlines the tiny Zone-4 sandbox bootstrap as a classic IIFE `<script>` without
 * `type="module"` or `crossorigin`. Because WebWorkspaceView embeds `sandbox.html`
 * inside an opaque `<iframe sandbox="allow-scripts allow-forms">` (`origin: "null"`),
 * ES module scripts would otherwise be blocked by CORS on plain static web hosts that
 * do not send `Access-Control-Allow-Origin: *`.
 */
function inlineStaticSandboxBootstrap(sandboxHtml: string, distDir: string): string {
  const match = SANDBOX_MODULE_SCRIPT_RE.exec(sandboxHtml);
  if (match === null) {
    return sandboxHtml;
  }
  const rawSrc = match[1]!;
  const assetsIdx = rawSrc.indexOf("assets/");
  const relAssetPath = assetsIdx >= 0 ? rawSrc.slice(assetsIdx) : rawSrc.replace(/^\.?\//, "");
  const absAssetPath = path.join(distDir, relAssetPath);
  if (!existsSync(absAssetPath)) {
    throw new Error(`Expected sandbox bootstrap script missing: ${absAssetPath}`);
  }

  const rawJs = readFileSync(absAssetPath, "utf8");
  const strippedJs = rawJs.replace(LEADING_POLYFILL_IMPORT_RE, "").trim();
  if (/^\s*(?:import|export)\s*[{"'*a-zA-Z_$]/m.test(strippedJs)) {
    throw new Error(
      `Sandbox bootstrap ${relAssetPath} contains unexpected ES module syntax and cannot be inlined as a classic script.`,
    );
  }
  const safeInlineJs = strippedJs.replace(/<\/script/gi, "<\\/script");
  const inlineTag = `    <script>(function(){"use strict";${safeInlineJs}})();</script>`;

  let nextHtml = sandboxHtml
    .replace(SANDBOX_MODULE_SCRIPT_RE, "")
    .replace(MODULEPRELOAD_LINK_RE, "");

  if (/<\/body>/i.test(nextHtml)) {
    // Use a function replacer so `$&` / `$1` sequences inside minified JS are preserved verbatim!
    nextHtml = nextHtml.replace(/<\/body>/i, () => `${inlineTag}\n  </body>`);
  } else {
    nextHtml = `${nextHtml}\n${inlineTag}\n`;
  }
  return nextHtml;
}

export function finalizeStaticDist(distDir: string, baseRaw?: string): {
  readonly base: string;
  readonly wasmAssets: readonly string[];
  readonly precompressedCount: number;
} {
  const base = normalizeStaticBasePath(baseRaw ?? process.env.OIDE_STATIC_BASE);
  const idePath = path.join(distDir, "ide.html");
  const embedPath = path.join(distDir, "embed.html");
  const sandboxPath = path.join(distDir, "sandbox.html");
  const loaderPath = path.join(distDir, "loader.js");

  for (const required of [idePath, embedPath, sandboxPath, loaderPath]) {
    if (!existsSync(required)) {
      throw new Error(`Expected static build artifact missing: ${required}`);
    }
  }

  // 1. Root index.html entry (exact copy of ide.html)
  copyFileSync(idePath, path.join(distDir, "index.html"));

  // 2. SPA 404.html fallback (pure HTML, zero inline JS, 100% CSP-compliant)
  const ideHtml = readFileSync(idePath, "utf8");
  const fallbackHtml =
    base === "./"
      ? injectAfterCharsetMeta(ideHtml, '<base href="/" />')
      : ideHtml;
  writeFileSync(path.join(distDir, "404.html"), fallbackHtml, "utf8");

  // 3. Preserve & harden Zone-4 sandbox.html isolation:
  //    - Embed strict static CSP meta policy (0 'unsafe-eval', connect-src 'none', worker-src 'none')
  //    - Inline the tiny sandbox bootstrap as a classic IIFE script (no type="module"/crossorigin)
  //      so opaque-origin Web previews work on ANY static host even without CORS headers.
  let sandboxHtml = readFileSync(sandboxPath, "utf8");
  if (!sandboxHtml.includes('http-equiv="Content-Security-Policy"')) {
    const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${STATIC_SANDBOX_CSP_META}" />`;
    sandboxHtml = injectAfterCharsetMeta(sandboxHtml, cspMetaTag);
  }
  sandboxHtml = inlineStaticSandboxBootstrap(sandboxHtml, distDir);
  writeFileSync(sandboxPath, sandboxHtml, "utf8");

  // 4. GitHub Pages `.nojekyll` marker so asset folders work reliably
  writeFileSync(path.join(distDir, ".nojekyll"), "", "utf8");

  // 5. Precompress static assets >= 1024 B via shared helper (never compresses .map files)
  const precompressed = precompressDistDir(distDir);

  const assetsDir = path.join(distDir, "assets");
  const assetEntries = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const wasmAssets = assetEntries
    .filter((f) => f.endsWith(".wasm"))
    .sort()
    .map((f) => `assets/${f}`);

  // 6. Emit static deployment manifest
  writeFileSync(
    path.join(distDir, "static-manifest.json"),
    `${JSON.stringify(
      {
        mode: "static",
        base,
        entries: ["index.html", "404.html", "ide.html", "embed.html", "sandbox.html", "loader.js"],
        wasmAssets,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  return { base, wasmAssets, precompressedCount: precompressed.processed };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(scriptDir, "../dist-static");
  const result = finalizeStaticDist(distDir);
  process.stdout.write(
    `[static-dist] base=${result.base} wasm=${result.wasmAssets.length} precompressed=${result.precompressedCount}\n`,
  );
}
