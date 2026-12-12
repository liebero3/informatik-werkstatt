import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  CodeEditorCm6,
  EyeOffIcon,
  formatRunTooltipDe,
  HistoryIcon,
  isRunShortcutEvent,
  PlayIcon,
  RUN_SHORTCUT_ARIA,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
  TerminalIcon,
  type CodeEditorApi,
  type EditorDiagnostic,
} from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import {
  formatElapsedDe,
  PythonExecWorkerClient,
  RUNNING_UI_DELAY_MS,
} from "../workers/index.js";
import {
  PYTHON_STARTER_EXAMPLES,
  hasPythonOptOut,
  type PythonStarterExampleId,
} from "./examples.js";
import type { PythonDiagnostic } from "./lexer.js";
import type { PythonExitStatus, PythonTraceFrame } from "./vm.js";

export type PythonPanelTab = "stage" | "console" | "variables" | "timetravel";

export interface PythonWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  readonly onChange?: (nextPython: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
}

export interface PythonConsoleNotice {
  readonly kind: "idle" | "empty_ok" | "stage_only" | "timetravel_empty" | "no_output" | "cancelled";
  readonly message: string;
  readonly hint?: string;
}

export function resolvePythonConsoleNotice(input: {
  readonly exitStatus: PythonExitStatus | "idle" | "cancelled";
  readonly displayedStdout: string;
  readonly hasDiagnostics: boolean;
  readonly hasStageOutput: boolean;
  readonly inTimeTravelFrame: boolean;
  readonly examMode: boolean;
}): PythonConsoleNotice | null {
  if (input.exitStatus === "cancelled") {
    return {
      kind: "cancelled",
      message: "Ausführung abgebrochen.",
    };
  }
  if (input.displayedStdout.length > 0) {
    return null;
  }
  if (input.inTimeTravelFrame) {
    return {
      kind: "timetravel_empty",
      message: "Bis zu diesem Schritt wurde noch nichts ausgegeben.",
    };
  }
  if (input.exitStatus === "idle") {
    return {
      kind: "idle",
      message: "Bereit. Klicke auf „Ausführen“ oder „Debug“.",
    };
  }
  if (input.exitStatus === "ok" && !input.hasDiagnostics) {
    if (input.hasStageOutput) {
      return {
        kind: "stage_only",
        message: "Ausführung erfolgreich — die Grafik wird im Tab „Bühne“ angezeigt.",
      };
    }
    const hint = input.examMode
      ? undefined
      : "Tipp: Nutze print(...), um Text in der Konsole auszugeben.";
    return {
      kind: "empty_ok",
      message: "Ausführung erfolgreich — keine Konsolenausgabe.",
      ...(hint !== undefined ? { hint } : {}),
    };
  }
  return {
    kind: "no_output",
    message: "(Keine Konsolenausgabe)",
  };
}

function exitStatusLabelDe(status: PythonExitStatus | "idle" | "cancelled"): string {
  switch (status) {
    case "idle":
      return "Bereit";
    case "cancelled":
      return "Abgebrochen";
    case "ok":
      return "Erfolgreich beendet";
    case "syntax_error":
      return "Syntaxfehler";
    case "runtime_error":
      return "Laufzeitfehler";
    case "step_limit":
      return "Schrittlimit erreicht (Endlosschleife?)";
    case "call_depth_exceeded":
      return "Rekursionstiefe überschritten";
    case "memory_limit":
      return "Speicherlimit erreicht";
  }
}

/**
 * Interactive 100% client-side Diffkurs Python 3 Workbench (`@oide/edu-modules/python`).
 * Features step-traced Time-Travel scrubbing synced with `<StageViewport>` and live variables,
 * Beamer-Opt-Out (`# nicht zeigen` in lines 1–3) detection, and zero `'unsafe-eval'`.
 */
export function PythonWorkspaceView({
  value,
  theme,
  readOnly = false,
  showVmMetrics = false,
  examMode = false,
  fontSizePx,
  wordWrap,
  tabSize,
  onChange,
  onEditorReady,
}: PythonWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<PythonPanelTab>("stage");
  const [selectedExample, setSelectedExample] = useState<string>("");
  const [stdout, setStdout] = useState<string>("");
  const [diagnostics, setDiagnostics] = useState<readonly PythonDiagnostic[]>([]);
  const [diagnosticsSource, setDiagnosticsSource] = useState<string | null>(null);
  const [exitStatus, setExitStatus] = useState<PythonExitStatus | "idle" | "cancelled">("idle");
  const [stepsExecuted, setStepsExecuted] = useState<number>(0);
  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [traceFrames, setTraceFrames] = useState<readonly PythonTraceFrame[]>([]);
  const [traceIndex, setTraceIndex] = useState<number>(-1);
  const [finalLocals, setFinalLocals] = useState<Readonly<Record<string, string>>>({});
  const [selectedAnchor, setSelectedAnchor] = useState<SourceAnchor | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [showRunningUi, setShowRunningUi] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  const execClientRef = useRef<PythonExecWorkerClient | null>(null);
  const activeRunTokenRef = useRef<number>(0);
  const latestValueRef = useRef<string>(value);
  latestValueRef.current = value;
  if (execClientRef.current === null) {
    execClientRef.current = new PythonExecWorkerClient();
  }

  useEffect(() => {
    return () => {
      activeRunTokenRef.current += 1;
      execClientRef.current?.dispose();
    };
  }, []);

  // Delayed non-flicker running indicator (150ms threshold + 100ms elapsed ticker).
  useEffect(() => {
    if (!isRunning) {
      setShowRunningUi(false);
      setElapsedMs(0);
      return;
    }
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    const delayTimer = setTimeout(() => {
      setShowRunningUi(true);
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      setElapsedMs(Math.max(0, now - startedAt));
    }, RUNNING_UI_DELAY_MS);
    const tickTimer = setInterval(() => {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      setElapsedMs(Math.max(0, now - startedAt));
    }, 100);
    return () => {
      clearTimeout(delayTimer);
      clearInterval(tickTimer);
    };
  }, [isRunning]);

  // Cancel any in-flight execution immediately if the workspace becomes readOnly (e.g. exam freeze).
  useEffect(() => {
    if (readOnly && isRunning) {
      activeRunTokenRef.current += 1;
      execClientRef.current?.cancel();
      setIsRunning(false);
      setShowRunningUi(false);
      setElapsedMs(0);
      setDiagnostics([]);
      setDiagnosticsSource(null);
      setStdout("");
      setTraceFrames([]);
      setTraceIndex(-1);
      setExitStatus("cancelled");
    }
  }, [isRunning, readOnly]);
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const handleEditorReady = useCallback(
    (api: CodeEditorApi) => {
      editorApiRef.current = api;
      onEditorReady?.(api);
    },
    [onEditorReady],
  );

  const activeDiagnostics = useMemo(
    () => (diagnosticsSource === value ? diagnostics : []),
    [diagnostics, diagnosticsSource, value],
  );

  const editorDiagnostics = useMemo<readonly EditorDiagnostic[]>(
    () =>
      activeDiagnostics.map((d, idx) => ({
        id: `py-${d.line}-${d.col}-${idx}`,
        severity: d.severity,
        message: d.messageDe,
        line: d.line,
        column: d.col,
      })),
    [activeDiagnostics],
  );

  const optOutActive = useMemo(() => hasPythonOptOut(value), [value]);

  const handleStopRun = useCallback(() => {
    activeRunTokenRef.current += 1;
    execClientRef.current?.cancel();
    setIsRunning(false);
    setShowRunningUi(false);
    setElapsedMs(0);
    setDiagnostics([]);
    setDiagnosticsSource(null);
    setStdout("");
    setTraceFrames([]);
    setTraceIndex(-1);
    setExitStatus("cancelled");
    setActiveTab("console");
  }, []);

  // Listen for Escape on `window` ONLY while a run is active so blurred/disabled
  // buttons never swallow Escape, while leaving CodeMirror Esc->Tab untouched when idle.
  useEffect(() => {
    if (!isRunning || typeof window === "undefined") {
      return;
    }
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Escape") {
        return;
      }
      e.preventDefault();
      handleStopRun();
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown);
    };
  }, [handleStopRun, isRunning]);

  const executePython = useCallback((sourceToRun: string, traceMode: boolean) => {
    const client = execClientRef.current;
    if (!client) return;

    const runToken = ++activeRunTokenRef.current;
    setIsRunning(true);

    void client
      .run({ source: sourceToRun, trace: traceMode, fileName: "main.py" })
      .then((outcome) => {
        if (activeRunTokenRef.current !== runToken) {
          return;
        }
        setIsRunning(false);

        if (outcome.status === "cancelled" || latestValueRef.current !== sourceToRun) {
          if (outcome.status === "cancelled") {
            setDiagnostics([]);
            setDiagnosticsSource(null);
            setStdout("");
            setTraceFrames([]);
            setTraceIndex(-1);
            setExitStatus("cancelled");
          }
          return;
        }
        if (outcome.status === "error") {
          setExitStatus("runtime_error");
          setDiagnostics([
            {
              severity: "error",
              line: 1,
              col: 1,
              messageDe: outcome.message,
            },
          ]);
          setDiagnosticsSource(sourceToRun);
          setActiveTab("console");
          return;
        }

        const res = outcome.value;
        setExitStatus(res.exitStatus);
        setStdout(res.stdout);
        setDiagnostics(res.diagnostics);
        setDiagnosticsSource(sourceToRun);
        setStepsExecuted(res.stepsExecuted);
        setStagePackets(res.stagePackets);
        setFinalLocals(res.finalLocals);
        setSelectedAnchor(null);

        if (traceMode && res.trace.length > 0) {
          setTraceFrames(res.trace);
          setTraceIndex(res.trace.length - 1);
        } else {
          setTraceFrames([]);
          setTraceIndex(-1);
        }

        if (res.diagnostics.length > 0) {
          setActiveTab("console");
        } else if (res.stagePackets.length > 0) {
          setActiveTab("stage");
        } else {
          setActiveTab("console");
        }
      });
  }, []);

  const activeFrame: PythonTraceFrame | null =
    traceIndex >= 0 && traceIndex < traceFrames.length ? traceFrames[traceIndex]! : null;

  const displayedLocals = activeFrame !== null ? activeFrame.locals : finalLocals;
  const displayedStdout =
    activeFrame !== null ? stdout.slice(0, activeFrame.stdoutLen) : stdout;
  const localEntries = Object.entries(displayedLocals);

  const hasAlert =
    exitStatus !== "idle" && exitStatus !== "ok" && exitStatus !== "cancelled";

  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunFast = useCallback(() => {
    executePython(value, false);
  }, [executePython, value]);
  const handleRunOrStop = useCallback(() => {
    if (isRunning) {
      handleStopRun();
    } else {
      handleRunFast();
    }
  }, [handleRunFast, handleStopRun, isRunning]);

  const consoleNotice = useMemo(
    () =>
      resolvePythonConsoleNotice({
        exitStatus,
        displayedStdout,
        hasDiagnostics: activeDiagnostics.length > 0,
        hasStageOutput: stagePackets.length > 0,
        inTimeTravelFrame: activeFrame !== null,
        examMode,
      }),
    [activeDiagnostics.length, activeFrame, displayedStdout, examMode, exitStatus, stagePackets.length],
  );

  return (
    <div
      onKeyDown={(e) => {
        if (isRunShortcutEvent(e)) {
          e.preventDefault();
          if (e.repeat) return;
          handleRunOrStop();
        }
      }}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        width: "100%",
        minHeight: "360px",
        minWidth: 0,
        maxWidth: "100%",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Top Action Bar — Responsive Wrap on Narrow Viewports */}
      <div
        role="toolbar"
        aria-label="Python-Werkzeugleiste"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          minWidth: 0,
          maxWidth: "100%",
        }}
      >
        {showRunningUi ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--danger"
            title="Ausführung stoppen (Esc)"
            aria-label="Ausführung stoppen"
            onClick={handleStopRun}
          >
            <StopIcon size={13} />
            <span>Stopp</span>
          </button>
        ) : (
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            title={runTooltip}
            aria-keyshortcuts={RUN_SHORTCUT_ARIA}
            disabled={isRunning}
            onClick={handleRunFast}
          >
            <PlayIcon size={13} />
            <span>Ausführen</span>
          </button>
        )}
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={isRunning}
          onClick={() => executePython(value, true)}
        >
          <HistoryIcon size={13} />
          <span>Debug</span>
        </button>

        <select
          aria-label="Python-Beispiel laden"
          class="oide-select"
          value={selectedExample}
          disabled={readOnly}
          style={{
            height: "28px",
            fontSize: "12px",
            maxWidth: "180px",
          }}
          onChange={(e) => {
            const id = e.currentTarget.value as PythonStarterExampleId;
            setSelectedExample(id);
            const found = PYTHON_STARTER_EXAMPLES.find((ex) => ex.id === id);
            if (found && onChange) {
              // Cancel any in-flight worker run before replacing the editor source.
              activeRunTokenRef.current += 1;
              execClientRef.current?.cancel();
              setIsRunning(false);
              setShowRunningUi(false);
              setElapsedMs(0);
              onChange(found.source);
            }
          }}
        >
          <option value="">Beispiel laden…</option>
          {PYTHON_STARTER_EXAMPLES.map((ex) => (
            <option key={ex.id} value={ex.id}>
              {ex.labelDe}
            </option>
          ))}
        </select>

        {optOutActive ? (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              padding: "2px 8px",
              borderRadius: "999px",
              fontSize: "11.5px",
              background: "var(--oide-accent-soft)",
              color: "var(--oide-accent)",
              fontWeight: 600,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            <EyeOffIcon size={12} />
            <span>Beamer-Schutz</span>
          </span>
        ) : null}

        <span
          role={showRunningUi ? "status" : undefined}
          aria-live={showRunningUi ? "polite" : undefined}
          style={{
            marginLeft: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "12px",
            color: "var(--oide-fg-muted)",
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          {showRunningUi ? (
            <>
              <span
                aria-hidden="true"
                style={{
                  width: "7px",
                  height: "7px",
                  borderRadius: "999px",
                  background: "var(--oide-accent)",
                }}
              />
              <span>Läuft… {formatElapsedDe(elapsedMs)}</span>
            </>
          ) : (
            <>
              {exitStatusLabelDe(exitStatus)}
              {showVmMetrics && stepsExecuted > 0 ? ` · ${stepsExecuted} Schritte` : ""}
            </>
          )}
        </span>
      </div>

      {/* Diagnostics Alert Banner */}
      {exitStatus !== "cancelled" && (hasAlert || activeDiagnostics.length > 0) ? (
        <div
          role="alert"
          style={{
            padding: "8px 12px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-danger-soft)",
            color: "var(--oide-danger)",
            fontSize: "13px",
            overflowWrap: "anywhere",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          <strong>{exitStatusLabelDe(exitStatus)}:</strong>{" "}
          {activeDiagnostics.length > 0 ? (
            <ul
              style={{
                listStyle: "none",
                margin: "4px 0 0",
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              {activeDiagnostics.map((d, idx) => (
                <li key={`py-diag-${d.line}-${d.col}-${idx}`}>
                  <button
                    type="button"
                    onClick={() => editorApiRef.current?.jumpToPosition(d.line, d.col)}
                    style={{
                      display: "block",
                      width: "100%",
                      textAlign: "left",
                      padding: "2px 4px",
                      border: "none",
                      borderRadius: "4px",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      textDecoration: "underline",
                      textUnderlineOffset: "2px",
                    }}
                  >
                    Zeile {d.line}, Spalte {d.col}: {d.messageDe}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            "Ausführung wurde abgebrochen."
          )}
        </div>
      ) : null}

      {/* Time-Travel Scrubber Bar (visible in Debug-Trace mode) */}
      {traceFrames.length > 0 ? (
        <div
          role="toolbar"
          aria-label="Python Zeitreise-Steuerung"
          style={{
            display: "flex",
            flexWrap: "nowrap",
            alignItems: "center",
            gap: "6px",
            padding: "6px 10px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
            fontSize: "12px",
            overflowX: "auto",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--icon"
            aria-label="Zum ersten Schritt"
            disabled={traceIndex <= 0}
            onClick={() => setTraceIndex(0)}
          >
            <StepBackIcon size={13} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Ein Schritt zurück"
            disabled={traceIndex <= 0}
            onClick={() => setTraceIndex((prev) => Math.max(0, prev - 1))}
          >
            <StepBackIcon size={12} />
            <span>−1</span>
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Ein Schritt vor"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={() => setTraceIndex((prev) => Math.min(traceFrames.length - 1, prev + 1))}
          >
            <span>+1</span>
            <StepForwardIcon size={12} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--icon"
            aria-label="Zum letzten Schritt"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={() => setTraceIndex(traceFrames.length - 1)}
          >
            <StepForwardIcon size={13} />
          </button>
          <input
            type="range"
            aria-label="Python-Zeitreise"
            min={0}
            max={traceFrames.length - 1}
            value={Math.max(0, traceIndex)}
            onInput={(e) => setTraceIndex(Number(e.currentTarget.value))}
            style={{ flex: "1 1 100px", minWidth: "80px" }}
          />
          <span class="oide-code" style={{ whiteSpace: "nowrap", color: "var(--oide-fg-muted)" }}>
            {traceIndex + 1}/{traceFrames.length}
            {activeFrame !== null ? ` · Z.${activeFrame.line}` : ""}
          </span>
        </div>
      ) : null}

      {/* Main Split: Code Editor + Live Stage / Console / Variables / Time-Travel */}
      <div
        style={{
          flex: "1 1 auto",
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
          minHeight: 0,
          minWidth: 0,
          maxWidth: "100%",
          overflow: "auto",
        }}
      >
        {/* Left: Code Editor */}
        <div
          style={{
            borderRight: "1px solid var(--oide-border)",
            borderBottom: "1px solid var(--oide-border)",
            minHeight: "200px",
            minWidth: 0,
            maxWidth: "100%",
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <CodeEditorCm6
            value={value}
            theme={theme}
            language="python"
            readOnly={readOnly}
            diagnostics={editorDiagnostics}
            {...(fontSizePx !== undefined ? { fontSizePx } : {})}
            {...(wordWrap !== undefined ? { wordWrap } : {})}
            {...(tabSize !== undefined ? { tabSize } : {})}
            onRunShortcut={handleRunOrStop}
            onChange={(next) => onChange?.(next)}
            onEditorReady={handleEditorReady}
          />
        </div>

        {/* Right: Stage / Console / Variables / Time-Travel Inspector */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            minHeight: "220px",
            minWidth: 0,
            maxWidth: "100%",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "6px 10px",
              borderBottom: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
              overflowX: "auto",
              minWidth: 0,
              maxWidth: "100%",
            }}
          >
            <div
              role="tablist"
              aria-label="Python Ausgabe-Ansichten"
              class="oide-segmented"
              style={{ width: "max-content", minWidth: "100%" }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "stage"}
                class="oide-tab"
                style={{ flex: "1 0 auto" }}
                onClick={() => setActiveTab("stage")}
              >
                <StageIcon size={13} />
                <span>Bühne</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "console"}
                class="oide-tab"
                style={{ flex: "1 0 auto" }}
                onClick={() => setActiveTab("console")}
              >
                <TerminalIcon size={13} />
                <span>Konsole</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "variables"}
                class="oide-tab"
                style={{ flex: "1 0 auto" }}
                onClick={() => setActiveTab("variables")}
              >
                <span>Variablen ({localEntries.length})</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "timetravel"}
                class="oide-tab"
                style={{ flex: "1 0 auto" }}
                onClick={() => setActiveTab("timetravel")}
              >
                <HistoryIcon size={13} />
                <span>Time-Travel</span>
              </button>
            </div>
          </div>

          {selectedAnchor !== null ? (
            <div
              class="oide-code"
              style={{
                padding: "4px 10px",
                fontSize: "12px",
                color: "var(--oide-fg-muted)",
                borderBottom: "1px solid var(--oide-border)",
                background: "var(--oide-surface-raised)",
              }}
            >
              Markiert: Zeile {selectedAnchor.line}
            </div>
          ) : null}

          <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto" }}>
            {activeTab === "stage" ? (
              <StageViewport
                packets={stagePackets}
                showDemoPicker={false}
                {...(activeFrame !== null ? { seekSeq: activeFrame.stageSeq } : {})}
                onSelectSourceAnchor={(anchor) => {
                  setSelectedAnchor(anchor);
                  editorApiRef.current?.jumpToPosition(anchor.line, 1);
                }}
                ariaLabel="Python werkstatt-Bühne"
              />
            ) : null}

            {activeTab === "console" ? (
              <div style={{ padding: "12px", minWidth: 0, maxWidth: "100%" }}>
                {consoleNotice !== null && consoleNotice.kind === "cancelled" ? (
                  <div
                    role="status"
                    style={{
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: "1px solid var(--oide-border)",
                      background: "var(--oide-surface-raised)",
                      color: "var(--oide-fg-muted)",
                      fontSize: "13px",
                      lineHeight: 1.5,
                      minWidth: 0,
                      maxWidth: "100%",
                    }}
                  >
                    <div>{consoleNotice.message}</div>
                  </div>
                ) : displayedStdout.length > 0 ? (
                  <pre
                    class="oide-code"
                    style={{
                      margin: 0,
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: "1px solid var(--oide-border)",
                      background: "var(--oide-surface-raised)",
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      overflowX: "auto",
                      minWidth: 0,
                      maxWidth: "100%",
                      fontSize: "13px",
                      lineHeight: 1.5,
                    }}
                  >
                    {displayedStdout}
                  </pre>
                ) : consoleNotice !== null ? (
                  <div
                    role="status"
                    style={{
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border:
                        consoleNotice.kind === "empty_ok" || consoleNotice.kind === "stage_only"
                          ? "1px solid var(--oide-success)"
                          : "1px solid var(--oide-border)",
                      background:
                        consoleNotice.kind === "empty_ok" || consoleNotice.kind === "stage_only"
                          ? "var(--oide-success-soft)"
                          : "var(--oide-surface-raised)",
                      color:
                        consoleNotice.kind === "empty_ok" || consoleNotice.kind === "stage_only"
                          ? "var(--oide-fg)"
                          : "var(--oide-fg-muted)",
                      fontSize: "13px",
                      lineHeight: 1.5,
                      minWidth: 0,
                      maxWidth: "100%",
                    }}
                  >
                    <div
                      style={{
                        fontWeight:
                          consoleNotice.kind === "empty_ok" || consoleNotice.kind === "stage_only"
                            ? 500
                            : 400,
                      }}
                    >
                      {consoleNotice.message}
                    </div>
                    {consoleNotice.hint !== undefined ? (
                      <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginTop: "4px" }}>
                        {consoleNotice.hint}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === "variables" ? (
              <div style={{ padding: "12px" }}>
                {localEntries.length === 0 ? (
                  <p style={{ margin: 0, fontSize: "13px", color: "var(--oide-fg-muted)" }}>
                    Noch keine Variablen erfasst. Starte das Programm oder den Debug-Modus.
                  </p>
                ) : (
                  <div
                    style={{
                      overflowX: "auto",
                      minWidth: 0,
                      maxWidth: "100%",
                      border: "1px solid var(--oide-border)",
                      borderRadius: "8px",
                    }}
                  >
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        fontSize: "12.5px",
                      }}
                    >
                      <thead>
                        <tr>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "6px 10px",
                              borderBottom: "1px solid var(--oide-border)",
                              background: "var(--oide-surface-raised)",
                              color: "var(--oide-fg-muted)",
                            }}
                          >
                            Variable
                          </th>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "6px 10px",
                              borderBottom: "1px solid var(--oide-border)",
                              background: "var(--oide-surface-raised)",
                              color: "var(--oide-fg-muted)",
                            }}
                          >
                            Wert
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {localEntries.map(([name, repr]) => (
                          <tr key={name}>
                            <td
                              class="oide-code"
                              style={{
                                padding: "6px 10px",
                                borderBottom: "1px solid var(--oide-border)",
                              }}
                            >
                              {name}
                            </td>
                            <td
                              class="oide-code"
                              style={{
                                padding: "6px 10px",
                                borderBottom: "1px solid var(--oide-border)",
                              }}
                            >
                              {repr}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}

            {activeTab === "timetravel" ? (
              <div style={{ padding: "12px", display: "flex", flexDirection: "column", gap: "10px" }}>
                {traceFrames.length === 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-start" }}>
                    <p style={{ margin: 0, fontSize: "13px", color: "var(--oide-fg-muted)" }}>
                      Starte den <strong>Debug</strong>-Modus, um jeden Ausführungsschritt rückwärts und vorwärts zu inspizieren.
                    </p>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact oide-btn--primary"
                      onClick={() => executePython(value, true)}
                    >
                      <HistoryIcon size={13} />
                      <span>Debug-Trace starten</span>
                    </button>
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: "13px", color: "var(--oide-fg-muted)" }}>
                      Aktueller Schritt:{" "}
                      <strong style={{ color: "var(--oide-fg)" }}>
                        {traceIndex + 1} / {traceFrames.length}
                      </strong>
                      {activeFrame !== null ? (
                        <>
                          {" "}
                          · Zeile <strong style={{ color: "var(--oide-fg)" }}>{activeFrame.line}</strong>
                        </>
                      ) : null}
                    </div>
                    <div style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                      Nutze die Zeitreise-Leiste oben, um Bühne, Konsole und Variablen synchron vor- und zurückzuspulen.
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
