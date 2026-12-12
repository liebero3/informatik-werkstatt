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
import { applyQuickFixToSource } from "@oide/java-engine/lsp";
import {
  compileAndRunJavaWithStdlib,
  detectJavaCompilationMode,
  type JUnitRunReport,
} from "@oide/java-engine/stdlib";
import type { HeapStats, RegisterVm, VmTrap } from "@oide/java-engine/vm";
import { TurtleEngine } from "@oide/stage/core";
import {
  AdaptiveTabBar,
  CameraIcon,
  CheckIcon,
  CloseIcon,
  CodeEditorCm6,
  FlaskIcon,
  formatRunTooltipDe,
  HistoryIcon,
  isEditIntersectingLockedRegions,
  isRunShortcutEvent,
  PlayIcon,
  RUN_SHORTCUT_ARIA,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
  TerminalIcon,
  type AdaptiveTabItem,
  type CodeEditorApi,
  type EditorDiagnostic,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import {
  formatElapsedDe,
  JavaExecWorkerClient,
  JavaLspWorkerClient,
  RUNNING_UI_DELAY_MS,
} from "../workers/index.js";
import { JAVA_STARTER_EXAMPLES, type JavaStarterExampleId } from "./examples.js";
import { HeapCameraView } from "./HeapCameraView.js";

export type JavaPanelTab = "console" | "stage" | "tests" | "timetravel" | "camera";

const MAIN_URI = "ws:///Main.java";
const LIVE_LSP_DEBOUNCE_MS = 180;

export interface JavaWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  readonly onChange?: (nextJava: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Console/Stage/Tests/Debugger into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

export interface JavaConsoleNotice {
  readonly kind: "idle" | "empty_ok" | "stage_only" | "cancelled";
  readonly message: string;
  readonly hint?: string;
}

export function resolveJavaConsoleNotice(input: {
  readonly exitStatus: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly hasTrap: boolean;
  readonly userDiagnosticsCount: number;
  readonly hasStageOutput: boolean;
  readonly compilationMode: string;
  readonly examMode: boolean;
}): JavaConsoleNotice | null {
  if (input.exitStatus === "idle") {
    return {
      kind: "idle",
      message: "Bereit. Klicke auf „Ausführen“ oder „JUnit“.",
    };
  }
  if (input.exitStatus === "cancelled") {
    return {
      kind: "cancelled",
      message: "Ausführung abgebrochen.",
    };
  }
  if (
    input.exitStatus === "ok" &&
    input.stdout.length === 0 &&
    input.stderr.length === 0 &&
    !input.hasTrap &&
    input.userDiagnosticsCount === 0
  ) {
    if (input.hasStageOutput) {
      return {
        kind: "stage_only",
        message: "Ausführung erfolgreich — die Grafik wird im Tab „Bühne“ angezeigt.",
      };
    }
    const hint = input.examMode
      ? undefined
      : input.compilationMode === "compact_source"
        ? "Tipp: Nutze IO.println(...), um Text in der Konsole auszugeben."
        : "Tipp: Nutze System.out.println(...), um Text in der Konsole auszugeben.";
    return {
      kind: "empty_ok",
      message: "Ausführung erfolgreich — keine Konsolenausgabe.",
      ...(hint !== undefined ? { hint } : {}),
    };
  }
  return null;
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

function javaStatusLabelDe(status: string): string {
  switch (status) {
    case "idle":
      return "Bereit";
    case "running":
      return "Läuft…";
    case "cancelled":
      return "Abgebrochen";
    case "ok":
      return "Erfolgreich";
    case "compile_error":
      return "Kompilierfehler";
    case "trap":
      return "Laufzeitfehler";
    case "step_limit":
      return "Schrittlimit";
    default:
      return status;
  }
}

/**
 * Interactive 100% client-side Java 21 IDE & Time-Travel Debugger (`@oide/edu-modules/java`).
 * Zero server round-trips, zero `'unsafe-eval'`, zero WASM.
 */
export function JavaWorkspaceView({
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
  onSecondarySlotChange,
}: JavaWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<JavaPanelTab>("console");
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback((tab: JavaPanelTab, revealOnCompact = true) => {
    setActiveTab(tab);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
  }, []);
  const [selectedExample, setSelectedExample] = useState<string>("");
  const [stdout, setStdout] = useState<string>("");
  const [stderr, setStderr] = useState<string>("");
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [diagnosticsSource, setDiagnosticsSource] = useState<string | null>(null);
  const [trap, setTrap] = useState<VmTrap | null>(null);
  const [exitStatus, setExitStatus] = useState<string>("idle");
  const [lastSteps, setLastSteps] = useState<number>(0);

  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [hasStageOutput, setHasStageOutput] = useState<boolean>(false);
  const [junitReport, setJunitReport] = useState<JUnitRunReport | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [showRunningUi, setShowRunningUi] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  const execClientRef = useRef<JavaExecWorkerClient | null>(null);
  const lspClientRef = useRef<JavaLspWorkerClient | null>(null);
  const activeRunTokenRef = useRef<number>(0);
  const latestValueRef = useRef<string>(value);
  latestValueRef.current = value;

  if (execClientRef.current === null) {
    execClientRef.current = new JavaExecWorkerClient();
  }
  if (lspClientRef.current === null) {
    lspClientRef.current = new JavaLspWorkerClient();
  }

  const debugVmRef = useRef<RegisterVm | null>(null);
  const debugArtifactRef = useRef<CompiledJavaArtifact | null>(null);
  const debugReadStringRef = useRef<((objId: number) => string | null) | undefined>(undefined);
  const debugFnNamesRef = useRef<readonly string[]>([]);
  const prevHeapSnapRef = useRef<HeapSnapshot | null>(null);
  const heapHistoryRef = useRef<Map<number, HeapSnapshot>>(new Map());
  const [debugSnap, setDebugSnap] = useState<DebugSnapshot | null>(null);
  const [heapSnap, setHeapSnap] = useState<HeapSnapshot | null>(null);
  const [pointerIncidents, setPointerIncidents] = useState<readonly PointerIncident[]>([]);

  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const handleEditorReady = useCallback(
    (api: CodeEditorApi) => {
      editorApiRef.current = api;
      onEditorReady?.(api);
    },
    [onEditorReady],
  );

  const immediateNextLspRef = useRef<boolean>(true);
  const [liveLspInfo, setLiveLspInfo] = useState<{
    readonly source: string;
    readonly liveDiags: readonly Diagnostic[];
    readonly quickFixes: readonly QuickFix[];
    readonly inlayHintsCount: number;
  }>({
    source: "",
    liveDiags: [],
    quickFixes: [],
    inlayHintsCount: 0,
  });

  useEffect(() => {
    let cancelled = false;
    const lspClient = lspClientRef.current;
    if (!lspClient) {
      return;
    }

    const analyzeAsync = () => {
      void lspClient
        .analyze({ uri: MAIN_URI, source: value, examMode })
        .then((res) => {
          if (cancelled || res.status !== "ok") {
            return;
          }
          if (latestValueRef.current !== res.value.source) {
            return;
          }
          setLiveLspInfo({
            source: res.value.source,
            liveDiags: res.value.diagnostics,
            quickFixes: res.value.quickFixes,
            inlayHintsCount: res.value.inlayHintsCount,
          });
        });
    };

    if (immediateNextLspRef.current) {
      immediateNextLspRef.current = false;
      analyzeAsync();
      return () => {
        cancelled = true;
      };
    }

    const timer = setTimeout(analyzeAsync, LIVE_LSP_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [examMode, value]);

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
      setExitStatus("cancelled");
    }
  }, [isRunning, readOnly]);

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
      activeRunTokenRef.current += 1;
      execClientRef.current?.dispose();
      lspClientRef.current?.dispose();
      debugVmRef.current = null;
      debugArtifactRef.current = null;
      debugReadStringRef.current = undefined;
      debugFnNamesRef.current = [];
      prevHeapSnapRef.current = null;
      heapHistoryRef.current.clear();
    };
  }, []);

  const handleStopRun = useCallback(() => {
    activeRunTokenRef.current += 1;
    execClientRef.current?.cancel();
    setIsRunning(false);
    setShowRunningUi(false);
    setElapsedMs(0);
    setExitStatus("cancelled");
    requestPanelTab("console");
  }, [requestPanelTab]);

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

  const runJava = useCallback(
    (sourceToRun: string, mode: "fast" | "debug") => {
      const compilationMode = detectJavaCompilationMode(sourceToRun);

      if (mode === "debug") {
        // Cancel any background worker run before starting interactive Time-Travel/Heap-Camera debug session.
        activeRunTokenRef.current += 1;
        execClientRef.current?.cancel();
        setIsRunning(false);

        const turtleEngine = new TurtleEngine();
        const res = compileAndRunJavaWithStdlib(sourceToRun, {
          compilationMode,
          debug: true,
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

        if (res.vm && res.artifact) {
          const fnNames = res.artifact.program.functions.map((f) => f.name);
          debugVmRef.current = res.vm;
          debugArtifactRef.current = res.artifact;
          debugReadStringRef.current = res.readString;
          debugFnNamesRef.current = fnNames;
          setDebugSnap(snapshotVm(res.vm, fnNames));
          syncHeapCamera(res.vm, "init");
          requestPanelTab("camera");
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
          requestPanelTab("console");
        }
        return;
      }

      const client = execClientRef.current;
      if (!client) return;

      const runToken = ++activeRunTokenRef.current;
      setIsRunning(true);

      void client
        .run({ source: sourceToRun, compilationMode })
        .then((outcome) => {
          if (activeRunTokenRef.current !== runToken) {
            return;
          }
          setIsRunning(false);

          if (outcome.status === "cancelled" || latestValueRef.current !== sourceToRun) {
            if (outcome.status === "cancelled") {
              setExitStatus("cancelled");
            }
            return;
          }
          if (outcome.status === "error") {
            setStderr(outcome.message);
            setTrap(null);
            setExitStatus("trap");
            requestPanelTab("console");
            return;
          }

          const res = outcome.value;
          setDiagnostics(res.diagnostics);
          setDiagnosticsSource(sourceToRun);
          setStdout(res.stdout);
          setStderr(res.stderr);
          setTrap(res.trap ?? null);
          setExitStatus(res.exitStatus);
          setLastSteps(res.stepsExecuted);

          if (res.hasStageOutput) {
            setStagePackets(res.stagePackets);
            setHasStageOutput(true);
          } else {
            setHasStageOutput(false);
          }

          debugVmRef.current = null;
          debugArtifactRef.current = null;
          debugReadStringRef.current = undefined;
          debugFnNamesRef.current = [];
          prevHeapSnapRef.current = null;
          heapHistoryRef.current.clear();
          setDebugSnap(null);
          setHeapSnap(null);
          setPointerIncidents([]);

          if (res.hasStageOutput && res.compiled && res.exitStatus === "ok") {
            requestPanelTab("stage");
          } else {
            requestPanelTab("console");
          }
        });
    },
    [requestPanelTab, syncHeapCamera],
  );

  const runTests = useCallback((sourceToRun: string) => {
    const client = execClientRef.current;
    if (!client) return;
    const compilationMode = detectJavaCompilationMode(sourceToRun);
    const runToken = ++activeRunTokenRef.current;
    setIsRunning(true);

    void client
      .runJUnit({ source: sourceToRun, compilationMode })
      .then((outcome) => {
        if (activeRunTokenRef.current !== runToken) {
          return;
        }
        setIsRunning(false);
        if (outcome.status === "cancelled" || latestValueRef.current !== sourceToRun) {
          if (outcome.status === "cancelled") {
            setExitStatus("cancelled");
          }
          return;
        }
        if (outcome.status === "error") {
          setStderr(outcome.message);
          setExitStatus("trap");
          requestPanelTab("console");
          return;
        }
        const report = outcome.value;
        setJunitReport(report);
        setDiagnostics(report.diagnostics);
        setDiagnosticsSource(sourceToRun);
        requestPanelTab("tests");
      });
  }, [requestPanelTab]);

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
      if (examMode && !fix.examAllowed) return;
      const lspClient = lspClientRef.current;
      if (!lspClient) return;
      const sourceSnapshot = value;
      // Re-validate against the current editor `value` in the LSP worker
      // so stale-offset edits can never corrupt modified source code.
      void lspClient
        .validateQuickFix({
          uri: MAIN_URI,
          source: sourceSnapshot,
          fixId: fix.id,
          examMode,
        })
        .then((res) => {
          if (res.status !== "ok" || res.value === null) return;
          if (latestValueRef.current !== sourceSnapshot) return;
          const validatedFix = res.value;
          const locked = editorApiRef.current?.getLockedRegions() ?? [];
          if (
            locked.length > 0 &&
            validatedFix.edits.some((edit) =>
              isEditIntersectingLockedRegions(locked, edit.span.from, edit.span.to),
            )
          ) {
            return;
          }
          const patched = applyQuickFixToSource(sourceSnapshot, MAIN_URI, validatedFix);
          if (patched !== sourceSnapshot) {
            onChange(patched);
          }
        });
    },
    [examMode, onChange, readOnly, value],
  );

  const handleSelectExample = useCallback(
    (exampleId: string) => {
      setSelectedExample(exampleId);
      const ex = JAVA_STARTER_EXAMPLES.find((e) => e.id === (exampleId as JavaStarterExampleId));
      if (!ex) return;
      // Cancel any in-flight worker run before replacing the editor source.
      activeRunTokenRef.current += 1;
      execClientRef.current?.cancel();
      setIsRunning(false);
      setShowRunningUi(false);
      setElapsedMs(0);
      immediateNextLspRef.current = true;
      onChange?.(ex.source);
    },
    [onChange],
  );

  const userDiagnostics = useMemo(() => {
    if (diagnosticsSource === value) {
      const base = diagnostics.filter((d) => !d.uri.startsWith("stdlib:///"));
      if (base.length > 0) {
        return base;
      }
    }
    return liveLspInfo.liveDiags;
  }, [diagnostics, diagnosticsSource, liveLspInfo.liveDiags, value]);

  const quickFixes = useMemo(
    () =>
      userDiagnostics.length > 0 && liveLspInfo.source === value
        ? liveLspInfo.quickFixes.filter((fix) => !examMode || fix.examAllowed)
        : [],
    [examMode, liveLspInfo.quickFixes, liveLspInfo.source, userDiagnostics.length, value],
  );

  const editorDiagnostics = useMemo<readonly EditorDiagnostic[]>(
    () =>
      userDiagnostics
        .filter((d) => !examMode || d.examVisible)
        .map((d) => {
          const matching = quickFixes.filter((fix) =>
            fix.edits.some(
              (e) => e.span.from <= d.span.to && e.span.to >= d.span.from,
            ),
          );
          return {
            id: d.id,
            severity: d.severity,
            code: d.code,
            message: d.headline,
            ...(d.message.length > 0 && d.message !== d.headline ? { hint: d.message } : {}),
            line: d.lineCol.start.line,
            column: d.lineCol.start.column,
            endLine: d.lineCol.end.line,
            endColumn: d.lineCol.end.column,
            ...(matching.length > 0
              ? {
                  quickFixes: matching.map((fix) => ({
                    id: fix.id,
                    title: fix.title,
                  })),
                }
              : {}),
          };
        }),
    [examMode, quickFixes, userDiagnostics],
  );

  const handleApplyInlineQuickFix = useCallback(
    (_diagnosticId: string, quickFixId: string) => {
      const fix = quickFixes.find((f) => f.id === quickFixId);
      if (fix) {
        handleApplyQuickFix(fix);
      }
    },
    [handleApplyQuickFix, quickFixes],
  );

  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunFast = useCallback(() => {
    runJava(value, "fast");
  }, [runJava, value]);
  const handleRunOrStop = useCallback(() => {
    if (isRunning) {
      handleStopRun();
    } else {
      handleRunFast();
    }
  }, [handleRunFast, handleStopRun, isRunning]);

  const compilationMode = useMemo(() => detectJavaCompilationMode(value), [value]);
  const consoleNotice = useMemo(
    () =>
      resolveJavaConsoleNotice({
        exitStatus,
        stdout,
        stderr,
        hasTrap: trap !== null,
        userDiagnosticsCount: userDiagnostics.length,
        hasStageOutput,
        compilationMode,
        examMode,
      }),
    [compilationMode, examMode, exitStatus, hasStageOutput, stderr, stdout, trap, userDiagnostics.length],
  );

  const renderConsoleTab = useCallback(
    () => (
      <div class="oide-stack">
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span
            class={`oide-status-pill ${
              exitStatus === "ok"
                ? "oide-status-pill--ok"
                : exitStatus === "idle" || exitStatus === "cancelled"
                  ? "oide-status-pill--idle"
                  : "oide-status-pill--error"
            }`}
          >
            {javaStatusLabelDe(exitStatus)}
          </span>
          {showVmMetrics && lastSteps > 0 ? (
            <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              {lastSteps.toLocaleString("de-DE")} VM-Schritte
            </span>
          ) : null}
        </div>

        {consoleNotice !== null ? (
          <div
            role="status"
            class={`oide-card${
              consoleNotice.kind === "idle" || consoleNotice.kind === "cancelled"
                ? ""
                : " oide-card--ok"
            }`}
          >
            <div style={{ fontWeight: consoleNotice.kind === "idle" ? 400 : 500 }}>
              {consoleNotice.message}
            </div>
            {consoleNotice.hint !== undefined ? (
              <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginTop: "4px" }}>
                {consoleNotice.hint}
              </div>
            ) : null}
          </div>
        ) : null}

        {stdout.length > 0 ? (
          <pre class="oide-code oide-console-pre">{stdout}</pre>
        ) : null}

        {stderr.length > 0 ? (
          <pre class="oide-code oide-console-pre oide-console-pre--error">{stderr}</pre>
        ) : null}

        {trap !== null ? (
          <div role="alert" class="oide-card oide-card--error">
            <strong>Laufzeitfehler ({trap.kind}):</strong> {trap.message}
          </div>
        ) : null}

        {exitStatus === "step_limit" ? (
          <div role="alert" class="oide-card oide-card--warning">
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
                  class={`oide-card ${d.severity === "error" ? "oide-card--error" : "oide-card--warning"}`}
                >
                  <button
                    type="button"
                    class="oide-diag-btn"
                    onClick={() => {
                      editorApiRef.current?.jumpToPosition(
                        d.lineCol.start.line,
                        d.lineCol.start.column,
                        {
                          endLine: d.lineCol.end.line,
                          endColumn: d.lineCol.end.column,
                        },
                      );
                    }}
                  >
                    <div style={{ fontWeight: 600 }}>
                      [{d.code}] Zeile {d.lineCol.start.line}, Spalte {d.lineCol.start.column}: {d.headline}
                    </div>
                    <div style={{ fontSize: "12.5px", marginTop: "2px" }}>{d.message}</div>
                  </button>
                  {matchingFixes.length > 0 && !readOnly && onChange ? (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
                      {matchingFixes.map((fix) => (
                        <button
                          key={fix.id}
                          type="button"
                          class="oide-btn oide-btn--compact"
                          onClick={() => handleApplyQuickFix(fix)}
                        >
                          <CheckIcon size={12} />
                          <span>{fix.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : showVmMetrics && liveLspInfo.inlayHintsCount > 0 ? (
          <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
            LSP aktiv: keine Fehler · {liveLspInfo.inlayHintsCount} Typ-/Parameter-Hinweis(e) erkannt
          </div>
        ) : null}
      </div>
    ),
    [
      consoleNotice,
      exitStatus,
      handleApplyQuickFix,
      lastSteps,
      liveLspInfo.inlayHintsCount,
      onChange,
      quickFixes,
      readOnly,
      showVmMetrics,
      stderr,
      stdout,
      trap,
      userDiagnostics,
    ],
  );

  const renderStageTab = useCallback(
    () =>
      hasStageOutput ? (
        <StageViewport packets={stagePackets} showDemoPicker={false} />
      ) : (
        <div class="oide-empty-state">
          Noch keine Turtle-Grafik erzeugt. Wähle oben ein Beispiel wie{" "}
          <strong>Java Turtle Koch-Schneeflocke</strong> oder nutze{" "}
          <code>Turtle t = new Turtle();</code> in deinem Code.
        </div>
      ),
    [hasStageOutput, stagePackets],
  );

  const renderTestsTab = useCallback(
    () => (
      <div class="oide-stack">
        {junitReport === null ? (
          <div class="oide-empty-state" style={{ padding: 0 }}>
            Klicke oben auf <strong>JUnit</strong>, um alle <code>@Test</code>-Methoden isoliert auszuführen.
          </div>
        ) : !junitReport.compiled ? (
          <div role="alert" class="oide-card oide-card--error">
            Kompilierung fehlgeschlagen ({junitReport.diagnostics.length} Diagnose(n)). Siehe Tab „Konsole“.
          </div>
        ) : junitReport.total === 0 ? (
          <div class="oide-empty-state" style={{ padding: 0 }}>
            Keine <code>@Test</code>-Methoden gefunden.
          </div>
        ) : (
          <>
            <div style={{ fontWeight: 600, fontSize: "13px" }}>
              Ergebnis: {junitReport.passed} / {junitReport.total} bestanden ({junitReport.durationMs} ms)
            </div>
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
              {junitReport.cases.map((tc) => {
                const ok = tc.status === "passed";
                return (
                  <li
                    key={`${tc.className}.${tc.methodName}`}
                    class={`oide-card ${ok ? "oide-card--ok" : "oide-card--error"}`}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600, fontSize: "13px" }}>
                      <span style={{ color: ok ? "var(--oide-success)" : "var(--oide-danger)", display: "inline-flex" }}>
                        {ok ? <CheckIcon size={14} /> : <CloseIcon size={14} />}
                      </span>
                      <span>
                        {tc.className}.{tc.methodName}
                      </span>
                      <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)", fontWeight: 400 }}>
                        ({tc.durationMs} ms)
                      </span>
                    </div>
                    {tc.message ? (
                      <div class="oide-code" style={{ fontSize: "12.5px", marginTop: "4px" }}>
                        {tc.message}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    ),
    [junitReport],
  );

  const renderTimeTravelTab = useCallback(
    () => (
      <div class="oide-stack">
        {debugSnap === null ? (
          <div class="oide-empty-state" style={{ padding: 0 }}>
            Klicke oben auf <strong>Debug</strong>, um das Programm im Time-Travel-Modus mit Delta-Ringbuffer auszuführen.
          </div>
        ) : (
          <>
            <div class="oide-toolbar" style={{ padding: 0 }}>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleStepBack}
                disabled={debugSnap.stepsExecuted <= 0}
              >
                <StepBackIcon size={13} />
                <span>Zurück</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleStepForward}
                disabled={debugSnap.halted || debugSnap.trap !== null}
              >
                <StepForwardIcon size={13} />
                <span>Vorwärts</span>
              </button>
              <span style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                Schritt <strong style={{ color: "var(--oide-fg)" }}>{debugSnap.stepsExecuted.toLocaleString("de-DE")}</strong> ·{" "}
                <code>{debugSnap.functionName}</code> (PC {debugSnap.pc}) · Tiefe{" "}
                <strong style={{ color: "var(--oide-fg)" }}>{debugSnap.callDepth}</strong>
              </span>
            </div>

            <div class="oide-metric-grid">
              <div class="oide-card">
                <div class="oide-metric-label">Lebende Heap-Objekte</div>
                <div class="oide-metric-value">{debugSnap.heapStats.liveObjects}</div>
              </div>
              <div class="oide-card">
                <div class="oide-metric-label">Belegte Heap-Bytes</div>
                <div class="oide-metric-value">
                  {debugSnap.heapStats.allocatedBytes.toLocaleString("de-DE")} B
                </div>
              </div>
              <div class="oide-card">
                <div class="oide-metric-label">Allokationen gesamt</div>
                <div class="oide-metric-value">{debugSnap.heapStats.totalAllocations}</div>
              </div>
              <div class="oide-card">
                <div class="oide-metric-label">GC-Zyklen / Tombstones</div>
                <div class="oide-metric-value">
                  {debugSnap.heapStats.gcCycles} / {debugSnap.heapStats.tombstoneCount}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    ),
    [debugSnap, handleStepBack, handleStepForward],
  );

  const renderCameraTab = useCallback(
    () => (
      <div class="oide-stack" style={{ flex: "1 1 auto" }}>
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
      </div>
    ),
    [debugSnap, handleResetDebug, handleStepBack, handleStepForward, heapSnap, pointerIncidents],
  );

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "console",
        labelDe: "Konsole",
        icon: <TerminalIcon size={14} />,
        ...(userDiagnostics.length > 0 ? { badgeCount: userDiagnostics.length } : {}),
        render: renderConsoleTab,
      },
      {
        id: "stage",
        labelDe: hasStageOutput ? "Bühne •" : "Bühne",
        shortLabelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: renderStageTab,
      },
      {
        id: "tests",
        labelDe:
          junitReport !== null
            ? `Tests (${junitReport.passed}/${junitReport.total})`
            : "Tests",
        shortLabelDe: "Tests",
        icon: <FlaskIcon size={14} />,
        render: renderTestsTab,
      },
      {
        id: "timetravel",
        labelDe: "Time-Travel",
        shortLabelDe: "Debug",
        icon: <HistoryIcon size={14} />,
        render: renderTimeTravelTab,
      },
      {
        id: "camera",
        labelDe: "Zeiger-Kamera",
        shortLabelDe: "Kamera",
        icon: <CameraIcon size={14} />,
        ...(pointerIncidents.length > 0 ? { badgeCount: pointerIncidents.length } : {}),
        render: renderCameraTab,
      },
    ],
    [
      hasStageOutput,
      junitReport,
      pointerIncidents.length,
      renderCameraTab,
      renderConsoleTab,
      renderStageTab,
      renderTestsTab,
      renderTimeTravelTab,
      userDiagnostics.length,
    ],
  );

  const standaloneTabItems: readonly AdaptiveTabItem[] = useMemo(
    () =>
      secondaryTabs.map((t) => ({
        id: t.id,
        label: t.labelDe,
        ...(t.shortLabelDe !== undefined ? { shortLabel: t.shortLabelDe } : {}),
        ...(t.icon !== undefined ? { icon: t.icon } : {}),
        ...(t.badgeCount !== undefined ? { badgeCount: t.badgeCount } : {}),
      })),
    [secondaryTabs],
  );

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: "console",
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [focusTabRequest, onSecondarySlotChange, secondaryTabs]);

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    return () => {
      onSecondarySlotChange(null);
    };
  }, [onSecondarySlotChange]);

  const isSplitSlot = onSecondarySlotChange !== undefined;

  return (
    <div
      class="oide-workspace-pane"
      onKeyDown={(e) => {
        if (isRunShortcutEvent(e)) {
          e.preventDefault();
          if (e.repeat) return;
          handleRunOrStop();
        }
      }}
    >
      {/* Java Control Bar — Responsive Wrap on Narrow Viewports */}
      <div
        role="toolbar"
        aria-label="Java-Steuerung"
        class="oide-toolbar oide-toolbar--bar"
      >
        {showRunningUi ? (
          <button
            type="button"
            class="oide-btn oide-btn--danger oide-btn--compact"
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
            class="oide-btn oide-btn--primary oide-btn--compact"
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
          onClick={() => runTests(value)}
        >
          <FlaskIcon size={13} />
          <span>JUnit</span>
        </button>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={isRunning}
          onClick={() => runJava(value, "debug")}
        >
          <HistoryIcon size={13} />
          <span>Debug</span>
        </button>

        {showRunningUi ? (
          <span role="status" aria-live="polite" class="oide-toolbar-meta" style={{ marginLeft: 0 }}>
            <span aria-hidden="true" class="oide-running-dot" />
            <span>Läuft… {formatElapsedDe(elapsedMs)}</span>
          </span>
        ) : null}

        <select
          aria-label="Starter-Beispiel auswählen"
          class="oide-select oide-toolbar-select"
          value={selectedExample}
          onChange={(e) => handleSelectExample(e.currentTarget.value)}
          style={{ marginLeft: "auto" }}
        >
          <option value="">Beispiel laden…</option>
          {JAVA_STARTER_EXAMPLES.map((ex) => (
            <option key={ex.id} value={ex.id}>
              {ex.labelDe}
            </option>
          ))}
        </select>
      </div>

      {/* Split-Slot Mode: Full-Height Code Editor in Zone C (Secondary tabs projected into Zone D) */}
      {isSplitSlot ? (
        <div class="oide-workspace-editor-slot">
          <CodeEditorCm6
            value={value}
            theme={theme}
            language="java"
            readOnly={readOnly}
            diagnostics={editorDiagnostics}
            {...(fontSizePx !== undefined ? { fontSizePx } : {})}
            {...(wordWrap !== undefined ? { wordWrap } : {})}
            {...(tabSize !== undefined ? { tabSize } : {})}
            onRunShortcut={handleRunOrStop}
            onApplyQuickFix={handleApplyInlineQuickFix}
            {...(onChange !== undefined ? { onChange } : {})}
            onEditorReady={handleEditorReady}
          />
        </div>
      ) : (
        /* Standalone Backwards-Compatible Layout */
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr)",
            gridTemplateRows: "minmax(200px, 1fr) minmax(200px, 1fr)",
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          <div class="oide-workspace-editor-slot" style={{ borderBottom: "1px solid var(--oide-border)" }}>
            <CodeEditorCm6
              value={value}
              theme={theme}
              language="java"
              readOnly={readOnly}
              diagnostics={editorDiagnostics}
              {...(fontSizePx !== undefined ? { fontSizePx } : {})}
              {...(wordWrap !== undefined ? { wordWrap } : {})}
              {...(tabSize !== undefined ? { tabSize } : {})}
              onRunShortcut={handleRunOrStop}
              onApplyQuickFix={handleApplyInlineQuickFix}
              {...(onChange !== undefined ? { onChange } : {})}
              onEditorReady={handleEditorReady}
            />
          </div>

          <div class="oide-workspace-pane">
            <div class="oide-tabbar-strip">
              <AdaptiveTabBar
                items={standaloneTabItems}
                activeId={activeTab}
                onSelect={(id) => setActiveTab(id as JavaPanelTab)}
                ariaLabel="Java-Ausgabebereiche"
                variant="segmented"
              />
            </div>

            <div style={{ flex: 1, minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto" }}>
              {activeTab === "console" ? renderConsoleTab() : null}
              {activeTab === "stage" ? renderStageTab() : null}
              {activeTab === "tests" ? renderTestsTab() : null}
              {activeTab === "timetravel" ? renderTimeTravelTab() : null}
              {activeTab === "camera" ? renderCameraTab() : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
