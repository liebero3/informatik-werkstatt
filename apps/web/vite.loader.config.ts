import { resolve } from "node:path";
import { defineConfig } from "vite";

const isStaticMode = process.env.OIDE_STATIC_MODE === "1";

/**
 * Standalone zero-dependency build for `<oide-embed>` (`apps/web/dist/loader.js`
 * or `apps/web/dist-static/loader.js` in static mode), served on Zone 3 (cookieless).
 */
export default defineConfig({
  define: {
    __OIDE_STATIC_MODE__: JSON.stringify(isStaticMode),
  },
  build: {
    outDir: isStaticMode ? "dist-static" : "dist",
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
