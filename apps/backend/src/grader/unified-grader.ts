import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_START_TIMEOUT_MS,
  executeSqlInLockdown,
  resolveSqlEngineDistPaths,
  runIsolatedSqlGrader,
  watchTimeLimits,
  withCpuLimit,
} from "@oide/sql-engine/grader-node";
import {
  hasJavaDatabase,
  MAX_GRADE_PAYLOAD_BYTES,
  NO_TESTS_DE,
  redactHiddenTestResults,
  resultWithoutTests,
  usesHiddenTests,
  type JavaGradeRequest,
  type NonSqliteGradeRequest,
  type SqlGradeRequest,
  type UnifiedGradeRequest,
  type UnifiedGradeResponse,
  type UnifiedGraderErrorCode,
  type UnifiedGraderTestResult,
} from "./types.js";
import { WorkerSlotQueue } from "./worker-slot-queue.js";

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_QUEUED = 64;
/** Enough for a class of 30 whose programs all run into the 3 s limit, 2.5 s per start included. */
const DEFAULT_MAX_QUEUE_WAIT_MS = 40_000;
const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 100;
const DEFAULT_MAX_RSS_BYTES = 256 * 1024 * 1024; // 256 MiB
const DEFAULT_RSS_POLL_MS = 25;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024; // 64 KiB

const WORKER_WORKSPACE_PACKAGES = [
  "contracts",
  "edu-modules",
  "java-engine",
  "sql-engine",
  "stage",
  "ui",
] as const;

export interface GraderDistPaths {
  readonly backendRoot: string;
  readonly backendDistDir: string;
  readonly workerEntryPath: string;
  readonly javaSqlWorkerEntryPath: string;
  readonly repoRoot: string;
  readonly readAllowList: readonly string[];
}

export interface UnifiedGraderServiceOptions {
  /** Maximum concurrent grading worker child processes. @default 4 */
  readonly maxConcurrent?: number;
  /** Maximum grading requests waiting for a worker slot. @default 64 */
  readonly maxQueued?: number;
  /** Longest wait for a worker slot in ms before `grader_busy`. @default 40000 */
  readonly maxQueueWaitMs?: number;
  /** Default time for the program itself in ms before SIGKILL, without starting the worker. @default 3000 */
  readonly defaultTimeoutMs?: number;
  /** Hard upper bound on the time for the program itself in ms. @default 5000 */
  readonly maxTimeoutMs?: number;
  /** Time for starting a worker in ms before SIGKILL; the result is then `crashed`. @default 10000 */
  readonly startTimeoutMs?: number;
  /** Maximum Linux VmRSS in bytes before SIGKILL. @default 268435456 (256 MiB) */
  readonly maxRssBytes?: number;
  /** Polling interval for Linux `/proc/<pid>/status` VmRSS check. @default 25 */
  readonly rssPollIntervalMs?: number;
  /** Maximum stdout bytes buffered from worker before SIGKILL. @default 524288 (512 KiB) */
  readonly maxStdoutBytes?: number;
  /** Maximum stderr bytes buffered from worker (truncated, no kill). @default 65536 (64 KiB) */
  readonly maxStderrBytes?: number;
  /** Optional override for compiled `worker-entry.js` path. */
  readonly workerEntryPath?: string;
}

/**
 * Resolves the compiled `apps/backend/dist/grader/worker-entry.js` path and the
 * minimal read-only allowlist required by Node 26 `--permission` for ESM resolution
 * of built workspace `dist/` bundles (ZERO `--allow-fs-write`, ZERO `src/` access).
 */
export function resolveGraderDistPaths(workerEntryOverride?: string): GraderDistPaths {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Works identically whether running from `apps/backend/src/grader` (Vitest)
  // or `apps/backend/dist/grader` (production build).
  const backendRoot = path.resolve(currentDir, "../..");
  const backendDistDir = path.join(backendRoot, "dist");
  const workerEntryPath =
    workerEntryOverride ?? path.join(backendDistDir, "grader", "worker-entry.js");
  const javaSqlWorkerEntryPath =
    workerEntryOverride ?? path.join(backendDistDir, "grader", "java-sql-worker-entry.js");
  const repoRoot = path.resolve(backendRoot, "../..");

  const candidates: string[] = [
    backendDistDir,
    path.join(backendRoot, "package.json"),
    path.join(backendRoot, "node_modules"),
    path.join(repoRoot, "node_modules"),
  ];

  for (const pkg of WORKER_WORKSPACE_PACKAGES) {
    const pkgDir = path.join(repoRoot, "packages", pkg);
    candidates.push(
      path.join(pkgDir, "dist"),
      path.join(pkgDir, "package.json"),
      path.join(pkgDir, "node_modules"),
    );
  }

  // Deduplicate while preserving deterministic order; keep existing paths (plus backendDistDir)
  const seen = new Set<string>();
  const readAllowList: string[] = [];
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) {
      continue;
    }
    if (normalized === path.resolve(backendDistDir) || existsSync(normalized)) {
      seen.add(normalized);
      readAllowList.push(normalized);
    }
  }

  return {
    backendRoot,
    backendDistDir,
    workerEntryPath,
    javaSqlWorkerEntryPath,
    repoRoot,
    readAllowList,
  };
}

/**
 * Builds the exact Node 26 3-ring hardened CLI arguments for non-SQLite grader workers:
 * - `--permission`
 * - `--allow-fs-read=<path>` (read-only built `dist/` & package metadata; ZERO `--allow-fs-write`)
 * - `--disallow-code-generation-from-strings` (blocks `eval` & `new Function` at V8 level)
 * - `--no-experimental-sqlite` (physically removes `node:sqlite`)
 * - `--max-semi-space-size`, `--max-old-space-size` (MiB): without them V8 rather grows than cleans up,
 *   and a correct solution can reach the limit for `VmRSS`. A program that keeps on allocating still does.
 */
export function buildHardenedWorkerArgs(
  paths: Pick<GraderDistPaths, "readAllowList" | "workerEntryPath">,
  extraArgs: readonly string[] = [],
): string[] {
  const args: string[] = ["--permission"];
  for (const allowPath of paths.readAllowList) {
    args.push(`--allow-fs-read=${allowPath}`);
  }
  args.push(
    "--disallow-code-generation-from-strings",
    "--no-experimental-sqlite",
    "--max-semi-space-size=8",
    "--max-old-space-size=256",
    ...extraArgs,
    paths.workerEntryPath,
  );
  return args;
}

/**
 * Builds the Node 26 4-layer primordial-lockdown CLI arguments for Java + SQL
 * (`DatabaseConnector`) grader workers ONLY:
 * - `--permission` + read-only `--allow-fs-read` (ZERO `--allow-fs-write`)
 * - `--disallow-code-generation-from-strings`
 * - `--import <grader-lockdown.mjs>` (captures `node:sqlite` into null-prototype `:memory:`
 *   facade with `setAuthorizer` + `limits.attach = 0`, then seals `node:sqlite`, `fs`,
 *   `child_process`, `vm`, `WebAssembly`, and native bindings)
 * - `--max-semi-space-size=8`, `--max-old-space-size=256`
 *
 * Non-DB Java tasks MUST NOT use this function — they stay on `buildHardenedWorkerArgs`
 * with `--no-experimental-sqlite`.
 */
export function buildHardenedJavaSqlWorkerArgs(
  paths: Pick<GraderDistPaths, "readAllowList" | "javaSqlWorkerEntryPath">,
  lockdownPath = resolveSqlEngineDistPaths().lockdownPath,
  extraArgs: readonly string[] = [],
): string[] {
  const args: string[] = ["--permission"];
  for (const allowPath of paths.readAllowList) {
    args.push(`--allow-fs-read=${allowPath}`);
  }
  args.push(
    "--disallow-code-generation-from-strings",
    "--import",
    pathToFileURL(lockdownPath).href,
    "--max-semi-space-size=8",
    "--max-old-space-size=256",
    ...extraArgs,
    paths.javaSqlWorkerEntryPath,
  );
  return args;
}

/**
 * Builds a strictly sanitized minimal environment for grader child processes.
 * Zero secrets or tokens from the parent backend `process.env` are inherited.
 */
export function buildSanitizedWorkerEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PATH: "",
  };
}

/**
 * Reads resident memory (`VmRSS`) in bytes for a Linux process via `/proc/<pid>/status`.
 * Returns `null` on non-Linux hosts or if the process has already exited.
 */
export function readLinuxProcessRssBytes(pid: number): number | null {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    if (match === null || match[1] === undefined) {
      return null;
    }
    return Number.parseInt(match[1], 10) * 1024;
  } catch {
    return null;
  }
}

/**
 * Unified 3-Ring Hardened Node 26 Grader Service across all 5 engines:
 * - `java`, `python`, `blocks`, `automata`: isolated Node 26 child process with
 *   `--permission`, read-only `--allow-fs-read`, `--disallow-code-generation-from-strings`,
 *   `--no-experimental-sqlite`, sanitized `env`, parent `SIGKILL` watchdog for start time, run time
 *   and `VmRSS`, CPU time limit of the operating system (also holds without the parent).
 * - `sql`: strictly delegated to `@oide/sql-engine/grader-node` (4-layer primordial lockdown).
 */
export class UnifiedGraderService {
  private readonly slots: WorkerSlotQueue;
  /** Aborted on `close()`; kills the running workers. */
  private readonly shutdown = new AbortController();
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly maxRssBytes: number;
  private readonly rssPollIntervalMs: number;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly workerEntryOverride: string | undefined;

  constructor(options?: UnifiedGraderServiceOptions) {
    this.slots = new WorkerSlotQueue({
      maxConcurrent: options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      maxQueued: options?.maxQueued ?? DEFAULT_MAX_QUEUED,
      maxWaitMs: options?.maxQueueWaitMs ?? DEFAULT_MAX_QUEUE_WAIT_MS,
    });
    this.maxTimeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.floor(options?.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS),
    );
    this.defaultTimeoutMs = Math.min(
      this.maxTimeoutMs,
      Math.max(MIN_TIMEOUT_MS, Math.floor(options?.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS)),
    );
    this.startTimeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.floor(options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS),
    );
    this.maxRssBytes = Math.max(
      32 * 1024 * 1024,
      Math.floor(options?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES),
    );
    this.rssPollIntervalMs = Math.max(
      10,
      Math.floor(options?.rssPollIntervalMs ?? DEFAULT_RSS_POLL_MS),
    );
    this.maxStdoutBytes = Math.max(
      4 * 1024,
      Math.floor(options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES),
    );
    this.maxStderrBytes = Math.max(
      4 * 1024,
      Math.floor(options?.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES),
    );
    this.workerEntryOverride = options?.workerEntryPath;
  }

  get activeWorkers(): number {
    return this.slots.active;
  }

  get maxConcurrentWorkers(): number {
    return this.slots.max;
  }

  /** Ends running and waiting requests with `grader_busy`, so no worker outlives the server. */
  close(): void {
    this.slots.close();
    this.shutdown.abort();
  }

  private clampTimeout(requested?: number): number {
    if (typeof requested !== "number" || !Number.isFinite(requested)) {
      return this.defaultTimeoutMs;
    }
    return Math.min(this.maxTimeoutMs, Math.max(MIN_TIMEOUT_MS, Math.floor(requested)));
  }

  /**
   * `signal` gives up a waiting request; a worker that already runs is not interrupted.
   * With an `account`, the fair-share rules of `WorkerSlotQueue` apply.
   */
  async grade(
    request: UnifiedGradeRequest,
    signal?: AbortSignal,
    account?: string,
  ): Promise<UnifiedGradeResponse> {
    // Hard pre-spawn payload size cap (defense-in-depth for all engines including SQL)
    const payloadBytes = Buffer.byteLength(JSON.stringify(request), "utf8");
    if (payloadBytes > MAX_GRADE_PAYLOAD_BYTES) {
      return {
        ok: false,
        engine: request.engine,
        passed: false,
        summary: "Die Grader-Anfrage überschreitet das zulässige Größenlimit (1 MiB).",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        durationMs: 0,
        errorCode: "payload_too_large",
        errorMessage: `Grade payload exceeds limit of ${MAX_GRADE_PAYLOAD_BYTES} bytes.`,
      };
    }

    const busy: UnifiedGradeResponse = {
      ok: false,
      engine: request.engine,
      passed: false,
      summary: "Grader ist derzeit ausgelastet. Bitte kurz warten und erneut versuchen.",
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      tests: [],
      durationMs: 0,
      errorCode: "grader_busy",
      errorMessage: "No grader worker slot became available.",
    };
    if (!(await this.slots.acquire(signal, account))) {
      return busy;
    }

    try {
      const response =
        request.engine === "sql"
          ? await this.gradeSql(request)
          : hasJavaDatabase(request)
            ? await this.gradeJavaWithSql(request)
            : await this.gradeNonSqlite(request);
      if (response.errorCode === "crashed" && this.shutdown.signal.aborted) {
        return busy;
      }

      // Final defense-in-depth redaction pass on parent side
      const tests = redactHiddenTestResults(response.tests);
      return {
        ...response,
        tests,
        ...(response.errorMessage !== undefined && usesHiddenTests(request)
          ? { errorMessage: response.summary }
          : {}),
      };
    } finally {
      this.slots.release(account);
    }
  }

  private async gradeSql(request: SqlGradeRequest): Promise<UnifiedGradeResponse> {
    const timeoutMs = this.clampTimeout(request.timeoutMs);

    if (
      request.referenceSql !== undefined &&
      request.datasets !== undefined &&
      request.datasets.length > 0
    ) {
      const iso = await runIsolatedSqlGrader(
        {
          referenceSql: request.referenceSql,
          studentSql: request.studentSql,
          datasets: request.datasets,
          ...(request.orderSensitive !== undefined
            ? { orderSensitive: request.orderSensitive }
            : {}),
          ...(request.columnAliasInsensitive !== undefined
            ? { columnAliasInsensitive: request.columnAliasInsensitive }
            : {}),
          ...(request.profile !== undefined ? { profile: request.profile } : {}),
          ...(request.maxRows !== undefined ? { maxRows: request.maxRows } : {}),
          ...(request.filePath !== undefined ? { filePath: request.filePath } : {}),
        },
        {
          timeoutMs,
          startTimeoutMs: this.startTimeoutMs,
          maxRssBytes: this.maxRssBytes,
          maxStdoutBytes: this.maxStdoutBytes,
          maxStderrBytes: this.maxStderrBytes,
          signal: this.shutdown.signal,
        },
      );

      if (!iso.ok) {
        return {
          ok: false,
          engine: "sql",
          passed: false,
          summary: `SQL-Grader abgebrochen (${iso.errorCode}).`,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          tests: [],
          durationMs: Math.round(iso.durationMs),
          errorCode: iso.errorCode,
          errorMessage: iso.message,
        };
      }

      if (iso.report.datasets.some((ds) => ds.hidden && ds.referenceFailed === true)) {
        return {
          ok: false,
          engine: "sql",
          passed: false,
          summary: "Ungültiger versteckter Test.",
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          tests: [],
          durationMs: Math.round(iso.durationMs),
          errorCode: "hidden_tests_invalid",
        };
      }

      const rawTests: UnifiedGraderTestResult[] = iso.report.datasets.map((ds) => {
        if (ds.hidden) {
          return {
            name: "Versteckter Test",
            hidden: true,
            passed: ds.passed,
          };
        }
        return {
          name: ds.name,
          hidden: false,
          passed: ds.passed,
          status: ds.passed ? "passed" : "failed",
          ...(ds.passed ? {} : { message: ds.messageDe }),
          durationMs: Math.round(ds.durationMs),
        };
      });

      const tests = redactHiddenTestResults(rawTests);
      const totalTests = tests.length;
      const passedTests = tests.filter((t) => t.passed).length;
      const failedTests = totalTests - passedTests;

      return {
        ok: true,
        engine: "sql",
        passed: iso.report.passed,
        summary: `${passedTests} von ${totalTests} SQL-Datensätzen bestanden.`,
        totalTests,
        passedTests,
        failedTests,
        tests,
        ...(iso.report.diagnostics.length > 0
          ? {
              diagnostics: iso.report.diagnostics.map((d) => ({
                severity:
                  d.severity === "error" || d.severity === "warning" ? d.severity : "info",
                message: d.messageDe,
              })),
            }
          : {}),
        durationMs: Math.round(iso.durationMs),
      };
    }

    // Without a reference solution, only find out whether the query runs.
    const exec = await executeSqlInLockdown(
      {
        sql: request.studentSql,
        seedSql: request.seedSql ?? "",
        profile: request.profile ?? "abitur-nrw",
        maxRows: request.maxRows ?? 200,
        includeSteps: false,
        includeSchema: false,
      },
      {
        timeoutMs,
        startTimeoutMs: this.startTimeoutMs,
        maxRssBytes: this.maxRssBytes,
        maxStdoutBytes: this.maxStdoutBytes,
        maxStderrBytes: this.maxStderrBytes,
        signal: this.shutdown.signal,
      },
    );

    if (!exec.ok) {
      return {
        ok: false,
        engine: "sql",
        passed: false,
        summary: `SQL-Ausführung abgebrochen (${exec.errorCode}).`,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        durationMs: Math.round(exec.durationMs),
        errorCode: exec.errorCode,
        errorMessage: exec.message,
      };
    }

    const { error, rowCount } = exec.payload.result;
    return resultWithoutTests("sql", {
      summary:
        error === undefined
          ? `Deine Abfrage läuft ohne Fehler (${rowCount} ${rowCount === 1 ? "Zeile" : "Zeilen"}). ${NO_TESTS_DE}`
          : "Deine Abfrage enthält einen Fehler.",
      ...(error !== undefined ? { diagnostics: [{ severity: "error", message: error }] } : {}),
      durationMs: Math.round(exec.durationMs),
    });
  }

  private gradeNonSqlite(request: NonSqliteGradeRequest): Promise<UnifiedGradeResponse> {
    const paths = resolveGraderDistPaths(this.workerEntryOverride);
    return this.spawnHardenedWorker(request, buildHardenedWorkerArgs(paths));
  }

  private gradeJavaWithSql(request: JavaGradeRequest): Promise<UnifiedGradeResponse> {
    const paths = resolveGraderDistPaths(this.workerEntryOverride);
    return this.spawnHardenedWorker(request, buildHardenedJavaSqlWorkerArgs(paths));
  }

  private spawnHardenedWorker(
    request: NonSqliteGradeRequest,
    nodeArgs: readonly string[],
  ): Promise<UnifiedGradeResponse> {
    const start = performance.now();
    const timeoutMs = this.clampTimeout(request.timeoutMs);
    const { startTimeoutMs } = this;
    const limits = { startTimeoutMs, timeoutMs };
    const worker = withCpuLimit(process.execPath, [...nodeArgs], limits);
    const env = buildSanitizedWorkerEnv();

    return new Promise<UnifiedGradeResponse>((resolve) => {
      let settled = false;
      let killedReason: "start_timeout" | "timeout" | "oom" | "output_limit" | null = null;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = spawn(worker.command, worker.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        signal: this.shutdown.signal,
        killSignal: "SIGKILL",
      });

      const finish = (response: UnifiedGradeResponse): void => {
        if (settled) {
          return;
        }
        settled = true;
        stopTimeWatch();
        clearInterval(rssTimer);
        resolve(response);
      };

      const makeError = (
        errorCode: UnifiedGraderErrorCode,
        message: string,
      ): UnifiedGradeResponse => ({
        ok: false,
        engine: request.engine,
        passed: false,
        summary: `Grader-Worker abgebrochen (${errorCode}).`,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        durationMs: Math.max(0, Math.round(performance.now() - start)),
        errorCode,
        errorMessage: message,
      });

      /** The first reason counts: a killed worker can take a while to end. */
      const kill = (reason: NonNullable<typeof killedReason>): void => {
        killedReason ??= reason;
        child.kill("SIGKILL");
      };

      const stopTimeWatch = watchTimeLimits(child, limits, (phase) =>
        kill(phase === "start" ? "start_timeout" : "timeout"),
      );

      const rssTimer = setInterval(() => {
        if (child.pid === undefined) {
          return;
        }
        const rssBytes = readLinuxProcessRssBytes(child.pid);
        if (rssBytes !== null && rssBytes > this.maxRssBytes) {
          kill("oom");
        }
      }, this.rssPollIntervalMs);

      child.stdout.on("data", (chunk: Buffer) => {
        if (killedReason !== null) {
          return;
        }
        if (stdoutBytes + chunk.length > this.maxStdoutBytes) {
          kill("output_limit");
          return;
        }
        stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes >= this.maxStderrBytes) {
          return;
        }
        const remaining = this.maxStderrBytes - stderrBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stderrBytes += slice.length;
        stderrChunks.push(slice);
      });

      child.on("error", (err: Error) => {
        finish(makeError("crashed", `Hardened grader worker failed: ${err.message}`));
      });

      child.on("close", (code, signal) => {
        const durationMs = Math.max(0, Math.round(performance.now() - start));
        // Without the empty line that reports the start.
        const stdoutText = Buffer.concat(stdoutChunks).toString("utf8").trim();
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

        // V8 reports the full heap first and then needs time to end, so the time limit may come second.
        if (
          (killedReason === null || killedReason === "timeout") &&
          stdoutText.length === 0 &&
          stderrText.includes("JavaScript heap out of memory")
        ) {
          finish(makeError("oom", "Grader worker reached the heap limit of V8 and ended itself."));
          return;
        }

        if (killedReason === "start_timeout") {
          finish(
            makeError(
              "crashed",
              `Grader worker did not start within ${startTimeoutMs} ms and was terminated with SIGKILL.`,
            ),
          );
          return;
        }

        if (killedReason === "timeout") {
          finish(
            makeError(
              "timeout",
              `Grader worker exceeded timeout (${timeoutMs} ms) and was terminated with SIGKILL.`,
            ),
          );
          return;
        }

        if (killedReason === "oom") {
          finish(
            makeError(
              "oom",
              `Grader worker exceeded VmRSS memory limit (${this.maxRssBytes} bytes) and was terminated with SIGKILL.`,
            ),
          );
          return;
        }

        if (killedReason === "output_limit") {
          finish(
            makeError(
              "output_limit",
              `Grader worker exceeded stdout limit (${this.maxStdoutBytes} bytes) and was terminated with SIGKILL.`,
            ),
          );
          return;
        }

        if (stdoutText.length === 0) {
          finish(
            makeError(
              "crashed",
              `Grader worker exited without output (code=${String(code)}, signal=${String(signal)})${stderrText.length > 0 ? `: ${stderrText.slice(0, 300)}` : ""}`,
            ),
          );
          return;
        }

        try {
          const parsed = JSON.parse(stdoutText) as UnifiedGradeResponse;
          finish({
            ...parsed,
            durationMs,
          });
        } catch (parseErr: unknown) {
          const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          finish(makeError("crashed", `Failed to parse grader worker JSON output: ${msg}`));
        }
      });

      child.stdin.on("error", () => {
        // Ignore EPIPE if child was terminated early
      });
      child.stdin.end(JSON.stringify(request));
    });
  }
}
