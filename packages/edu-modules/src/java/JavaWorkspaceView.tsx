import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type { Diagnostic, QuickFix } from "@oide/java-engine/contracts";
import type { CompiledJavaArtifact } from "@oide/java-engine/compiler";
import {
  captureHeapSnapshot,
  detectPointerIncidents,
  type HeapSnapshot,
  type PointerIncident,
} from "@oide/java-engine/inspector";
import {
  applyQuickFixToSource,
  JavaLanguageService,
} from "@oide/java-engine/lsp";
import {
  compileAndRunJavaWithStdlib,
  detectJavaCompilationMode,
  runJUnitTests,
  type JUnitRunReport,
} from "@oide/java-engine/stdlib";
import type { HeapStats, RegisterVm, VmTrap } from "@oide/java-engine/vm";
import { TurtleEngine } from "@oide/stage/core";
import { CodeEditorCm6, type CodeEditorApi } from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import { JAVA_STARTER_EXAMPLES, type JavaStarterExampleId } from "./examples.js";
import { HeapCameraView } from "./HeapCameraView.js";

export type JavaPanelTab = "console" | "stage" | "tests" | "timetravel" | "camera";

const MAIN_URI = "ws:///Main.java";

export interface JavaWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly onChange?: (nextJava: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
}

interface DebugSnapshot {
  readonly stepsExecuted: number;
  readonly pc: number;
  readonly functionName: string;
  readonly callDepth: number;
  readonly halted: boolean;
  readonly trap: VmTrap | null;
  readonly heapStats: HeapStats;
}

function snapshotVm(vm: RegisterVm, functionNames: readonly string[]): DebugSnapshot {
  return {
    stepsExecuted: vm.executedSteps,
    pc: vm.currentPc,
    functionName: functionNames[vm.currentFunctionId] ?? `fn#${vm.currentFunctionId}`,
    callDepth: vm.currentCallDepth,
    halted: vm.isHalted,
    trap: vm.trap,
    heapStats: vm.heap.getStats(),
  };
}

/**
 * Interactive 100% client-side Java 21 IDE & Time-Travel Debugger (`@oide/edu-modules/java`).
 * Zero server round-trips, zero `'unsafe-eval'`, zero WASM.
 */
export function JavaWorkspaceView({
  value,
  theme,
  readOnly = false,
  onChange,
  onEditorReady,
}: JavaWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<JavaPanelTab>("console");
  const [selectedExample, setSelectedExample] = useState<string>("");
  const [stdout, setStdout] = useState<string>("Bereit. Klicke auf „▶ Ausführen“ oder „🧪 JUnit-Tests“.");
  const [stderr, setStderr] = useState<string>("");
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [diagnosticsSource, setDiagnosticsSource] = useState<string | null>(null);
  const [trap, setTrap] = useState<VmTrap | null>(null);
  const [exitStatus, setExitStatus] = useState<string>("idle");
  const [lastSteps, setLastSteps] = useState<number>(0);

  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [hasStageOutput, setHasStageOutput] = useState<boolean>(false);
  const [junitReport, setJunitReport] = useState<JUnitRunReport | null>(null);

  const debugVmRef = useRef<RegisterVm | null>(null);
  const debugArtifactRef = useRef<CompiledJavaArtifact | null>(null);
  const debugReadStringRef = useRef<((objId: number) => string | null) | undefined>(undefined);
  const debugFnNamesRef = useRef<readonly string[]>([]);
  const prevHeapSnapRef = useRef<HeapSnapshot | null>(null);
  const heapHistoryRef = useRef<Map<number, HeapSnapshot>>(new Map());
  const [debugSnap, setDebugSnap] = useState<DebugSnapshot | null>(null);
  const [heapSnap, setHeapSnap] = useState<HeapSnapshot | null>(null);
  const [pointerIncidents, setPointerIncidents] = useState<readonly PointerIncident[]>([]);

  const lspService = useMemo(() => new JavaLanguageService(), []);
  const liveLspInfo = useMemo(() => {
    const liveDiags = lspService.getDiagnostics(MAIN_URI, value);
    const quickFixes = lspService.getQuickFixes(MAIN_URI, value, liveDiags);
    const inlayHints = lspService.getInlayHints(MAIN_URI, value);
    return { liveDiags, quickFixes, inlayHints };
  }, [lspService, value]);

  const syncHeapCamera = useCallback(
    (vm: RegisterVm, direction: "init" | "forward" | "back") => {
      const artifact = debugArtifactRef.current;
      if (!artifact) return;
      if (direction === "init") {
        heapHistoryRef.current.clear();
      }
      const readStr = debugReadStringRef.current;
      const nextSnap = captureHeapSnapshot(vm, artifact, {
        ...(readStr !== undefined ? { readString: readStr } : {}),
      });
      heapHistoryRef.current.set(nextSnap.stepIndex, nextSnap);

      let prev: HeapSnapshot | null = null;
      if (direction === "forward") {
        prev = prevHeapSnapRef.current;
      } else if (direction === "back") {
        prev = heapHistoryRef.current.get(nextSnap.stepIndex - 1) ?? null;
      }

      const runtimeError = vm.trap ? `${vm.trap.kind}: ${vm.trap.message}` : undefined;
      const incs = detectPointerIncidents(prev, nextSnap, {
        ...(runtimeError !== undefined ? { runtimeError } : {}),
      });
      prevHeapSnapRef.current = nextSnap;
      setHeapSnap(nextSnap);
      setPointerIncidents(incs);
    },
    [],
  );

  useEffect(() => {
    return () => {
      debugVmRef.current = null;
      debugArtifactRef.current = null;
      debugReadStringRef.current = undefined;
      debugFnNamesRef.current = [];
      prevHeapSnapRef.current = null;
      heapHistoryRef.current.clear();
    };
  }, []);

  const runJava = useCallback(
    (sourceToRun: string, mode: "fast" | "debug") => {
      const compilationMode = detectJavaCompilationMode(sourceToRun);
      const turtleEngine = new TurtleEngine();

      const res = compileAndRunJavaWithStdlib(sourceToRun, {
        compilationMode,
        debug: mode === "debug",
        turtlePort: turtleEngine,
      });

      const packets = turtleEngine.getPackets();
      const drewAnything =
        turtleEngine.drawnSegments.length > 0 ||
        turtleEngine.filledPolygons.length > 0 ||
        turtleEngine.dots.length > 0 ||
        turtleEngine.texts.length > 0;

      setDiagnostics(res.diagnostics);
      setDiagnosticsSource(sourceToRun);
      setStdout(res.stdout);
      setStderr(res.stderr);
      setTrap(res.trap ?? null);
      setExitStatus(res.exitStatus);
      setLastSteps(res.stepsExecuted);

      if (drewAnything) {
        setStagePackets(packets);
        setHasStageOutput(true);
      } else {
        setHasStageOutput(false);
      }

      if (mode === "debug" && res.vm && res.artifact) {
        const fnNames = res.artifact.program.functions.map((f) => f.name);
        debugVmRef.current = res.vm;
        debugArtifactRef.current = res.artifact;
        debugReadStringRef.current = res.readString;
        debugFnNamesRef.current = fnNames;
        setDebugSnap(snapshotVm(res.vm, fnNames));
        syncHeapCamera(res.vm, "init");
        setActiveTab("camera");
      } else {
        debugVmRef.current = null;
        debugArtifactRef.current = null;
        debugReadStringRef.current = undefined;
        debugFnNamesRef.current = [];
        prevHeapSnapRef.current = null;
        heapHistoryRef.current.clear();
        setDebugSnap(null);
        setHeapSnap(null);
        setPointerIncidents([]);
        if (drewAnything && res.compiled && res.exitStatus === "ok") {
          setActiveTab("stage");
        } else {
          setActiveTab("console");
        }
      }
    },
    [syncHeapCamera],
  );

  const runTests = useCallback((sourceToRun: string) => {
    const compilationMode = detectJavaCompilationMode(sourceToRun);
    const report = runJUnitTests(sourceToRun, { compilationMode });
    setJunitReport(report);
    setDiagnostics(report.diagnostics);
    setDiagnosticsSource(sourceToRun);
    setActiveTab("tests");
  }, []);

  const handleStepBack = useCallback(() => {
    const vm = debugVmRef.current;
    if (!vm) return;
    vm.stepBack();
    setDebugSnap(snapshotVm(vm, debugFnNamesRef.current));
    syncHeapCamera(vm, "back");
  }, [syncHeapCamera]);

  const handleStepForward = useCallback(() => {
    const vm = debugVmRef.current;
    if (!vm) return;
    vm.stepForward();
    setDebugSnap(snapshotVm(vm, debugFnNamesRef.current));
    syncHeapCamera(vm, "forward");
  }, [syncHeapCamera]);

  const handleResetDebug = useCallback(() => {
    runJava(value, "debug");
  }, [runJava, value]);

  const handleApplyQuickFix = useCallback(
    (fix: QuickFix) => {
      if (readOnly || !onChange) return;
      // Re-validate and re-compute fixes against the current editor `value`
      // so stale-offset edits can never corrupt modified source code.
      const freshDiags = lspService.getDiagnostics(MAIN_URI, value);
      const freshFixes = lspService.getQuickFixes(MAIN_URI, value, freshDiags);
      const validatedFix = freshFixes.find((f) => f.id === fix.id);
      if (!validatedFix) return;
      const patched = applyQuickFixToSource(value, MAIN_URI, validatedFix);
      if (patched !== value) {
        onChange(patched);
      }
    },
    [lspService, onChange, readOnly, value],
  );

  const handleSelectExample = useCallback(
    (exampleId: string) => {
      setSelectedExample(exampleId);
      const ex = JAVA_STARTER_EXAMPLES.find((e) => e.id === (exampleId as JavaStarterExampleId));
      if (!ex) return;
      onChange?.(ex.source);
    },
    [onChange],
  );

  const userDiagnostics = useMemo(() => {
    if (diagnosticsSource === value) {
      const base = diagnostics.filter((d) => !d.uri.startsWith("stdlib:///"));
      if (base.length > 0) return base;
    }
    return liveLspInfo.liveDiags;
  }, [diagnostics, diagnosticsSource, liveLspInfo.liveDiags, value]);

  const quickFixes = useMemo(
    () => lspService.getQuickFixes(MAIN_URI, value, userDiagnostics),
    [lspService, userDiagnostics, value],
  );

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Java Control Bar */}
      <div
        role="toolbar"
        aria-label="Java-Steuerung"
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
          class="oide-btn oide-btn--primary oide-btn--compact"
          onClick={() => runJava(value, "fast")}
        >
          ▶ Ausführen
        </button>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={() => runTests(value)}
        >
          🧪 JUnit-Tests
        </button>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={() => runJava(value, "debug")}
        >
          ⏪ Time-Travel (Debug)
        </button>

        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "0.85rem",
            marginLeft: "auto",
          }}
        >
          <span>Starter-Beispiele:</span>
          <select
            aria-label="Starter-Beispiel auswählen"
            value={selectedExample}
            onChange={(e) => handleSelectExample(e.currentTarget.value)}
          >
            <option value="">— Beispiel laden —</option>
            {JAVA_STARTER_EXAMPLES.map((ex) => (
              <option key={ex.id} value={ex.id}>
                {ex.labelDe}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Main Split: Code Editor + Zone D Output/Stage/Tests/Time-Travel */}
      <div
        style={{
          display: "grid",
          gridTemplateRows: "minmax(220px, 1fr) minmax(220px, 1fr)",
          flex: 1,
          minHeight: 0,
        }}
      >
        <div style={{ minHeight: 0, overflow: "hidden", borderBottom: "1px solid var(--oide-border)" }}>
          <CodeEditorCm6
            value={value}
            theme={theme}
            readOnly={readOnly}
            {...(onChange !== undefined ? { onChange } : {})}
            {...(onEditorReady !== undefined ? { onEditorReady } : {})}
          />
        </div>

        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          {/* Zone D Tabs */}
          <div
            role="tablist"
            aria-label="Java-Ausgabebereiche"
            style={{
              display: "flex",
              gap: "4px",
              padding: "6px 10px",
              borderBottom: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "console"}
              class={`oide-btn oide-btn--compact${activeTab === "console" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("console")}
            >
              Konsole &amp; Diagnosen{userDiagnostics.length > 0 ? ` (${userDiagnostics.length})` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "stage"}
              class={`oide-btn oide-btn--compact${activeTab === "stage" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("stage")}
            >
              Bühne (@oide/stage){hasStageOutput ? " ●" : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "tests"}
              class={`oide-btn oide-btn--compact${activeTab === "tests" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("tests")}
            >
              Tests (JUnit 5)
              {junitReport !== null ? ` (${junitReport.passed}/${junitReport.total})` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "timetravel"}
              class={`oide-btn oide-btn--compact${activeTab === "timetravel" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("timetravel")}
            >
              Time-Travel
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "camera"}
              class={`oide-btn oide-btn--compact${activeTab === "camera" ? " oide-btn--primary" : ""}`}
              onClick={() => setActiveTab("camera")}
            >
              Zeiger-Kamera{pointerIncidents.length > 0 ? ` (${pointerIncidents.length})` : ""}
            </button>
          </div>

          {/* Tab Panel Content */}
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: activeTab === "stage" ? "0" : "10px" }}>
            {activeTab === "console" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div style={{ fontSize: "0.8rem", opacity: 0.8 }}>
                  Status: <strong>{exitStatus}</strong>
                  {lastSteps > 0 ? ` · ${lastSteps.toLocaleString("de-DE")} VM-Schritte` : ""}
                </div>

                {stdout.length > 0 ? (
                  <pre
                    class="oide-code"
                    style={{
                      margin: 0,
                      padding: "10px",
                      borderRadius: "6px",
                      background: "var(--oide-surface-raised)",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {stdout}
                  </pre>
                ) : null}

                {stderr.length > 0 ? (
                  <pre
                    class="oide-code"
                    style={{
                      margin: 0,
                      padding: "10px",
                      borderRadius: "6px",
                      background: "rgba(185, 28, 28, 0.1)",
                      color: "#b91c1c",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {stderr}
                  </pre>
                ) : null}

                {trap !== null ? (
                  <div
                    role="alert"
                    style={{
                      padding: "10px",
                      borderRadius: "6px",
                      border: "1px solid #b91c1c",
                      background: "rgba(185, 28, 28, 0.08)",
                    }}
                  >
                    <strong>Laufzeitfehler ({trap.kind}):</strong> {trap.message}
                  </div>
                ) : null}

                {exitStatus === "step_limit" ? (
                  <div
                    role="alert"
                    style={{
                      padding: "10px",
                      borderRadius: "6px",
                      border: "1px solid #b45309",
                      background: "rgba(180, 83, 9, 0.1)",
                    }}
                  >
                    <strong>Schrittlimit erreicht:</strong> Die Ausführung wurde nach{" "}
                    {lastSteps.toLocaleString("de-DE")} VM-Schritten gestoppt (mögliche Endlosschleife).
                  </div>
                ) : null}

                {userDiagnostics.length > 0 ? (
                  <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                    {userDiagnostics.map((d) => {
                      const matchingFixes = quickFixes.filter((fix) =>
                        fix.edits.some(
                          (e) =>
                            e.span.from <= d.span.to && e.span.to >= d.span.from,
                        ),
                      );
                      return (
                        <li
                          key={d.id}
                          style={{
                            padding: "8px 10px",
                            borderRadius: "6px",
                            border: `1px solid ${d.severity === "error" ? "#b91c1c" : "#b45309"}`,
                            background:
                              d.severity === "error"
                                ? "rgba(185, 28, 28, 0.06)"
                                : "rgba(180, 83, 9, 0.06)",
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>
                            [{d.code}] Zeile {d.lineCol.start.line}, Spalte {d.lineCol.start.column}: {d.headline}
                          </div>
                          <div style={{ fontSize: "0.85rem", marginTop: "2px" }}>{d.message}</div>
                          {matchingFixes.length > 0 && !readOnly && onChange ? (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
                              {matchingFixes.map((fix) => (
                                <button
                                  key={fix.id}
                                  type="button"
                                  class="oide-btn oide-btn--compact"
                                  onClick={() => handleApplyQuickFix(fix)}
                                >
                                  ✨ {fix.title}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : liveLspInfo.inlayHints.length > 0 ? (
                  <div style={{ fontSize: "0.78rem", opacity: 0.75 }}>
                    LSP aktiv: keine Fehler · {liveLspInfo.inlayHints.length} Typ-/Parameter-Hinweis(e) erkannt
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === "stage" ? (
              hasStageOutput ? (
                <StageViewport packets={stagePackets} showDemoPicker={false} />
              ) : (
                <div style={{ padding: "12px", fontSize: "0.9rem" }}>
                  Noch keine Turtle-Grafik erzeugt. Starte z.&nbsp;B. das Beispiel{" "}
                  <strong>Java Turtle Koch-Schneeflocke</strong> oder nutze{" "}
                  <code>Turtle t = new Turtle();</code> in deinem Code.
                </div>
              )
            ) : null}

            {activeTab === "tests" ? (
              junitReport === null ? (
                <div style={{ fontSize: "0.9rem" }}>
                  Klicke oben auf <strong>🧪 JUnit-Tests</strong>, um alle <code>@Test</code>-Methoden isoliert auszuführen.
                </div>
              ) : !junitReport.compiled ? (
                <div role="alert" style={{ color: "#b91c1c" }}>
                  Kompilierung fehlgeschlagen ({junitReport.diagnostics.length} Diagnose(n)). Siehe Tab „Konsole &amp; Diagnosen“.
                </div>
              ) : junitReport.total === 0 ? (
                <div>Keine <code>@Test</code>-Methoden gefunden.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontWeight: 600 }}>
                    Ergebnis: {junitReport.passed} / {junitReport.total} bestanden ({junitReport.durationMs} ms)
                  </div>
                  <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                    {junitReport.cases.map((tc) => {
                      const ok = tc.status === "passed";
                      return (
                        <li
                          key={`${tc.className}.${tc.methodName}`}
                          style={{
                            padding: "8px 10px",
                            borderRadius: "6px",
                            border: `1px solid ${ok ? "#15803d" : "#b91c1c"}`,
                            background: ok ? "rgba(21, 128, 61, 0.08)" : "rgba(185, 28, 28, 0.08)",
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>
                            {ok ? "✅" : tc.status === "failed" ? "❌" : "💥"} {tc.className}.{tc.methodName} ({tc.durationMs} ms)
                          </div>
                          {tc.message ? (
                            <div class="oide-code" style={{ fontSize: "0.85rem", marginTop: "4px" }}>
                              {tc.message}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )
            ) : null}

            {activeTab === "timetravel" ? (
              debugSnap === null ? (
                <div style={{ fontSize: "0.9rem" }}>
                  Klicke oben auf <strong>⏪ Time-Travel (Debug)</strong>, um das Programm im Debug-Modus mit Delta-Ringbuffer auszuführen.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={handleStepBack}
                      disabled={debugSnap.stepsExecuted <= 0}
                    >
                      ⏮ Schritt zurück
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={handleStepForward}
                      disabled={debugSnap.halted || debugSnap.trap !== null}
                    >
                      ⏭ Schritt vorwärts
                    </button>
                    <span>
                      Schritt: <strong>{debugSnap.stepsExecuted.toLocaleString("de-DE")}</strong> · Funktion:{" "}
                      <code>{debugSnap.functionName}</code> (PC {debugSnap.pc}) · Aufruftiefe:{" "}
                      <strong>{debugSnap.callDepth}</strong>
                    </span>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                      gap: "8px",
                    }}
                  >
                    <div style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--oide-border)" }}>
                      <div style={{ fontSize: "0.75rem", opacity: 0.75 }}>Lebende Heap-Objekte</div>
                      <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>{debugSnap.heapStats.liveObjects}</div>
                    </div>
                    <div style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--oide-border)" }}>
                      <div style={{ fontSize: "0.75rem", opacity: 0.75 }}>Belegte Heap-Bytes</div>
                      <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>
                        {debugSnap.heapStats.allocatedBytes.toLocaleString("de-DE")} B
                      </div>
                    </div>
                    <div style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--oide-border)" }}>
                      <div style={{ fontSize: "0.75rem", opacity: 0.75 }}>Allokationen gesamt</div>
                      <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>{debugSnap.heapStats.totalAllocations}</div>
                    </div>
                    <div style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--oide-border)" }}>
                      <div style={{ fontSize: "0.75rem", opacity: 0.75 }}>GC-Zyklen / Tombstones</div>
                      <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>
                        {debugSnap.heapStats.gcCycles} / {debugSnap.heapStats.tombstoneCount}
                      </div>
                    </div>
                  </div>
                </div>
              )
            ) : null}

            {activeTab === "camera" ? (
              <HeapCameraView
                snapshot={heapSnap}
                incidents={pointerIncidents}
                onStepBack={handleStepBack}
                onStepForward={handleStepForward}
                onReset={handleResetDebug}
                canStepBack={debugSnap !== null && debugSnap.stepsExecuted > 0}
                canStepForward={
                  debugSnap !== null && !debugSnap.halted && debugSnap.trap === null
                }
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
