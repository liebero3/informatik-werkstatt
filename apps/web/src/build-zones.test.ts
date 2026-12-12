import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const DIST_DIR = resolve(import.meta.dirname, "../dist");
const ASSETS_DIR = join(DIST_DIR, "assets");

interface ZoneBundleBudget {
  readonly entryHtml: string;
  readonly maxRawBytes: number;
  readonly maxGzipBytes: number;
  readonly note: string;
}

/**
 * Deterministic bundle-budget ratchet ceilings (raw + gzip) for all 4 zones.
 *
 * Baseline measurements (post-PR #81, ~10% ratchet headroom):
 * - ide.html     + refs: 2,397,661 B raw | 740,471 B gz  -> post-#57 lazy-loading target: <= 1,100 KiB raw / <= 350 KiB gz
 * - control.html + refs: 1,619,118 B raw | 540,166 B gz  -> post-#57 lazy-loading target: <=   650 KiB raw / <= 200 KiB gz
 * - embed.html   + refs:   948,010 B raw | 318,420 B gz  -> post-#57 lazy-loading target: <=   450 KiB raw / <= 150 KiB gz
 * - sandbox.html + refs:     3,514 B raw |   1,896 B gz  -> hard Zone-4 ceiling: <= 4 KiB (4,096 B) raw
 * - loader.js          :     4,574 B raw |   1,867 B gz  -> keep embed loader ultra-lightweight (<= 5 KiB raw)
 *
 * Tighten these ceilings immediately when #57 (workspace code-splitting / lazy loading) lands.
 */
const ZONE_BUNDLE_BUDGETS: readonly ZoneBundleBudget[] = [
  {
    entryHtml: "ide.html",
    maxRawBytes: 2_640_000,
    maxGzipBytes: 815_000,
    note: "Zone 1 IDE (tighten after #57 lazy-loading to <= 350 KiB gzip)",
  },
  {
    entryHtml: "control.html",
    maxRawBytes: 1_785_000,
    maxGzipBytes: 595_000,
    note: "Zone 2 Control/Cockpit (tighten after #57 lazy-loading to <= 200 KiB gzip)",
  },
  {
    entryHtml: "embed.html",
    maxRawBytes: 1_045_000,
    maxGzipBytes: 351_000,
    note: "Zone 3 Embed (tighten after #57 lazy-loading to <= 150 KiB gzip)",
  },
  {
    entryHtml: "sandbox.html",
    maxRawBytes: 4_096,
    maxGzipBytes: 2_200,
    note: "Zone 4 Sandbox bootstrap (hard <= 4 KB raw ceiling)",
  },
];

const LOADER_BUDGET = {
  maxRawBytes: 5_120,
  maxGzipBytes: 2_100,
} as const;

function extractReferencedAssetPaths(html: string): string[] {
  const matches = [...html.matchAll(/(?:src|href)="\.?\/(assets\/[^"]+)"/g)];
  return [...new Set(matches.map((m) => m[1] ?? "").filter((p) => p.length > 0))];
}

function measureFileBytes(filePath: string): { rawBytes: number; gzipBytes: number } {
  const rawBytes = statSync(filePath).size;
  const gzPath = `${filePath}.gz`;
  const gzipBytes = existsSync(gzPath)
    ? statSync(gzPath).size
    : gzipSync(readFileSync(filePath), { level: 9 }).length;
  return { rawBytes, gzipBytes };
}

function measureZoneBundle(entryHtml: string): {
  rawBytes: number;
  gzipBytes: number;
  files: string[];
} {
  const htmlPath = join(DIST_DIR, entryHtml);
  const html = readFileSync(htmlPath, "utf8");
  const refs = extractReferencedAssetPaths(html);
  const files = [entryHtml, ...refs];

  let rawBytes = 0;
  let gzipBytes = 0;
  for (const relPath of files) {
    const measured = measureFileBytes(join(DIST_DIR, relPath));
    rawBytes += measured.rawBytes;
    gzipBytes += measured.gzipBytes;
  }

  return { rawBytes, gzipBytes, files };
}

describe("apps/web 4-zone Vite 8 build output", () => {
  it("emits all 4 zone HTML entry points", () => {
    expect(existsSync(DIST_DIR)).toBe(true);
    for (const file of ["ide.html", "control.html", "embed.html", "sandbox.html"]) {
      expect(existsSync(join(DIST_DIR, file))).toBe(true);
    }
  });

  it("emits hidden sourcemaps (.map files exist without public sourceMappingURL comments)", () => {
    const assetFiles = readdirSync(ASSETS_DIR);
    const jsFiles = assetFiles.filter((f) => f.endsWith(".js"));
    const appJsFiles = jsFiles.filter(
      (f) => !f.startsWith("modulepreload-polyfill-") && !f.startsWith("rolldown-runtime-"),
    );
    const mapFiles = new Set(assetFiles.filter((f) => f.endsWith(".js.map")));

    expect(appJsFiles.length).toBeGreaterThanOrEqual(4);
    for (const jsFile of appJsFiles) {
      expect(mapFiles.has(`${jsFile}.map`)).toBe(true);
    }

    for (const jsFile of jsFiles) {
      const content = readFileSync(join(ASSETS_DIR, jsFile), "utf8");
      expect(content).not.toContain("//# sourceMappingURL=");
    }
  });

  it("emits Zone-1 module worker chunks (java-exec, python-exec, java-lsp) without referencing them in Zone 2/3/4", () => {
    const assetFiles = readdirSync(ASSETS_DIR);
    for (const workerPrefix of [
      "java-exec.worker-",
      "python-exec.worker-",
      "java-lsp.worker-",
    ]) {
      const workerChunks = assetFiles.filter(
        (f) => f.startsWith(workerPrefix) && f.endsWith(".js"),
      );
      expect(
        workerChunks.length,
        `expected at least one ${workerPrefix}*.js chunk in dist/assets`,
      ).toBeGreaterThanOrEqual(1);
    }

    for (const nonIdeHtml of ["control.html", "embed.html", "sandbox.html"]) {
      const html = readFileSync(join(DIST_DIR, nonIdeHtml), "utf8");
      expect(html).not.toContain(".worker-");
    }
  });

  it("keeps Zone 4 sandbox bootstrap minimal (<= 4 KB JS)", () => {
    const sandboxHtml = readFileSync(join(DIST_DIR, "sandbox.html"), "utf8");
    const refs = extractReferencedAssetPaths(sandboxHtml).filter((r) => r.endsWith(".js"));
    expect(refs.length).toBeGreaterThan(0);

    let totalJsBytes = 0;
    for (const ref of refs) {
      totalJsBytes += statSync(join(DIST_DIR, ref)).size;
    }
    expect(totalJsBytes).toBeLessThanOrEqual(4096);
  });

  it("keeps Zone 3 embed assets free of auth, cockpit, and exam code", () => {
    const embedHtml = readFileSync(join(DIST_DIR, "embed.html"), "utf8");
    const refs = extractReferencedAssetPaths(embedHtml);
    expect(refs.length).toBeGreaterThan(0);

    const forbiddenTokens = [
      "dev-login",
      "cockpit",
      "exam_quarantine",
      "exam_workspace_frozen",
      "grader_busy",
      "Klausur-Arbeitsbereich",
      "/api/v2/auth",
      "__Host-oide_sid",
    ];

    for (const ref of refs) {
      const content = readFileSync(join(DIST_DIR, ref), "utf8");
      for (const token of forbiddenTokens) {
        expect(content).not.toContain(token);
      }
    }
  });

  it("precompresses compressible assets >= 1024 B to .br and .gz and NEVER compresses .map files", () => {
    const assetFiles = readdirSync(ASSETS_DIR);
    const largeCompressible = assetFiles.filter((f) => {
      if (f.endsWith(".map") || f.endsWith(".br") || f.endsWith(".gz")) {
        return false;
      }
      const isTarget =
        f.endsWith(".js") ||
        f.endsWith(".mjs") ||
        f.endsWith(".css") ||
        f.endsWith(".svg") ||
        f.endsWith(".json") ||
        f.endsWith(".wasm");
      return isTarget && statSync(join(ASSETS_DIR, f)).size >= 1024;
    });

    expect(largeCompressible.length).toBeGreaterThan(0);

    for (const file of largeCompressible) {
      const rawSize = statSync(join(ASSETS_DIR, file)).size;
      const brPath = join(ASSETS_DIR, `${file}.br`);
      const gzPath = join(ASSETS_DIR, `${file}.gz`);
      expect(existsSync(brPath), `${file}.br should exist`).toBe(true);
      expect(existsSync(gzPath), `${file}.gz should exist`).toBe(true);
      expect(statSync(brPath).size).toBeLessThan(rawSize);
      expect(statSync(gzPath).size).toBeLessThan(rawSize);
    }

    const loaderPath = join(DIST_DIR, "loader.js");
    if (existsSync(loaderPath) && statSync(loaderPath).size >= 1024) {
      const loaderRawSize = statSync(loaderPath).size;
      expect(existsSync(`${loaderPath}.br`)).toBe(true);
      expect(existsSync(`${loaderPath}.gz`)).toBe(true);
      expect(statSync(`${loaderPath}.br`).size).toBeLessThan(loaderRawSize);
      expect(statSync(`${loaderPath}.gz`).size).toBeLessThan(loaderRawSize);
    }

    // Strictly ZERO .map.br or .map.gz files anywhere in dist/assets or dist/
    const allDistFiles = [...readdirSync(DIST_DIR), ...assetFiles];
    const forbiddenCompressedMaps = allDistFiles.filter(
      (f) => f.includes(".map.") || f.endsWith(".map.br") || f.endsWith(".map.gz"),
    );
    expect(forbiddenCompressedMaps).toEqual([]);
  });

  it("enforces deterministic raw + gzip bundle-budget ratchet ceilings for all 4 zones and loader.js", () => {
    for (const budget of ZONE_BUNDLE_BUDGETS) {
      const measured = measureZoneBundle(budget.entryHtml);
      expect(
        measured.files.length,
        `${budget.entryHtml} should reference at least one built asset`,
      ).toBeGreaterThan(1);
      expect(
        measured.rawBytes,
        `${budget.entryHtml} raw bundle size (${measured.rawBytes} B) exceeded ceiling (${budget.maxRawBytes} B) — ${budget.note}`,
      ).toBeLessThanOrEqual(budget.maxRawBytes);
      expect(
        measured.gzipBytes,
        `${budget.entryHtml} gzip bundle size (${measured.gzipBytes} B) exceeded ceiling (${budget.maxGzipBytes} B) — ${budget.note}`,
      ).toBeLessThanOrEqual(budget.maxGzipBytes);
    }

    const loaderPath = join(DIST_DIR, "loader.js");
    expect(existsSync(loaderPath), "dist/loader.js must exist").toBe(true);
    const loaderMeasured = measureFileBytes(loaderPath);
    expect(
      loaderMeasured.rawBytes,
      `loader.js raw size (${loaderMeasured.rawBytes} B) exceeded ceiling (${LOADER_BUDGET.maxRawBytes} B)`,
    ).toBeLessThanOrEqual(LOADER_BUDGET.maxRawBytes);
    expect(
      loaderMeasured.gzipBytes,
      `loader.js gzip size (${loaderMeasured.gzipBytes} B) exceeded ceiling (${LOADER_BUDGET.maxGzipBytes} B)`,
    ).toBeLessThanOrEqual(LOADER_BUDGET.maxGzipBytes);
  });
});
