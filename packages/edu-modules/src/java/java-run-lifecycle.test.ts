import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type { JavaRunLimits } from "../workers/index.js";
import { useJavaRunLifecycle, type JavaRunCancelHandle } from "./java-run-lifecycle.js";

type Lifecycle = ReturnType<typeof useJavaRunLifecycle>;

interface HarnessProps {
  readonly sessionKey: string | undefined;
  readonly projectFileIds?: readonly number[];
  readonly runLimits?: JavaRunLimits;
}

function mountLifecycle(initialProps: HarnessProps) {
  const root = { childNodes: [], firstChild: null };
  let props: HarnessProps = initialProps;
  const cancel = vi.fn<() => void>();
  const onSessionReset = vi.fn<() => void>();
  const execClientRef: { current: JavaRunCancelHandle | null } = { current: { cancel } };
  const observedNoticesDuringRender: (string | null)[] = [];
  const state = {} as { current: Lifecycle };

  const View = () => {
    const lifecycle = useJavaRunLifecycle({
      sessionKey: props.sessionKey,
      projectFileIds: props.projectFileIds,
      runLimits: props.runLimits,
      execClientRef,
      onSessionReset,
    });
    state.current = lifecycle;
    observedNoticesDuringRender.push(lifecycle.runLimitNotice);
    return null;
  };

  const show = (tree: ComponentChild) => render(tree, root as unknown as Element);

  act(() => {
    show(h(View, null));
  });

  return {
    get current() {
      return state.current;
    },
    cancel,
    onSessionReset,
    observedNoticesDuringRender,
    rerender(next: HarnessProps) {
      props = next;
      act(() => {
        show(h(View, null));
      });
    },
    unmount() {
      act(() => {
        show(null);
      });
    },
  };
}

let activeHarness: ReturnType<typeof mountLifecycle> | null = null;

afterEach(() => {
  activeHarness?.unmount();
  activeHarness = null;
});

describe("useJavaRunLifecycle (#185)", () => {
  it("clears previous step_limit banner and run outputs when switching Java workspaces", () => {
    const harness = mountLifecycle({
      sessionKey: "ws-task-a",
      runLimits: { stepBudget: 50_000 },
    });
    activeHarness = harness;

    const fakeStagePacket: CommandBatchPacket = {
      kind: "stage:batch",
      runId: 1,
      mode: 1,
      startSeq: 0,
      endSeq: 1,
      ops: new Int32Array([1]),
      floats: new Float32Array([]),
      strings: [],
      anchors: [],
      usedInputsMask: 0,
    };

    act(() => {
      const { appliedLimits } = harness.current.beginRun();
      harness.current.setIsRunning(false);
      harness.current.setExitStatus("step_limit");
      harness.current.setLastSteps(50_000);
      harness.current.setLastRunLimits(appliedLimits);
      harness.current.setStdout("Zwischenergebnis aus Aufgabe A\n");
      harness.current.setStderr("Warnung A\n");
      harness.current.setDiagnostics([
        {
          id: "diag-1",
          code: "J001",
          category: "SYNTAX",
          severity: "warning",
          phase: "parse",
          uri: "ws:///Main.java",
          span: { from: 0, to: 4 },
          lineCol: { start: { line: 1, column: 1 }, end: { line: 1, column: 5 } },
          headline: "Alter Hinweis",
          message: "Alter Hinweis",
          relatedInfo: [],
          quickFixes: [],
          examVisible: true,
          reportable: true,
        },
      ]);
      harness.current.setDiagnosticsSource("class Main {}");
      harness.current.setTrap({
        kind: "RuntimeError",
        message: "Alter Fehler",
        functionId: 0,
        pc: 12,
      });
      harness.current.setTrapLocation({ uri: "ws:///Main.java", line: 7 });
      harness.current.setStagePackets([fakeStagePacket]);
      harness.current.setHasStageOutput(true);
      harness.current.setJunitReport({
        compiled: true,
        diagnostics: [],
        total: 1,
        passed: 0,
        failed: 1,
        durationMs: 12,
        cases: [],
      });
    });

    expect(harness.current.runLimitNotice).toContain("50.000 Schritte");
    harness.observedNoticesDuringRender.length = 0;

    // Switch to another Java assignment with a tighter stepBudget: must never rewrite
    // Task A's warning banner with Task B's limits, not even on the transition render.
    harness.rerender({
      sessionKey: "ws-task-b",
      runLimits: { stepBudget: 1_000 },
    });

    expect(harness.observedNoticesDuringRender.every((notice) => notice === null)).toBe(true);
    expect(harness.current.runLimitNotice).toBeNull();
    expect(harness.current.exitStatus).toBe("idle");
    expect(harness.current.lastSteps).toBe(0);
    expect(harness.current.lastRunLimits).toBeNull();
    expect(harness.current.stdout).toBe("");
    expect(harness.current.stderr).toBe("");
    expect(harness.current.diagnostics).toEqual([]);
    expect(harness.current.diagnosticsSource).toBeNull();
    expect(harness.current.trap).toBeNull();
    expect(harness.current.trapLocation).toBeNull();
    expect(harness.current.stagePackets).toEqual([]);
    expect(harness.current.hasStageOutput).toBe(false);
    expect(harness.current.junitReport).toBeNull();
    expect(harness.current.isRunning).toBe(false);
    expect(harness.current.effectiveDisplayLimits).toEqual({
      timeLimitMs: 10_000,
      stepBudget: 1_000,
    });
    expect(harness.cancel).toHaveBeenCalledTimes(1);
    expect(harness.onSessionReset).toHaveBeenCalledTimes(1);
  });

  it("clears previous time_limit banner when switching to a workspace with different timeLimitMs", () => {
    const harness = mountLifecycle({
      sessionKey: "ws-fast",
      runLimits: { timeLimitMs: 2_000 },
    });
    activeHarness = harness;

    act(() => {
      const { appliedLimits } = harness.current.beginRun();
      harness.current.setIsRunning(false);
      harness.current.setExitStatus("time_limit");
      harness.current.setLastSteps(12_345);
      harness.current.setLastRunLimits(appliedLimits);
    });

    expect(harness.current.runLimitNotice).toContain("2 Sekunden");
    harness.observedNoticesDuringRender.length = 0;

    harness.rerender({
      sessionKey: "ws-slow",
      runLimits: { timeLimitMs: 30_000 },
    });

    expect(harness.observedNoticesDuringRender.every((notice) => notice === null)).toBe(true);
    expect(harness.current.runLimitNotice).toBeNull();
    expect(harness.current.exitStatus).toBe("idle");
    expect(harness.current.lastSteps).toBe(0);
    expect(harness.current.effectiveDisplayLimits).toEqual({
      timeLimitMs: 30_000,
      stepBudget: Number.MAX_SAFE_INTEGER,
    });
  });

  it("keeps the previous banner intact on same-session limit refresh while applying new limits to the next run", () => {
    const harness = mountLifecycle({
      sessionKey: "ws-task-a",
      runLimits: { timeLimitMs: 2_000, stepBudget: 50_000 },
    });
    activeHarness = harness;

    act(() => {
      const { appliedLimits } = harness.current.beginRun();
      harness.current.setIsRunning(false);
      harness.current.setExitStatus("step_limit");
      harness.current.setLastSteps(50_000);
      harness.current.setLastRunLimits(appliedLimits);
      harness.current.setStdout("Ausgabe bleibt");
    });

    expect(harness.current.runLimitNotice).toContain("50.000 Schritte");

    // Live refresh updates limits for the same open workspace.
    harness.rerender({
      sessionKey: "ws-task-a",
      runLimits: { timeLimitMs: 30_000, stepBudget: 200_000 },
    });

    expect(harness.cancel).not.toHaveBeenCalled();
    expect(harness.onSessionReset).not.toHaveBeenCalled();
    expect(harness.current.exitStatus).toBe("step_limit");
    expect(harness.current.stdout).toBe("Ausgabe bleibt");
    expect(harness.current.runLimitNotice).toContain("50.000 Schritte");

    let nextApplied: Required<JavaRunLimits> | null = null;
    act(() => {
      const started = harness.current.beginRun();
      nextApplied = started.appliedLimits;
    });
    expect(nextApplied).toEqual({ timeLimitMs: 30_000, stepBudget: 200_000 });
  });

  it("cancels an in-flight worker run and invalidates its run token on session switch", () => {
    const harness = mountLifecycle({
      sessionKey: "ws-a",
      runLimits: { timeLimitMs: 10_000 },
    });
    activeHarness = harness;

    let startedToken = 0;
    act(() => {
      startedToken = harness.current.beginRun().runToken;
      harness.current.setShowRunningUi(true);
      harness.current.setElapsedMs(850);
    });

    expect(harness.current.isRunning).toBe(true);
    expect(harness.current.activeRunTokenRef.current).toBe(startedToken);

    harness.rerender({
      sessionKey: "ws-b",
      runLimits: { timeLimitMs: 5_000 },
    });

    expect(harness.cancel).toHaveBeenCalledTimes(1);
    expect(harness.current.isRunning).toBe(false);
    expect(harness.current.showRunningUi).toBe(false);
    expect(harness.current.elapsedMs).toBe(0);
    expect(harness.current.exitStatus).toBe("idle");
    expect(harness.current.activeRunTokenRef.current).not.toBe(startedToken);
  });

  it("resets on disjoint projectFileIds replacement but preserves state when files overlap", () => {
    const harness = mountLifecycle({
      sessionKey: undefined,
      projectFileIds: [10, 11],
      runLimits: { stepBudget: 10_000 },
    });
    activeHarness = harness;

    act(() => {
      const { appliedLimits } = harness.current.beginRun();
      harness.current.setIsRunning(false);
      harness.current.setExitStatus("step_limit");
      harness.current.setLastSteps(10_000);
      harness.current.setLastRunLimits(appliedLimits);
    });

    // Adding a file inside the same workspace keeps overlap -> no reset.
    harness.rerender({
      sessionKey: undefined,
      projectFileIds: [10, 11, 12],
      runLimits: { stepBudget: 10_000 },
    });
    expect(harness.current.exitStatus).toBe("step_limit");
    expect(harness.cancel).not.toHaveBeenCalled();

    // Replacing all file IDs -> full reset.
    harness.rerender({
      sessionKey: undefined,
      projectFileIds: [20, 21],
      runLimits: { stepBudget: 2_000 },
    });
    expect(harness.current.exitStatus).toBe("idle");
    expect(harness.current.runLimitNotice).toBeNull();
    expect(harness.cancel).toHaveBeenCalledTimes(1);
  });
});
