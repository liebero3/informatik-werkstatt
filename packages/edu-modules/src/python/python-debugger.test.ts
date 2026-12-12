import { describe, expect, it } from "vitest";
import { runPython } from "./vm.js";
import {
  buildPythonWatchTimeline,
  diffPythonTraceAt,
  extractPythonSourcePreviewLines,
  findNextPythonBreakpointIndex,
} from "./python-debugger.js";

describe("Python source-line debugger helpers (Issue #121)", () => {
  it("tracks loop variable changes, watch history, and breakpoints across Python trace frames", () => {
    const source = `def doppelt(x):
    return x * 2

summe = 0
for i in range(1, 5):
    summe = summe + doppelt(i)
print(summe)
`;

    const res = runPython(source, { trace: true });
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("20");
    expect(res.trace.length).toBeGreaterThan(3);

    // Stepwise start begins at frame 0 (first source line), not the end!
    const firstFrame = res.trace[0]!;
    expect(firstFrame.line).toBeGreaterThanOrEqual(1);

    // Breakpoint on line 6 (`summe = summe + doppelt(i)`) stops before end
    const bpIndex = findNextPythonBreakpointIndex(res.trace, 0, new Set([6]));
    expect(bpIndex).toBeGreaterThan(0);
    expect(bpIndex).toBeLessThan(res.trace.length - 1);
    expect(res.trace[bpIndex]?.line).toBe(6);

    // Variable diff detects `summe` changing across frames (even across calls to `doppelt`)
    let sawSummeChanged = false;
    for (let i = 1; i < res.trace.length; i += 1) {
      const diffs = diffPythonTraceAt(res.trace, i);
      if (diffs.some((d) => d.name === "summe" && d.status === "changed")) {
        sawSummeChanged = true;
      }
    }
    expect(sawSummeChanged).toBe(true);

    // Watch timeline captures `summe` progression
    const watch = buildPythonWatchTimeline(res.trace, res.trace.length - 1, "summe");
    expect(watch.length).toBeGreaterThanOrEqual(2);
    expect(watch.some((w) => w.changed)).toBe(true);
    expect(watch[watch.length - 1]?.value).toBe("20");
  });

  it("extracts compact mobile source preview lines with active and breakpoint flags", () => {
    const preview = extractPythonSourcePreviewLines("x = 1\ny = 2\nprint(x + y)", 2, new Set([2]), 1);
    expect(preview).toEqual([
      { lineNumber: 1, text: "x = 1", isActive: false, hasBreakpoint: false },
      { lineNumber: 2, text: "y = 2", isActive: true, hasBreakpoint: true },
      { lineNumber: 3, text: "print(x + y)", isActive: false, hasBreakpoint: false },
    ]);
  });
});
