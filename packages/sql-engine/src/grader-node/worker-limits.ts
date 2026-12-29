import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

/**
 * Longest time for starting a worker process and loading its engine. That takes well under a
 * second normally, but several seconds on a very busy server.
 */
export const DEFAULT_START_TIMEOUT_MS = 10_000;

export interface WorkerTimeLimits {
  /** From the start of the process until the worker reports that it begins with the program. */
  readonly startTimeoutMs: number;
  /** From that report on. */
  readonly timeoutMs: number;
}

/** The main thread plus the four helper threads V8 uses at most. */
const MAX_BUSY_THREADS = 5;

/**
 * Wraps a worker command so that the operating system ends the process once it has used too much
 * CPU time. The parent normally kills a worker after its time limits; this limit also holds when
 * the parent crashed and when an endless loop blocks the worker's own event loop. It covers both
 * time limits with all threads busy, so it never fires before the parent does.
 *
 * `exec` replaces the shell, so the child's PID and streams are those of the worker. Windows has
 * no such limit; there the command stays as it is.
 */
export function withCpuLimit(
  command: string,
  args: readonly string[],
  limits: WorkerTimeLimits,
): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === "win32") {
    return { command, args };
  }
  const cpuSeconds =
    Math.ceil((limits.startTimeoutMs + limits.timeoutMs) / 1000) * MAX_BUSY_THREADS;
  return {
    command: "/bin/sh",
    args: ["-c", `ulimit -t ${cpuSeconds}; exec "$0" "$@"`, command, ...args],
  };
}

/**
 * Calls `onExceeded` when the worker does not start in time or runs too long. The first output of
 * the worker starts the run limit: workers write an empty line before they touch any code of
 * learners. All later output is ignored here, so that code can neither stop nor restart the clock.
 *
 * Returns a function that ends the watch.
 */
export function watchTimeLimits(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  limits: WorkerTimeLimits,
  onExceeded: (phase: "start" | "run") => void,
): () => void {
  let timer = setTimeout(() => onExceeded("start"), limits.startTimeoutMs);
  const onFirstOutput = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => onExceeded("run"), limits.timeoutMs);
  };
  child.stdout.once("data", onFirstOutput);
  return () => {
    clearTimeout(timer);
    child.stdout.off("data", onFirstOutput);
  };
}
