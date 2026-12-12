import { useCallback, useMemo, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import { CodeEditorCm6, type CodeEditorApi } from "@oide/ui";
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

export type PythonPanelTab = "stage" | "console" | "variables";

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
    "Bereit. Klicke auf „▶ Ausführen“ oder „🐞 Debug-Trace“.",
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
        minHeight: "360px",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Top Action Bar */}
      <div
        role="toolbar"
        aria-label="Python-Werkzeugleiste"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px",
          padding: "8px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          onClick={() => executePython(value, false)}
        >
          ▶ Ausführen
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={() => executePython(value, true)}
        >
          🐞 Debug-Trace
        </button>

        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.84rem" }}>
          <span>Beispiel:</span>
          <select
            aria-label="Python-Beispiel laden"
            value={selectedExample}
            disabled={readOnly}
            onChange={(e) => {
              const id = e.currentTarget.value as PythonStarterExampleId;
              setSelectedExample(id);
              const found = PYTHON_STARTER_EXAMPLES.find((ex) => ex.id === id);
              if (found && onChange) {
                onChange(found.source);
              }
            }}
          >
            <option value="">— Vorlage wählen —</option>
            {PYTHON_STARTER_EXAMPLES.map((ex) => (
              <option key={ex.id} value={ex.id}>
                {ex.labelDe}
              </option>
            ))}
          </select>
        </label>

        {optOutActive ? (
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              fontSize: "0.78rem",
              background: "var(--oide-accent-soft)",
              fontWeight: 600,
            }}
          >
            🙈 Beamer-Opt-Out (# nicht zeigen)
          </span>
        ) : null}

        <span
          class="oide-code"
          style={{ marginLeft: "auto", fontSize: "0.8rem", opacity: 0.85 }}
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
            background: "rgba(185, 28, 28, 0.12)",
            color: "#b91c1c",
            fontSize: "0.85rem",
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
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            padding: "6px 10px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
            fontSize: "0.82rem",
          }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Zum ersten Schritt"
            disabled={traceIndex <= 0}
            onClick={() => setTraceIndex(0)}
          >
            ⏮
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Ein Schritt zurück"
            disabled={traceIndex <= 0}
            onClick={() => setTraceIndex((prev) => Math.max(0, prev - 1))}
          >
            ◀
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Ein Schritt vor"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={() => setTraceIndex((prev) => Math.min(traceFrames.length - 1, prev + 1))}
          >
            ▶
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Zum letzten Schritt"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={() => setTraceIndex(traceFrames.length - 1)}
          >
            ⏭
          </button>
          <input
            type="range"
            aria-label="Python-Zeitreise"
            min={0}
            max={traceFrames.length - 1}
            value={Math.max(0, traceIndex)}
            onInput={(e) => setTraceIndex(Number(e.currentTarget.value))}
            style={{ flex: "1 1 120px" }}
          />
          <span class="oide-code" style={{ whiteSpace: "nowrap" }}>
            Schritt {traceIndex + 1}/{traceFrames.length}
            {activeFrame !== null ? ` · Zeile ${activeFrame.line}` : ""}
          </span>
        </div>
      ) : null}

      {/* Main Split: Code Editor + Live Stage / Console / Variables */}
      <div
        style={{
          flex: "1 1 auto",
          display: "grid",
          gridTemplateColumns: "minmax(260px, 1fr) minmax(260px, 1fr)",
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        {/* Left: Code Editor */}
        <div
          style={{
            borderRight: "1px solid var(--oide-border)",
            minHeight: 0,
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

        {/* Right: Stage / Console / Variables Inspector */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          <div
            role="tablist"
            aria-label="Python Ausgabe-Ansichten"
            style={{
              display: "flex",
              gap: "4px",
              padding: "6px 8px",
              borderBottom: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "stage"}
              class={`oide-btn oide-btn--compact${activeTab === "stage" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("stage")}
            >
              Bühne
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "console"}
              class={`oide-btn oide-btn--compact${activeTab === "console" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("console")}
            >
              Konsole
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "variables"}
              class={`oide-btn oide-btn--compact${activeTab === "variables" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("variables")}
            >
              Variablen ({localEntries.length})
            </button>
            {selectedAnchor !== null ? (
              <span
                class="oide-code"
                style={{
                  marginLeft: "auto",
                  fontSize: "0.78rem",
                  alignSelf: "center",
                }}
              >
                Markiert: Zeile {selectedAnchor.line}
              </span>
            ) : null}
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto" }}>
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
              <pre
                class="oide-code"
                style={{
                  margin: 0,
                  padding: "12px",
                  whiteSpace: "pre-wrap",
                  fontSize: "0.86rem",
                }}
              >
                {displayedStdout.length > 0 ? displayedStdout : "(Keine Konsolenausgabe)"}
              </pre>
            ) : null}

            {activeTab === "variables" ? (
              <div style={{ padding: "10px" }}>
                {localEntries.length === 0 ? (
                  <p style={{ margin: 0, fontSize: "0.85rem", opacity: 0.75 }}>
                    Noch keine Variablen erfasst. Starte das Programm oder den Debug-Trace.
                  </p>
                ) : (
                  <table
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: "0.84rem",
                    }}
                  >
                    <thead>
                      <tr>
                        <th style={{ textAlign: "left", padding: "4px 6px", borderBottom: "1px solid var(--oide-border)" }}>
                          Variable
                        </th>
                        <th style={{ textAlign: "left", padding: "4px 6px", borderBottom: "1px solid var(--oide-border)" }}>
                          Wert
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {localEntries.map(([name, repr]) => (
                        <tr key={name}>
                          <td class="oide-code" style={{ padding: "4px 6px", borderBottom: "1px solid var(--oide-border)" }}>
                            {name}
                          </td>
                          <td class="oide-code" style={{ padding: "4px 6px", borderBottom: "1px solid var(--oide-border)" }}>
                            {repr}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
