import { describe, expect, it } from "vitest";
import { runWeek2Benchmarks } from "./week2-benchmarks.js";

describe("Week-2 Hardware Benchmark Gate", () => {
  it("runs Quicksort 10k, BST 5k, and 100-Sprite 600-tick loop with verified checksums", () => {
    const results = runWeek2Benchmarks();
    expect(results).toHaveLength(3);

    for (const r of results) {
      const mops = (r.opsPerSec / 1_000_000).toFixed(2);
      console.log(
        `[week2-bench] ${r.name}: ${r.elapsedMs.toFixed(2)} ms | ${r.opsExecuted.toLocaleString("en-US")} ops | ${mops} Mops/s | liveObjects=${r.liveObjects} | gcCycles=${r.gcCycles} | verified=${r.verified}`,
      );
      expect(r.verified).toBe(true);
      expect(r.opsExecuted).toBeGreaterThan(0);
      expect(r.elapsedMs).toBeGreaterThan(0);
    }
  });
});
