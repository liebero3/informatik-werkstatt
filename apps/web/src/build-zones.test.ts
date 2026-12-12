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
});
