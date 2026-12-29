import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  executeSqlInLockdown,
  resolveSqlEngineDistPaths,
  runIsolatedSqlGrader,
  type IsolatedSqlGraderOptions,
} from "./runner.js";

const ENDLESS_SQL =
  "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT max(n) FROM r;";

/** Both ways to run SQL of learners; each returns the error code or "ok". */
const WAYS = {
  executeSqlInLockdown: async (sql: string, options: IsolatedSqlGraderOptions) => {
    const res = await executeSqlInLockdown({ sql, seedSql: "" }, options);
    return res.ok ? (res.payload.result.error ?? "ok") : res.errorCode;
  },
  runIsolatedSqlGrader: async (sql: string, options: IsolatedSqlGraderOptions) => {
    const res = await runIsolatedSqlGrader(
      {
        referenceSql: "SELECT 1 AS x;",
        studentSql: sql,
        datasets: [{ name: "visible", seedSql: "" }],
        profile: "sqlite-standard",
      },
      options,
    );
    return res.ok ? (res.report.passed ? "ok" : "failed") : res.errorCode;
  },
};

describe.each(Object.entries(WAYS))("Time limits of %s", (_name, run) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-sql-start-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A copy of the built engine whose workers run `code` before anything else. */
  const engineWith = (name: string, code: string): string => {
    const distDir = path.join(dir, name, "dist");
    cpSync(resolveSqlEngineDistPaths().distDir, distDir, { recursive: true });
    writeFileSync(path.join(dir, name, "package.json"), JSON.stringify({ type: "module" }));
    const { workerEntryPath, executeWorkerEntryPath } = resolveSqlEngineDistPaths(distDir);
    for (const entry of [workerEntryPath, executeWorkerEntryPath]) {
      cpSync(entry, entry.replace(/\.js$/u, "-real.js"));
      const real = `./${path.basename(entry, ".js")}-real.js`;
      writeFileSync(entry, `${code}\nawait import(${JSON.stringify(real)});\n`);
    }
    return distDir;
  };

  it("counts the limit from the start signal of the worker", async () => {
    const options = {
      distDir: engineWith("slow", "await new Promise((resolve) => setTimeout(resolve, 2_500));"),
      timeoutMs: 2_000,
      startTimeoutMs: 60_000,
    };
    expect(await run("SELECT 1 AS x;", options)).toBe("ok");
    expect(await run(ENDLESS_SQL, options)).toBe("timeout");
  }, 60_000);

  it("kills a worker that never reports", async () => {
    const distDir = engineWith("silent", "await new Promise(() => setInterval(() => {}, 1_000));");
    expect(await run("SELECT 1 AS x;", { distDir, startTimeoutMs: 300 })).toBe("crashed");
  }, 30_000);
});
