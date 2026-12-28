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
 * Bounded queue in front of the isolated worker processes. A whole class pressing "Prüfen"
 * at once waits briefly instead of being rejected, while both the queue length and the
 * waiting time stay capped so a flood cannot pile up unbounded work.
 *
 * Callers that name their `account` share the slots fairly: each account holds one slot and
 * waits for one more at most, a newer request replaces the waiting one, and free slots go
 * round the accounts in turn. Callers without an account are served first-come, first-served.
 */
export class WorkerSlotQueue {
  private activeCount = 0;
  private closed = false;
  /** Accounts that hold a slot. */
  private readonly running = new Set<string>();
  /** By account (a symbol if there is none), in the order in which they get a slot. */
  private readonly waiters = new Map<string | symbol, Waiter>();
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
   * Resolves `true` once a slot is held (pair with `release()` for the same `account`), `false`
   * when rejected, replaced by a newer request of the account or when `signal` aborts while waiting.
   */
  acquire(signal?: AbortSignal, account?: string): Promise<boolean> {
    if (this.closed || signal?.aborted === true) {
      return Promise.resolve(false);
    }
    const key = account ?? Symbol();
    if (this.activeCount < this.maxConcurrent && this.mayRun(key)) {
      this.take(key);
      return Promise.resolve(true);
    }
    const replaced = this.waiters.get(key);
    if (replaced === undefined && this.waiters.size >= this.maxQueued) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        settle: (acquired) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (this.waiters.get(key) === waiter) {
            this.waiters.delete(key);
          }
          resolve(acquired);
        },
      };
      const onAbort = (): void => waiter.settle(false);
      signal?.addEventListener("abort", onAbort);
      const timer = setTimeout(() => waiter.settle(false), this.maxWaitMs);
      // Keeps the place in the queue when it replaces a waiting request.
      this.waiters.set(key, waiter);
      replaced?.settle(false);
    });
  }

  /** Frees the slot and hands it to the next account that has none. */
  release(account?: string): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (account !== undefined) {
      this.running.delete(account);
      // It had its turn, so its next request goes behind those of all other accounts.
      const waiting = this.waiters.get(account);
      if (waiting !== undefined) {
        this.waiters.delete(account);
        this.waiters.set(account, waiting);
      }
    }
    for (const [key, waiter] of this.waiters) {
      if (this.mayRun(key)) {
        this.take(key);
        waiter.settle(true);
        return;
      }
    }
  }

  private mayRun(key: string | symbol): boolean {
    return typeof key === "symbol" || !this.running.has(key);
  }

  private take(key: string | symbol): void {
    this.activeCount += 1;
    if (typeof key === "string") {
      this.running.add(key);
    }
  }

  /** Rejects all waiting and future callers so shutdown is not held up by the queue. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters.values()]) {
      waiter.settle(false);
    }
  }
}
