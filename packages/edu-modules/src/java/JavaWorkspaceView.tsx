import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId, UiProfileId } from "@oide/contracts";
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
import type { SourceFileInput } from "@oide/java-engine/semantics";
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
  TrashIcon,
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
  createJavaLspEditorProvider,
  formatElapsedDe,
  JavaExecWorkerClient,
  JavaLspWorkerClient,
  RUNNING_UI_DELAY_MS,
  type WorkerSourceFile,
} from "../workers/index.js";
import { JAVA_STARTER_EXAMPLES, type JavaStarterExampleId } from "./examples.js";
import { HeapCameraView } from "./HeapCameraView.js";

export type JavaPanelTab = "console" | "stage" | "tests" | "timetravel" | "camera";

const MAIN_URI = "ws:///Main.java";
const LIVE_LSP_DEBOUNCE_MS = 180;

const JAVA_SCANNER_DEMO_ID = "java-scanner-interactive-demo";
const JAVA_SCANNER_DEMO_LABEL_DE = "Konsole: Eingabe mit Scanner (interaktiv)";
const JAVA_SCANNER_DEMO_SOURCE = `import java.util.Scanner;

public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    System.out.print("Wie heißt du? ");
    String name = sc.nextLine();
    System.out.print("Wie alt bist du? ");
    int alter = sc.nextInt();
    System.out.println("Hallo " + name + "! In einem Jahr bist du " + (alter + 1) + ".");
  }
}
`;

export interface JavaProjectFile {
  readonly id: number;
  readonly path: string;
  readonly content: string;
  readonly isLocked?: boolean;
}

export interface JavaWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly profile?: UiProfileId;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional realtime pair-programming collaboration config forwarded to CodeEditorCm6. */
  readonly collab?: EditorCollabConfig;
  readonly onChange?: (nextJava: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Console/Stage/Tests/Debugger into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
  /** Optional multi-file project support (Refs #69). Omit for single-file Main.java mode. */
  readonly projectFiles?: readonly JavaProjectFile[];
  readonly activeFilePath?: string;
  readonly onSelectFile?: (path: string) => void;
  readonly onCreateFile?: (path: string) => Promise<void> | void;
  readonly onRenameFile?: (oldPath: string, newPath: string) => Promise<void> | void;
  readonly onDeleteFile?: (path: string) => Promise<void> | void;
}

const JAVA_FILE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.java)?$/;

export type JavaFileNameValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly errorDe: string };

/**
 * Validates and normalizes a Java project filename (auto-appends `.java`, blocks path traversal
 * and duplicates). Pure helper for multi-file tabs & unit tests.
 */
export function validateJavaFileName(
  rawName: string,
  existingPaths: readonly string[],
  currentPath?: string,
): JavaFileNameValidation {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return { ok: false, errorDe: "Bitte einen Dateinamen eingeben." };
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return { ok: false, errorDe: "Pfadtrennzeichen oder „..“ sind nicht erlaubt." };
  }
  if (!JAVA_FILE_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      errorDe: "Gültiger Klassenname erforderlich (z. B. Person.java).",
    };
  }
  const normalized = trimmed.endsWith(".java") ? trimmed : `${trimmed}.java`;
  if (normalized.length > 64) {
    return { ok: false, errorDe: "Dateiname darf höchstens 64 Zeichen lang sein." };
  }
  const lower = normalized.toLowerCase();
  const currentLower = currentPath?.toLowerCase();
  if (
    existingPaths.some((p) => {
      const pLower = p.toLowerCase();
      return pLower === lower && pLower !== currentLower;
    })
  ) {
    return { ok: false, errorDe: `Datei „${normalized}“ existiert bereits.` };
  }
  return { ok: true, normalized };
}

/** Normalizes an active file path into a `ws:///` URI for Java compiler & LSP. */
export function resolveJavaActiveFileUri(activeFilePath?: string): string {
  if (activeFilePath === undefined || activeFilePath.trim().length === 0) {
    return MAIN_URI;
  }
  return `ws:///${activeFilePath.replace(/^\/+/, "")}`;
}

/** Builds `WorkerSourceFile[]` for all non-active `.java` files in a multi-file project. */
export function buildJavaExtraFiles(
  projectFiles: readonly JavaProjectFile[] | undefined,
  activeFilePath?: string,
): readonly WorkerSourceFile[] {
  if (projectFiles === undefined || projectFiles.length === 0) {
    return [];
  }
  const activeUri = resolveJavaActiveFileUri(activeFilePath ?? projectFiles[0]?.path);
  const extras: WorkerSourceFile[] = [];
  for (const file of projectFiles) {
    if (!file.path.toLowerCase().endsWith(".java")) {
      continue;
    }
    const uri = resolveJavaActiveFileUri(file.path);
    if (uri === activeUri) {
      continue;
    }
    extras.push({ uri, source: file.content });
  }
  return extras;
}

/** Splits optional pre-filled stdin text into lines (empty string -> empty list). */
export function parseStdinPrefillLines(rawText: string): readonly string[] {
  if (rawText.length === 0) {
    return [];
  }
  return rawText.replace(/\r\n/g, "\n").split("\n");
}

/**
 * Determines whether replacing the active editor source with a starter example
 * would overwrite local edits (Issue #100). Unmodified starter examples remain
 * fast to switch between without confirmation.
 */
export function hasLocalCodeEdits(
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

export interface ConsoleInputCheckpoint {
  readonly stdoutOffset: number;
  readonly text: string;
}

export type ConsoleTranscriptEntry =
  | { readonly kind: "output"; readonly text: string }
  | { readonly kind: "input"; readonly text: string; readonly isEmpty: boolean }
  | { readonly kind: "eof" };

/**
 * Interleaves program stdout with interactive student input checkpoints into
 * a single chronological conversational transcript (Issue #114).
 */
export function buildConsoleTranscript(input: {
  readonly stdout: string;
  readonly checkpoints: readonly ConsoleInputCheckpoint[];
  readonly eofSent?: boolean;
}): readonly ConsoleTranscriptEntry[] {
  const entries: ConsoleTranscriptEntry[] = [];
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

/**
 * Resolves whether an extra visible prompt heading is needed above the stdin input.
 * Returns `null` when the prompt is already printed at the end of stdout so prompts
 * like `"Wie heißt du? "` are never shown twice (Issue #114).
 */
export function resolveVisibleInputPrompt(stdout: string, inputPrompt: string): string | null {
  const trimmedPrompt = inputPrompt.trim();
  if (trimmedPrompt.length === 0) {
    return stdout.trim().length === 0 ? "Eingabe erwartet:" : null;
  }
  if (stdout.endsWith(inputPrompt) || stdout.trimEnd().endsWith(trimmedPrompt)) {
    return null;
  }
  return inputPrompt;
}

const JAVA_KNOWN_STARTER_SOURCES: readonly string[] = [
  JAVA_SCANNER_DEMO_SOURCE,
  ...JAVA_STARTER_EXAMPLES.map((e) => e.source),
];

/**
 * Filters diagnostics to only those belonging to `activeFileUri` (plus `examMode` visibility)
 * so cross-file errors never paint squiggles into the wrong editor tab.
 */
export function filterEditorDiagnosticsForFile(
  diagnostics: readonly Diagnostic[],
  activeFileUri: string,
  examMode: boolean,
): readonly Diagnostic[] {
  return diagnostics.filter(
    (d) => (!d.uri || d.uri === activeFileUri) && (!examMode || d.examVisible),
  );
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
    case "awaiting_input":
      return "Wartet auf Eingabe…";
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
  profile,
  readOnly = false,
  showVmMetrics = false,
  examMode = false,
  fontSizePx,
  wordWrap,
  tabSize,
  collab,
  onChange,
  onEditorReady,
  onSecondarySlotChange,
  projectFiles,
  activeFilePath,
  onSelectFile,
  onCreateFile,
  onRenameFile,
  onDeleteFile,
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

  // Interactive zero-SAB stdin state (Issue #60, #114) — strictly RAM-only (0 localStorage).
  const [stdinHistoryLines, setStdinHistoryLines] = useState<readonly string[]>([]);
  const [stdinPrefillCount, setStdinPrefillCount] = useState<number>(0);
  const [stdinCheckpoints, setStdinCheckpoints] = useState<readonly ConsoleInputCheckpoint[]>([]);
  const [stdinEofSent, setStdinEofSent] = useState<boolean>(false);
  const [awaitingInput, setAwaitingInput] = useState<boolean>(false);
  const [inputPrompt, setInputPrompt] = useState<string>("");
  const [inputPromptSeq, setInputPromptSeq] = useState<number>(0);
  const [pendingInputLine, setPendingInputLine] = useState<string>("");
  const [stdinPrefillOpen, setStdinPrefillOpen] = useState<boolean>(false);
  const [stdinPrefillText, setStdinPrefillText] = useState<string>("");
  const stdinInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedPromptSeqRef = useRef<number>(0);

  // Confirm-before-overwrite / confirm-before-delete state (Issue #100).
  const [pendingExampleConfirm, setPendingExampleConfirm] = useState<{
    readonly id: string;
    readonly label: string;
    readonly source: string;
  } | null>(null);
  const [pendingDeletePath, setPendingDeletePath] = useState<string | null>(null);
  const baselineSourceByUriRef = useRef<Map<string, string>>(new Map());

  // Multi-file project tab strip state (Refs #69).
  const [creatingFile, setCreatingFile] = useState<boolean>(false);
  const [newFileName, setNewFileName] = useState<string>("");
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState<string>("");
  const [fileActionError, setFileActionError] = useState<string | null>(null);

  const effectiveActivePath = useMemo(
    () => activeFilePath ?? projectFiles?.[0]?.path,
    [activeFilePath, projectFiles],
  );
  const activeFileUri = useMemo(
    () => resolveJavaActiveFileUri(effectiveActivePath),
    [effectiveActivePath],
  );
  const extraFiles = useMemo(
    () => buildJavaExtraFiles(projectFiles, effectiveActivePath),
    [effectiveActivePath, projectFiles],
  );
  const activeFileLocked = useMemo(() => {
    if (projectFiles === undefined || effectiveActivePath === undefined) {
      return false;
    }
    return projectFiles.some((f) => f.path === effectiveActivePath && f.isLocked === true);
  }, [effectiveActivePath, projectFiles]);
  const effectiveReadOnly = readOnly || activeFileLocked;
  const showFileTabs =
    (projectFiles !== undefined && projectFiles.length > 0) || onCreateFile !== undefined;

  const execClientRef = useRef<JavaExecWorkerClient | null>(null);
  const lspClientRef = useRef<JavaLspWorkerClient | null>(null);
  const activeRunTokenRef = useRef<number>(0);
  const latestValueRef = useRef<string>(value);
  latestValueRef.current = value;
  const activeFileUriRef = useRef<string>(activeFileUri);
  activeFileUriRef.current = activeFileUri;
  const extraFilesRef = useRef<readonly WorkerSourceFile[]>(extraFiles);
  extraFilesRef.current = extraFiles;

  if (execClientRef.current === null) {
    execClientRef.current = new JavaExecWorkerClient();
  }
  if (lspClientRef.current === null) {
    lspClientRef.current = new JavaLspWorkerClient();
  }

  // Memoized CM6 LSP provider (Issue #68): disabled in examMode, explorer profile, or readOnly.
  const lspEnabled = !examMode && profile !== "explorer" && !effectiveReadOnly;
  const javaLspProvider = useMemo(
    () =>
      createJavaLspEditorProvider(lspClientRef.current!, {
        enabled: lspEnabled,
        getUri: () => activeFileUriRef.current,
        getExtraFiles: () => extraFilesRef.current,
      }),
    [lspEnabled],
  );

  // Record initial baseline source per active file URI for local-edit detection (#100).
  if (!baselineSourceByUriRef.current.has(activeFileUri)) {
    baselineSourceByUriRef.current.set(activeFileUri, value);
  }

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

  // Clear stale interactive stdin state whenever the source or active file changes.
  const prevStdinContextRef = useRef<{ readonly value: string; readonly uri: string }>({
    value,
    uri: activeFileUri,
  });
  useEffect(() => {
    const prev = prevStdinContextRef.current;
    if (prev.value === value && prev.uri === activeFileUri) {
      return;
    }
    prevStdinContextRef.current = { value, uri: activeFileUri };
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setStdinPrefillCount((c) => (c === 0 ? c : 0));
    setStdinCheckpoints((cps) => (cps.length === 0 ? cps : []));
    setStdinEofSent((sent) => (sent ? false : sent));
    setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));
    setPendingExampleConfirm((cur) => (cur !== null && prev.uri !== activeFileUri ? null : cur));
  }, [activeFileUri, value]);

  // Close inline file creation/rename/delete/example forms immediately if readOnly or examMode activates.
  useEffect(() => {
    if (readOnly || examMode) {
      setCreatingFile(false);
      setRenamingPath(null);
      setPendingDeletePath(null);
      setPendingExampleConfirm(null);
      setFileActionError(null);
    }
  }, [examMode, readOnly]);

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
    readonly uri: string;
    readonly source: string;
    readonly liveDiags: readonly Diagnostic[];
    readonly quickFixes: readonly QuickFix[];
    readonly inlayHintsCount: number;
  }>({
    uri: MAIN_URI,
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
    const capturedUri = activeFileUri;
    const capturedValue = value;

    const analyzeAsync = () => {
      void lspClient
        .analyze({
          uri: capturedUri,
          source: capturedValue,
          ...(extraFiles.length > 0 ? { extraFiles } : {}),
          examMode,
        })
        .then((res) => {
          if (cancelled || res.status !== "ok") {
            return;
          }
          if (
            latestValueRef.current !== capturedValue ||
            activeFileUriRef.current !== capturedUri ||
            res.value.source !== capturedValue ||
            res.value.uri !== capturedUri
          ) {
            return;
          }
          setLiveLspInfo({
            uri: res.value.uri,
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
  }, [activeFileUri, examMode, extraFiles, value]);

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
      setAwaitingInput(false);
      setInputPrompt("");
      setPendingInputLine("");
      setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
      setExitStatus("cancelled");
    }
  }, [awaitingInput, isRunning, readOnly]);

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
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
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
    (
      sourceToRun: string,
      mode: "fast" | "debug",
      stdinOptions?: {
        readonly stdinLines: readonly string[];
        readonly interactiveInput: boolean;
      },
    ) => {
      const currentUri = activeFileUriRef.current;
      const currentExtras = extraFilesRef.current;
      const compilationMode =
        currentExtras.length > 0 ? "standard" : detectJavaCompilationMode(sourceToRun);

      if (mode === "debug") {
        // Cancel any background worker run before starting interactive Time-Travel/Heap-Camera debug session.
        activeRunTokenRef.current += 1;
        execClientRef.current?.cancel();
        setIsRunning(false);
        setAwaitingInput(false);
        setInputPrompt("");
        setPendingInputLine("");
        setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));

        const turtleEngine = new TurtleEngine();
        const debugInputs: string | readonly SourceFileInput[] =
          currentExtras.length > 0
            ? [{ uri: currentUri, source: sourceToRun }, ...currentExtras]
            : sourceToRun;
        const prefillLines = parseStdinPrefillLines(stdinPrefillText);
        const res = compileAndRunJavaWithStdlib(debugInputs, {
          compilationMode,
          debug: true,
          ...(prefillLines.length > 0 ? { stdinLines: prefillLines } : {}),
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

      const effectiveStdinLines =
        stdinOptions !== undefined
          ? stdinOptions.stdinLines
          : parseStdinPrefillLines(stdinPrefillText);
      const effectiveInteractive =
        stdinOptions !== undefined ? stdinOptions.interactiveInput : true;

      if (stdinOptions === undefined) {
        setStdinHistoryLines(effectiveStdinLines);
        setStdinPrefillCount(effectiveStdinLines.length);
        setStdinCheckpoints([]);
        setStdinEofSent(false);
        setPendingInputLine("");
      }
      setAwaitingInput(false);
      setInputPrompt("");

      const runToken = ++activeRunTokenRef.current;
      setIsRunning(true);

      void client
        .run({
          source: sourceToRun,
          uri: currentUri,
          ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
          compilationMode,
          stdinLines: effectiveStdinLines,
          interactiveInput: effectiveInteractive,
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
              setExitStatus("cancelled");
            }
            return;
          }
          if (outcome.status === "error") {
            setStderr(outcome.message);
            setTrap(null);
            setAwaitingInput(false);
            setInputPrompt("");
            setExitStatus("trap");
            requestPanelTab("console");
            return;
          }

          const res = outcome.value;
          const isAwaiting = res.exitStatus === "awaiting_input" || res.awaitingInput === true;
          setDiagnostics(res.diagnostics);
          setDiagnosticsSource(sourceToRun);
          setStdout(res.stdout);
          setStderr(res.stderr);
          setTrap(res.trap ?? null);
          setExitStatus(isAwaiting ? "awaiting_input" : res.exitStatus);
          setAwaitingInput(isAwaiting);
          setInputPrompt(isAwaiting ? (res.inputPrompt ?? "") : "");
          if (isAwaiting) {
            setInputPromptSeq((seq) => seq + 1);
          }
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

          if (isAwaiting) {
            requestPanelTab("console");
          } else if (res.hasStageOutput && res.compiled && res.exitStatus === "ok") {
            requestPanelTab("stage");
          } else {
            requestPanelTab("console");
          }
        });
    },
    [requestPanelTab, stdinPrefillText, syncHeapCamera],
  );

  const handleSubmitStdinLine = useCallback(() => {
    if (!awaitingInput || isRunning) return;
    const submitted = pendingInputLine;
    const nextLines = [...stdinHistoryLines, submitted];
    setStdinHistoryLines(nextLines);
    setStdinCheckpoints((prev) => [...prev, { stdoutOffset: stdout.length, text: submitted }]);
    setPendingInputLine("");
    runJava(latestValueRef.current, "fast", {
      stdinLines: nextLines,
      interactiveInput: true,
    });
  }, [awaitingInput, isRunning, pendingInputLine, runJava, stdinHistoryLines, stdout.length]);

  const handleSendStdinEof = useCallback(() => {
    if (!awaitingInput || isRunning) return;
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinEofSent(true);
    runJava(latestValueRef.current, "fast", {
      stdinLines: stdinHistoryLines,
      interactiveInput: false,
    });
  }, [awaitingInput, isRunning, runJava, stdinHistoryLines]);

  const runTests = useCallback((sourceToRun: string) => {
    const client = execClientRef.current;
    if (!client) return;
    const currentUri = activeFileUriRef.current;
    const currentExtras = extraFilesRef.current;
    const compilationMode =
      currentExtras.length > 0 ? "standard" : detectJavaCompilationMode(sourceToRun);
    const runToken = ++activeRunTokenRef.current;
    setIsRunning(true);
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));

    void client
      .runJUnit({
        source: sourceToRun,
        uri: currentUri,
        ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
        compilationMode,
      })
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
      if (effectiveReadOnly || !onChange) return;
      if (examMode && !fix.examAllowed) return;
      const lspClient = lspClientRef.current;
      if (!lspClient) return;
      const sourceSnapshot = value;
      const currentUri = activeFileUriRef.current;
      const currentExtras = extraFilesRef.current;
      // Re-validate against the current editor `value` in the LSP worker
      // so stale-offset edits can never corrupt modified source code.
      void lspClient
        .validateQuickFix({
          uri: currentUri,
          source: sourceSnapshot,
          ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
          fixId: fix.id,
          examMode,
        })
        .then((res) => {
          if (res.status !== "ok" || res.value === null) return;
          if (
            latestValueRef.current !== sourceSnapshot ||
            activeFileUriRef.current !== currentUri
          ) {
            return;
          }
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
          const patched = applyQuickFixToSource(sourceSnapshot, currentUri, validatedFix);
          if (patched !== sourceSnapshot) {
            onChange(patched);
          }
        });
    },
    [effectiveReadOnly, examMode, onChange, value],
  );

  const applySelectedExample = useCallback(
    (exampleId: string, nextSource: string) => {
      setSelectedExample(exampleId);
      setPendingExampleConfirm(null);
      // Cancel any in-flight worker run before replacing the editor source.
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
      baselineSourceByUriRef.current.set(activeFileUriRef.current, nextSource);
      immediateNextLspRef.current = true;
      onChange?.(nextSource);
    },
    [onChange],
  );

  const handleSelectExample = useCallback(
    (exampleId: string) => {
      if (effectiveReadOnly || exampleId.length === 0) {
        return;
      }
      const nextExample =
        exampleId === JAVA_SCANNER_DEMO_ID
          ? { id: JAVA_SCANNER_DEMO_ID, label: JAVA_SCANNER_DEMO_LABEL_DE, source: JAVA_SCANNER_DEMO_SOURCE }
          : (() => {
              const found = JAVA_STARTER_EXAMPLES.find((e) => e.id === (exampleId as JavaStarterExampleId));
              return found ? { id: found.id, label: found.labelDe, source: found.source } : null;
            })();
      if (nextExample === null) return;

      const baseline = baselineSourceByUriRef.current.get(activeFileUriRef.current) ?? "";
      const isNonMainFile =
        effectiveActivePath !== undefined &&
        effectiveActivePath.toLowerCase() !== "main.java";
      const localEdits = hasLocalCodeEdits(
        latestValueRef.current,
        baseline,
        JAVA_KNOWN_STARTER_SOURCES,
      );

      if (localEdits || isNonMainFile) {
        setPendingExampleConfirm(nextExample);
        return;
      }
      applySelectedExample(nextExample.id, nextExample.source);
    },
    [applySelectedExample, effectiveActivePath, effectiveReadOnly],
  );

  const handleCommitCreateFile = useCallback(() => {
    if (!onCreateFile || readOnly || examMode) return;
    const existingPaths = (projectFiles ?? []).map((f) => f.path);
    const validation = validateJavaFileName(newFileName, existingPaths);
    if (!validation.ok) {
      setFileActionError(validation.errorDe);
      return;
    }
    setFileActionError(null);
    setCreatingFile(false);
    setNewFileName("");
    void Promise.resolve(onCreateFile(validation.normalized)).catch((err: unknown) => {
      setFileActionError(err instanceof Error ? err.message : String(err));
    });
  }, [examMode, newFileName, onCreateFile, projectFiles, readOnly]);

  const handleCommitRenameFile = useCallback(() => {
    if (!onRenameFile || readOnly || examMode || renamingPath === null) {
      setRenamingPath(null);
      return;
    }
    const targetFile = projectFiles?.find((f) => f.path === renamingPath);
    if (targetFile === undefined || targetFile.isLocked === true) {
      setRenamingPath(null);
      return;
    }
    const existingPaths = (projectFiles ?? []).map((f) => f.path);
    const validation = validateJavaFileName(renameValue, existingPaths, renamingPath);
    if (!validation.ok) {
      setFileActionError(validation.errorDe);
      return;
    }
    const oldPath = renamingPath;
    setFileActionError(null);
    setRenamingPath(null);
    setRenameValue("");
    if (validation.normalized === oldPath) {
      return;
    }
    void Promise.resolve(onRenameFile(oldPath, validation.normalized)).catch((err: unknown) => {
      setFileActionError(err instanceof Error ? err.message : String(err));
    });
  }, [examMode, onRenameFile, projectFiles, readOnly, renameValue, renamingPath]);

  const handleRequestDeleteProjectFile = useCallback(
    (path: string) => {
      if (
        !onDeleteFile ||
        readOnly ||
        examMode ||
        projectFiles === undefined ||
        projectFiles.length <= 1
      ) {
        return;
      }
      const targetFile = projectFiles.find((f) => f.path === path);
      if (targetFile === undefined || targetFile.isLocked === true) {
        return;
      }
      setCreatingFile(false);
      setRenamingPath(null);
      setFileActionError(null);
      setPendingDeletePath(path);
    },
    [examMode, onDeleteFile, projectFiles, readOnly],
  );

  const handleConfirmDeleteProjectFile = useCallback(() => {
    const path = pendingDeletePath;
    if (
      path === null ||
      !onDeleteFile ||
      readOnly ||
      examMode ||
      projectFiles === undefined ||
      projectFiles.length <= 1
    ) {
      setPendingDeletePath(null);
      return;
    }
    const targetFile = projectFiles.find((f) => f.path === path);
    if (targetFile === undefined || targetFile.isLocked === true) {
      setPendingDeletePath(null);
      return;
    }
    setPendingDeletePath(null);
    setFileActionError(null);
    void Promise.resolve(onDeleteFile(path)).catch((err: unknown) => {
      setFileActionError(err instanceof Error ? err.message : String(err));
    });
  }, [examMode, onDeleteFile, pendingDeletePath, projectFiles, readOnly]);

  const userDiagnostics = useMemo(() => {
    if (diagnosticsSource === value) {
      const base = diagnostics.filter((d) => !d.uri.startsWith("stdlib:///"));
      if (base.length > 0) {
        return base;
      }
    }
    return liveLspInfo.uri === activeFileUri && liveLspInfo.source === value
      ? liveLspInfo.liveDiags
      : [];
  }, [activeFileUri, diagnostics, diagnosticsSource, liveLspInfo.liveDiags, liveLspInfo.source, liveLspInfo.uri, value]);

  const quickFixes = useMemo(
    () =>
      userDiagnostics.length > 0 &&
      liveLspInfo.uri === activeFileUri &&
      liveLspInfo.source === value
        ? liveLspInfo.quickFixes.filter((fix) => !examMode || fix.examAllowed)
        : [],
    [activeFileUri, examMode, liveLspInfo.quickFixes, liveLspInfo.source, liveLspInfo.uri, userDiagnostics.length, value],
  );

  const editorDiagnostics = useMemo<readonly EditorDiagnostic[]>(
    () =>
      filterEditorDiagnosticsForFile(userDiagnostics, activeFileUri, examMode).map((d) => {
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
    [activeFileUri, examMode, quickFixes, userDiagnostics],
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

  const consoleTranscript = useMemo(
    () =>
      buildConsoleTranscript({
        stdout,
        checkpoints: stdinCheckpoints,
        eofSent: stdinEofSent,
      }),
    [stdinCheckpoints, stdinEofSent, stdout],
  );

  const visibleInputPrompt = useMemo(
    () => resolveVisibleInputPrompt(stdout, inputPrompt),
    [inputPrompt, stdout],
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
            {javaStatusLabelDe(exitStatus)}
            {awaitingInput && inputPrompt.trim().length > 0 ? `: ${inputPrompt.trim()}` : ""}
          </span>
          {showVmMetrics && lastSteps > 0 ? (
            <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              {lastSteps.toLocaleString("de-DE")} VM-Schritte
            </span>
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
              Vorbelegte Testeingaben für <code>Scanner(System.in)</code> (eine Zeile pro Eingabe, nur im RAM):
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

        {consoleTranscript.length > 0 ? (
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
                  {matchingFixes.length > 0 && !effectiveReadOnly && onChange ? (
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
      awaitingInput,
      consoleNotice,
      consoleTranscript,
      effectiveReadOnly,
      exitStatus,
      handleApplyQuickFix,
      handleSendStdinEof,
      handleSubmitStdinLine,
      inputPrompt,
      isRunning,
      lastSteps,
      liveLspInfo.inlayHintsCount,
      onChange,
      pendingInputLine,
      prefilledStdinLines,
      quickFixes,
      readOnly,
      showVmMetrics,
      stderr,
      stdinPrefillOpen,
      stdinPrefillText,
      trap,
      userDiagnostics,
      visibleInputPrompt,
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
          disabled={effectiveReadOnly}
          onChange={(e) => handleSelectExample(e.currentTarget.value)}
          style={{ marginLeft: "auto" }}
        >
          <option value="">Beispiel laden…</option>
          <option value={JAVA_SCANNER_DEMO_ID}>{JAVA_SCANNER_DEMO_LABEL_DE}</option>
          {JAVA_STARTER_EXAMPLES.map((ex) => (
            <option key={ex.id} value={ex.id}>
              {ex.labelDe}
            </option>
          ))}
        </select>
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
            <strong>Änderungen verwerfen?</strong> „{effectiveActivePath ?? "Main.java"}“ wird durch
            das Beispiel „{pendingExampleConfirm.label}“ ersetzt.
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

      {/* Multi-File Java Project Tab Strip (Refs #69 — only shown when projectFiles/onCreateFile provided) */}
      {showFileTabs ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-sunken)",
          }}
        >
          <div
            role="tablist"
            aria-label="Java-Projektdateien"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "4px",
              padding: "4px 8px",
              overflowX: "auto",
              minHeight: "36px",
            }}
          >
            {(projectFiles ?? []).map((file) => {
              const isActive = file.path === effectiveActivePath;
              const canMutate = !readOnly && !examMode && file.isLocked !== true;
              const isRenaming = renamingPath === file.path && canMutate;
              const canDelete =
                canMutate &&
                onDeleteFile !== undefined &&
                (projectFiles?.length ?? 0) > 1;

              if (isRenaming) {
                return (
                  <form
                    key={file.id}
                    style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleCommitRenameFile();
                    }}
                  >
                    <input
                      type="text"
                      aria-label="Neuer Dateiname"
                      class="oide-code"
                      value={renameValue}
                      onInput={(e) => setRenameValue(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setRenamingPath(null);
                          setFileActionError(null);
                        }
                      }}
                      style={{
                        width: "130px",
                        height: "26px",
                        padding: "0 6px",
                        fontSize: "12px",
                        borderRadius: "4px",
                        border: "1px solid var(--oide-accent)",
                        background: "var(--oide-surface)",
                        color: "var(--oide-fg)",
                      }}
                    />
                    <button type="submit" class="oide-btn oide-btn--compact" aria-label="Umbenennen bestätigen">
                      <CheckIcon size={12} />
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      aria-label="Umbenennen abbrechen"
                      onClick={() => {
                        setRenamingPath(null);
                        setFileActionError(null);
                      }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </form>
                );
              }

              return (
                <div
                  key={file.id}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "2px",
                    flexShrink: 0,
                    borderRadius: "6px",
                    background: isActive ? "var(--oide-surface)" : "transparent",
                    border: isActive
                      ? "1px solid var(--oide-border-strong)"
                      : "1px solid transparent",
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    class="oide-tab oide-code"
                    title={file.isLocked ? `${file.path} (schreibgeschützt)` : file.path}
                    style={{
                      minHeight: "28px",
                      padding: "0 8px",
                      fontSize: "12.5px",
                      fontWeight: isActive ? 600 : 400,
                      border: "none",
                      background: "transparent",
                    }}
                    onClick={() => {
                      setFileActionError(null);
                      onSelectFile?.(file.path);
                    }}
                    onDblClick={() => {
                      if (canMutate && onRenameFile !== undefined) {
                        setRenamingPath(file.path);
                        setRenameValue(file.path);
                        setFileActionError(null);
                      }
                    }}
                  >
                    <span>{file.path}</span>
                    {file.isLocked ? (
                      <span
                        aria-label="Schreibgeschützt"
                        title="Von Lehrkraft gesperrt"
                        style={{ marginLeft: "4px", fontSize: "11px", opacity: 0.8 }}
                      >
                        🔒
                      </span>
                    ) : null}
                  </button>
                  {isActive && canMutate && onRenameFile !== undefined ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      title="Datei umbenennen"
                      aria-label={`${file.path} umbenennen`}
                      style={{ minHeight: "24px", padding: "0 5px", fontSize: "11px" }}
                      onClick={() => {
                        setRenamingPath(file.path);
                        setRenameValue(file.path);
                        setFileActionError(null);
                      }}
                    >
                      ✎
                    </button>
                  ) : null}
                  {isActive && canDelete ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      title="Datei löschen"
                      aria-label={`${file.path} löschen`}
                      style={{ minHeight: "24px", padding: "0 4px" }}
                      onClick={() => handleRequestDeleteProjectFile(file.path)}
                    >
                      <TrashIcon size={12} />
                    </button>
                  ) : null}
                </div>
              );
            })}

            {creatingFile && onCreateFile !== undefined && !readOnly && !examMode ? (
              <form
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCommitCreateFile();
                }}
              >
                <input
                  type="text"
                  aria-label="Dateiname für neue Java-Datei"
                  class="oide-code"
                  value={newFileName}
                  placeholder="Klasse.java"
                  onInput={(e) => setNewFileName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setCreatingFile(false);
                      setNewFileName("");
                      setFileActionError(null);
                    }
                  }}
                  style={{
                    width: "130px",
                    height: "26px",
                    padding: "0 6px",
                    fontSize: "12px",
                    borderRadius: "4px",
                    border: "1px solid var(--oide-accent)",
                    background: "var(--oide-surface)",
                    color: "var(--oide-fg)",
                  }}
                />
                <button type="submit" class="oide-btn oide-btn--compact" aria-label="Datei anlegen">
                  <CheckIcon size={12} />
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  aria-label="Abbrechen"
                  onClick={() => {
                    setCreatingFile(false);
                    setNewFileName("");
                    setFileActionError(null);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </form>
            ) : onCreateFile !== undefined && !readOnly && !examMode ? (
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={{ flexShrink: 0, fontSize: "12px", minHeight: "28px" }}
                onClick={() => {
                  setCreatingFile(true);
                  setRenamingPath(null);
                  setFileActionError(null);
                }}
              >
                + Datei
              </button>
            ) : null}
          </div>

          {pendingDeletePath !== null ? (
            <div
              role="region"
              aria-label="Datei löschen bestätigen"
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "8px",
                padding: "6px 10px",
                fontSize: "12.5px",
                background: "var(--oide-warning-soft)",
                borderTop: "1px solid var(--oide-border)",
              }}
            >
              <span style={{ flex: "1 1 180px" }}>
                Datei <strong>„{pendingDeletePath}“</strong> wirklich löschen?
              </span>
              <div style={{ display: "inline-flex", gap: "6px", flexShrink: 0 }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => setPendingDeletePath(null)}
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact oide-btn--danger"
                  onClick={handleConfirmDeleteProjectFile}
                >
                  Bestätigen
                </button>
              </div>
            </div>
          ) : null}

          {fileActionError !== null ? (
            <div
              role="alert"
              style={{
                padding: "4px 10px",
                fontSize: "12px",
                color: "var(--oide-danger)",
                borderTop: "1px solid var(--oide-border)",
              }}
            >
              {fileActionError}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Split-Slot Mode: Full-Height Code Editor in Zone C (Secondary tabs projected into Zone D) */}
      {isSplitSlot ? (
        <div class="oide-workspace-editor-slot">
          <CodeEditorCm6
            value={value}
            theme={theme}
            language="java"
            readOnly={effectiveReadOnly}
            diagnostics={editorDiagnostics}
            lspProvider={javaLspProvider}
            {...(collab !== undefined ? { collab } : {})}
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
              readOnly={effectiveReadOnly}
              diagnostics={editorDiagnostics}
              lspProvider={javaLspProvider}
              {...(collab !== undefined ? { collab } : {})}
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
