import type { ServerResponse } from "node:http";

export interface WorkerSlotQueueOptions {
  /** Workers allowed to run at the same time. */
  readonly maxConcurrent: number;
  /** Callers allowed to wait for a slot. `0` rejects as soon as all slots are taken. */
  readonly maxQueued: number;
  /** Longest time a caller waits before being rejected. */
  readonly maxWaitMs: number;
}

interface Waiter {
  readonly settle: (acquired: boolean) => void;
}

/**
 * Aborts when the client disconnects, so its request can leave the queue. Fastify's
 * `request.signal` does not fit here: it already aborts once the request body has been read.
 */
export function abortOnDisconnect(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  return controller.signal;
}

/**
 * Bounded FIFO in front of the isolated worker processes. A whole class pressing "Prüfen"
 * at once waits briefly instead of being rejected, while both the queue length and the
 * waiting time stay capped so a flood cannot pile up unbounded work.
 */
export class WorkerSlotQueue {
  private activeCount = 0;
  private closed = false;
  /** Insertion-ordered, so the first entry is always the longest-waiting caller. */
  private readonly waiters = new Set<Waiter>();
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly maxWaitMs: number;

  constructor(options: WorkerSlotQueueOptions) {
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent));
    this.maxQueued = Math.max(0, Math.floor(options.maxQueued));
    this.maxWaitMs = Math.max(0, Math.floor(options.maxWaitMs));
  }

  get active(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.waiters.size;
  }

  get max(): number {
    return this.maxConcurrent;
  }

  /**
   * Resolves `true` once a slot is held (pair with `release()`), `false` when rejected or
   * when `signal` aborts while waiting.
   */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted === true) {
      return Promise.resolve(false);
    }
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve(true);
    }
    if (this.waiters.size >= this.maxQueued) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        settle: (acquired) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.waiters.delete(waiter);
          resolve(acquired);
        },
      };
      const onAbort = (): void => waiter.settle(false);
      signal?.addEventListener("abort", onAbort);
      const timer = setTimeout(() => waiter.settle(false), this.maxWaitMs);
      this.waiters.add(waiter);
    });
  }

  /** Hands the slot to the longest-waiting caller, or frees it. */
  release(): void {
    const next = this.waiters.values().next().value;
    if (next !== undefined) {
      next.settle(true);
    } else if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
  }

  /** Rejects all waiting and future callers so shutdown is not held up by the queue. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) {
      waiter.settle(false);
    }
  }
}
