import { performance } from "node:perf_hooks";
import type { DatabaseManager } from "../db/database-manager.js";

export type ShutdownPhase =
  | "intake_freeze"
  | "sse_drain"
  | "requests_and_jobs"
  | "flush_dirty_workspaces"
  | "db_checkpoint_and_close";

export interface ShutdownPhaseResult {
  readonly phase: ShutdownPhase;
  readonly status: "ok" | "error" | "timeout";
  readonly durationMs: number;
  readonly error?: unknown;
}

export interface ShutdownReport {
  readonly completedAt: string;
  readonly totalDurationMs: number;
  readonly phases: readonly ShutdownPhaseResult[];
}

export interface ShutdownPhaseTimeouts {
  readonly drainStreamsMs?: number;
  readonly drainRequestsMs?: number;
  readonly flushDirtyWorkspacesMs?: number;
}

export interface ShutdownCoordinatorOptions {
  readonly dbManager: DatabaseManager;
  readonly onDrainStreams?: () => Promise<void> | void;
  readonly onDrainRequests?: () => Promise<void> | void;
  readonly onFlushDirtyWorkspaces?: () => Promise<void> | void;
  readonly phaseTimeouts?: ShutdownPhaseTimeouts;
  readonly onPhaseError?: (phase: ShutdownPhase, error: unknown) => void;
}

const DEFAULT_DRAIN_STREAMS_MS = 2_000;
const DEFAULT_DRAIN_REQUESTS_MS = 5_000;
const DEFAULT_FLUSH_DIRTY_MS = 5_000;

class PhaseTimeoutError extends Error {
  constructor(phase: ShutdownPhase, timeoutMs: number) {
    super(`Shutdown phase '${phase}' timed out after ${timeoutMs} ms.`);
    this.name = "PhaseTimeoutError";
  }
}

async function runWithTimeout(
  phase: ShutdownPhase,
  fn: (() => Promise<void> | void) | undefined,
  timeoutMs: number,
): Promise<void> {
  if (fn === undefined) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const workPromise = Promise.resolve().then(() => fn());
    if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
      await workPromise;
      return;
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new PhaseTimeoutError(phase, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    });

    await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * 5-Phase Graceful Shutdown Coordinator (total budget <= 20 s):
 *   1. Intake freeze (`isDraining()` flips `true` immediately -> `/health/ready` returns 503).
 *   2. SSE drain (`onDrainStreams`).
 *   3. In-flight HTTP requests & grader job requeue (`onDrainRequests`).
 *   4. Flush dirty workspaces to Git (`onFlushDirtyWorkspaces`, bounded timeout).
 *   5. `dbManager.checkpointTruncate()` + `dbManager.close()` (always executed).
 *
 * Concurrent or repeated `shutdown()` calls share the same promise.
 */
export class ShutdownCoordinator {
  private readonly dbManager: DatabaseManager;
  private readonly onDrainStreams: (() => Promise<void> | void) | undefined;
  private readonly onDrainRequests: (() => Promise<void> | void) | undefined;
  private readonly onFlushDirtyWorkspaces:
    | (() => Promise<void> | void)
    | undefined;
  private readonly drainStreamsMs: number;
  private readonly drainRequestsMs: number;
  private readonly flushDirtyWorkspacesMs: number;
  private readonly onPhaseError:
    | ((phase: ShutdownPhase, error: unknown) => void)
    | undefined;

  private draining = false;
  private shutdownPromise: Promise<ShutdownReport> | null = null;

  constructor(options: ShutdownCoordinatorOptions) {
    this.dbManager = options.dbManager;
    this.onDrainStreams = options.onDrainStreams;
    this.onDrainRequests = options.onDrainRequests;
    this.onFlushDirtyWorkspaces = options.onFlushDirtyWorkspaces;
    this.drainStreamsMs =
      options.phaseTimeouts?.drainStreamsMs ?? DEFAULT_DRAIN_STREAMS_MS;
    this.drainRequestsMs =
      options.phaseTimeouts?.drainRequestsMs ?? DEFAULT_DRAIN_REQUESTS_MS;
    this.flushDirtyWorkspacesMs =
      options.phaseTimeouts?.flushDirtyWorkspacesMs ?? DEFAULT_FLUSH_DIRTY_MS;
    this.onPhaseError = options.onPhaseError;
  }

  isDraining(): boolean {
    return this.draining;
  }

  shutdown(): Promise<ShutdownReport> {
    if (this.shutdownPromise !== null) {
      return this.shutdownPromise;
    }

    // Phase 1: Intake freeze happens synchronously before any await.
    this.draining = true;
    this.shutdownPromise = this.executePhases();
    return this.shutdownPromise;
  }

  private async executePhases(): Promise<ShutdownReport> {
    const totalStartMs = performance.now();
    const phases: ShutdownPhaseResult[] = [
      {
        phase: "intake_freeze",
        status: "ok",
        durationMs: 0,
      },
    ];

    phases.push(
      await this.runPhase("sse_drain", this.onDrainStreams, this.drainStreamsMs),
    );
    phases.push(
      await this.runPhase(
        "requests_and_jobs",
        this.onDrainRequests,
        this.drainRequestsMs,
      ),
    );
    phases.push(
      await this.runPhase(
        "flush_dirty_workspaces",
        this.onFlushDirtyWorkspaces,
        this.flushDirtyWorkspacesMs,
      ),
    );

    // Phase 5: Always checkpoint and close SQLite even if earlier phases failed.
    const dbStartMs = performance.now();
    try {
      if (!this.dbManager.isClosed()) {
        try {
          this.dbManager.checkpointTruncate();
        } finally {
          this.dbManager.close();
        }
      }
      phases.push({
        phase: "db_checkpoint_and_close",
        status: "ok",
        durationMs: performance.now() - dbStartMs,
      });
    } catch (err: unknown) {
      this.reportError("db_checkpoint_and_close", err);
      phases.push({
        phase: "db_checkpoint_and_close",
        status: "error",
        durationMs: performance.now() - dbStartMs,
        error: err,
      });
    }

    return {
      completedAt: new Date().toISOString(),
      totalDurationMs: performance.now() - totalStartMs,
      phases,
    };
  }

  private async runPhase(
    phase: ShutdownPhase,
    fn: (() => Promise<void> | void) | undefined,
    timeoutMs: number,
  ): Promise<ShutdownPhaseResult> {
    const startMs = performance.now();
    try {
      await runWithTimeout(phase, fn, timeoutMs);
      return {
        phase,
        status: "ok",
        durationMs: performance.now() - startMs,
      };
    } catch (err: unknown) {
      this.reportError(phase, err);
      return {
        phase,
        status: err instanceof PhaseTimeoutError ? "timeout" : "error",
        durationMs: performance.now() - startMs,
        error: err,
      };
    }
  }

  private reportError(phase: ShutdownPhase, error: unknown): void {
    try {
      this.onPhaseError?.(phase, error);
    } catch {
      // Never allow an error callback to abort shutdown progression.
    }
  }
}
