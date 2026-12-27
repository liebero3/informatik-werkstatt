/**
 * Persistent Warm OpenJDK 25 Differential Oracle Client (strictly dev/test-only!).
 *
 * NEVER imported by production bundles (`apps/backend`, `apps/web`, or
 * `packages/java-engine` production exports).
 *
 * Spawns a single persistent JVM (`OracleWorker.java`) speaking NDJSON over
 * stdin/stdout and compiles/executes each test case 100% in-memory.
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Time limit for starting the oracle and for each test that runs a real JVM, which takes several
 * seconds on a busy machine. Vitest does not pass a `describe` timeout on to its hooks.
 */
export const ORACLE_TIMEOUT_MS = 30_000;

export interface OracleSourceFile {
  readonly name: string;
  readonly source: string;
}

export interface OracleRequest {
  readonly files: readonly OracleSourceFile[];
  readonly mainClass?: string;
  /** Target Java release: `"21"` for standard/Abitur, `"25"` for JEP 512 compact source. */
  readonly release?: "21" | "25";
  readonly timeoutMs?: number;
}

export interface OracleResponse {
  readonly id: string;
  readonly compiled: boolean;
  readonly diagnostics: readonly string[];
  readonly stdout: string;
  readonly exception: string | null;
  readonly exceptionMessage: string | null;
  readonly elapsedMs: number;
}

interface ResolvedJdk {
  readonly javaBin: string;
  readonly javacBin: string;
  readonly majorVersion: number;
}

let cachedJdk: ResolvedJdk | null | undefined;

function tryExec(bin: string, args: readonly string[]): string | null {
  try {
    return execFileSync(bin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

function parseJavacMajor(versionText: string): number {
  const m = /javac\s+(\d+)/.exec(versionText);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

export function resolveLocalJdk(): ResolvedJdk | null {
  if (cachedJdk !== undefined) return cachedJdk;

  const candidates: { javaBin: string; javacBin: string }[] = [];

  // 1. Prefer mise-managed JDK if available
  const miseJava = tryExec("mise", ["which", "java"]);
  const miseJavac = tryExec("mise", ["which", "javac"]);
  if (miseJava && miseJavac) {
    candidates.push({ javaBin: miseJava, javacBin: miseJavac });
  }

  // 2. Fallback to PATH
  candidates.push({ javaBin: "java", javacBin: "javac" });

  for (const cand of candidates) {
    const ver = tryExec(cand.javacBin, ["-version"]);
    if (ver) {
      const major = parseJavacMajor(ver);
      if (major >= 21) {
        cachedJdk = { javaBin: cand.javaBin, javacBin: cand.javacBin, majorVersion: major };
        return cachedJdk;
      }
    }
  }

  cachedJdk = null;
  return null;
}

export function isJavaOracleAvailable(): boolean {
  return resolveLocalJdk() !== null;
}

export class WarmJavaOracle {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  private classDir: string | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    string,
    { resolve: (res: OracleResponse) => void; reject: (err: Error) => void }
  >();

  async start(): Promise<void> {
    if (this.proc !== null) return;
    const jdk = resolveLocalJdk();
    if (jdk === null) {
      throw new Error("OpenJDK 21+/25 javac not available on this machine");
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const workerJava = resolve(here, "OracleWorker.java");
    const classDir = mkdtempSync(join(tmpdir(), "oide-java-oracle-"));
    this.classDir = classDir;

    execFileSync(jdk.javacBin, ["--release", "21", "-d", classDir, workerJava], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: ORACLE_TIMEOUT_MS,
    });

    // Fixed language: `String.format` otherwise follows the system (decimal comma in German).
    const proc = spawn(
      jdk.javaBin,
      ["-Duser.language=en", "-Duser.country=US", "-cp", classDir, "OracleWorker"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc = proc;

    const rl = createInterface({ input: proc.stdout });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as OracleResponse & { fatal?: string };
        if (parsed.fatal) {
          for (const entry of this.pending.values()) {
            entry.reject(new Error(`OracleWorker fatal: ${parsed.fatal}`));
          }
          this.pending.clear();
          return;
        }
        const entry = this.pending.get(parsed.id);
        if (entry) {
          this.pending.delete(parsed.id);
          entry.resolve(parsed);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const entry of this.pending.values()) {
          entry.reject(new Error(`OracleWorker invalid JSON (${msg}): ${trimmed}`));
        }
        this.pending.clear();
      }
    });

    proc.on("exit", (code) => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`OracleWorker exited unexpectedly with code ${code ?? -1}`));
      }
      this.pending.clear();
      this.proc = null;
    });
  }

  async runCase(req: OracleRequest): Promise<OracleResponse> {
    if (this.proc === null) {
      await this.start();
    }
    const id = String(this.nextId++);
    const payload = JSON.stringify({
      id,
      release: req.release ?? "21",
      mainClass: req.mainClass ?? "Main",
      timeoutMs: req.timeoutMs ?? 3000,
      files: req.files,
    });

    return new Promise<OracleResponse>((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.proc!.stdin.write(`${payload}\n`, "utf8");
    });
  }

  async stop(): Promise<void> {
    if (this.rl !== null) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc !== null) {
      const proc = this.proc;
      this.proc = null;
      proc.stdin.end();
      proc.kill("SIGTERM");
    }
    if (this.classDir !== null) {
      try {
        rmSync(this.classDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      this.classDir = null;
    }
  }
}
