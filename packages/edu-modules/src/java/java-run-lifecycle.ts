import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type { SourceLocation } from "@oide/java-engine/bytecode";
import type { Diagnostic } from "@oide/java-engine/contracts";
import type { JUnitRunReport } from "@oide/java-engine/stdlib";
import type { VmTrap } from "@oide/java-engine/vm";
import { shouldResetWorkspaceSession } from "../run-compare.js";
import { resolveJavaRunLimits, type JavaRunLimits } from "../workers/index.js";

function formatDurationSecondsDe(timeLimitMs: number): string {
  const seconds = timeLimitMs / 1000;
  return `${seconds.toLocaleString("de-DE")} ${seconds === 1 ? "Sekunde" : "Sekunden"}`;
}

/**
 * Explains in plain German why a Java browser run stopped at its time or step limit (#185).
 * Returns `null` for all other exit statuses.
 */
export function formatJavaRunLimitNoticeDe(input: {
  readonly exitStatus: string;
  readonly stepsExecuted: number;
  readonly timeLimitMs: number;
  readonly stepBudget: number;
}): string | null {
  const advice =
    "Entweder enthält es eine Endlosschleife oder es braucht sehr viele Schritte. Prüfe zuerst, ob jede Schleife irgendwann endet. Falls ja, probiere es mit kleineren Zahlen.";
  if (input.exitStatus === "time_limit") {
    return `Es lief länger als ${formatDurationSecondsDe(input.timeLimitMs)}. ${advice}`;
  }
  if (input.exitStatus === "step_limit") {
    if (input.stepBudget < Number.MAX_SAFE_INTEGER) {
      const stepsLabel =
        input.stepBudget === 1
          ? "1 Schritt"
          : `${input.stepBudget.toLocaleString("de-DE")} Schritte`;
      return `Es hat die Schrittgrenze dieser Aufgabe (${stepsLabel}) erreicht. ${advice}`;
    }
    const executedLabel =
      input.stepsExecuted === 1
        ? "1 Schritt"
        : `${input.stepsExecuted.toLocaleString("de-DE")} Schritten`;
    return `Es hat nach ${executedLabel} die Schrittgrenze erreicht. ${advice}`;
  }
  return null;
}

export interface JavaRunCancelHandle {
  cancel(): void;
}

export interface UseJavaRunLifecycleOptions {
  readonly sessionKey: string | undefined;
  readonly projectFileIds: readonly number[] | undefined;
  readonly runLimits: JavaRunLimits | undefined;
  readonly execClientRef: { readonly current: JavaRunCancelHandle | null };
  readonly onSessionReset?: () => void;
}

/**
 * Owns Java execution output/status state, per-run applied limits, and full
 * cancellation + state reset on workspace/session switches (#122, #185).
 */
export function useJavaRunLifecycle(options: UseJavaRunLifecycleOptions) {
  const { sessionKey, projectFileIds, runLimits, execClientRef, onSessionReset } = options;

  const [stdout, setStdout] = useState<string>("");
  const [stderr, setStderr] = useState<string>("");
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [diagnosticsSource, setDiagnosticsSource] = useState<string | null>(null);
  const [trap, setTrap] = useState<VmTrap | null>(null);
  const [trapLocation, setTrapLocation] = useState<SourceLocation | null>(null);
  const [exitStatus, setExitStatus] = useState<string>("idle");
  const [lastSteps, setLastSteps] = useState<number>(0);
  const [lastRunLimits, setLastRunLimits] = useState<Required<JavaRunLimits> | null>(null);

  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [hasStageOutput, setHasStageOutput] = useState<boolean>(false);
  const [junitReport, setJunitReport] = useState<JUnitRunReport | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [showRunningUi, setShowRunningUi] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  const activeRunTokenRef = useRef<number>(0);
  const runLimitsRef = useRef<JavaRunLimits | undefined>(runLimits);
  runLimitsRef.current = runLimits;
  const onSessionResetRef = useRef(onSessionReset);
  onSessionResetRef.current = onSessionReset;

  const prevSessionIdentityRef = useRef<{
    readonly sessionKey: string | undefined;
    readonly projectFileIds: readonly number[] | undefined;
  }>({
    sessionKey,
    projectFileIds,
  });

  const sessionResetPending = shouldResetWorkspaceSession({
    prevSessionKey: prevSessionIdentityRef.current.sessionKey,
    nextSessionKey: sessionKey,
    ...(prevSessionIdentityRef.current.projectFileIds !== undefined
      ? { prevProjectFileIds: prevSessionIdentityRef.current.projectFileIds }
      : {}),
    ...(projectFileIds !== undefined ? { nextProjectFileIds: projectFileIds } : {}),
  });

  const effectiveDisplayLimits = lastRunLimits ?? resolveJavaRunLimits(runLimits);
  const runLimitNotice = sessionResetPending
    ? null
    : formatJavaRunLimitNoticeDe({
        exitStatus,
        stepsExecuted: lastSteps,
        timeLimitMs: effectiveDisplayLimits.timeLimitMs,
        stepBudget: effectiveDisplayLimits.stepBudget,
      });

  const resetForSessionSwitch = useCallback(() => {
    activeRunTokenRef.current += 1;
    execClientRef.current?.cancel();
    setIsRunning(false);
    setShowRunningUi(false);
    setElapsedMs(0);
    setStdout("");
    setStderr("");
    setDiagnostics([]);
    setDiagnosticsSource(null);
    setTrap(null);
    setTrapLocation(null);
    setExitStatus("idle");
    setLastSteps(0);
    setLastRunLimits(null);
    setStagePackets([]);
    setHasStageOutput(false);
    setJunitReport(null);
  }, [execClientRef]);

  useEffect(() => {
    const prev = prevSessionIdentityRef.current;
    const reset = shouldResetWorkspaceSession({
      prevSessionKey: prev.sessionKey,
      nextSessionKey: sessionKey,
      ...(prev.projectFileIds !== undefined ? { prevProjectFileIds: prev.projectFileIds } : {}),
      ...(projectFileIds !== undefined ? { nextProjectFileIds: projectFileIds } : {}),
    });
    prevSessionIdentityRef.current = { sessionKey, projectFileIds };
    if (!reset) {
      return;
    }
    resetForSessionSwitch();
    onSessionResetRef.current?.();
  }, [projectFileIds, resetForSessionSwitch, sessionKey]);

  const beginRun = useCallback(() => {
    const runToken = ++activeRunTokenRef.current;
    const appliedLimits = resolveJavaRunLimits(runLimitsRef.current);
    setIsRunning(true);
    return { runToken, appliedLimits };
  }, []);

  return {
    stdout,
    setStdout,
    stderr,
    setStderr,
    diagnostics,
    setDiagnostics,
    diagnosticsSource,
    setDiagnosticsSource,
    trap,
    setTrap,
    trapLocation,
    setTrapLocation,
    exitStatus,
    setExitStatus,
    lastSteps,
    setLastSteps,
    lastRunLimits,
    setLastRunLimits,
    effectiveDisplayLimits,
    runLimitNotice,
    sessionResetPending,
    stagePackets,
    setStagePackets,
    hasStageOutput,
    setHasStageOutput,
    junitReport,
    setJunitReport,
    isRunning,
    setIsRunning,
    showRunningUi,
    setShowRunningUi,
    elapsedMs,
    setElapsedMs,
    activeRunTokenRef,
    runLimitsRef,
    beginRun,
  };
}
