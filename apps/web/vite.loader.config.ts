import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Standalone zero-dependency build for `<oide-embed>` (`apps/web/dist/loader.js`),
 * served on Zone 3 (`GET /loader.js`, cookieless).
 */
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: "hidden",
    target: "es2024",
    lib: {
      entry: resolve(import.meta.dirname, "src/entries/loader.ts"),
      name: "OideEmbedLoader",
      formats: ["iife"],
      fileName: () => "loader.js",
    },
  },
});
