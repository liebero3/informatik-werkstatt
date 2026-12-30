import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";

const MIN_COMPRESS_BYTES = 1024;
const TEXT_COMPRESSIBLE_EXTENSIONS = new Set([".js", ".mjs", ".css", ".svg", ".json"]);
const BINARY_COMPRESSIBLE_EXTENSIONS = new Set([".wasm"]);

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

export function normalizeStaticBase(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "./") {
    return "./";
  }
  if (trimmed === "/") {
    return "/";
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

function isCompressibleFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (
    lower.endsWith(".map") ||
    lower.includes(".map.") ||
    lower.endsWith(".br") ||
    lower.endsWith(".gz")
  ) {
    return false;
  }
  const ext = path.extname(lower);
  return TEXT_COMPRESSIBLE_EXTENSIONS.has(ext) || BINARY_COMPRESSIBLE_EXTENSIONS.has(ext);
}

function collectFilesRecursive(dir: string, out: string[]): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, out);
    } else if (entry.isFile() && isCompressibleFile(entry.name)) {
      out.push(fullPath);
    }
  }
}

function injectAfterCharsetMeta(html: string, snippet: string): string {
  const charsetRe = /<meta\s+charset=["']UTF-8["']\s*\/?>/i;
  if (charsetRe.test(html)) {
    return html.replace(charsetRe, (match) => `${match}\n    ${snippet}`);
  }
  return html.replace(/<head>/i, `<head>\n    ${snippet}`);
}

export function finalizeStaticDist(distDir: string, baseRaw?: string): {
  readonly base: string;
  readonly wasmAssets: readonly string[];
  readonly precompressedCount: number;
} {
  const base = normalizeStaticBase(baseRaw ?? process.env.OIDE_STATIC_BASE);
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

  // 3. Preserve & harden Zone-4 sandbox.html isolation with static CSP meta tag
  const sandboxHtml = readFileSync(sandboxPath, "utf8");
  if (!sandboxHtml.includes('http-equiv="Content-Security-Policy"')) {
    const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${STATIC_SANDBOX_CSP_META}" />`;
    writeFileSync(sandboxPath, injectAfterCharsetMeta(sandboxHtml, cspMetaTag), "utf8");
  }

  // 4. GitHub Pages `.nojekyll` marker so asset folders work reliably
  writeFileSync(path.join(distDir, ".nojekyll"), "", "utf8");

  // 5. Precompress static assets >= 1024 B (never compress .map files)
  const assetsDir = path.join(distDir, "assets");
  const targets: string[] = [];
  collectFilesRecursive(assetsDir, targets);
  if (existsSync(loaderPath) && statSync(loaderPath).isFile()) {
    targets.push(loaderPath);
  }

  let precompressedCount = 0;
  for (const filePath of targets) {
    const raw = readFileSync(filePath);
    const brPath = `${filePath}.br`;
    const gzPath = `${filePath}.gz`;
    if (raw.byteLength < MIN_COMPRESS_BYTES) {
      if (existsSync(brPath)) unlinkSync(brPath);
      if (existsSync(gzPath)) unlinkSync(gzPath);
      continue;
    }
    precompressedCount += 1;
    const ext = path.extname(filePath).toLowerCase();
    const brotliMode = TEXT_COMPRESSIBLE_EXTENSIONS.has(ext)
      ? zlibConstants.BROTLI_MODE_TEXT
      : zlibConstants.BROTLI_MODE_GENERIC;

    const brBuf = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_MODE]: brotliMode,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
    if (brBuf.byteLength < raw.byteLength) {
      writeFileSync(brPath, brBuf);
    } else if (existsSync(brPath)) {
      unlinkSync(brPath);
    }

    const gzBuf = gzipSync(raw, { level: 9 });
    if (gzBuf.byteLength < raw.byteLength) {
      writeFileSync(gzPath, gzBuf);
    } else if (existsSync(gzPath)) {
      unlinkSync(gzPath);
    }
  }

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

  return { base, wasmAssets, precompressedCount };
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
