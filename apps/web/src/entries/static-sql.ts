/**
 * Dedicated lazy-loaded bridge for browser SQLite-WASM (`sql.js`) inside `@oide/web`.
 *
 * MUST ONLY be loaded via dynamic `import("./static-sql.js")` when SQL or Java+SQL
 * executes client-side — NEVER statically imported by `ide.tsx`, `embed.tsx`,
 * `control.tsx`, or `sandbox.ts` so entry bundle budgets remain untouched.
 *
 * Emits `sql-wasm-browser.wasm` as an external static asset via Vite `?url` so the
 * `.wasm` binary stays strictly outside all JS chunks.
 */

import sqlWasmAssetUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import {
  INSTAHUB_SEED_SQL,
  createBrowserJavaDatabasePort,
  executeBrowserSql,
  type BrowserJavaDatabasePortOptions,
  type BrowserSqlExecuteRequest,
  type JavaDatabasePort,
} from "@oide/edu-modules/sql-wasm";
import type { SqlExecuteResponse } from "@oide/edu-modules/sql";

export { INSTAHUB_SEED_SQL };

/** Resolves the absolute URL of the emitted `sql-wasm-browser.wasm` asset (worker-safe). */
export function getStaticSqlWasmUrl(): string {
  if (typeof window !== "undefined" && typeof window.location?.href === "string") {
    try {
      return new URL(sqlWasmAssetUrl, window.location.href).href;
    } catch {
      return sqlWasmAssetUrl;
    }
  }
  return sqlWasmAssetUrl;
}

/** Executes a SQL query client-side via lazy-loaded `sql.js` WebAssembly. */
export async function executeStaticSql(
  request: Omit<BrowserSqlExecuteRequest, "wasmUrl">,
): Promise<SqlExecuteResponse> {
  return executeBrowserSql({
    ...request,
    wasmUrl: getStaticSqlWasmUrl(),
  });
}

/** Creates a browser SQLite-WASM `JavaDatabasePort` for Java+SQL (`DatabaseConnector`). */
export async function createStaticJavaDatabasePort(
  options: Omit<BrowserJavaDatabasePortOptions, "wasmUrl"> = {},
): Promise<JavaDatabasePort> {
  return createBrowserJavaDatabasePort({
    ...options,
    wasmUrl: getStaticSqlWasmUrl(),
  });
}
