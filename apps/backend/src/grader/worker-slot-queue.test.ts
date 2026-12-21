import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkerSlotQueue } from "./worker-slot-queue.js";

describe("WorkerSlotQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never exceeds maxConcurrent and serves waiters first-come, first-served", async () => {
    const queue = new WorkerSlotQueue({ maxConcurrent: 2, maxQueued: 10, maxWaitMs: 1_000 });
    const started: number[] = [];
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        expect(await queue.acquire()).toBe(true);
        started.push(i);
        peak = Math.max(peak, queue.active);
        await new Promise((resolve) => setImmediate(resolve));
        queue.release();
      }),
    );
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(2);
    expect(queue.active).toBe(0);
    expect(queue.queued).toBe(0);
  });

  it("rejects at once when the queue is full", async () => {
    const queue = new WorkerSlotQueue({ maxConcurrent: 1, maxQueued: 1, maxWaitMs: 1_000 });
    expect(await queue.acquire()).toBe(true);
    const waiting = queue.acquire();
    expect(await queue.acquire()).toBe(false);
    queue.release();
    expect(await waiting).toBe(true);
  });

  it("rejects after maxWaitMs without leaking the slot", async () => {
    vi.useFakeTimers();
    const queue = new WorkerSlotQueue({ maxConcurrent: 1, maxQueued: 5, maxWaitMs: 500 });
    await queue.acquire();
    const waiting = queue.acquire();
    vi.advanceTimersByTime(500);
    expect(await waiting).toBe(false);
    expect(queue.queued).toBe(0);
    queue.release();
    expect(queue.active).toBe(0);
    expect(await queue.acquire()).toBe(true);
  });

  it("drops an aborted waiter without affecting the slot or the next waiter", async () => {
    const queue = new WorkerSlotQueue({ maxConcurrent: 1, maxQueued: 5, maxWaitMs: 60_000 });
    await queue.acquire();
    const gone = new AbortController();
    const waiting = queue.acquire(gone.signal);
    const next = queue.acquire(new AbortController().signal);
    gone.abort();
    expect(await waiting).toBe(false);
    expect(queue.queued).toBe(1);
    expect(await queue.acquire(gone.signal)).toBe(false);

    queue.release();
    expect(await next).toBe(true);
    expect(queue.active).toBe(1);
    queue.release();
    expect(queue.active).toBe(0);
  });

  it("rejects waiting and new callers on close", async () => {
    const queue = new WorkerSlotQueue({ maxConcurrent: 1, maxQueued: 5, maxWaitMs: 60_000 });
    await queue.acquire();
    const waiting = queue.acquire();
    queue.close();
    expect(await waiting).toBe(false);
    expect(await queue.acquire()).toBe(false);
  });
});
