import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SqlEquivalenceGradeReport, SqlEquivalenceRequest } from "../equivalence/grader.js";

export interface IsolatedSqlGraderOptions {
  /** Hard SIGKILL timeout in milliseconds. @default 2000 */
  readonly timeoutMs?: number;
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

export interface SqlEngineDistPaths {
  readonly distDir: string;
  readonly lockdownPath: string;
  readonly workerEntryPath: string;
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
 * Executes SQL equivalence grading inside a hardened, isolated Node 26 child process:
 * - `--permission` + `--allow-fs-read=<distDir>`
 * - `--disallow-code-generation-from-strings`
 * - `--import <dist/lockdown/grader-lockdown.mjs>`
 * - Parent `SIGKILL` timeout watchdog + Linux `/proc/<pid>/status` `VmRSS` OOM watchdog.
 */
export function runIsolatedSqlGrader(
  request: SqlEquivalenceRequest,
  options?: IsolatedSqlGraderOptions,
): Promise<IsolatedSqlGraderResult> {
  const start = performance.now();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRssBytes = options?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
  const rssPollIntervalMs = options?.rssPollIntervalMs ?? DEFAULT_RSS_POLL_MS;
  const maxStdoutBytes = clampBytes(options?.maxStdoutBytes, DEFAULT_MAX_STDOUT_BYTES, 1024, 32 * 1024 * 1024);
  const maxStderrBytes = clampBytes(options?.maxStderrBytes, DEFAULT_MAX_STDERR_BYTES, 1024, 4 * 1024 * 1024);
  const { distDir, lockdownPath, workerEntryPath } = resolveSqlEngineDistPaths(options?.distDir);

  return new Promise<IsolatedSqlGraderResult>((resolve) => {
    let settled = false;
    let killedReason: "timeout" | "oom" | "output_limit" | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${distDir}`,
        "--disallow-code-generation-from-strings",
        "--import",
        pathToFileURL(lockdownPath).href,
        workerEntryPath,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const finish = (result: IsolatedSqlGraderResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      clearInterval(rssTimer);
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      killedReason = "timeout";
      child.kill("SIGKILL");
    }, timeoutMs);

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
        message: `Failed to spawn isolated SQL grader: ${err.message}`,
        durationMs: Math.max(0, performance.now() - start),
      });
    });

    child.on("close", (code, signal) => {
      const durationMs = Math.max(0, performance.now() - start);
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

      if (killedReason === "timeout") {
        finish({
          ok: false,
          errorCode: "timeout",
          message: `SQL grader exceeded timeout (${timeoutMs} ms) and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      if (killedReason === "oom") {
        finish({
          ok: false,
          errorCode: "oom",
          message: `SQL grader exceeded memory limit (${maxRssBytes} bytes) and was terminated with SIGKILL.`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      if (killedReason === "output_limit") {
        finish({
          ok: false,
          errorCode: "output_limit",
          message: `SQL grader exceeded stdout limit (${maxStdoutBytes} bytes) and was terminated with SIGKILL.`,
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
          message: `SQL grader exited without output (code=${String(code)}, signal=${String(signal)}).`,
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdoutText) as
          | { readonly ok: true; readonly report: SqlEquivalenceGradeReport }
          | { readonly ok: false; readonly errorCode?: IsolatedSqlGraderErrorCode; readonly message?: string };

        if (parsed.ok) {
          finish({
            ok: true,
            report: parsed.report,
            durationMs,
          });
          return;
        }

        finish({
          ok: false,
          errorCode: parsed.errorCode ?? "crashed",
          message: parsed.message ?? "SQL grader reported an internal error.",
          durationMs,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        });
      } catch (parseErr: unknown) {
        const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        finish({
          ok: false,
          errorCode: "crashed",
          message: `Failed to parse SQL grader output: ${msg}`,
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
