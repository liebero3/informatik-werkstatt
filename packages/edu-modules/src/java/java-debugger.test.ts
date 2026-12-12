import { describe, expect, it } from "vitest";
import {
  buildJavaSourceIndex,
  buildJavaWatchTimeline,
  continueJavaDebugSession,
  extractSourcePreviewLines,
  startJavaDebugSession,
  stepJavaDebugBack,
  stepJavaDebugForward,
} from "./java-debugger.js";

describe("Java source-line debugger & change highlights (Issue #121)", () => {
  it("starts at the first user source line in a loop, tracks variable changes, watch history, and steps back cleanly", () => {
    const source = `void main() {
  int summe = 0;
  for (int i = 1; i <= 4; i++) {
    summe = summe + i;
  }
  IO.println("Summe = " + summe);
}
`;

    const started = startJavaDebugSession({
      source,
      uri: "ws:///Main.java",
      compilationMode: "compact_source",
    });

    expect(started.ok).toBe(true);
    expect(started.session).not.toBeNull();
    const session = started.session!;
    const first = session.steps[0]!;

    // Must start in user main(), NOT halted at step 15 in $entry!
    expect(first.halted).toBe(false);
    expect(first.isInternalVmFrame).toBe(false);
    expect(first.line).toBe(2);

    // Step forward through the loop until completion
    let sawSummeChange = false;
    for (let k = 0; k < 40 && !session.vm.isHalted; k += 1) {
      const rec = stepJavaDebugForward(session);
      if (rec.variableDiffs.some((v) => v.name === "summe" && v.status === "changed")) {
        sawSummeChange = true;
      }
    }

    expect(sawSummeChange).toBe(true);
    expect(session.runtime?.getStdout()).toContain("Summe = 10");

    // Watch timeline for `summe` captures progression over multiple steps
    const watch = buildJavaWatchTimeline(session.steps, session.currentIndex, "summe");
    expect(watch.length).toBeGreaterThanOrEqual(2);
    expect(watch.some((entry) => entry.changed)).toBe(true);

    // Stepping backward restores an earlier step with its previous change
    const beforeBackIdx = session.currentIndex;
    const prev = stepJavaDebugBack(session);
    expect(prev).not.toBeNull();
    expect(session.currentIndex).toBe(beforeBackIdx - 1);
  });

  it("tracks Queue & object operations and highlights affected heap objects", () => {
    const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> warte = new Queue<>();
    warte.enqueue("Jan");
    warte.enqueue("Kim");
    warte.dequeue();
    System.out.println(warte.front());
  }
}
`;

    const started = startJavaDebugSession({
      source,
      uri: "ws:///Main.java",
      compilationMode: "standard",
    });

    expect(started.ok).toBe(true);
    const session = started.session!;
    expect(session.steps[0]?.halted).toBe(false);
    expect(session.steps[0]?.displayMethodName).toContain("main");

    let sawHeapCreated = false;
    let sawHeapChangedOrOrphaned = false;
    for (let k = 0; k < 40 && !session.vm.isHalted; k += 1) {
      const rec = stepJavaDebugForward(session);
      if (rec.heapDiffs.some((h) => h.kind === "created")) {
        sawHeapCreated = true;
      }
      if (rec.heapDiffs.some((h) => h.kind === "changed" || h.kind === "orphaned")) {
        sawHeapChangedOrOrphaned = true;
      }
    }

    expect(sawHeapCreated).toBe(true);
    expect(sawHeapChangedOrOrphaned).toBe(true);
    expect(session.runtime?.getStdout().trim()).toBe("Kim");
  });

  it("steps into user method calls and supports pausing at a breakpoint", () => {
    const source = `public class Main {
  static int doppelt(int x) {
    int ergebnis = x * 2;
    return ergebnis;
  }

  public static void main(String[] args) {
    int a = 7;
    int b = doppelt(a);
    System.out.println(b);
  }
}
`;

    const index = buildJavaSourceIndex(source);
    expect(index.methodsByQualified.has("Main.doppelt")).toBe(true);
    expect(index.methodsByQualified.has("Main.main")).toBe(true);

    const started = startJavaDebugSession({
      source,
      uri: "ws:///Main.java",
      compilationMode: "standard",
    });
    expect(started.ok).toBe(true);
    const session = started.session!;

    // Continue with breakpoint on line 3 (`int ergebnis = x * 2;`)
    const paused = continueJavaDebugSession(session, {
      breakpoints: new Set([3]),
    });
    expect(paused.displayMethodName).toContain("doppelt");
    expect(paused.line).toBe(3);
    expect(paused.halted).toBe(false);

    // Continue to end
    const ended = continueJavaDebugSession(session);
    expect(ended.halted).toBe(true);
    expect(session.runtime?.getStdout().trim()).toBe("14");
  });

  it("extracts compact mobile source preview lines around the active debug line", () => {
    const preview = extractSourcePreviewLines("a\nb\nc\nd", 2, new Set([2, 3]), 1);
    expect(preview).toEqual([
      { lineNumber: 1, text: "a", isActive: false, hasBreakpoint: false },
      { lineNumber: 2, text: "b", isActive: true, hasBreakpoint: true },
      { lineNumber: 3, text: "c", isActive: false, hasBreakpoint: true },
    ]);
  });
});
