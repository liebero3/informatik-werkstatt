import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Pure ESM packages in this monorepo (plus CodeMirror/Lezer) whose JS modules
 * have no import-time side effects. Marking them side-effect-free for Rolldown
 * allows `ide.html`, `control.html`, and `embed.html` to tree-shake unused barrel
 * re-exports (such as `CodeEditorCm6` from `@oide/ui`) into lazy workshop chunks.
 */
function hasModuleSideEffects(id: string): boolean {
  const normalized = id.replace(/\\/g, "/");
  if (normalized.endsWith(".css")) {
    return true;
  }
  if (
    normalized.includes("/packages/ui/dist/") ||
    normalized.includes("/packages/contracts/dist/") ||
    normalized.includes("/node_modules/@codemirror/") ||
    normalized.includes("/node_modules/@lezer/") ||
    normalized.includes("/node_modules/.pnpm/@codemirror+") ||
    normalized.includes("/node_modules/.pnpm/@lezer+")
  ) {
    return false;
  }
  return true;
}

export default defineConfig({
  base: "/",
  worker: {
    format: "es",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Isolate MIT sql.js asm.js runtime into a lazy worker-only chunk so
              // java-exec.worker-*.js, java-*.js, sql-*.js, and ide.html stay well
              // below strict bundle-budget ceilings (#163).
              name: "browser-sqlite",
              test: /(?:\/node_modules\/(?:\.pnpm\/)?sql\.js|\/browser-sqlite\.js$)/,
              priority: 30,
            },
          ],
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: "hidden",
    target: "es2024",
    rolldownOptions: {
      treeshake: {
        moduleSideEffects: hasModuleSideEffects,
      },
      input: {
        ide: resolve(import.meta.dirname, "ide.html"),
        control: resolve(import.meta.dirname, "control.html"),
        embed: resolve(import.meta.dirname, "embed.html"),
        sandbox: resolve(import.meta.dirname, "sandbox.html"),
      },
      output: {
        codeSplitting: {
          groups: [
            {
              // `editor-document` is a Preact context shared by the shell and the editor. Otherwise it
              // joins `codemirror`, which ide.html then loads eagerly.
              name: "preact",
              test: /\/node_modules\/(?:\.pnpm\/)?preact|\/packages\/ui\/dist\/editor\/editor-document\.js$/,
              priority: 30,
            },
            {
              name: "typebox",
              test: /\/node_modules\/(?:\.pnpm\/)?typebox/,
              priority: 25,
            },
            {
              name: "codemirror",
              test: /(?:@codemirror|@lezer|style-mod|w3c-keyname|crelt|\/packages\/ui\/dist\/editor\/)/,
              priority: 20,
            },
            {
              // Shared by the bug-report schema in every zone. Without its own group it is
              // merged into `stage-core`, which ide.html and control.html then load eagerly.
              name: "stage-protocol",
              test: /\/packages\/contracts\/dist\/stage-protocol\.js$/,
              priority: 16,
            },
            {
              name: "stage-core",
              test: /\/packages\/stage\/dist\//,
              priority: 15,
            },
          ],
        },
      },
    },
  },
});
