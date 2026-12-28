import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SqlEquivalenceGradeReport, SqlEquivalenceRequest } from "../equivalence/grader.js";
import type { SqlExecutePayload, SqlExecuteRequest } from "./execute-worker-entry.js";
import { DEFAULT_START_TIMEOUT_MS, watchTimeLimits, withCpuLimit } from "./worker-limits.js";

export interface IsolatedSqlGraderOptions {
  /** Time for the SQL itself in ms before SIGKILL, without starting the worker. @default 2000 */
  readonly timeoutMs?: number;
  /** Time for starting the worker in ms before SIGKILL; the result is then `crashed`. @default 10000 */
  readonly startTimeoutMs?: number;
  /** Maximum resident set size (VmRSS) in bytes before SIGKILL. @default 268435456 (256 MiB) */
  readonly maxRssBytes?: number;
  /** Polling interval for Linux `/proc/<pid>/status` VmRSS check. @default 50 */
  readonly rssPollIntervalMs?: number;
  /** Maximum stdout bytes buffered from worker before SIGKILL. @default 4194304 (4 MiB) */
  readonly maxStdoutBytes?: number;
  /** Maximum stderr bytes buffered from worker (capped, no kill). @default 262144 (256 KiB) */
  readonly maxStderrBytes?: number;
  /** Override path to `@oide/sql-engine` `dist/` directory. */
  readonly distDir?: string;
  /** Kills the worker when aborted; the result is then `crashed`. */
  readonly signal?: AbortSignal;
}

export type IsolatedSqlGraderErrorCode = "timeout" | "oom" | "output_limit" | "crashed";

export type IsolatedSqlGraderResult =
  | {
      readonly ok: true;
      readonly report: SqlEquivalenceGradeReport;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: IsolatedSqlGraderErrorCode;
      readonly message: string;
      readonly durationMs: number;
      readonly stderr?: string;
    };

export type IsolatedSqlExecuteResult =
  | {
      readonly ok: true;
      readonly payload: SqlExecutePayload;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: IsolatedSqlGraderErrorCode;
      readonly message: string;
      readonly durationMs: number;
      readonly stderr?: string;
    };

export interface SqlEngineDistPaths {
  readonly distDir: string;
  readonly lockdownPath: string;
  readonly workerEntryPath: string;
  readonly executeWorkerEntryPath: string;
}

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_RSS_BYTES = 256 * 1024 * 1024;
const DEFAULT_RSS_POLL_MS = 50;
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;

function clampBytes(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Resolves the compiled `dist/` paths for `grader-lockdown.mjs` and `worker-entry.js`
 * consistently whether called from TypeScript sources (Vitest) or compiled JS.
 */
export function resolveSqlEngineDistPaths(distDirOverride?: string): SqlEngineDistPaths {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(currentDir, "../..");
  const distDir = distDirOverride ?? path.join(packageRoot, "dist");
  return {
    distDir,
    lockdownPath: path.join(distDir, "lockdown", "grader-lockdown.mjs"),
    workerEntryPath: path.join(distDir, "grader-node", "worker-entry.js"),
    executeWorkerEntryPath: path.join(distDir, "grader-node", "execute-worker-entry.js"),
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

type RawWorkerResult<TParsed> =
  | { readonly ok: true; readonly data: TParsed; readonly durationMs: number }
  | {
      readonly ok: false;
      readonly errorCode: IsolatedSqlGraderErrorCode;
      readonly message: string;
      readonly durationMs: number;
      readonly stderr?: string;
    };

function spawnLockedDownWorker<TRequest, TParsed>(
  workerEntryPath: string,
  request: TRequest,
  options?: IsolatedSqlGraderOptions,
): Promise<RawWorkerResult<TParsed>> {
  const start = performance.now();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const maxRssBytes = options?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
  const rssPollIntervalMs = options?.rssPollIntervalMs ?? DEFAULT_RSS_POLL_MS;
  const maxStdoutBytes = clampBytes(options?.maxStdoutBytes, DEFAULT_MAX_STDOUT_BYTES, 1024, 32 * 1024 * 1024);
  const maxStderrBytes = clampBytes(options?.maxStderrBytes, DEFAULT_MAX_STDERR_BYTES, 1024, 4 * 1024 * 1024);
  const { distDir, lockdownPath } = resolveSqlEngineDistPaths(options?.distDir);

  return new Promise<RawWorkerResult<TParsed>>((resolve) => {
    let settled = false;
    let killedReason: "start_timeout" | "timeout" | "oom" | "output_limit" | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const worker = withCpuLimit(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${distDir}`,
        "--disallow-code-generation-from-strings",
        "--import",
        pathToFileURL(lockdownPath).href,
        workerEntryPath,
      ],
      { startTimeoutMs, timeoutMs },
    );
    const child = spawn(worker.command, worker.args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      killSignal: "SIGKILL",
    });

    const finish = (result: RawWorkerResult<TParsed>): void => {
      if (settled) {
        return;
      }
      settled = true;
      stopTimeWatch();
      clearInterval(rssTimer);
      resolve(result);
    };

    const stopTimeWatch = watchTimeLimits(child, { startTimeoutMs, timeoutMs }, (phase) => {
      killedReason ??= phase === "start" ? "start_timeout" : "timeout";
      child.kill("SIGKILL");
    });

    const rssTimer = setInterval(() => {
      if (child.pid === undefined) {
        return;
      }
      const rssBytes = readLinuxProcessRssBytes(child.pid);
      if (rssBytes !== null && rssBytes > maxRssBytes) {
        killedReason = "oom";
        child.kill("SIGKILL");
      }
    }, rssPollIntervalMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (killedReason !== null) {
        return;
      }
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        killedReason = "output_limit";
        child.kill("SIGKILL");
        return;
      }
      stdoutBytes += chunk.length;
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxStderrBytes) {
        return;
      }
      const remaining = maxStderrBytes - stderrBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on("error", (err: Error) => {
      finish({
        ok: false,
        errorCode: "crashed",
        message: `Isolated SQL worker failed: ${err.message}`,
        durationMs: Math.max(0, performance.now() - start),
      });
    });

    child.on("close", (code, signal) => {
      const durationMs = Math.max(0, performance.now() - start);
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

      if (killedReason === "start_timeout") {
        finish({
          ok: false,
          errorCode: "crashed",
          message: `SQL worker did not start within ${startTimeoutMs} ms and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      if (killedReason === "timeout") {
        finish({
          ok: false,
          errorCode: "timeout",
          message: `SQL worker exceeded timeout (${timeoutMs} ms) and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      if (killedReason === "oom") {
        finish({
          ok: false,
          errorCode: "oom",
          message: `SQL worker exceeded memory limit (${maxRssBytes} bytes) and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      if (killedReason === "output_limit") {
        finish({
          ok: false,
          errorCode: "output_limit",
          message: `SQL worker exceeded stdout limit (${maxStdoutBytes} bytes) and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (stdoutText.length === 0) {
        finish({
          ok: false,
          errorCode: "crashed",
          message: `SQL worker exited without output (code=${String(code)}, signal=${String(signal)}).`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdoutText) as TParsed;
        finish({
          ok: true,
          data: parsed,
          durationMs,
        });
      } catch (parseErr: unknown) {
        const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        finish({
          ok: false,
          errorCode: "crashed",
          message: `Failed to parse SQL worker output: ${msg}`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child was terminated early
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * Executes SQL equivalence grading inside a hardened, isolated Node 26 child process:
 * - `--permission` + `--allow-fs-read=<distDir>`
 * - `--disallow-code-generation-from-strings`
 * - `--import <dist/lockdown/grader-lockdown.mjs>`
 * - Parent `SIGKILL` watchdog for start and run time + Linux `/proc/<pid>/status` `VmRSS` OOM watchdog.
 */
export async function runIsolatedSqlGrader(
  request: SqlEquivalenceRequest,
  options?: IsolatedSqlGraderOptions,
): Promise<IsolatedSqlGraderResult> {
  const { workerEntryPath } = resolveSqlEngineDistPaths(options?.distDir);
  const raw = await spawnLockedDownWorker<
    SqlEquivalenceRequest,
    | { readonly ok: true; readonly report: SqlEquivalenceGradeReport }
    | { readonly ok: false; readonly errorCode?: IsolatedSqlGraderErrorCode; readonly message?: string }
  >(workerEntryPath, request, options);

  if (!raw.ok) {
    return raw;
  }

  if (raw.data.ok) {
    return {
      ok: true,
      report: raw.data.report,
      durationMs: raw.durationMs,
    };
  }

  return {
    ok: false,
    errorCode: raw.data.errorCode ?? "crashed",
    message: raw.data.message ?? "SQL grader reported an internal error.",
    durationMs: raw.durationMs,
  };
}

/**
 * Executes untrusted SQL interactively (profile diagnostics + ER schema introspection +
 * QueryStepper + query result) inside the same hardened, isolated Node 26 child process
 * (`--permission --disallow-code-generation-from-strings --import grader-lockdown.mjs`).
 */
export async function executeSqlInLockdown(
  request: SqlExecuteRequest,
  options?: IsolatedSqlGraderOptions,
): Promise<IsolatedSqlExecuteResult> {
  const { executeWorkerEntryPath } = resolveSqlEngineDistPaths(options?.distDir);
  const raw = await spawnLockedDownWorker<
    SqlExecuteRequest,
    | { readonly ok: true; readonly payload: SqlExecutePayload }
    | { readonly ok: false; readonly errorCode?: IsolatedSqlGraderErrorCode; readonly message?: string }
  >(executeWorkerEntryPath, request, options);

  if (!raw.ok) {
    return raw;
  }

  if (raw.data.ok) {
    return {
      ok: true,
      payload: raw.data.payload,
      durationMs: raw.durationMs,
    };
  }

  return {
    ok: false,
    errorCode: raw.data.errorCode ?? "crashed",
    message: raw.data.message ?? "SQL execution worker reported an internal error.",
    durationMs: raw.durationMs,
  };
}
