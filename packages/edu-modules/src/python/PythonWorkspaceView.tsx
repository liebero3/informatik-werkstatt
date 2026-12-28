import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  AdaptiveTabBar,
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
  type AdaptiveTabItem,
  type CodeEditorApi,
  type EditorCollabConfig,
  type EditorDiagnostic,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import {
  clearPinnedRunSnapshots,
  compareRunOutputs,
  compareStageRuns,
  computeSourceDiff,
  createPinnedRunSnapshot,
  pinRunSnapshot,
  removePinnedRunSnapshot,
  shouldResetWorkspaceSession,
  type PinnedRunSnapshot,
  type StageCompareViewMode,
} from "../run-compare.js";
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
import {
  buildPythonWatchTimeline,
  diffPythonTraceAt,
  extractPythonSourcePreviewLines,
  findNextPythonBreakpointIndex,
} from "./python-debugger.js";
import type { PythonExitStatus, PythonTraceFrame } from "./vm.js";

export type PythonPanelTab = "stage" | "console" | "variables" | "timetravel";

const PYTHON_INPUT_DEMO_ID = "python-input-interactive-demo";
const PYTHON_INPUT_DEMO_LABEL_DE = "Konsole: Eingabe mit input() (interaktiv)";
const PYTHON_INPUT_DEMO_SOURCE = `name = input("Wie heißt du? ")
alter = int(input("Wie alt bist du? "))
print(f"Hallo {name}! In einem Jahr bist du {alter + 1}.")
`;

function parsePythonStdinPrefillLines(rawText: string): readonly string[] {
  if (rawText.length === 0) {
    return [];
  }
  return rawText.replace(/\r\n/g, "\n").split("\n");
}

interface PythonInputCheckpoint {
  readonly stdoutOffset: number;
  readonly text: string;
}

type PythonConsoleTranscriptEntry =
  | { readonly kind: "output"; readonly text: string }
  | { readonly kind: "input"; readonly text: string; readonly isEmpty: boolean }
  | { readonly kind: "eof" };

export function hasLocalPythonEdits(
  currentSource: string,
  baselineSource: string,
  knownStarterSources: readonly string[],
): boolean {
  if (currentSource.trim().length === 0) {
    return false;
  }
  if (currentSource === baselineSource) {
    return false;
  }
  if (knownStarterSources.includes(currentSource)) {
    return false;
  }
  return true;
}

export function buildPythonConsoleTranscript(input: {
  readonly stdout: string;
  readonly checkpoints: readonly PythonInputCheckpoint[];
  readonly eofSent?: boolean;
}): readonly PythonConsoleTranscriptEntry[] {
  const entries: PythonConsoleTranscriptEntry[] = [];
  let cursor = 0;
  const totalLen = input.stdout.length;

  for (const cp of input.checkpoints) {
    const offset = Math.max(cursor, Math.min(totalLen, cp.stdoutOffset));
    if (offset > cursor) {
      entries.push({ kind: "output", text: input.stdout.slice(cursor, offset) });
      cursor = offset;
    }
    entries.push({
      kind: "input",
      text: cp.text,
      isEmpty: cp.text.length === 0,
    });
  }

  if (cursor < totalLen) {
    entries.push({ kind: "output", text: input.stdout.slice(cursor) });
  }

  if (input.eofSent === true) {
    entries.push({ kind: "eof" });
  }

  return entries;
}

function resolvePythonVisiblePrompt(stdout: string, inputPrompt: string): string | null {
  const trimmedPrompt = inputPrompt.trim();
  if (trimmedPrompt.length === 0) {
    return stdout.trim().length === 0 ? "Eingabe erwartet:" : null;
  }
  if (stdout.endsWith(inputPrompt) || stdout.trimEnd().endsWith(trimmedPrompt)) {
    return null;
  }
  return inputPrompt;
}

const PYTHON_KNOWN_STARTER_SOURCES: readonly string[] = [
  PYTHON_INPUT_DEMO_SOURCE,
  ...PYTHON_STARTER_EXAMPLES.map((e) => e.source),
];

export interface PythonWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  /** The open file, if the workspace has several. */
  readonly activeFilePath?: string;
  /** Whole workspace is frozen (e.g. exam): neither editing nor running with input. */
  readonly readOnly?: boolean;
  /** Only the open file is read-only; running it stays possible. */
  readonly fileLocked?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  /** Optional session/task/workspace identity key; changing it clears RAM-only debug & compare state. */
  readonly sessionKey?: string;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional realtime pair-programming collaboration config forwarded to CodeEditorCm6. */
  readonly collab?: EditorCollabConfig;
  /** Other project files by path that the program may open with `GridWorld.load(...)`. */
  readonly dataFiles?: Readonly<Record<string, string>>;
  readonly onChange?: (nextPython: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/Console/Vars/Time-Travel into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

export interface PythonConsoleNotice {
  readonly kind: "idle" | "empty_ok" | "stage_only" | "timetravel_empty" | "no_output" | "cancelled";
  readonly message: string;
  readonly hint?: string;
}

export function resolvePythonConsoleNotice(input: {
  readonly exitStatus: PythonExitStatus | "idle" | "cancelled" | "awaiting_input";
  readonly displayedStdout: string;
  readonly hasDiagnostics: boolean;
  readonly hasStageOutput: boolean;
  readonly inTimeTravelFrame: boolean;
  readonly examMode: boolean;
}): PythonConsoleNotice | null {
  if (input.exitStatus === "awaiting_input") {
    return null;
  }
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
      message: "Bereit. Klicke auf „Ausführen“ oder „Schrittweise starten“.",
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

function exitStatusLabelDe(status: PythonExitStatus | "idle" | "cancelled" | "awaiting_input"): string {
  switch (status) {
    case "idle":
      return "Bereit";
    case "awaiting_input":
      return "Wartet auf Eingabe…";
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
    case "output_limit":
      return "Zu viel Ausgabe (Endlosschleife?)";
    case "stage_limit":
      return "Zu viel auf der Bühne (Endlosschleife?)";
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
  activeFilePath,
  readOnly = false,
  fileLocked = false,
  showVmMetrics = false,
  examMode = false,
  sessionKey,
  fontSizePx,
  wordWrap,
  tabSize,
  collab,
  dataFiles,
  onChange,
  onEditorReady,
  onSecondarySlotChange,
}: PythonWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<PythonPanelTab>("stage");
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback((tab: PythonPanelTab, revealOnCompact = true) => {
    setActiveTab(tab);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
  }, []);
  const [selectedExample, setSelectedExample] = useState<string>("");
  const [stdout, setStdout] = useState<string>("");
  const [diagnostics, setDiagnostics] = useState<readonly PythonDiagnostic[]>([]);
  const [diagnosticsSource, setDiagnosticsSource] = useState<string | null>(null);
  const [exitStatus, setExitStatus] = useState<
    PythonExitStatus | "idle" | "cancelled" | "awaiting_input"
  >("idle");
  const [stepsExecuted, setStepsExecuted] = useState<number>(0);
  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [traceFrames, setTraceFrames] = useState<readonly PythonTraceFrame[]>([]);
  const [traceIndex, setTraceIndex] = useState<number>(-1);
  const [programChanged, setProgramChanged] = useState<boolean>(false);
  const [finalLocals, setFinalLocals] = useState<Readonly<Record<string, string>>>({});
  const [selectedAnchor, setSelectedAnchor] = useState<SourceAnchor | null>(null);

  // Source-line debugger state (Issue #121) — strictly RAM-only.
  const [breakpoints, setBreakpoints] = useState<ReadonlySet<number>>(() => new Set());
  const [watchedVar, setWatchedVar] = useState<string>("");
  const [showVmDetails, setShowVmDetails] = useState<boolean>(false);

  // Run comparison state (Issue #122) — strictly RAM-only, bounded, auto-cleared on switch.
  const [pinnedRuns, setPinnedRuns] = useState<readonly PinnedRunSnapshot[]>([]);
  const [selectedPinnedRunId, setSelectedPinnedRunId] = useState<string | null>(null);
  const [showCompareSourceDiff, setShowCompareSourceDiff] = useState<boolean>(false);
  const [stageCompareMode, setStageCompareMode] = useState<StageCompareViewMode>("current");
  const [stageOverlayOpacity, setStageOverlayOpacity] = useState<number>(50);
  const [lastRunStdin, setLastRunStdin] = useState<string>("");
  const lastRunStdinLines = useMemo(
    () => parsePythonStdinPrefillLines(lastRunStdin),
    [lastRunStdin],
  );

  // The recorded lines only fit the program that ran: end stepping once it is edited.
  const tracedSourceRef = useRef<string>(value);
  useEffect(() => {
    if (traceFrames.length > 0 && tracedSourceRef.current !== value) {
      setTraceFrames([]);
      setTraceIndex(-1);
      setProgramChanged(true);
    }
  }, [traceFrames, value]);

  // Automatically clear RAM-only debug & run-comparison state on session/task/workspace switch (#122).
  const prevSessionKeyRef = useRef<string | undefined>(sessionKey);
  useEffect(() => {
    const prevKey = prevSessionKeyRef.current;
    prevSessionKeyRef.current = sessionKey;
    if (
      !shouldResetWorkspaceSession({
        prevSessionKey: prevKey,
        nextSessionKey: sessionKey,
      })
    ) {
      return;
    }
    setTraceFrames([]);
    setTraceIndex(-1);
    setProgramChanged(false);
    setBreakpoints((cur) => (cur.size === 0 ? cur : new Set()));
    setWatchedVar("");
    setPinnedRuns(clearPinnedRunSnapshots());
    setSelectedPinnedRunId(null);
    setShowCompareSourceDiff(false);
    setStageCompareMode("current");
    setLastRunStdin("");
  }, [sessionKey]);

  const handleToggleBreakpoint = useCallback((lineNumber: number) => {
    setBreakpoints((prev) => {
      const next = new Set(prev);
      if (next.has(lineNumber)) {
        next.delete(lineNumber);
      } else {
        next.add(lineNumber);
      }
      return next;
    });
  }, []);
  const handleBreakpointsMoved = useCallback((lines: readonly number[]) => {
    setBreakpoints(new Set(lines));
  }, []);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [showRunningUi, setShowRunningUi] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  // Interactive zero-SAB stdin state (Issue #60, #114) — strictly RAM-only (0 localStorage).
  const [stdinHistoryLines, setStdinHistoryLines] = useState<readonly string[]>([]);
  const [stdinPrefillCount, setStdinPrefillCount] = useState<number>(0);
  const [stdinCheckpoints, setStdinCheckpoints] = useState<readonly PythonInputCheckpoint[]>([]);
  const [stdinEofSent, setStdinEofSent] = useState<boolean>(false);
  const [awaitingInput, setAwaitingInput] = useState<boolean>(false);
  const [inputPrompt, setInputPrompt] = useState<string>("");
  const [inputPromptSeq, setInputPromptSeq] = useState<number>(0);
  const [pendingInputLine, setPendingInputLine] = useState<string>("");
  const [stdinPrefillOpen, setStdinPrefillOpen] = useState<boolean>(false);
  const [stdinPrefillText, setStdinPrefillText] = useState<string>("");
  const lastTraceModeRef = useRef<boolean>(false);
  const stdinInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedPromptSeqRef = useRef<number>(0);

  // Confirm-before-overwrite state for starter examples (Issue #100).
  const [pendingExampleConfirm, setPendingExampleConfirm] = useState<{
    readonly id: string;
    readonly label: string;
    readonly source: string;
  } | null>(null);
  const baselineSourceRef = useRef<string>(value);

  // Reliably auto-focus inline stdin input when a new prompt awaits input (#114),
  // using double-rAF so compact tab/drawer transitions finish mounting first, while
  // respecting manually moved focus between renders.
  useEffect(() => {
    if (!awaitingInput || inputPromptSeq === 0) {
      return;
    }
    if (lastFocusedPromptSeqRef.current === inputPromptSeq) {
      return;
    }
    let raf1 = 0;
    let raf2 = 0;
    const focusInput = () => {
      const el = stdinInputRef.current;
      if (el !== null && !el.disabled) {
        lastFocusedPromptSeqRef.current = inputPromptSeq;
        el.focus({ preventScroll: false });
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "nearest" });
        }
      }
    };
    if (typeof requestAnimationFrame === "function") {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(focusInput);
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    focusInput();
    return;
  }, [awaitingInput, inputPromptSeq]);

  // Clear stale interactive stdin state whenever the Python source is edited.
  const prevValueForStdinRef = useRef<string>(value);
  useEffect(() => {
    if (prevValueForStdinRef.current === value) {
      return;
    }
    prevValueForStdinRef.current = value;
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setStdinPrefillCount((c) => (c === 0 ? c : 0));
    setStdinCheckpoints((cps) => (cps.length === 0 ? cps : []));
    setStdinEofSent((sent) => (sent ? false : sent));
    setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));
  }, [value]);

  const editorReadOnly = readOnly || fileLocked;
  useEffect(() => {
    if (editorReadOnly) {
      setPendingExampleConfirm(null);
    }
  }, [editorReadOnly]);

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
    if (readOnly && (isRunning || awaitingInput)) {
      activeRunTokenRef.current += 1;
      execClientRef.current?.cancel();
      setIsRunning(false);
      setShowRunningUi(false);
      setElapsedMs(0);
      setAwaitingInput(false);
      setInputPrompt("");
      setPendingInputLine("");
      setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
      setDiagnostics([]);
      setDiagnosticsSource(null);
      setStdout("");
      setTraceFrames([]);
      setTraceIndex(-1);
      setExitStatus("cancelled");
    }
  }, [awaitingInput, isRunning, readOnly]);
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
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setDiagnostics([]);
    setDiagnosticsSource(null);
    setStdout("");
    setTraceFrames([]);
    setTraceIndex(-1);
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

  const executePython = useCallback(
    (
      sourceToRun: string,
      traceMode: boolean,
      stdinOptions?: {
        readonly stdinLines: readonly string[];
        readonly interactiveInput: boolean;
      },
    ) => {
      const client = execClientRef.current;
      if (!client) return;

      lastTraceModeRef.current = traceMode;
      const effectiveStdinLines =
        stdinOptions !== undefined
          ? stdinOptions.stdinLines
          : parsePythonStdinPrefillLines(stdinPrefillText);
      const effectiveInteractive =
        stdinOptions !== undefined ? stdinOptions.interactiveInput : true;
      setLastRunStdin(effectiveStdinLines.join("\n"));

      if (stdinOptions === undefined) {
        setStdinHistoryLines(effectiveStdinLines);
        setStdinPrefillCount(effectiveStdinLines.length);
        setStdinCheckpoints([]);
        setStdinEofSent(false);
        setPendingInputLine("");
        setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));
      }
      setAwaitingInput(false);
      setInputPrompt("");

      const runToken = ++activeRunTokenRef.current;
      setProgramChanged(false);
      setIsRunning(true);

      void client
        .run({
          source: sourceToRun,
          trace: traceMode,
          fileName: "main.py",
          stdinLines: effectiveStdinLines,
          interactiveInput: effectiveInteractive,
          ...(dataFiles !== undefined ? { files: dataFiles } : {}),
        })
        .then((outcome) => {
          if (activeRunTokenRef.current !== runToken) {
            return;
          }
          setIsRunning(false);

          if (outcome.status === "cancelled" || latestValueRef.current !== sourceToRun) {
            if (outcome.status === "cancelled") {
              setAwaitingInput(false);
              setInputPrompt("");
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
            setAwaitingInput(false);
            setInputPrompt("");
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
            requestPanelTab("console");
            return;
          }

          const res = outcome.value;
          const isAwaiting =
            res.terminatedReason === "awaiting_input" || res.awaitingInput === true;
          setExitStatus(isAwaiting ? "awaiting_input" : res.exitStatus);
          setAwaitingInput(isAwaiting);
          setInputPrompt(isAwaiting ? (res.inputPrompt ?? "") : "");
          if (isAwaiting) {
            setInputPromptSeq((seq) => seq + 1);
          }
          setStdout(res.stdout);
          setDiagnostics(res.diagnostics);
          setDiagnosticsSource(sourceToRun);
          setStepsExecuted(res.stepsExecuted);
          setStagePackets(res.stagePackets);
          setFinalLocals(res.finalLocals);
          setSelectedAnchor(null);

          if (traceMode && res.trace.length > 0) {
            tracedSourceRef.current = sourceToRun;
            setTraceFrames(res.trace);
            // Start cleanly at the first meaningful source step (frame 0), never at the end!
            setTraceIndex(0);
          } else {
            setTraceFrames([]);
            setTraceIndex(-1);
          }

          if (isAwaiting || res.diagnostics.length > 0) {
            requestPanelTab("console");
          } else if (traceMode && res.trace.length > 0) {
            requestPanelTab("timetravel");
          } else if (res.stagePackets.length > 0) {
            requestPanelTab("stage");
          } else {
            requestPanelTab("console");
          }
        });
    },
    [dataFiles, requestPanelTab, stdinPrefillText],
  );

  const handleSubmitStdinLine = useCallback(() => {
    if (!awaitingInput || isRunning) return;
    const submitted = pendingInputLine;
    const nextLines = [...stdinHistoryLines, submitted];
    setStdinHistoryLines(nextLines);
    setStdinCheckpoints((prev) => [...prev, { stdoutOffset: stdout.length, text: submitted }]);
    setPendingInputLine("");
    executePython(latestValueRef.current, lastTraceModeRef.current, {
      stdinLines: nextLines,
      interactiveInput: true,
    });
  }, [awaitingInput, executePython, isRunning, pendingInputLine, stdinHistoryLines, stdout.length]);

  const handleSendStdinEof = useCallback(() => {
    if (!awaitingInput || isRunning) return;
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinEofSent(true);
    executePython(latestValueRef.current, lastTraceModeRef.current, {
      stdinLines: stdinHistoryLines,
      interactiveInput: false,
    });
  }, [awaitingInput, executePython, isRunning, stdinHistoryLines]);

  const applySelectedExample = useCallback(
    (id: string, nextSource: string) => {
      setSelectedExample(id);
      setPendingExampleConfirm(null);
      activeRunTokenRef.current += 1;
      execClientRef.current?.cancel();
      setIsRunning(false);
      setShowRunningUi(false);
      setElapsedMs(0);
      setAwaitingInput(false);
      setInputPrompt("");
      setPendingInputLine("");
      setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
      setStdinPrefillCount(0);
      setStdinCheckpoints([]);
      setStdinEofSent(false);
      setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));
      setTraceFrames([]);
      setTraceIndex(-1);
      setBreakpoints(new Set());
      setPinnedRuns(clearPinnedRunSnapshots());
      setSelectedPinnedRunId(null);
      setShowCompareSourceDiff(false);
      setStageCompareMode("current");
      baselineSourceRef.current = nextSource;
      onChange?.(nextSource);
    },
    [onChange],
  );

  const handleSelectExample = useCallback(
    (id: string) => {
      if (editorReadOnly || id.length === 0 || !onChange) {
        return;
      }
      const nextExample =
        id === PYTHON_INPUT_DEMO_ID
          ? { id: PYTHON_INPUT_DEMO_ID, label: PYTHON_INPUT_DEMO_LABEL_DE, source: PYTHON_INPUT_DEMO_SOURCE }
          : (() => {
              const found = PYTHON_STARTER_EXAMPLES.find(
                (ex) => ex.id === (id as PythonStarterExampleId),
              );
              return found ? { id: found.id, label: found.labelDe, source: found.source } : null;
            })();
      if (nextExample === null) {
        return;
      }
      if (
        hasLocalPythonEdits(
          latestValueRef.current,
          baselineSourceRef.current,
          PYTHON_KNOWN_STARTER_SOURCES,
        )
      ) {
        setPendingExampleConfirm(nextExample);
        return;
      }
      applySelectedExample(nextExample.id, nextExample.source);
    },
    [applySelectedExample, editorReadOnly, onChange],
  );

  const activeFrame: PythonTraceFrame | null =
    traceIndex >= 0 && traceIndex < traceFrames.length ? traceFrames[traceIndex]! : null;
  const activeDebugLine = activeFrame !== null ? activeFrame.line : null;

  const displayedLocals = activeFrame !== null ? activeFrame.locals : finalLocals;
  const displayedStdout =
    activeFrame !== null ? stdout.slice(0, activeFrame.stdoutLen) : stdout;
  const localEntries = useMemo(() => Object.entries(displayedLocals), [displayedLocals]);

  const frameVarDiffs = useMemo(
    () => diffPythonTraceAt(traceFrames, traceIndex),
    [traceFrames, traceIndex],
  );
  const sourcePreviewLines = useMemo(
    () => extractPythonSourcePreviewLines(value, activeDebugLine, breakpoints, 1),
    [activeDebugLine, breakpoints, value],
  );
  const watchTimeline = useMemo(
    () => buildPythonWatchTimeline(traceFrames, traceIndex, watchedVar),
    [traceFrames, traceIndex, watchedVar],
  );

  const handleStepBack = useCallback(() => {
    setTraceIndex((prev) => Math.max(0, prev - 1));
  }, []);
  const handleStepForward = useCallback(() => {
    setTraceIndex((prev) => Math.min(traceFrames.length - 1, prev + 1));
  }, [traceFrames.length]);
  const handleContinueToBreakpointOrEnd = useCallback(() => {
    setTraceIndex((prev) => findNextPythonBreakpointIndex(traceFrames, prev, breakpoints));
  }, [breakpoints, traceFrames]);
  const handleStopDebug = useCallback(() => {
    setTraceFrames([]);
    setTraceIndex(-1);
  }, []);

  const selectedPinnedRun = useMemo(
    () =>
      pinnedRuns.find((r) => r.id === selectedPinnedRunId) ??
      pinnedRuns[pinnedRuns.length - 1] ??
      null,
    [pinnedRuns, selectedPinnedRunId],
  );

  const runComparison = useMemo(() => {
    if (selectedPinnedRun === null) {
      return null;
    }
    return compareRunOutputs(selectedPinnedRun, {
      exitStatus,
      stdinLines: lastRunStdinLines,
      stdout,
    });
  }, [exitStatus, lastRunStdinLines, selectedPinnedRun, stdout]);

  const stageComparison = useMemo(() => {
    if (selectedPinnedRun === null) {
      return null;
    }
    return compareStageRuns(selectedPinnedRun.stagePackets, stagePackets);
  }, [selectedPinnedRun, stagePackets]);

  const compareSourceDiffs = useMemo(() => {
    if (!showCompareSourceDiff || selectedPinnedRun === null) {
      return [];
    }
    return computeSourceDiff(selectedPinnedRun.files, [{ path: "main.py", content: value }]);
  }, [selectedPinnedRun, showCompareSourceDiff, value]);

  const handlePinCurrentRun = useCallback(() => {
    if (exitStatus === "idle") return;
    const snap = createPinnedRunSnapshot({
      workspace: "python",
      label: `Lauf #${pinnedRuns.length + 1} (${exitStatusLabelDe(exitStatus)})`,
      exitStatus,
      files: [{ path: "main.py", content: latestValueRef.current }],
      stdinLines: lastRunStdinLines,
      stdout,
      ...(stagePackets.length > 0 ? { stagePackets } : {}),
    });
    setPinnedRuns((prev) => pinRunSnapshot(prev, snap));
    setSelectedPinnedRunId(snap.id);
    setShowCompareSourceDiff(false);
  }, [exitStatus, lastRunStdinLines, pinnedRuns.length, stagePackets, stdout]);

  const handleRerunWithPinnedInputs = useCallback(
    (snapshot: PinnedRunSnapshot) => {
      setStdinPrefillText(snapshot.stdinLines.join("\n"));
      executePython(latestValueRef.current, false, {
        stdinLines: snapshot.stdinLines,
        interactiveInput: false,
      });
    },
    [executePython],
  );

  const handleRemovePinnedRun = useCallback((id: string) => {
    setPinnedRuns((prev) => {
      const next = removePinnedRunSnapshot(prev, id);
      setSelectedPinnedRunId((cur) => (cur === id ? (next[next.length - 1]?.id ?? null) : cur));
      return next;
    });
    setShowCompareSourceDiff(false);
  }, []);

  const handleClearPinnedRuns = useCallback(() => {
    setPinnedRuns(clearPinnedRunSnapshots());
    setSelectedPinnedRunId(null);
    setShowCompareSourceDiff(false);
    setStageCompareMode("current");
  }, []);

  const hasAlert =
    exitStatus !== "idle" &&
    exitStatus !== "ok" &&
    exitStatus !== "cancelled" &&
    exitStatus !== "awaiting_input";

  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const statusText =
    exitStatusLabelDe(exitStatus) +
    (showVmMetrics && stepsExecuted > 0 ? ` · ${stepsExecuted} Schritte` : "");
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

  const renderStageTab = useCallback(
    () => (
      <div class="oide-workspace-pane">
        {selectedAnchor !== null ? (
          <div class="oide-toolbar oide-toolbar--bar oide-code" style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
            Markiert: Zeile {selectedAnchor.line}
          </div>
        ) : null}
        {exitStatus !== "idle" && exitStatus !== "awaiting_input" && !isRunning && stagePackets.length > 0 ? (
          <div class="oide-toolbar oide-toolbar--bar" style={{ fontSize: "12px", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={handlePinCurrentRun}
            >
              Lauf als Vergleich festhalten
            </button>
            {selectedPinnedRun !== null &&
            selectedPinnedRun.stagePackets !== undefined &&
            selectedPinnedRun.stagePackets.length > 0 &&
            stageComparison !== null ? (
              <>
                <button
                  type="button"
                  class={`oide-btn oide-btn--compact${stageCompareMode === "baseline" ? " oide-btn--primary" : ""}`}
                  onClick={() => setStageCompareMode("baseline")}
                >
                  Vorher
                </button>
                <button
                  type="button"
                  class={`oide-btn oide-btn--compact${stageCompareMode === "current" ? " oide-btn--primary" : ""}`}
                  onClick={() => setStageCompareMode("current")}
                >
                  Aktuell
                </button>
                <button
                  type="button"
                  class={`oide-btn oide-btn--compact${stageCompareMode === "overlay" ? " oide-btn--primary" : ""}`}
                  onClick={() => setStageCompareMode("overlay")}
                >
                  Überlagerung
                </button>
                {stageCompareMode === "overlay" ? (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                    <span>Deckkraft</span>
                    <input
                      type="range"
                      aria-label="Überlagerung Vorher-Bühne"
                      min={10}
                      max={90}
                      value={stageOverlayOpacity}
                      onInput={(e) => setStageOverlayOpacity(Number(e.currentTarget.value))}
                      style={{ width: "80px" }}
                    />
                  </label>
                ) : null}
                <span style={{ color: "var(--oide-fg-muted)", marginLeft: "auto" }}>
                  {stageComparison.summaryDe}
                </span>
              </>
            ) : null}
          </div>
        ) : null}
        <div class="oide-workspace-editor-slot" style={{ position: "relative" }}>
          {stageCompareMode === "baseline" && selectedPinnedRun?.stagePackets ? (
            <StageViewport
              packets={selectedPinnedRun.stagePackets}
              showDemoPicker={false}
              ariaLabel="Python werkstatt-Bühne (Vorher)"
            />
          ) : stageCompareMode === "overlay" && selectedPinnedRun?.stagePackets ? (
            <>
              <StageViewport
                packets={stagePackets}
                showDemoPicker={false}
                {...(activeFrame !== null ? { seekSeq: activeFrame.stageSeq } : {})}
                onSelectSourceAnchor={(anchor) => {
                  setSelectedAnchor(anchor);
                  editorApiRef.current?.jumpToPosition(anchor.line, 1);
                }}
                ariaLabel="Python werkstatt-Bühne (Aktuell)"
              />
              <div
                aria-label="Überlagerte Vorher-Bühne"
                style={{
                  position: "absolute",
                  inset: 0,
                  opacity: stageOverlayOpacity / 100,
                  pointerEvents: "none",
                }}
              >
                <StageViewport
                  packets={selectedPinnedRun.stagePackets}
                  showDemoPicker={false}
                  ariaLabel="Python werkstatt-Bühne (Vorher-Überlagerung)"
                />
              </div>
            </>
          ) : (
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
          )}
        </div>
      </div>
    ),
    [
      activeFrame,
      exitStatus,
      handlePinCurrentRun,
      isRunning,
      selectedAnchor,
      selectedPinnedRun,
      stageCompareMode,
      stageComparison,
      stageOverlayOpacity,
      stagePackets,
    ],
  );

  const consoleTranscript = useMemo(
    () =>
      buildPythonConsoleTranscript({
        stdout: displayedStdout,
        checkpoints: activeFrame !== null ? [] : stdinCheckpoints,
        eofSent: activeFrame !== null ? false : stdinEofSent,
      }),
    [activeFrame, displayedStdout, stdinCheckpoints, stdinEofSent],
  );

  const visibleInputPrompt = useMemo(
    () => resolvePythonVisiblePrompt(displayedStdout, inputPrompt),
    [displayedStdout, inputPrompt],
  );

  const prefilledStdinLines = useMemo(
    () => stdinHistoryLines.slice(0, stdinPrefillCount),
    [stdinHistoryLines, stdinPrefillCount],
  );

  const renderConsoleTab = useCallback(
    () => (
      <div class="oide-stack">
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span
            role={awaitingInput ? "status" : undefined}
            aria-live={awaitingInput ? "polite" : undefined}
            class={`oide-status-pill ${
              exitStatus === "ok"
                ? "oide-status-pill--ok"
                : exitStatus === "awaiting_input"
                  ? "oide-status-pill--accent"
                  : exitStatus === "idle" || exitStatus === "cancelled"
                    ? "oide-status-pill--idle"
                    : "oide-status-pill--error"
            }`}
          >
            {exitStatusLabelDe(exitStatus)}
            {awaitingInput && inputPrompt.trim().length > 0 ? `: ${inputPrompt.trim()}` : ""}
          </span>
          {exitStatus !== "idle" && exitStatus !== "awaiting_input" && !isRunning ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={{ fontSize: "12px" }}
              onClick={handlePinCurrentRun}
            >
              Lauf als Vergleich festhalten
            </button>
          ) : null}
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={{ marginLeft: "auto", fontSize: "12px" }}
            aria-expanded={stdinPrefillOpen}
            onClick={() => setStdinPrefillOpen((prev) => !prev)}
          >
            {stdinPrefillOpen ? "Testeingaben ausblenden" : "Testeingaben (Vorab)"}
          </button>
        </div>

        {stdinPrefillOpen ? (
          <div class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <label
              style={{ fontSize: "12px", fontWeight: 500, color: "var(--oide-fg-muted)" }}
            >
              Vorbelegte Testeingaben für <code>input()</code> (eine Zeile pro Eingabe, nur im RAM):
              <textarea
                aria-label="Vorab-Eingaben (stdin)"
                class="oide-code"
                rows={3}
                value={stdinPrefillText}
                placeholder={"Anna\n16"}
                disabled={readOnly}
                onInput={(e) => setStdinPrefillText(e.currentTarget.value)}
                style={{
                  width: "100%",
                  marginTop: "4px",
                  padding: "6px 8px",
                  borderRadius: "6px",
                  border: "1px solid var(--oide-border-strong)",
                  background: "var(--oide-surface)",
                  color: "var(--oide-fg)",
                  resize: "vertical",
                }}
              />
            </label>
          </div>
        ) : null}

        {prefilledStdinLines.length > 0 ? (
          <div
            aria-label="Vorbelegte Testeingaben"
            class="oide-card"
            style={{
              padding: "6px 10px",
              fontSize: "12px",
              color: "var(--oide-fg-muted)",
              background: "var(--oide-surface-sunken)",
            }}
          >
            <strong>Vorbelegte Testeingaben:</strong>{" "}
            <span class="oide-code">
              {prefilledStdinLines.map((line) => (line.length === 0 ? "↵" : line)).join(" · ")}
            </span>
          </div>
        ) : null}

        {consoleNotice !== null && consoleNotice.kind === "cancelled" ? (
          <div role="status" class="oide-card">
            <div>{consoleNotice.message}</div>
          </div>
        ) : consoleTranscript.length > 0 ? (
          <div
            role="log"
            aria-label="Konsolenverlauf"
            class="oide-code oide-console-pre"
            style={{ display: "flex", flexDirection: "column", gap: "4px" }}
          >
            {consoleTranscript.map((entry, idx) => {
              if (entry.kind === "output") {
                return (
                  <div key={`out-${idx}`} style={{ whiteSpace: "pre-wrap" }}>
                    {entry.text}
                  </div>
                );
              }
              if (entry.kind === "input") {
                return (
                  <div
                    key={`in-${idx}`}
                    aria-label={entry.isEmpty ? "Gesendete leere Zeile" : `Eingabe: ${entry.text}`}
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      gap: "6px",
                      padding: "2px 8px",
                      borderRadius: "4px",
                      borderLeft: "3px solid var(--oide-accent)",
                      background: "var(--oide-accent-soft)",
                      color: "var(--oide-fg)",
                      fontWeight: 500,
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    <span aria-hidden="true" style={{ color: "var(--oide-accent)", fontWeight: 700 }}>
                      ›
                    </span>
                    <span style={entry.isEmpty ? { fontStyle: "italic", opacity: 0.75 } : undefined}>
                      {entry.isEmpty ? "(leere Zeile)" : entry.text}
                    </span>
                  </div>
                );
              }
              return (
                <div
                  key={`eof-${idx}`}
                  style={{
                    fontSize: "11.5px",
                    color: "var(--oide-fg-muted)",
                    fontStyle: "italic",
                    paddingTop: "2px",
                  }}
                >
                  — Ende der Eingabe (EOF) —
                </div>
              );
            })}
          </div>
        ) : consoleNotice !== null ? (
          <div
            role="status"
            class={`oide-card${
              consoleNotice.kind === "empty_ok" || consoleNotice.kind === "stage_only"
                ? " oide-card--ok"
                : ""
            }`}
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

        {awaitingInput ? (
          <form
            aria-label="Interaktive Konsoleneingabe"
            class="oide-card"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              borderColor: "var(--oide-accent)",
              position: "sticky",
              bottom: 0,
              background: "var(--oide-surface)",
            }}
            onSubmit={(e) => {
              e.preventDefault();
              handleSubmitStdinLine();
            }}
          >
            {visibleInputPrompt !== null ? (
              <div style={{ fontSize: "12.5px", fontWeight: 500 }}>{visibleInputPrompt}</div>
            ) : null}
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
              <span
                aria-hidden="true"
                class="oide-code"
                style={{ color: "var(--oide-accent)", fontWeight: 700, fontSize: "14px" }}
              >
                ›
              </span>
              <input
                ref={stdinInputRef}
                type="text"
                aria-label={inputPrompt.trim().length > 0 ? inputPrompt.trim() : "Konsoleneingabe"}
                class="oide-code"
                value={pendingInputLine}
                placeholder="Antwort eingeben und Enter drücken…"
                disabled={isRunning || readOnly}
                onInput={(e) => setPendingInputLine(e.currentTarget.value)}
                style={{
                  flex: "1 1 160px",
                  minHeight: "36px",
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid var(--oide-border-strong)",
                  background: "var(--oide-surface)",
                  color: "var(--oide-fg)",
                }}
              />
              <button
                type="submit"
                class="oide-btn oide-btn--compact oide-btn--primary"
                disabled={isRunning || readOnly}
              >
                Senden
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                title="Sendet Dateiende (EOF), sodass keine weitere Eingabe mehr erwartet wird"
                disabled={isRunning}
                onClick={handleSendStdinEof}
              >
                Eingabe beenden (EOF)
              </button>
            </div>
          </form>
        ) : null}

        {/* Run Comparison Panel (Issue #122 — strictly RAM-only, never overwrites active code) */}
        {selectedPinnedRun !== null && runComparison !== null ? (
          <section
            aria-label="Laufvergleich"
            class="oide-card"
            style={{ display: "flex", flexDirection: "column", gap: "8px" }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" }}>
              <strong style={{ fontSize: "12.5px" }}>
                Laufvergleich ({selectedPinnedRun.label})
              </strong>
              {pinnedRuns.length > 1 ? (
                <select
                  aria-label="Festgehaltenen Lauf wählen"
                  class="oide-select"
                  style={{ fontSize: "12px", minHeight: "26px" }}
                  value={selectedPinnedRun.id}
                  onChange={(e) => setSelectedPinnedRunId(e.currentTarget.value)}
                >
                  {pinnedRuns.map((snap) => (
                    <option key={snap.id} value={snap.id}>
                      {snap.label}
                    </option>
                  ))}
                </select>
              ) : null}
              <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px", marginLeft: "auto" }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  disabled={isRunning}
                  onClick={() => handleRerunWithPinnedInputs(selectedPinnedRun)}
                >
                  Mit gleichen Eingaben erneut ausführen
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  aria-expanded={showCompareSourceDiff}
                  onClick={() => setShowCompareSourceDiff((prev) => !prev)}
                >
                  {showCompareSourceDiff
                    ? "Quelltext-Unterschied ausblenden"
                    : "Quelltext-Unterschied anzeigen"}
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => handleRemovePinnedRun(selectedPinnedRun.id)}
                >
                  Löschen
                </button>
                {pinnedRuns.length > 1 ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={handleClearPinnedRuns}
                  >
                    Alle leeren
                  </button>
                ) : null}
              </div>
            </div>

            {runComparison.warningDe !== null ? (
              <div
                role="status"
                class="oide-card oide-card--warning"
                style={{ padding: "6px 8px", fontSize: "12px" }}
              >
                {runComparison.warningDe}
              </div>
            ) : null}

            <div
              role="status"
              style={{
                padding: "6px 8px",
                borderRadius: "6px",
                fontSize: "12.5px",
                border: `1px solid ${runComparison.identical ? "var(--oide-success)" : "var(--oide-warning)"}`,
                background: "var(--oide-surface-raised)",
              }}
            >
              {runComparison.identical ? (
                <span>
                  <strong>= Identisch:</strong> Ausgabe und Status stimmen mit dem festgehaltenen Lauf überein.
                </span>
              ) : runComparison.firstDeviation !== null ? (
                <span>
                  <strong>≠ Abweichung:</strong> {runComparison.firstDeviation.summaryDe}
                </span>
              ) : (
                <span>
                  <strong>≠ Status geändert:</strong> {selectedPinnedRun.exitStatus} → {exitStatus}
                </span>
              )}
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
                gap: "8px",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "11.5px", fontWeight: 600, color: "var(--oide-fg-muted)", marginBottom: "4px" }}>
                  Vorher ({selectedPinnedRun.label})
                </div>
                <div
                  class="oide-code oide-console-pre"
                  style={{ maxHeight: "180px", overflow: "auto", fontSize: "12px" }}
                >
                  {runComparison.stdoutLines.length === 0 ? (
                    <span style={{ color: "var(--oide-fg-muted)" }}>(keine Ausgabe)</span>
                  ) : (
                    runComparison.stdoutLines.map((entry) => {
                      const isFirst =
                        runComparison.firstDeviation?.stream === "stdout" &&
                        runComparison.firstDeviation.lineNumber === entry.lineNumber;
                      return (
                        <div
                          key={`py-base-l-${entry.lineNumber}`}
                          style={{
                            whiteSpace: "pre-wrap",
                            padding: "1px 4px",
                            borderLeft: isFirst
                              ? "3px solid var(--oide-danger)"
                              : entry.kind !== "same"
                                ? "3px solid var(--oide-warning)"
                                : "3px solid transparent",
                            background: isFirst ? "var(--oide-danger-soft)" : undefined,
                          }}
                        >
                          <span style={{ opacity: 0.6, marginRight: "6px" }}>
                            {entry.lineNumber} {entry.kind === "same" ? " " : "≠"}
                          </span>
                          {entry.baseline ?? "∅"}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "11.5px", fontWeight: 600, color: "var(--oide-fg-muted)", marginBottom: "4px" }}>
                  Aktuell ({exitStatusLabelDe(exitStatus)})
                </div>
                <div
                  class="oide-code oide-console-pre"
                  style={{ maxHeight: "180px", overflow: "auto", fontSize: "12px" }}
                >
                  {runComparison.stdoutLines.length === 0 ? (
                    <span style={{ color: "var(--oide-fg-muted)" }}>(keine Ausgabe)</span>
                  ) : (
                    runComparison.stdoutLines.map((entry) => {
                      const isFirst =
                        runComparison.firstDeviation?.stream === "stdout" &&
                        runComparison.firstDeviation.lineNumber === entry.lineNumber;
                      return (
                        <div
                          key={`py-cur-l-${entry.lineNumber}`}
                          style={{
                            whiteSpace: "pre-wrap",
                            padding: "1px 4px",
                            borderLeft: isFirst
                              ? "3px solid var(--oide-danger)"
                              : entry.kind !== "same"
                                ? "3px solid var(--oide-accent)"
                                : "3px solid transparent",
                            background: isFirst ? "var(--oide-accent-soft)" : undefined,
                          }}
                        >
                          <span style={{ opacity: 0.6, marginRight: "6px" }}>
                            {entry.lineNumber} {entry.kind === "same" ? " " : "Δ"}
                          </span>
                          {entry.current ?? "∅"}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {showCompareSourceDiff ? (
              <div
                aria-label="Nur-Lese-Quelltextvergleich"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  borderTop: "1px solid var(--oide-border)",
                  paddingTop: "8px",
                }}
              >
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  <strong>Quelltext-Unterschied (Nur-Lese-Ansicht)</strong> — dein aktuelles Programm bleibt unverändert.
                </div>
                {compareSourceDiffs.map((fileDiff) => (
                  <div key={fileDiff.path} class="oide-code oide-console-pre" style={{ maxHeight: "200px", overflow: "auto", fontSize: "12px" }}>
                    <div style={{ fontWeight: 600, marginBottom: "4px" }}>
                      {fileDiff.path}{" "}
                      {fileDiff.identical
                        ? "(unverändert)"
                        : `(+${fileDiff.addedCount} / −${fileDiff.removedCount})`}
                    </div>
                    {fileDiff.lines.map((dl, i) => (
                      <div
                        key={`${fileDiff.path}-${i}`}
                        style={{
                          whiteSpace: "pre-wrap",
                          padding: "0 4px",
                          background:
                            dl.kind === "added"
                              ? "var(--oide-accent-soft)"
                              : dl.kind === "removed"
                                ? "var(--oide-danger-soft)"
                                : undefined,
                        }}
                      >
                        {dl.kind === "added" ? "+ " : dl.kind === "removed" ? "− " : "  "}
                        {dl.text}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    ),
    [
      awaitingInput,
      compareSourceDiffs,
      consoleNotice,
      consoleTranscript,
      exitStatus,
      handleClearPinnedRuns,
      handlePinCurrentRun,
      handleRemovePinnedRun,
      handleRerunWithPinnedInputs,
      handleSendStdinEof,
      handleSubmitStdinLine,
      inputPrompt,
      isRunning,
      pendingInputLine,
      pinnedRuns,
      prefilledStdinLines,
      readOnly,
      runComparison,
      selectedPinnedRun,
      showCompareSourceDiff,
      stdinPrefillOpen,
      stdinPrefillText,
      visibleInputPrompt,
    ],
  );

  const renderVariablesTab = useCallback(
    () => (
      <div class="oide-stack">
        {activeFrame !== null ? (
          frameVarDiffs.length === 0 ? (
            <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
              In diesem Schritt sind noch keine Variablen gesetzt.
            </p>
          ) : (
            <div class="oide-table-wrap">
              <table class="oide-table">
                <thead>
                  <tr>
                    <th>Variable</th>
                    <th>Wert</th>
                    <th>Beobachtung</th>
                  </tr>
                </thead>
                <tbody>
                  {frameVarDiffs.map((v) => {
                    const isChanged = v.status === "changed" || v.status === "created";
                    const isWatched = watchedVar === v.name;
                    return (
                      <tr
                        key={v.name}
                        style={
                          isChanged
                            ? { background: "var(--oide-accent-soft)", fontWeight: 600 }
                            : undefined
                        }
                      >
                        <td class="oide-code">
                          {isChanged ? (
                            <span aria-label="geändert" style={{ marginRight: "4px" }}>
                              Δ
                            </span>
                          ) : null}
                          {v.name}
                        </td>
                        <td class="oide-code">
                          {v.status === "changed" && v.previousValue !== null ? (
                            <>
                              <span style={{ opacity: 0.7 }}>{v.previousValue}</span> →{" "}
                              <strong>{v.currentValue}</strong>{" "}
                              <span style={{ fontSize: "11px", opacity: 0.85 }}>(geändert)</span>
                            </>
                          ) : v.status === "created" ? (
                            <>
                              <strong>{v.currentValue}</strong>{" "}
                              <span style={{ fontSize: "11px", opacity: 0.85 }}>(neu)</span>
                            </>
                          ) : (
                            v.currentValue
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            class={`oide-btn oide-btn--compact${isWatched ? " oide-btn--primary" : ""}`}
                            style={{ fontSize: "11px", minHeight: "24px", padding: "0 6px" }}
                            onClick={() => setWatchedVar(isWatched ? "" : v.name)}
                          >
                            {isWatched ? "Beobachtet ✓" : "Beobachten"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : localEntries.length === 0 ? (
          <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
            Noch keine Variablen erfasst. Starte das Programm oder klicke auf „Schrittweise starten“.
          </p>
        ) : (
          <div class="oide-table-wrap">
            <table class="oide-table">
              <thead>
                <tr>
                  <th>Variable</th>
                  <th>Wert</th>
                </tr>
              </thead>
              <tbody>
                {localEntries.map(([name, repr]) => (
                  <tr key={name}>
                    <td class="oide-code">{name}</td>
                    <td class="oide-code">{repr}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    ),
    [activeFrame, frameVarDiffs, localEntries, watchedVar],
  );

  const renderTimeTravelTab = useCallback(
    () => (
      <div class="oide-stack">
        {programChanged ? (
          <div role="status" class="oide-card oide-card--warning">
            Programm geändert. Bitte den Debugger neu starten.
          </div>
        ) : null}
        {traceFrames.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-start" }}>
            <p style={{ margin: 0, fontSize: "13px", color: "var(--oide-fg-muted)" }}>
              Klicke auf <strong>Schrittweise starten</strong>, um am ersten Quellschritt anzuhalten,
              Haltepunkte im Editor-Rand zu setzen und Variablen- sowie Bühnenveränderungen Schritt für Schritt zu verfolgen.
            </p>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              disabled={isRunning}
              onClick={() => executePython(value, true)}
            >
              <HistoryIcon size={13} />
              <span>Schrittweise starten</span>
            </button>
          </div>
        ) : (
          <>
            <div class="oide-toolbar" style={{ padding: 0, flexWrap: "wrap", gap: "6px" }}>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                disabled={traceIndex <= 0}
                onClick={handleStepBack}
              >
                <StepBackIcon size={13} />
                <span>Zurück</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact oide-btn--primary"
                disabled={traceIndex >= traceFrames.length - 1}
                onClick={handleStepForward}
              >
                <StepForwardIcon size={13} />
                <span>Weiter</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                disabled={traceIndex >= traceFrames.length - 1}
                onClick={handleContinueToBreakpointOrEnd}
              >
                <PlayIcon size={13} />
                <span>Bis Haltepunkt / Ende</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleStopDebug}
              >
                <StopIcon size={13} />
                <span>Stopp</span>
              </button>
              <span style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)", marginLeft: "auto" }}>
                Schritt{" "}
                <strong style={{ color: "var(--oide-fg)" }}>
                  {traceIndex + 1} / {traceFrames.length}
                </strong>
                {activeFrame !== null ? (
                  <>
                    {" "}
                    · Zeile <strong style={{ color: "var(--oide-fg)" }}>{activeFrame.line}</strong>
                  </>
                ) : null}
              </span>
            </div>
            {stepsExecuted > traceFrames.length ? (
              <p style={{ margin: 0, fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                Aufgezeichnet sind nur die ersten {traceFrames.length.toLocaleString("de-DE")} Schritte.
                Danach lief das Programm ohne Aufzeichnung und ohne Haltepunkte weiter. Die ganze
                Ausgabe siehst du nach „Stopp“ in der Konsole.
              </p>
            ) : null}

            {/* Compact Source Preview around active line (phone-friendly, color-independent) */}
            {sourcePreviewLines.length > 0 ? (
              <div
                aria-label="Aktuelle Quelltext-Vorschau"
                class="oide-code oide-console-pre"
                style={{ fontSize: "12px", padding: "6px 8px" }}
              >
                {sourcePreviewLines.map((pl) => (
                  <div
                    key={`py-src-prev-${pl.lineNumber}`}
                    style={{
                      display: "flex",
                      gap: "8px",
                      padding: "1px 4px",
                      borderLeft: pl.isActive
                        ? "3px solid var(--oide-accent)"
                        : "3px solid transparent",
                      background: pl.isActive ? "var(--oide-accent-soft)" : undefined,
                      fontWeight: pl.isActive ? 600 : 400,
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    <span style={{ minWidth: "38px", color: "var(--oide-fg-muted)", userSelect: "none" }}>
                      {pl.hasBreakpoint ? "●" : " "}
                      {pl.isActive ? "▶" : " "} {pl.lineNumber}
                    </span>
                    <span>{pl.text}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {/* Synchronized Changed Variables Summary */}
            <div class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <strong style={{ fontSize: "12.5px" }}>Variablen &amp; Veränderungen</strong>
              {frameVarDiffs.length === 0 ? (
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Noch keine Variablen in diesem Schritt.
                </div>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", fontSize: "12px" }}>
                  {frameVarDiffs.map((v) => {
                    const isChanged = v.status === "changed" || v.status === "created";
                    const isWatched = watchedVar === v.name;
                    return (
                      <button
                        key={`py-vchip-${v.name}`}
                        type="button"
                        class="oide-btn oide-btn--compact"
                        title="Klicken zum Beobachten"
                        onClick={() => setWatchedVar(isWatched ? "" : v.name)}
                        style={{
                          fontSize: "12px",
                          fontFamily: "var(--oide-font-mono)",
                          borderColor: isChanged ? "var(--oide-accent)" : undefined,
                          background: isChanged ? "var(--oide-accent-soft)" : undefined,
                        }}
                      >
                        {isChanged ? "Δ " : ""}
                        {v.name}:{" "}
                        {v.status === "changed" && v.previousValue !== null
                          ? `${v.previousValue} → ${v.currentValue} (geändert)`
                          : v.status === "created"
                            ? `${v.currentValue} (neu)`
                            : v.currentValue}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Watch Variable Timeline */}
            <div class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600 }}>
                  Beobachtung (Watch):
                  <input
                    type="text"
                    aria-label="Variablenname beobachten"
                    class="oide-code"
                    value={watchedVar}
                    placeholder="z. B. summe"
                    onInput={(e) => setWatchedVar(e.currentTarget.value)}
                    style={{
                      marginLeft: "6px",
                      width: "130px",
                      padding: "2px 6px",
                      borderRadius: "4px",
                      border: "1px solid var(--oide-border-strong)",
                      background: "var(--oide-surface)",
                      color: "var(--oide-fg)",
                      fontSize: "12px",
                    }}
                  />
                </label>
                {watchedVar.trim().length > 0 ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    style={{ fontSize: "11px", minHeight: "24px" }}
                    onClick={() => setWatchedVar("")}
                  >
                    Leeren
                  </button>
                ) : null}
              </div>
              {watchedVar.trim().length > 0 ? (
                watchTimeline.length === 0 ? (
                  <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                    Variable <code>{watchedVar.trim()}</code> wurde bis zu diesem Schritt noch nicht erfasst.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", fontSize: "12px" }}>
                    {watchTimeline.map((entry, idx) => (
                      <span
                        key={`py-watch-${entry.stepNumber}-${idx}`}
                        class="oide-code"
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          border: `1px solid ${entry.changed ? "var(--oide-accent)" : "var(--oide-border)"}`,
                          background: entry.changed ? "var(--oide-accent-soft)" : "var(--oide-surface-raised)",
                        }}
                      >
                        #{entry.stepNumber} (Z.{entry.line}): {entry.changed ? "Δ " : ""}
                        <strong>{entry.value}</strong>
                      </span>
                    ))}
                  </div>
                )
              ) : (
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Klicke auf eine Variable oder gib ihren Namen ein, um den Verlauf zu verfolgen.
                </div>
              )}
            </div>

            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "12px",
                color: "var(--oide-fg-muted)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={showVmDetails}
                onChange={(e) => setShowVmDetails(e.currentTarget.checked)}
              />
              <span>VM-Details anzeigen (Step-Index, Stage-Seq, Stdout-Offset)</span>
            </label>

            {showVmDetails && activeFrame !== null ? (
              <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                VM-Step <strong>{activeFrame.stepIndex}</strong> · Stage-Seq{" "}
                <strong>{activeFrame.stageSeq}</strong> · Stdout-Offset{" "}
                <strong>{activeFrame.stdoutLen}</strong>
              </div>
            ) : null}
          </>
        )}
      </div>
    ),
    [
      activeFrame,
      executePython,
      frameVarDiffs,
      handleContinueToBreakpointOrEnd,
      handleStepBack,
      handleStepForward,
      handleStopDebug,
      isRunning,
      programChanged,
      showVmDetails,
      sourcePreviewLines,
      stepsExecuted,
      traceFrames.length,
      traceIndex,
      value,
      watchTimeline,
      watchedVar,
    ],
  );

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: renderStageTab,
      },
      {
        id: "console",
        labelDe: "Konsole",
        icon: <TerminalIcon size={14} />,
        ...(activeDiagnostics.length > 0 ? { badgeCount: activeDiagnostics.length } : {}),
        render: renderConsoleTab,
      },
      {
        id: "variables",
        labelDe: "Variablen",
        ...(localEntries.length > 0 ? { badgeCount: localEntries.length } : {}),
        render: renderVariablesTab,
      },
      {
        id: "timetravel",
        labelDe: "Time-Travel",
        shortLabelDe: "Debug",
        icon: <HistoryIcon size={14} />,
        render: renderTimeTravelTab,
      },
    ],
    [
      activeDiagnostics.length,
      localEntries.length,
      renderConsoleTab,
      renderStageTab,
      renderTimeTravelTab,
      renderVariablesTab,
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
      defaultTabId: "stage",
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
      {/* Top Action Bar — Responsive Wrap on Narrow Viewports */}
      <div
        role="toolbar"
        aria-label="Python-Werkzeugleiste"
        class="oide-toolbar oide-toolbar--bar"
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
          <span>Schrittweise starten</span>
        </button>

        <select
          aria-label="Python-Beispiel laden"
          class="oide-select oide-toolbar-select"
          value={selectedExample}
          disabled={editorReadOnly}
          onChange={(e) => handleSelectExample(e.currentTarget.value)}
        >
          <option value="">Beispiel laden…</option>
          <option value={PYTHON_INPUT_DEMO_ID}>{PYTHON_INPUT_DEMO_LABEL_DE}</option>
          {PYTHON_STARTER_EXAMPLES.map((ex) => (
            <option key={ex.id} value={ex.id}>
              {ex.labelDe}
            </option>
          ))}
        </select>

        {optOutActive ? (
          <span class="oide-status-pill oide-status-pill--accent">
            <EyeOffIcon size={12} />
            <span>Beamer-Schutz</span>
          </span>
        ) : null}

        <span
          role={showRunningUi ? "status" : undefined}
          aria-live={showRunningUi ? "polite" : undefined}
          class="oide-toolbar-meta oide-toolbar-meta--status"
          title={showRunningUi ? undefined : statusText}
        >
          {showRunningUi ? (
            <>
              <span aria-hidden="true" class="oide-running-dot" />
              <span>Läuft… {formatElapsedDe(elapsedMs)}</span>
            </>
          ) : (
            statusText
          )}
        </span>
      </div>

      {/* Inline confirmation bar before overwriting local edits with a starter example (#100) */}
      {pendingExampleConfirm !== null ? (
        <div
          role="region"
          aria-label="Vorlagenwechsel bestätigen"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
            padding: "8px 12px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-warning-soft)",
            fontSize: "12.5px",
          }}
        >
          <span style={{ flex: "1 1 200px" }}>
            <strong>Änderungen verwerfen?</strong> Der aktuelle Python-Code wird durch das Beispiel
            „{pendingExampleConfirm.label}“ ersetzt.
          </span>
          <div style={{ display: "inline-flex", gap: "6px", flexShrink: 0 }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={() => setPendingExampleConfirm(null)}
            >
              Abbrechen
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              onClick={() =>
                applySelectedExample(pendingExampleConfirm.id, pendingExampleConfirm.source)
              }
            >
              Bestätigen
            </button>
          </div>
        </div>
      ) : null}

      {/* Diagnostics Alert Banner */}
      {exitStatus !== "cancelled" && (hasAlert || activeDiagnostics.length > 0) ? (
        <div
          role="alert"
          class="oide-card--error"
          style={{
            padding: "8px 12px",
            borderBottom: "1px solid var(--oide-border)",
            fontSize: "13px",
            overflowWrap: "anywhere",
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
                    class="oide-diag-btn"
                    onClick={() => editorApiRef.current?.jumpToPosition(d.line, d.col)}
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
          class="oide-toolbar oide-toolbar--bar"
          style={{ fontSize: "12px" }}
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
            aria-label="Zurück"
            disabled={traceIndex <= 0}
            onClick={handleStepBack}
          >
            <StepBackIcon size={12} />
            <span>Zurück</span>
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            aria-label="Weiter"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={handleStepForward}
          >
            <span>Weiter</span>
            <StepForwardIcon size={12} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Bis Haltepunkt oder Ende"
            disabled={traceIndex >= traceFrames.length - 1}
            onClick={handleContinueToBreakpointOrEnd}
          >
            <PlayIcon size={12} />
            <span>Bis Haltepunkt / Ende</span>
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Debug stoppen"
            onClick={handleStopDebug}
          >
            <StopIcon size={12} />
            <span>Stopp</span>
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

      {/* Split-Slot Mode: Full-Height Editor in Zone C (Secondary tabs projected into Zone D) */}
      {isSplitSlot ? (
        <div class="oide-workspace-editor-slot">
          <CodeEditorCm6
            value={value}
            theme={theme}
            language="python"
            {...(activeFilePath !== undefined ? { filePath: activeFilePath } : {})}
            readOnly={editorReadOnly}
            diagnostics={editorDiagnostics}
            breakpoints={breakpoints}
            onToggleBreakpoint={handleToggleBreakpoint}
            onBreakpointsMoved={handleBreakpointsMoved}
            activeDebugLine={activeDebugLine}
            {...(collab !== undefined ? { collab } : {})}
            {...(fontSizePx !== undefined ? { fontSizePx } : {})}
            {...(wordWrap !== undefined ? { wordWrap } : {})}
            {...(tabSize !== undefined ? { tabSize } : {})}
            onRunShortcut={handleRunOrStop}
            onChange={(next) => onChange?.(next)}
            onEditorReady={handleEditorReady}
          />
        </div>
      ) : (
        /* Standalone Backwards-Compatible Layout */
        <div class="oide-workspace-pane--standalone-grid" style={{ flex: "1 1 auto", minHeight: 0 }}>
          <div
            class="oide-workspace-editor-slot"
            style={{
              borderRight: "1px solid var(--oide-border)",
              borderBottom: "1px solid var(--oide-border)",
              minHeight: "200px",
            }}
          >
            <CodeEditorCm6
              value={value}
              theme={theme}
              language="python"
              {...(activeFilePath !== undefined ? { filePath: activeFilePath } : {})}
              readOnly={editorReadOnly}
              diagnostics={editorDiagnostics}
              breakpoints={breakpoints}
              onToggleBreakpoint={handleToggleBreakpoint}
              onBreakpointsMoved={handleBreakpointsMoved}
              activeDebugLine={activeDebugLine}
              {...(collab !== undefined ? { collab } : {})}
              {...(fontSizePx !== undefined ? { fontSizePx } : {})}
              {...(wordWrap !== undefined ? { wordWrap } : {})}
              {...(tabSize !== undefined ? { tabSize } : {})}
              onRunShortcut={handleRunOrStop}
              onChange={(next) => onChange?.(next)}
              onEditorReady={handleEditorReady}
            />
          </div>

          <div class="oide-workspace-pane" style={{ minHeight: "220px" }}>
            <div class="oide-tabbar-strip">
              <AdaptiveTabBar
                items={standaloneTabItems}
                activeId={activeTab}
                onSelect={(id) => setActiveTab(id as PythonPanelTab)}
                ariaLabel="Python Ausgabe-Ansichten"
                variant="segmented"
              />
            </div>

            <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto" }}>
              {activeTab === "stage" ? renderStageTab() : null}
              {activeTab === "console" ? renderConsoleTab() : null}
              {activeTab === "variables" ? renderVariablesTab() : null}
              {activeTab === "timetravel" ? renderTimeTravelTab() : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
