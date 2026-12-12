import { describe, expect, it, vi } from "vitest";
import {
  KEEPALIVE_MAX_BYTES,
  KeepaliveBudgetScheduler,
  type KeepaliveItem,
  type KeepaliveNativeBypassAdapter,
} from "./keepalive-scheduler.js";

function makeItem(
  id: string,
  priority: KeepaliveItem["priority"],
  bodySizeBytes: number,
): KeepaliveItem {
  return {
    id,
    url: `/api/v2/workspaces/ws1/files/${id}`,
    method: "PUT",
    priority,
    body: "x".repeat(bodySizeBytes),
  };
}

describe("KeepaliveBudgetScheduler", () => {
  it("always drops gui_state items, prioritizes exam_code (P1) before practice_code (P2), and enforces the 56 KiB cap", async () => {
    const sentIds: string[] = [];
    const scheduler = new KeepaliveBudgetScheduler({
      headerOverheadBytes: 512,
      sendKeepalive: (item) => {
        sentIds.push(item.id);
      },
    });

    expect(scheduler.maxBytes).toBe(57_344);
    expect(KEEPALIVE_MAX_BYTES).toBe(57_344);

    // Each 25 KiB item + 512 B overhead = 26_112 B.
    // Two items = 52_224 B (<= 57_344 B). Three items = 78_336 B (> 57_344 B).
    const items: KeepaliveItem[] = [
      makeItem("gui_layout", "gui_state", 100),
      makeItem("practice_1", "practice_code", 25_600),
      makeItem("exam_1", "exam_code", 25_600),
      makeItem("practice_2", "practice_code", 25_600),
      makeItem("gui_scroll", "gui_state", 50),
    ];

    const result = await scheduler.flushPagehide(items);

    expect(result.usedNativeBypass).toBe(false);
    expect(result.droppedGuiState.map((i) => i.id)).toEqual([
      "gui_layout",
      "gui_scroll",
    ]);
    // P1 exam_1 MUST go first, followed by practice_1; practice_2 exceeds 56 KiB cap.
    expect(result.sent.map((i) => i.id)).toEqual(["exam_1", "practice_1"]);
    expect(sentIds).toEqual(["exam_1", "practice_1"]);
    expect(result.droppedByBudget.map((i) => i.id)).toEqual(["practice_2"]);
    expect(result.bytesUsed).toBeLessThanOrEqual(KEEPALIVE_MAX_BYTES);
  });

  it("bypasses the 56 KiB browser cap via nativeAdapter when available (still dropping gui_state)", async () => {
    const nativeFlushSpy = vi.fn();
    const browserSendSpy = vi.fn();
    const nativeAdapter: KeepaliveNativeBypassAdapter = {
      isAvailable: () => true,
      flushOnPagehide: nativeFlushSpy,
    };

    const scheduler = new KeepaliveBudgetScheduler({
      nativeAdapter,
      sendKeepalive: browserSendSpy,
    });

    // Total payload > 100 KiB (well above 56 KiB browser cap).
    const items: KeepaliveItem[] = [
      makeItem("gui_state_1", "gui_state", 64),
      makeItem("practice_big", "practice_code", 50_000),
      makeItem("exam_big", "exam_code", 60_000),
    ];

    const result = await scheduler.flushPagehide(items);

    expect(result.usedNativeBypass).toBe(true);
    expect(browserSendSpy).not.toHaveBeenCalled();
    expect(nativeFlushSpy).toHaveBeenCalledTimes(1);
    expect(result.droppedGuiState.map((i) => i.id)).toEqual(["gui_state_1"]);
    expect(result.droppedByBudget).toHaveLength(0);
    expect(result.sent.map((i) => i.id)).toEqual(["exam_big", "practice_big"]);
    expect(result.bytesUsed).toBeGreaterThan(KEEPALIVE_MAX_BYTES);
  });

  it("dispatches all within-budget keepalive requests synchronously before awaiting, and isolates per-item failures", async () => {
    const dispatched: string[] = [];
    let resolveSecond!: () => void;
    const secondPromise = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    const scheduler = new KeepaliveBudgetScheduler({
      sendKeepalive: (item) => {
        dispatched.push(item.id);
        if (item.id === "f1") {
          throw new Error("sync failure on f1");
        }
        return secondPromise;
      },
    });

    const flushPromise = scheduler.flushPagehide([
      makeItem("f1", "exam_code", 100),
      makeItem("f2", "practice_code", 100),
    ]);

    // Both f1 and f2 MUST be synchronously dispatched before any promise settles!
    expect(dispatched).toEqual(["f1", "f2"]);

    resolveSecond();
    const result = await flushPromise;
    expect(result.sent.map((i) => i.id)).toEqual(["f1", "f2"]);
  });
});
