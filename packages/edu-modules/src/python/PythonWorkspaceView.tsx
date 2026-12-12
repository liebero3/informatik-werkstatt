import { useCallback, useMemo, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  CodeEditorCm6,
  EyeOffIcon,
  HistoryIcon,
  PlayIcon,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  TerminalIcon,
  type CodeEditorApi,
} from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import {
  PYTHON_STARTER_EXAMPLES,
  hasPythonOptOut,
  type PythonStarterExampleId,
} from "./examples.js";
import type { PythonDiagnostic } from "./lexer.js";
import {
  runPython,
  type PythonExitStatus,
  type PythonTraceFrame,
} from "./vm.js";

export type PythonPanelTab = "stage" | "console" | "variables" | "timetravel";

export interface PythonWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly onChange?: (nextPython: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
}

function exitStatusLabelDe(status: PythonExitStatus | "idle"): string {
  switch (status) {
    case "idle":
      return "Bereit";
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
  onChange,
  onEditorReady,
}: PythonWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<PythonPanelTab>("stage");
  const [selectedExample, setSelectedExample] = useState<string>("");
  const [stdout, setStdout] = useState<string>(
    "Bereit. Klicke auf „Ausführen“ oder „Debug“.",
  );
  const [diagnostics, setDiagnostics] = useState<readonly PythonDiagnostic[]>([]);
  const [exitStatus, setExitStatus] = useState<PythonExitStatus | "idle">("idle");
  const [stepsExecuted, setStepsExecuted] = useState<number>(0);
  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [traceFrames, setTraceFrames] = useState<readonly PythonTraceFrame[]>([]);
  const [traceIndex, setTraceIndex] = useState<number>(-1);
  const [finalLocals, setFinalLocals] = useState<Readonly<Record<string, string>>>({});
  const [selectedAnchor, setSelectedAnchor] = useState<SourceAnchor | null>(null);

  const optOutActive = useMemo(() => hasPythonOptOut(value), [value]);

  const executePython = useCallback((sourceToRun: string, traceMode: boolean) => {
    const res = runPython(sourceToRun, { trace: traceMode, fileName: "main.py" });
    setExitStatus(res.exitStatus);
    setStdout(res.stdout);
    setDiagnostics(res.diagnostics);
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
  }, []);

  const activeFrame: PythonTraceFrame | null =
    traceIndex >= 0 && traceIndex < traceFrames.length ? traceFrames[traceIndex]! : null;

  const displayedLocals = activeFrame !== null ? activeFrame.locals : finalLocals;
  const displayedStdout =
    activeFrame !== null ? stdout.slice(0, activeFrame.stdoutLen) : stdout;
  const localEntries = Object.entries(displayedLocals);

  const hasAlert =
    exitStatus !== "idle" && exitStatus !== "ok";

  return (
    <div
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
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          onClick={() => executePython(value, false)}
        >
          <PlayIcon size={13} />
          <span>Ausführen</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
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
          style={{
            marginLeft: "auto",
            fontSize: "12px",
            color: "var(--oide-fg-muted)",
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          {exitStatusLabelDe(exitStatus)}
          {stepsExecuted > 0 ? ` · ${stepsExecuted} Schritte` : ""}
        </span>
      </div>

      {/* Diagnostics Alert Banner */}
      {hasAlert || diagnostics.length > 0 ? (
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
          {diagnostics.length > 0
            ? diagnostics
                .map((d) => `Zeile ${d.line}, Spalte ${d.col}: ${d.messageDe}`)
                .join(" | ")
            : "Ausführung wurde abgebrochen."}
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
            readOnly={readOnly}
            onChange={(next) => onChange?.(next)}
            {...(onEditorReady !== undefined ? { onEditorReady } : {})}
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
                onSelectSourceAnchor={(anchor) => setSelectedAnchor(anchor)}
                ariaLabel="Python werkstatt-Bühne"
              />
            ) : null}

            {activeTab === "console" ? (
              <div style={{ padding: "12px", minWidth: 0, maxWidth: "100%" }}>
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
                  {displayedStdout.length > 0 ? displayedStdout : "(Keine Konsolenausgabe)"}
                </pre>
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
