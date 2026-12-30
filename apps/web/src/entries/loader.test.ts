import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodeEmbedHashState } from "./embed-helpers.js";
import { normalizeEmbedBaseUrl } from "./loader-static-helpers.js";
import {
  buildEmbedIframeUrl,
  defaultFilePathForModule,
  encodeInlineCodeState,
  normalizeEmbedHeight,
  normalizeEmbedModule,
  normalizeEmbedOrigin,
  normalizeEmbedTheme,
  resolveExpandedEmbedHeight,
} from "./loader.js";

const DIST_DIR = resolve(import.meta.dirname, "../../dist");
const LOADER_PATH = resolve(DIST_DIR, "loader.js");
const LOADER_MAP_PATH = resolve(DIST_DIR, "loader.js.map");

describe("<oide-embed> zero-dependency Web Component (loader.ts)", () => {
  it("normalizes module, theme, height, and origin safely", () => {
    expect(normalizeEmbedModule("SQL")).toBe("sql");
    expect(normalizeEmbedModule("java")).toBe("java");
    expect(normalizeEmbedModule("unknown-evil")).toBe("python");

    expect(normalizeEmbedTheme("dark")).toBe("dark");
    expect(normalizeEmbedTheme("hc-light")).toBe("hc-light");
    expect(normalizeEmbedTheme("hc-dark")).toBe("hc-dark");
    expect(normalizeEmbedTheme("high-contrast")).toBe("high-contrast");
    expect(normalizeEmbedTheme("neon")).toBeNull();

    expect(normalizeEmbedHeight("500")).toBe("500px");
    expect(normalizeEmbedHeight("320px")).toBe("320px");
    expect(normalizeEmbedHeight("50px")).toBe("120px");
    expect(normalizeEmbedHeight("9999px")).toBe("2400px");
    expect(normalizeEmbedHeight("calc(100vh)")).toBe("420px");

    expect(resolveExpandedEmbedHeight(800)).toBe("680px");
    expect(resolveExpandedEmbedHeight(500)).toBe("480px");
    expect(resolveExpandedEmbedHeight(5000)).toBe("2400px");
    expect(resolveExpandedEmbedHeight(0)).toBe("680px");

    expect(
      normalizeEmbedOrigin("https://embed.ide.luisen-gym.de/e/sql", "https://fallback.local"),
    ).toBe("https://embed.ide.luisen-gym.de");
    expect(
      normalizeEmbedOrigin("javascript:alert(1)", "https://fallback.local"),
    ).toBe("https://fallback.local");
  });

  it("encodes inline code state and builds canonical /e/:module iframe URLs", () => {
    expect(defaultFilePathForModule("java")).toBe("Main.java");
    expect(defaultFilePathForModule("sql")).toBe("query.sql");

    const encoded = encodeInlineCodeState("sql", "SELECT 1;");
    expect(encoded.startsWith("v1.")).toBe(true);

    const inlineUrl = buildEmbedIframeUrl({
      origin: "https://embed.ide.luisen-gym.de",
      moduleKind: "sql",
      parentOrigin: "https://docs.luisen-gym.de",
      theme: "dark",
      inlineCode: "SELECT 1;",
    });
    const parsedInline = new URL(inlineUrl);
    expect(parsedInline.pathname).toBe("/e/sql");
    expect(parsedInline.searchParams.get("parentOrigin")).toBe(
      "https://docs.luisen-gym.de",
    );
    expect(parsedInline.searchParams.get("theme")).toBe("dark");
    expect(parsedInline.hash.startsWith("#s=v1.")).toBe(true);

    const templateUrl = buildEmbedIframeUrl({
      origin: "https://embed.ide.luisen-gym.de",
      moduleKind: "sql",
      parentOrigin: "https://docs.luisen-gym.de",
      template: "q1-db/instahub-u1",
      inlineCode: "SELECT 'fallback';",
    });
    const parsedTpl = new URL(templateUrl);
    expect(parsedTpl.searchParams.get("template")).toBe("q1-db/instahub-u1");
    // The page's own code is the fallback when the template cannot be loaded.
    expect(decodeEmbedHashState(parsedTpl.hash)?.files).toEqual([
      { path: "query.sql", content: "SELECT 'fallback';" },
    ]);

    const stageUrl = new URL(
      buildEmbedIframeUrl({
        origin: "https://embed.ide.luisen-gym.de",
        moduleKind: "Stage",
        parentOrigin: "https://docs.luisen-gym.de",
        demo: "grid",
      }),
    );
    expect(stageUrl.pathname).toBe("/e/stage");
    expect(stageUrl.searchParams.get("demo")).toBe("grid");
  });

  it("preserves subpaths and targets embed.html?module=<mod> in Static Mode (#164)", () => {
    expect(
      normalizeEmbedBaseUrl("https://org.github.io/informatik-werkstatt", "https://fallback.local/"),
    ).toBe("https://org.github.io/informatik-werkstatt/");
    expect(
      normalizeEmbedBaseUrl(
        "https://org.github.io/informatik-werkstatt/loader.js",
        "https://fallback.local/",
      ),
    ).toBe("https://org.github.io/informatik-werkstatt/");
    expect(
      normalizeEmbedBaseUrl("javascript:alert(1)", "https://org.github.io/schule/index.html"),
    ).toBe("https://org.github.io/schule/");

    const staticSqlUrl = new URL(
      buildEmbedIframeUrl({
        origin: "https://org.github.io/informatik-werkstatt/",
        moduleKind: "sql",
        parentOrigin: "https://moodle.schule.de",
        theme: "dark",
        inlineCode: "SELECT 42;",
        staticMode: true,
      }),
    );
    expect(staticSqlUrl.origin).toBe("https://org.github.io");
    expect(staticSqlUrl.pathname).toBe("/informatik-werkstatt/embed.html");
    expect(staticSqlUrl.searchParams.get("module")).toBe("sql");
    expect(staticSqlUrl.searchParams.get("parentOrigin")).toBe("https://moodle.schule.de");
    expect(staticSqlUrl.searchParams.get("theme")).toBe("dark");
    expect(staticSqlUrl.hash.startsWith("#s=v1.")).toBe(true);
  });

  it("emits tiny apps/web/dist/loader.js (<= 6 KB raw, <= 2.5 KB gzip) with zero innerHTML/eval", () => {
    expect(existsSync(LOADER_PATH)).toBe(true);
    expect(existsSync(LOADER_MAP_PATH)).toBe(true);

    const rawBytes = statSync(LOADER_PATH).size;
    const content = readFileSync(LOADER_PATH, "utf8");
    const gzipBytes = gzipSync(Buffer.from(content, "utf8")).byteLength;

    expect(rawBytes).toBeLessThanOrEqual(6144);
    expect(gzipBytes).toBeLessThanOrEqual(2560);

    // Hidden sourcemap invariant.
    expect(content).not.toContain("//# sourceMappingURL=");

    // Zero innerHTML, zero eval, zero auth/cookie leakage.
    expect(content).not.toContain("innerHTML");
    expect(content).not.toContain("eval(");
    expect(content).not.toContain("new Function");
    expect(content).not.toContain("__Host-oide_sid");
    expect(content).not.toContain("dev-login");
    expect(content).toContain("oide-embed");
  });
});
