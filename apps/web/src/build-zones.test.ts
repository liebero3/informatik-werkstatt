import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DIST_DIR = resolve(import.meta.dirname, "../dist");
const ASSETS_DIR = join(DIST_DIR, "assets");

function extractReferencedAssetPaths(html: string): string[] {
  const matches = [...html.matchAll(/(?:src|href)="\.?\/(assets\/[^"]+)"/g)];
  return matches.map((m) => m[1] ?? "").filter((p) => p.length > 0);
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
    const appJsFiles = jsFiles.filter((f) => !f.startsWith("modulepreload-polyfill-"));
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
});
