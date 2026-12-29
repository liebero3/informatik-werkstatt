/**
 * Hardened Node 26 Java + SQL grader worker entrypoint.
 *
 * Spawned by `UnifiedGraderService` ONLY when a Java grading request includes a task
 * database (`databaseSchemaSql` / `databaseSeedSql`), with:
 * - `--permission` + strict read-only `--allow-fs-read` (ZERO `--allow-fs-write`)
 * - `--disallow-code-generation-from-strings`
 * - `--import <@oide/sql-engine/dist/lockdown/grader-lockdown.mjs>` (4-layer primordial
 *   `node:sqlite` lockdown: `Object.create(null)` frozen `:memory:` facade, `limits.attach = 0`,
 *   `setAuthorizer`, blocked `import("node:sqlite")` & `process.getBuiltinModule("node:sqlite")`,
 *   disabled `WebAssembly` & native bindings)
 * - Sanitized minimal `env` (ZERO inherited backend secrets)
 * - Parent-side `SIGKILL` wall-clock + `VmRSS` memory + stdout/stderr + OS CPU watchdogs
 *
 * Non-SQLite Java tasks NEVER spawn this entrypoint — they continue running on
 * `worker-entry.js` with `--no-experimental-sqlite`.
 */

import type { ManagedJUnitDatabasePort } from "@oide/java-engine";
import { createSqliteJavaDatabasePort } from "@oide/sql-engine/java-bridge";
import { gradeJavaCore } from "./java-grader-core.js";
import type { JavaGradeRequest, UnifiedGradeResponse } from "./types.js";

const MAX_STDIN_BYTES = 2 * 1024 * 1024; // 2 MiB

async function readBoundedStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of process.stdin) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(String(rawChunk), "utf8");
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`Grader stdin payload exceeded limit of ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function buildManagedSqlitePort(request: JavaGradeRequest): ManagedJUnitDatabasePort {
  try {
    const rawPort = createSqliteJavaDatabasePort({
      ...(request.databaseSchemaSql !== undefined ? { schemaSql: request.databaseSchemaSql } : {}),
      ...(request.databaseSeedSql !== undefined ? { seedSql: request.databaseSeedSql } : {}),
      ...(request.databaseReadOnly !== undefined
        ? { readOnlyAfterSeed: request.databaseReadOnly }
        : {}),
    });

    return {
      port: {
        executeStatement: (sql: string) => rawPort.executeStatement(sql),
        // Per-connector close is enforced in `DatabaseConnector.java`; underlying handle
        // is always closed deterministically in `dispose()` after the test/run ends.
        close: () => {},
      },
      dispose: () => rawPort.close(),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      port: {
        executeStatement: () => ({
          ok: false,
          errorMessage: `Seed-SQL-Fehler: ${msg}`,
        }),
        close: () => {},
      },
      dispose: () => {},
    };
  }
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  try {
    const raw = await readBoundedStdin(MAX_STDIN_BYTES);
    const request = JSON.parse(raw) as JavaGradeRequest;

    // Report worker start before touching untrusted learner code (`watchTimeLimits`).
    await new Promise<void>((resolve) => process.stdout.write("\n", () => resolve()));

    if (request.engine !== "java") {
      const invalid: UnifiedGradeResponse = {
        ok: false,
        engine: "java",
        passed: false,
        summary: "Ungültige Java+SQL-Grader-Anfrage.",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        errorCode: "invalid_request",
        errorMessage: `Expected engine 'java', received '${String((request as { engine?: unknown }).engine)}'.`,
      };
      process.stdout.write(`${JSON.stringify(invalid)}\n`);
      return;
    }

    const response = gradeJavaCore(request, startedAt, {
      createDatabasePort: () => buildManagedSqlitePort(request),
    });

    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const fallback: UnifiedGradeResponse = {
      ok: false,
      engine: "java",
      passed: false,
      summary: "Interner Fehler im Java+SQL-Grader-Worker.",
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      tests: [],
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      errorCode: "crashed",
      errorMessage: msg,
    };
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
    process.exitCode = 1;
  }
}

void main();
