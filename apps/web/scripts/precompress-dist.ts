import {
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

const TEXT_COMPRESSIBLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".json",
]);

const BINARY_COMPRESSIBLE_EXTENSIONS = new Set([".wasm"]);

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
  return (
    TEXT_COMPRESSIBLE_EXTENSIONS.has(ext) ||
    BINARY_COMPRESSIBLE_EXTENSIONS.has(ext)
  );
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

function removeIfExists(filePath: string): void {
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

export interface PrecompressResult {
  readonly processed: number;
  readonly brWritten: number;
  readonly gzWritten: number;
}

/**
 * Precompresses all compressible assets >= 1024 B inside `<distDir>/assets/` and
 * `<distDir>/loader.js` into `.br` and `.gz`, strictly skipping `.map` files.
 */
export function precompressDistDir(distDir: string): PrecompressResult {
  const assetsDir = path.join(distDir, "assets");
  const loaderPath = path.join(distDir, "loader.js");

  const targets: string[] = [];
  collectFilesRecursive(assetsDir, targets);
  if (existsSync(loaderPath) && statSync(loaderPath).isFile()) {
    targets.push(loaderPath);
  }

  let processed = 0;
  let brWritten = 0;
  let gzWritten = 0;

  for (const filePath of targets) {
    const raw = readFileSync(filePath);
    const brPath = `${filePath}.br`;
    const gzPath = `${filePath}.gz`;

    if (raw.byteLength < MIN_COMPRESS_BYTES) {
      removeIfExists(brPath);
      removeIfExists(gzPath);
      continue;
    }

    processed += 1;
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
      brWritten += 1;
    } else {
      removeIfExists(brPath);
    }

    const gzBuf = gzipSync(raw, { level: 9 });
    if (gzBuf.byteLength < raw.byteLength) {
      writeFileSync(gzPath, gzBuf);
      gzWritten += 1;
    } else {
      removeIfExists(gzPath);
    }
  }

  return { processed, brWritten, gzWritten };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(scriptDir, "../dist");
  const res = precompressDistDir(distDir);
  process.stdout.write(
    `[precompress] processed=${res.processed} br=${res.brWritten} gz=${res.gzWritten}\n`,
  );
}
