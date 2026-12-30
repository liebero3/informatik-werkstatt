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
 * Measurements after #166 (stage engines no longer eager in ide.html and control.html):
 * - ide.html     + refs: 414,927 B raw | 113,942 B gz
 * - control.html + refs: 279,758 B raw |  72,489 B gz
 * - embed.html   + refs: 128,875 B raw |  34,847 B gz
 * - sandbox.html + refs:   3,858 B raw |   2,190 B gz -> hard Zone-4 ceiling: <= 4 KiB (4,096 B) raw
 * - loader.js          :   5,042 B raw |   2,035 B gz -> keep embed loader ultra-lightweight (<= 5 KiB raw)
 *
 * The freed ~100 KB raw / ~30 KB gz are the headroom reserved for the blocks roadmap (#165).
 */
const ZONE_BUNDLE_BUDGETS: readonly ZoneBundleBudget[] = [
  {
    entryHtml: "ide.html",
    maxRawBytes: 520_000,
    maxGzipBytes: 150_000,
    note: "Zone 1 IDE shell (post-#57 lazy-loading ceiling <= 150 KB gzip)",
  },
  {
    entryHtml: "control.html",
    maxRawBytes: 400_000,
    maxGzipBytes: 115_000,
    note: "Zone 2 Control/Cockpit (post-#57 lazy StruktogrammRenderer)",
  },
  {
    entryHtml: "embed.html",
    maxRawBytes: 145_000,
    maxGzipBytes: 42_000,
    note: "Zone 3 Embed shell (post-#57 lazy sql/stage separation)",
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

const WORKSHOP_CHUNK_MAX_GZIP_BYTES = 250 * 1024;

/**
 * Error messages from two `@oide/stage` engines. They survive minification, so they reveal
 * eagerly loaded engine code no matter which chunk name it ends up in.
 */
const STAGE_ENGINE_MARKERS = [
  "Failed to acquire 2D rendering context from canvas.",
  "GridWorld has no actors defined.",
] as const;

/**
 * Minification-proof markers for the Blocks editor UI and Blocks VM (`vm.ts`).
 * Zone 2 (`control.html` and ALL its transitive lazy chunks) must never pull these in (#158).
 */
const BLOCKS_EDITOR_AND_VM_MARKERS = [
  "Blöcke-Steuerung",
  "Block-Vorlage auswählen",
  "Ziffernblock",
  "BlocksRuntimeLimitError",
  "Standard-Gitter",
] as const;

/** Unique marker of the slim read-only Zone-2 Blocks renderer (`BlocksRenderer.tsx`). */
const BLOCKS_READONLY_RENDERER_MARKER = "Blockprogramm (schreibgeschützt)";

function extractReferencedAssetPaths(html: string): string[] {
  const matches = [...html.matchAll(/(?:src|href)="\.?\/(assets\/[^"]+)"/g)];
  return [...new Set(matches.map((m) => m[1] ?? "").filter((p) => p.length > 0))];
}

/**
 * Recursively collects all JS/CSS assets reachable from the given built asset paths,
 * following both static `import` statements and Vite's `__vite__mapDeps` dynamic
 * import lists so zone isolation checks cover transitive lazy chunks as well.
 */
function collectTransitiveChunkAssetPaths(startAssetPaths: readonly string[]): string[] {
  const queue = [...startAssetPaths];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const relPath = queue.shift()!;
    if (visited.has(relPath)) {
      continue;
    }
    const absPath = join(DIST_DIR, relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    visited.add(relPath);

    if (!relPath.endsWith(".js")) {
      continue;
    }
    const content = readFileSync(absPath, "utf8");

    // Static and dynamic relative imports: `./chunk-XYZ.js`
    for (const match of content.matchAll(/["']\.\/([A-Za-z0-9_.-]+\.(?:js|css))["']/g)) {
      const next = `assets/${match[1]}`;
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
    // Vite preload map entries: `"assets/chunk-XYZ.js"`
    for (const match of content.matchAll(/["'](assets\/[A-Za-z0-9_.-]+\.(?:js|css))["']/g)) {
      const next = match[1]!;
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }

  return [...visited];
}

/**
 * Recursively collects ONLY statically imported JS/CSS assets reachable from `startAssetPaths`
 * (ignoring dynamic `import(...)` and Vite's `__vite__mapDeps` lazy preload maps).
 */
function collectStaticChunkAssetPaths(startAssetPaths: readonly string[]): string[] {
  const queue = [...startAssetPaths];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const relPath = queue.shift()!;
    if (visited.has(relPath)) {
      continue;
    }
    const absPath = join(DIST_DIR, relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    visited.add(relPath);

    if (!relPath.endsWith(".js")) {
      continue;
    }
    const content = readFileSync(absPath, "utf8");

    // Static ES imports/re-exports (`from"./chunk.js"`) and side-effect imports (`import"./chunk.js"`).
    for (const pattern of [
      /\bfrom\s*["']\.\/([A-Za-z0-9_.-]+\.(?:js|css))["']/g,
      /\bimport\s*["']\.\/([A-Za-z0-9_.-]+\.(?:js|css))["']/g,
    ]) {
      for (const match of content.matchAll(pattern)) {
        const next = `assets/${match[1]}`;
        if (!visited.has(next)) {
          queue.push(next);
        }
      }
    }
  }

  return [...visited];
}

function collectTransitiveAssetPaths(entryHtml: string): string[] {
  const html = readFileSync(join(DIST_DIR, entryHtml), "utf8");
  return collectTransitiveChunkAssetPaths(extractReferencedAssetPaths(html));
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
      (f) =>
        !f.startsWith("modulepreload-polyfill-") &&
        !f.startsWith("rolldown-runtime-") &&
        statSync(join(ASSETS_DIR, f)).size >= 128,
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

      const transitive = collectTransitiveAssetPaths(nonIdeHtml);
      for (const relPath of transitive) {
        expect(relPath).not.toContain(".worker-");
      }
    }
  });

  it("keeps Zone 4 sandbox bootstrap minimal (<= 4 KB JS) and free of forbidden tokens", () => {
    const sandboxHtml = readFileSync(join(DIST_DIR, "sandbox.html"), "utf8");
    const refs = extractReferencedAssetPaths(sandboxHtml).filter((r) => r.endsWith(".js"));
    expect(refs.length).toBeGreaterThan(0);

    let totalJsBytes = 0;
    for (const ref of refs) {
      totalJsBytes += statSync(join(DIST_DIR, ref)).size;
    }
    expect(totalJsBytes).toBeLessThanOrEqual(4096);

    const transitive = collectTransitiveAssetPaths("sandbox.html");
    for (const relPath of transitive) {
      const content = readFileSync(join(DIST_DIR, relPath), "utf8");
      expect(content).not.toContain("/api/v2/auth");
      expect(content).not.toContain("cockpit");
      expect(content).not.toContain("exam_quarantine");
    }
  });

  it("keeps Zone 3 embed assets (including ALL transitive lazy chunks) free of auth, cockpit, and exam code", () => {
    const transitive = collectTransitiveAssetPaths("embed.html");
    expect(transitive.length).toBeGreaterThan(0);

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

    for (const ref of transitive) {
      const content = readFileSync(join(DIST_DIR, ref), "utf8");
      for (const token of forbiddenTokens) {
        expect(content, `Zone 3 transitive asset ${ref} must not contain "${token}"`).not.toContain(
          token,
        );
      }
    }
  });

  it("lazy-loads all 7 workshops without eager preloads and keeps control.html free of struktolab/editor", () => {
    const ideRefs = extractReferencedAssetPaths(readFileSync(join(DIST_DIR, "ide.html"), "utf8"));
    const forbiddenIdeEagerPrefixes = [
      "assets/java-",
      "assets/python-",
      "assets/sql-",
      "assets/blocks-",
      "assets/web-",
      "assets/automata-",
      "assets/struktogramm-",
      "assets/codemirror-",
      "assets/stdlib-",
      "assets/StageViewport-",
    ];
    for (const ref of ideRefs) {
      for (const prefix of forbiddenIdeEagerPrefixes) {
        expect(
          ref.startsWith(prefix),
          `ide.html must not eagerly preload ${ref}`,
        ).toBe(false);
      }
    }

    const controlRefs = extractReferencedAssetPaths(
      readFileSync(join(DIST_DIR, "control.html"), "utf8"),
    );
    for (const ref of controlRefs) {
      expect(ref.startsWith("assets/struktogramm-")).toBe(false);
      expect(ref.startsWith("assets/StruktogrammRenderer-")).toBe(false);
      expect(ref.startsWith("assets/blocks-")).toBe(false);
      expect(ref.startsWith("assets/BlocksRenderer-")).toBe(false);
      expect(ref.startsWith("assets/renderer-")).toBe(false);
      expect(ref.startsWith("assets/codemirror-")).toBe(false);
    }

    // Puzzle styles (#148) travel with the lazy blocks chunk, never with an entry page
    const blocksCss = readdirSync(ASSETS_DIR).filter(
      (f) =>
        f.endsWith(".css") && readFileSync(join(ASSETS_DIR, f), "utf8").includes(".oide-blk-tree"),
    );
    expect(blocksCss).toHaveLength(1);
    for (const ref of [...ideRefs, ...controlRefs]) {
      expect(ref, "blocks styles must stay lazy").not.toBe(`assets/${blocksCss[0]}`);
    }

    // Name-independent check for #166: the engine code itself must stay out of eager chunks
    const allJs = readdirSync(ASSETS_DIR)
      .filter((f) => f.endsWith(".js"))
      .map((f) => readFileSync(join(ASSETS_DIR, f), "utf8"));
    for (const marker of STAGE_ENGINE_MARKERS) {
      expect(
        allJs.some((content) => content.includes(marker)),
        `stage engine marker "${marker}" no longer exists in the build; pick a new one`,
      ).toBe(true);
      for (const ref of [...ideRefs, ...controlRefs]) {
        expect(
          readFileSync(join(DIST_DIR, ref), "utf8").includes(marker),
          `${ref} is loaded eagerly but contains stage engine code (#166)`,
        ).toBe(false);
      }
    }

    // Verify control.html transitive graph NEVER pulls the 775 KB struktolab/editor,
    // NEVER pulls the Blocks editor or Blocks VM (`BlocksWorkspaceView` / `runBlocksProgram`),
    // and NEVER pulls any `@oide/stage` engine — only the slim read-only renderers (#158).
    for (const marker of BLOCKS_EDITOR_AND_VM_MARKERS) {
      expect(
        allJs.some((content) => content.includes(marker)),
        `blocks editor/VM marker "${marker}" no longer exists in the build; pick a new one`,
      ).toBe(true);
    }
    const controlTransitive = collectTransitiveAssetPaths("control.html");
    let controlHasReadOnlyBlocksRenderer = false;
    for (const ref of controlTransitive) {
      const isStruktogrammEditorChunk =
        ref.startsWith("assets/struktogramm-") && !ref.startsWith("assets/struktogramm-doc-");
      expect(
        isStruktogrammEditorChunk,
        `control.html transitive graph must not pull editor chunk ${ref}`,
      ).toBe(false);
      expect(
        ref.startsWith("assets/blocks-") && ref.endsWith(".js"),
        `control.html transitive graph must not pull full blocks workshop chunk ${ref}`,
      ).toBe(false);
      if (ref.endsWith(".js")) {
        const content = readFileSync(join(DIST_DIR, ref), "utf8");
        expect(
          content,
          `control.html transitive asset ${ref} must not contain struktolab-editor`,
        ).not.toContain("struktolab-editor");
        for (const marker of BLOCKS_EDITOR_AND_VM_MARKERS) {
          expect(
            content,
            `control.html transitive asset ${ref} must not contain blocks editor/VM marker "${marker}" (#158)`,
          ).not.toContain(marker);
        }
        for (const marker of STAGE_ENGINE_MARKERS) {
          expect(
            content,
            `control.html transitive asset ${ref} must not contain stage engine marker "${marker}" (#158)`,
          ).not.toContain(marker);
        }
        if (content.includes(BLOCKS_READONLY_RENDERER_MARKER)) {
          controlHasReadOnlyBlocksRenderer = true;
          expect(
            controlRefs.includes(ref),
            `BlocksReadOnlyRenderer chunk ${ref} must be lazy, never eagerly referenced by control.html`,
          ).toBe(false);
        }
      }
    }
    expect(
      controlHasReadOnlyBlocksRenderer,
      "control.html transitive lazy chunks must include the slim BlocksReadOnlyRenderer (#158)",
    ).toBe(true);

    // Verify the lazy blocks workshop chunk never pulls struktolab/renderer or struktolab/editor
    // statically — the Struktogramm tab (#170) must keep StruktogrammRenderer strictly dynamic
    // and must NEVER reach struktolab/editor even transitively.
    for (const marker of ["struktolab-editor", "struktolab-renderer"] as const) {
      expect(
        allJs.some((content) => content.includes(marker)),
        `struktolab marker "${marker}" no longer exists in the build; pick a new one`,
      ).toBe(true);
    }

    const blocksWorkshopChunks = readdirSync(ASSETS_DIR).filter(
      (f) => f.startsWith("blocks-") && f.endsWith(".js"),
    );
    expect(blocksWorkshopChunks.length).toBeGreaterThanOrEqual(1);
    const blocksStartPaths = blocksWorkshopChunks.map((chunk) => `assets/${chunk}`);
    const blocksStatic = collectStaticChunkAssetPaths(blocksStartPaths);
    const blocksStaticSet = new Set(blocksStatic);
    const blocksTransitive = collectTransitiveChunkAssetPaths(blocksStartPaths);

    for (const ref of blocksStatic) {
      expect(
        ref.startsWith("assets/StruktogrammRenderer-") ||
          ref.startsWith("assets/struktogramm-doc-") ||
          ref.startsWith("assets/struktogramm-"),
        `blocks static import graph must not eagerly pull Struktogramm chunk ${ref} (#170)`,
      ).toBe(false);
      if (ref.endsWith(".js")) {
        const content = readFileSync(join(DIST_DIR, ref), "utf8");
        expect(
          content,
          `blocks static asset ${ref} must not contain struktolab-renderer (#170)`,
        ).not.toContain("struktolab-renderer");
        expect(
          content,
          `blocks static asset ${ref} must not contain struktolab-editor (#170)`,
        ).not.toContain("struktolab-editor");
      }
    }

    let blocksHasDynamicStruktogrammRenderer = false;
    for (const ref of blocksTransitive) {
      const isStruktogrammEditorChunk =
        ref.startsWith("assets/struktogramm-") &&
        !ref.startsWith("assets/struktogramm-doc-") &&
        ref.endsWith(".js");
      expect(
        isStruktogrammEditorChunk,
        `blocks transitive graph must never pull struktolab/editor chunk ${ref} (#170)`,
      ).toBe(false);
      if (ref.endsWith(".js")) {
        const content = readFileSync(join(DIST_DIR, ref), "utf8");
        expect(
          content,
          `blocks transitive asset ${ref} must never contain struktolab-editor (#170)`,
        ).not.toContain("struktolab-editor");
        if (content.includes("struktolab-renderer")) {
          blocksHasDynamicStruktogrammRenderer = true;
          expect(
            blocksStaticSet.has(ref),
            `Struktogramm renderer chunk ${ref} must stay dynamically loaded from blocks (#170)`,
          ).toBe(false);
        }
      }
    }
    expect(
      blocksHasDynamicStruktogrammRenderer,
      "blocks transitive lazy chunks must link the dynamic StruktogrammRenderer chunk (#170)",
    ).toBe(true);

    // Verify embed.html does not eagerly preload sql or stage views
    const embedRefs = extractReferencedAssetPaths(
      readFileSync(join(DIST_DIR, "embed.html"), "utf8"),
    );
    for (const ref of embedRefs) {
      expect(ref.startsWith("assets/sql-")).toBe(false);
      expect(ref.startsWith("assets/StageViewport-")).toBe(false);
      expect(ref.startsWith("assets/codemirror-")).toBe(false);
    }

    // Verify each individual workshop chunk stays <= 250 KiB gzip (#57)
    const assetFiles = readdirSync(ASSETS_DIR);
    for (const prefix of [
      "java-",
      "python-",
      "sql-",
      "blocks-",
      "web-",
      "automata-",
      "struktogramm-",
    ]) {
      const matching = assetFiles.filter((f) => f.startsWith(prefix) && f.endsWith(".js"));
      expect(matching.length, `expected lazy workshop chunk for ${prefix}*.js`).toBeGreaterThanOrEqual(1);
      for (const chunk of matching) {
        const measured = measureFileBytes(join(ASSETS_DIR, chunk));
        expect(
          measured.gzipBytes,
          `workshop chunk ${chunk} (${measured.gzipBytes} B gz) exceeded 250 KiB gzip budget`,
        ).toBeLessThanOrEqual(WORKSHOP_CHUNK_MAX_GZIP_BYTES);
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
