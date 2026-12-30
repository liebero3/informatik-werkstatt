import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId, UiProfileId } from "@oide/contracts";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type { SourceLocation } from "@oide/java-engine/bytecode";
import type { JavaDatabasePort } from "@oide/java-engine/compiler";
import type { Diagnostic, QuickFix } from "@oide/java-engine/contracts";
import type { PointerIncident } from "@oide/java-engine/inspector";
import { applyQuickFixToSource } from "@oide/java-engine/lsp";
import {
  detectJavaCompilationMode,
  type JUnitRunReport,
} from "@oide/java-engine/stdlib";
import type { VmTrap } from "@oide/java-engine/vm";
import {
  AdaptiveTabBar,
  CameraIcon,
  CheckIcon,
  CloseIcon,
  CodeEditorCm6,
  DatabaseIcon,
  FlaskIcon,
  formatRunTooltipDe,
  HistoryIcon,
  LockIcon,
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
import { JAVA_FILE_NAME_RE } from "../meta/java-file-name.js";
import { StageViewport } from "../stage/StageViewport.js";
import {
  createJavaLspEditorProvider,
  resolveJavaRunLimits,
  formatElapsedDe,
  JavaExecWorkerClient,
  JavaLspWorkerClient,
  RUNNING_UI_DELAY_MS,
  type JavaDatabaseSnapshot,
  type JavaDbQueryResult,
  type JavaDbStatementLogEntry,
  type JavaRunLimits,
  type WorkerSourceFile,
} from "../workers/index.js";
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
import { JAVA_STARTER_EXAMPLES, type JavaStarterExampleId } from "./examples.js";
import { HeapCameraView } from "./HeapCameraView.js";
import { JavaDatabasePanel } from "./JavaDatabasePanel.js";
import {
  buildDefaultTestSqlForSchema,
  canApplyStarterExampleDatabase,
  cancelJavaWorkerIfBusy,
  extractDatabaseFromProjectFiles,
  filterVisibleJavaStarterExamples,
  JavaDbInspectScheduler,
  readForSession,
  resolveEffectiveJavaDatabase,
  shouldShowJavaDatabaseTab,
  toWorkerJavaDatabaseConfig,
  type JavaWorkspaceDatabaseConfig,
  type SessionScopedValue,
} from "./java-sql-helpers.js";
import {
  buildJavaWatchTimeline,
  continueJavaDebugSession,
  disposeJavaDebugSession,
  extractSourcePreviewLines,
  formatJavaFileName,
  getJavaDebugStagePackets,
  getJavaDebugStderr,
  getJavaDebugStdout,
  isJavaDebugSessionCurrent,
  resolveJavaBreakpointLine,
  resolveJavaBreakpoints,
  startJavaDebugSession,
  stepJavaDebugBack,
  stepJavaDebugForward,
  type DebugStepRecord,
  type HeapObjectDiff,
  type JavaBreakpoints,
  type JavaDebugSession,
} from "./java-debugger.js";
import { hasOtherEditableFile, resolveJavaFileBarActions } from "./java-file-controls.js";

const EMPTY_POINTER_INCIDENTS: readonly PointerIncident[] = [];
const EMPTY_HEAP_DIFFS: readonly HeapObjectDiff[] = [];
const NO_BREAKPOINTS: ReadonlySet<number> = new Set();

const JAVA_TOUCH_CONTROL_STYLE = {
  minHeight: "var(--oide-touch-min, 44px)",
  minWidth: "var(--oide-touch-min, 44px)",
} as const;

const JAVA_TOUCH_INPUT_STYLE = {
  width: "150px",
  minWidth: "120px",
  maxWidth: "100%",
  flex: "1 1 140px",
  minHeight: "var(--oide-touch-min, 44px)",
  padding: "0 8px",
  fontSize: "12.5px",
  borderRadius: "6px",
  border: "1px solid var(--oide-accent)",
  background: "var(--oide-surface)",
  color: "var(--oide-fg)",
} as const;

export type JavaPanelTab = "console" | "stage" | "tests" | "database" | "timetravel" | "camera";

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
  /** Only course staff ever receive hidden tests. */
  readonly isHiddenTest?: boolean;
}

export interface JavaWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly profile?: UiProfileId;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  /** Limits for "Ausführen", e.g. set by the assignment; the defaults suit free work. */
  readonly runLimits?: JavaRunLimits;
  /** Optional session/task/workspace identity key; changing it clears RAM-only debug & compare state. */
  readonly sessionKey?: string;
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
  /**
   * Optional SQL database configuration for NRW Q1/Q2 `DatabaseConnector` tasks.
   * Also auto-detected from `.sql` files in `projectFiles` (`schema.sql` / `seed.sql`).
   */
  readonly database?: JavaWorkspaceDatabaseConfig;
}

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
  // Names pasted from Finder spell "Ü" as "U" plus a combining mark, which Java does not accept.
  const trimmed = rawName.trim().normalize("NFC");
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

function describeFileAccessDe(file: JavaProjectFile): string | null {
  if (file.isHiddenTest === true) {
    return "versteckter Test";
  }
  return file.isLocked === true ? "schreibgeschützt" : null;
}

/** Normalizes an active file path into a `ws:///` URI for Java compiler & LSP. */
export function resolveJavaActiveFileUri(activeFilePath?: string): string {
  if (activeFilePath === undefined || activeFilePath.trim().length === 0) {
    return MAIN_URI;
  }
  return `ws:///${activeFilePath.replace(/^\/+/, "")}`;
}

/** Returns `breakpoints` with those of `fromUri` moved to `toUri`, or removed if `toUri` is `null`. */
export function moveJavaBreakpoints(
  breakpoints: JavaBreakpoints,
  fromUri: string,
  toUri: string | null,
): JavaBreakpoints {
  const lines = breakpoints.get(fromUri);
  if (lines === undefined) {
    return breakpoints;
  }
  const next = new Map(breakpoints);
  next.delete(fromUri);
  if (toUri !== null) {
    next.set(toUri, lines);
  }
  return next;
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

const PROGRAM_CHANGED_NOTICE_DE = "Programm geändert. Bitte den Debugger neu starten.";
const LONG_RUN_NOTICE_DE =
  "Das Programm läuft schon lange und macht hier eine Pause. Mit „Bis Haltepunkt / Ende“ läuft es weiter.";

function unreachableBreakpointNoticeDe(where: SourceLocation): string {
  return (
    `Der Haltepunkt in Zeile ${where.line} in ${formatJavaFileName(where.uri)} hat keine Wirkung: ` +
    "Dort und darunter steht keine Anweisung, an der das Programm anhalten kann."
  );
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
    case "time_limit":
      return "Zeitlimit";
    case "output_limit":
      return "Zu viel Ausgabe";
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
  runLimits,
  sessionKey,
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
  database,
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
  const [trapLocation, setTrapLocation] = useState<SourceLocation | null>(null);
  const [exitStatus, setExitStatus] = useState<string>("idle");
  const [lastSteps, setLastSteps] = useState<number>(0);
  const runLimitsRef = useRef(runLimits);
  runLimitsRef.current = runLimits;
  const { timeLimitMs } = resolveJavaRunLimits(runLimits);

  const [stagePackets, setStagePackets] = useState<readonly CommandBatchPacket[]>([]);
  const [hasStageOutput, setHasStageOutput] = useState<boolean>(false);
  const [junitReport, setJunitReport] = useState<JUnitRunReport | null>(null);

  // NRW Q1/Q2 Java + SQL live database state (#163) — strictly RAM-only (0 browser storage).
  // Scoped to `sessionKey` so workspace switches synchronously drop stale DB mode/examples
  // on the very first render (preventing stale cross-workspace `inspectDatabase` calls).
  const [scopedSqlMode, setScopedSqlMode] = useState<SessionScopedValue<boolean>>({
    sessionKey,
    value: false,
  });
  const [dbActivationNonce, setDbActivationNonce] = useState<number>(0);
  const [scopedExampleDatabase, setScopedExampleDatabase] = useState<
    SessionScopedValue<JavaWorkspaceDatabaseConfig | null>
  >({
    sessionKey,
    value: null,
  });
  const sqlModeEnabled = !examMode && readForSession(scopedSqlMode, sessionKey, false);
  const activeExampleDatabase = examMode
    ? null
    : readForSession(scopedExampleDatabase, sessionKey, null);
  const [dbSnapshot, setDbSnapshot] = useState<JavaDatabaseSnapshot | null>(null);
  const [dbStatements, setDbStatements] = useState<readonly JavaDbStatementLogEntry[]>([]);
  const [dbTestSql, setDbTestSql] = useState<string>("");
  const [dbQueryResult, setDbQueryResult] = useState<JavaDbQueryResult | null>(null);
  const [dbBusy, setDbBusy] = useState<boolean>(false);
  const [debugDbLoading, setDebugDbLoading] = useState<boolean>(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const dbRequestSeqRef = useRef<number>(0);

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
  // Text files (e.g. a kept "….eigene-fassung.txt") or `.sql` files can be read/edited, not run as Java.
  const isJavaSource =
    effectiveActivePath === undefined || effectiveActivePath.toLowerCase().endsWith(".java");
  const isSqlSource =
    effectiveActivePath !== undefined && effectiveActivePath.toLowerCase().endsWith(".sql");

  const projectFileDatabase = useMemo(
    () => extractDatabaseFromProjectFiles(projectFiles),
    [projectFiles],
  );
  const taskDatabase = useMemo(() => {
    if (
      database !== undefined &&
      (database.seedSql.trim().length > 0 || (database.schemaSql?.trim().length ?? 0) > 0)
    ) {
      return database;
    }
    return projectFileDatabase;
  }, [database, projectFileDatabase]);
  const visibleStarterExamples = useMemo(
    () =>
      filterVisibleJavaStarterExamples(JAVA_STARTER_EXAMPLES, {
        examMode,
        hasTaskDatabase: taskDatabase !== null,
      }),
    [examMode, taskDatabase],
  );
  const effectiveDatabase = useMemo(
    () =>
      resolveEffectiveJavaDatabase({
        ...(database !== undefined ? { propDatabase: database } : {}),
        ...(projectFiles !== undefined ? { projectFiles } : {}),
        activeExampleDatabase,
        sqlModeEnabled,
      }),
    [activeExampleDatabase, database, projectFiles, sqlModeEnabled],
  );
  const showDatabaseTab = shouldShowJavaDatabaseTab(effectiveDatabase);
  const effectiveDbSessionId = `${sessionKey ?? ""}::${dbActivationNonce}`;
  const workerDatabaseConfig = useMemo(
    () =>
      effectiveDatabase !== null
        ? toWorkerJavaDatabaseConfig(effectiveDatabase, effectiveDbSessionId)
        : undefined,
    [effectiveDatabase, effectiveDbSessionId],
  );
  const workerDatabaseConfigRef = useRef(workerDatabaseConfig);
  workerDatabaseConfigRef.current = workerDatabaseConfig;
  const effectiveDatabaseSeedKey = useMemo(
    () =>
      effectiveDatabase === null
        ? null
        : `${effectiveDbSessionId}\u0000${effectiveDatabase.schemaSql ?? ""}\u0000${effectiveDatabase.seedSql}\u0000${
            effectiveDatabase.readOnly === true ? "1" : "0"
          }`,
    [effectiveDatabase, effectiveDbSessionId],
  );
  const effectiveDatabaseSeedKeyRef = useRef(effectiveDatabaseSeedKey);
  effectiveDatabaseSeedKeyRef.current = effectiveDatabaseSeedKey;
  const effectiveDefaultTestSqlRef = useRef(effectiveDatabase?.defaultTestSql);
  effectiveDefaultTestSqlRef.current = effectiveDatabase?.defaultTestSql;
  const showFileTabs =
    (projectFiles !== undefined && projectFiles.length > 0) || onCreateFile !== undefined;
  const fileBarActions = useMemo(
    () =>
      resolveJavaFileBarActions({
        projectFiles,
        activeFilePath: effectiveActivePath,
        readOnly,
        examMode,
        hasCreateHandler: onCreateFile !== undefined,
        hasRenameHandler: onRenameFile !== undefined,
        hasDeleteHandler: onDeleteFile !== undefined,
      }),
    [
      effectiveActivePath,
      examMode,
      onCreateFile,
      onDeleteFile,
      onRenameFile,
      projectFiles,
      readOnly,
    ],
  );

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
  const lspEnabled =
    !examMode && profile !== "explorer" && !effectiveReadOnly && isJavaSource;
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

  // Source-line debugger state (Issue #121) — strictly RAM-only.
  const debugSessionRef = useRef<JavaDebugSession | null>(null);
  const [debugStep, setDebugStep] = useState<DebugStepRecord | null>(null);
  const [debugStepRev, setDebugStepRev] = useState<number>(0);
  const [debugNotice, setDebugNotice] = useState<string | null>(null);
  const [breakpoints, setBreakpoints] = useState<JavaBreakpoints>(() => new Map());
  const breakpointsRef = useRef<JavaBreakpoints>(breakpoints);
  breakpointsRef.current = breakpoints;
  const activeFileBreakpoints = breakpoints.get(activeFileUri) ?? NO_BREAKPOINTS;
  const [showVmDetails, setShowVmDetails] = useState<boolean>(false);
  const showVmDetailsRef = useRef<boolean>(showVmDetails);
  showVmDetailsRef.current = showVmDetails;
  const [watchedVar, setWatchedVar] = useState<string>("");

  // Run comparison state (Issue #122) — strictly RAM-only, bounded, auto-cleared on switch.
  const [pinnedRuns, setPinnedRuns] = useState<readonly PinnedRunSnapshot[]>([]);
  const [selectedPinnedRunId, setSelectedPinnedRunId] = useState<string | null>(null);
  const [showCompareSourceDiff, setShowCompareSourceDiff] = useState<boolean>(false);
  const [stageCompareMode, setStageCompareMode] = useState<StageCompareViewMode>("current");
  const [stageOverlayOpacity, setStageOverlayOpacity] = useState<number>(50);
  const [lastRunStdin, setLastRunStdin] = useState<string>("");
  const lastRunStdinLines = useMemo(
    () => parseStdinPrefillLines(lastRunStdin),
    [lastRunStdin],
  );

  const handleToggleBreakpoint = useCallback((lineNumber: number) => {
    const uri = activeFileUriRef.current;
    const lines = new Set(breakpointsRef.current.get(uri));
    if (!lines.delete(lineNumber)) {
      // While debugging it is known where the program can stop, otherwise this waits for the start.
      const session = debugSessionRef.current;
      const target =
        session === null || !session.sources.has(uri)
          ? lineNumber
          : resolveJavaBreakpointLine(session, uri, lineNumber);
      if (target === null) {
        setDebugNotice(unreachableBreakpointNoticeDe({ uri, line: lineNumber }));
      }
      lines.add(target ?? lineNumber);
    }
    breakpointsRef.current = new Map(breakpointsRef.current).set(uri, lines);
    setBreakpoints(breakpointsRef.current);
  }, []);

  const handleBreakpointsMoved = useCallback((lines: readonly number[]) => {
    const uri = activeFileUriRef.current;
    breakpointsRef.current = new Map(breakpointsRef.current).set(uri, new Set(lines));
    setBreakpoints(breakpointsRef.current);
  }, []);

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
    if (!lspClient || !isJavaSource) {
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
  }, [activeFileUri, examMode, extraFiles, isJavaSource, value]);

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
      const terminated = cancelJavaWorkerIfBusy(execClientRef.current);
      setIsRunning(false);
      setAwaitingInput(false);
      setInputPrompt("");
      setPendingInputLine("");
      setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
      setDebugDbLoading(false);
      setExitStatus("cancelled");
      if (terminated) {
        dbInspectSchedulerRef.current?.invalidate();
        setDbStatements([]);
        setDbQueryResult(null);
      }
    }
  }, [awaitingInput, isRunning, readOnly]);

  const clearDebugSession = useCallback(() => {
    disposeJavaDebugSession(debugSessionRef.current);
    debugSessionRef.current = null;
    setDebugStep(null);
    setDebugStepRev((r) => r + 1);
    setDebugNotice(null);
  }, []);

  // The recorded lines only fit the program that was started: end the session once a file of it
  // is edited, renamed or deleted. Switching tabs or saving leaves the texts as they are.
  useEffect(() => {
    const session = debugSessionRef.current;
    if (
      session !== null &&
      !isJavaDebugSessionCurrent(session, [{ uri: activeFileUri, source: value }, ...extraFiles])
    ) {
      clearDebugSession();
      setDebugNotice(PROGRAM_CHANGED_NOTICE_DE);
    }
  }, [activeFileUri, clearDebugSession, extraFiles, value]);

  const dbInspectSchedulerRef = useRef<JavaDbInspectScheduler | null>(null);
  if (dbInspectSchedulerRef.current === null) {
    dbInspectSchedulerRef.current = new JavaDbInspectScheduler({
      onInspect: (_seedKey, dbCfg) => {
        const client = execClientRef.current;
        if (!client) {
          return;
        }
        const reqSeq = ++dbRequestSeqRef.current;
        const defaultSql = effectiveDefaultTestSqlRef.current;
        setDbBusy(true);
        setDbError(null);
        setDbStatements([]);
        setDbQueryResult(null);
        if (defaultSql !== undefined) {
          setDbTestSql(defaultSql);
        }

        void client.inspectDatabase(dbCfg).then((outcome) => {
          if (dbRequestSeqRef.current !== reqSeq) {
            return;
          }
          setDbBusy(false);
          if (outcome.status === "cancelled") {
            dbInspectSchedulerRef.current?.invalidate();
            return;
          }
          if (outcome.status === "error") {
            setDbError(outcome.message);
            return;
          }
          setDbSnapshot(outcome.value);
          setDbTestSql((cur) =>
            cur.trim().length > 0
              ? cur
              : (defaultSql ?? buildDefaultTestSqlForSchema(outcome.value.schema)),
          );
        });
      },
    });
  }

  // Automatically clear RAM-only debug & run-comparison state on session/task/workspace switch (#122).
  const projectFileIds = useMemo(
    () => (projectFiles !== undefined ? projectFiles.map((f) => f.id) : undefined),
    [projectFiles],
  );
  const prevSessionIdentityRef = useRef<{
    readonly sessionKey: string | undefined;
    readonly projectFileIds: readonly number[] | undefined;
  }>({
    sessionKey,
    projectFileIds,
  });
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
    activeRunTokenRef.current += 1;
    cancelJavaWorkerIfBusy(execClientRef.current);
    setIsRunning(false);
    setShowRunningUi(false);
    setElapsedMs(0);
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setDebugDbLoading(false);
    clearDebugSession();
    setBreakpoints((cur) => (cur.size === 0 ? cur : new Map()));
    setWatchedVar("");
    setPinnedRuns(clearPinnedRunSnapshots());
    setSelectedPinnedRunId(null);
    setShowCompareSourceDiff(false);
    setStageCompareMode("current");
    setLastRunStdin("");
    dbRequestSeqRef.current += 1;
    dbInspectSchedulerRef.current?.reset();
    if (prev.sessionKey === sessionKey) {
      setDbActivationNonce((n) => n + 1);
    }
    setScopedSqlMode({ sessionKey, value: false });
    setScopedExampleDatabase({ sessionKey, value: null });
    setDbSnapshot(null);
    setDbStatements([]);
    setDbQueryResult(null);
    setDbError(null);
    setDbBusy(false);
    setDbTestSql("");
  }, [clearDebugSession, projectFileIds, sessionKey]);

  // Lazily inspect/load the live worker SQLite database whenever a Java + SQL DB becomes active (#163).
  // Debounced while editing `.sql` files and paused while a Java run is active so typing never
  // kills the worker per keystroke or interrupts an active execution.
  useEffect(() => {
    const scheduler = dbInspectSchedulerRef.current;
    if (effectiveDatabaseSeedKey === null || workerDatabaseConfig === undefined) {
      dbRequestSeqRef.current += 1;
      scheduler?.reset();
      setDbSnapshot(null);
      setDbStatements([]);
      setDbQueryResult(null);
      setDbError(null);
      setDbBusy(false);
      setActiveTab((tab) => (tab === "database" ? "console" : tab));
      return;
    }

    scheduler?.sync(effectiveDatabaseSeedKey, workerDatabaseConfig, isRunning);
    return () => {
      scheduler?.cancelPending();
    };
  }, [effectiveDatabaseSeedKey, isRunning, sessionKey, workerDatabaseConfig]);

  useEffect(() => {
    return () => {
      activeRunTokenRef.current += 1;
      dbInspectSchedulerRef.current?.reset();
      execClientRef.current?.dispose();
      lspClientRef.current?.dispose();
      disposeJavaDebugSession(debugSessionRef.current);
      debugSessionRef.current = null;
    };
  }, []);

  const resyncWorkerDatabaseAfterTermination = useCallback(() => {
    const dbCfg = workerDatabaseConfigRef.current;
    const seedKey = effectiveDatabaseSeedKeyRef.current;
    if (dbCfg === undefined || execClientRef.current === null) {
      return;
    }
    if (seedKey !== null) {
      dbInspectSchedulerRef.current?.markSynced(seedKey);
    }
    const reqSeq = ++dbRequestSeqRef.current;
    setDbStatements([]);
    setDbQueryResult(null);
    setDbBusy(true);
    void execClientRef.current.inspectDatabase(dbCfg).then((outcome) => {
      if (dbRequestSeqRef.current !== reqSeq) {
        return;
      }
      setDbBusy(false);
      if (outcome.status === "ok") {
        setDbSnapshot(outcome.value);
      } else if (outcome.status === "cancelled") {
        dbInspectSchedulerRef.current?.invalidate();
      }
    });
  }, []);

  const handleStopRun = useCallback(() => {
    activeRunTokenRef.current += 1;
    const terminated = cancelJavaWorkerIfBusy(execClientRef.current);
    setIsRunning(false);
    setShowRunningUi(false);
    setElapsedMs(0);
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setDebugDbLoading(false);
    setExitStatus("cancelled");
    if (terminated) {
      resyncWorkerDatabaseAfterTermination();
    }
    requestPanelTab("console");
  }, [requestPanelTab, resyncWorkerDatabaseAfterTermination]);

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

  // Bring the file with the current debug line into the editor (#183).
  const showDebugFile = useCallback(
    (rec: DebugStepRecord | null) => {
      if (rec === null || rec.uri === null || rec.uri === activeFileUriRef.current) {
        return;
      }
      const file = projectFiles?.find((f) => resolveJavaActiveFileUri(f.path) === rec.uri);
      if (file !== undefined) {
        onSelectFile?.(file.path);
      }
    },
    [onSelectFile, projectFiles],
  );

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
        // Only terminate the execution worker if a run is actually in flight (`isBusy`);
        // cancelling an idle worker would silently wipe `liveDbSession` while the UI keeps
        // a stale `dbSnapshot`. The debugger itself runs on an isolated SQLite copy.
        const debugToken = ++activeRunTokenRef.current;
        const terminatedWorker = cancelJavaWorkerIfBusy(execClientRef.current);
        disposeJavaDebugSession(debugSessionRef.current);
        debugSessionRef.current = null;
        setIsRunning(false);
        setAwaitingInput(false);
        setInputPrompt("");
        setPendingInputLine("");
        setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
        if (terminatedWorker) {
          resyncWorkerDatabaseAfterTermination();
        }

        const prefillLines = parseStdinPrefillLines(stdinPrefillText);
        setLastRunStdin(prefillLines.join("\n"));

        const applyStartedDebugSession = (
          databasePort?: JavaDatabasePort,
          onDispose?: () => void,
        ) => {
          const started = startJavaDebugSession({
            source: sourceToRun,
            uri: currentUri,
            ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
            compilationMode,
            ...(prefillLines.length > 0 ? { stdinLines: prefillLines } : {}),
            showVmDetails: showVmDetailsRef.current,
            breakpoints: breakpointsRef.current,
            ...(databasePort !== undefined ? { databasePort } : {}),
            ...(onDispose !== undefined ? { onDispose } : {}),
          });

          setDiagnostics(started.diagnostics);
          setDiagnosticsSource(sourceToRun);
          setStdout(started.stdout);
          setStderr(started.stderr);
          setTrap(started.trap);
          setTrapLocation(started.session?.steps[0]?.trapLocation ?? null);
          setExitStatus(started.exitStatus);
          setLastSteps(started.session?.steps[0]?.vmStepIndex ?? 0);

          setStagePackets(started.hasStageOutput ? started.stagePackets : []);
          setHasStageOutput(started.hasStageOutput);

          if (started.ok && started.session !== null) {
            debugSessionRef.current = started.session;
            const resolved = resolveJavaBreakpoints(started.session, breakpointsRef.current);
            setBreakpoints(resolved.breakpoints);
            const unreachable = resolved.unreachable[0];
            setDebugNotice(
              unreachable !== undefined ? unreachableBreakpointNoticeDe(unreachable) : null,
            );
            const initialStep = started.session.steps[0] ?? null;
            setDebugStep(initialStep);
            setDebugStepRev((r) => r + 1);
            showDebugFile(initialStep);
            requestPanelTab("timetravel");
          } else {
            clearDebugSession();
            requestPanelTab("console");
          }
        };

        const dbCfg = workerDatabaseConfigRef.current;
        if (dbCfg === undefined) {
          setDebugDbLoading(false);
          applyStartedDebugSession();
          return;
        }

        // Lazily load an isolated BrowserSqliteSession copy ONLY when stepping through a
        // Java+SQL program so `ide.html` and the main Java chunk stay below bundle budgets.
        setDebugDbLoading(true);
        void import("../workers/browser-sqlite.js")
          .then(({ BrowserSqliteSession }) =>
            BrowserSqliteSession.create({
              ...(dbCfg.schemaSql !== undefined ? { schemaSql: dbCfg.schemaSql } : {}),
              seedSql: dbCfg.seedSql,
              ...(dbCfg.readOnly !== undefined ? { readOnlyAfterSeed: dbCfg.readOnly } : {}),
            }),
          )
          .then((debugDbSession) => {
            if (activeRunTokenRef.current !== debugToken || latestValueRef.current !== sourceToRun) {
              debugDbSession.dispose();
              if (activeRunTokenRef.current === debugToken) {
                setDebugDbLoading(false);
              }
              return;
            }
            setDebugDbLoading(false);
            applyStartedDebugSession(
              debugDbSession.createJavaDatabasePort(),
              () => debugDbSession.dispose(),
            );
          })
          .catch((err: unknown) => {
            if (activeRunTokenRef.current !== debugToken) {
              return;
            }
            setDebugDbLoading(false);
            setStderr(err instanceof Error ? err.message : String(err));
            setExitStatus("trap");
            clearDebugSession();
            requestPanelTab("console");
          });
        return;
      }

      const client = execClientRef.current;
      if (!client) return;

      setDebugDbLoading(false);

      const effectiveStdinLines =
        stdinOptions !== undefined
          ? stdinOptions.stdinLines
          : parseStdinPrefillLines(stdinPrefillText);
      const effectiveInteractive =
        stdinOptions !== undefined ? stdinOptions.interactiveInput : true;
      const isStdinReplay = stdinOptions !== undefined;
      setLastRunStdin(effectiveStdinLines.join("\n"));

      if (!isStdinReplay) {
        setStdinHistoryLines(effectiveStdinLines);
        setStdinPrefillCount(effectiveStdinLines.length);
        setStdinCheckpoints([]);
        setStdinEofSent(false);
        setPendingInputLine("");
      }
      setAwaitingInput(false);
      setInputPrompt("");

      const runToken = ++activeRunTokenRef.current;
      dbInspectSchedulerRef.current?.cancelPending();
      setIsRunning(true);
      const dbCfg = workerDatabaseConfigRef.current;
      const runSeedKey = effectiveDatabaseSeedKeyRef.current;

      void client
        .run({
          source: sourceToRun,
          uri: currentUri,
          ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
          compilationMode,
          stdinLines: effectiveStdinLines,
          interactiveInput: effectiveInteractive,
          ...(isStdinReplay ? { stdinReplay: true } : {}),
          ...(runLimitsRef.current !== undefined ? { limits: runLimitsRef.current } : {}),
          ...(dbCfg !== undefined ? { database: dbCfg } : {}),
        })
        .then((outcome) => {
          if (activeRunTokenRef.current !== runToken) {
            return;
          }
          setIsRunning(false);

          if (outcome.status === "cancelled") {
            setAwaitingInput(false);
            setInputPrompt("");
            setExitStatus("cancelled");
            return;
          }

          // Even if the learner edited Java source while the run was in flight, the worker
          // has already executed and mutated `liveDbSession` for this active session (`runToken`).
          // Apply the returned live DB snapshot/statements immediately so the DB tab never lags
          // behind the worker's actual state.
          if (outcome.status === "ok" && outcome.value.databaseSnapshot !== undefined) {
            if (runSeedKey !== null) {
              dbInspectSchedulerRef.current?.markSynced(runSeedKey);
            }
            setDbSnapshot(outcome.value.databaseSnapshot);
            setDbError(null);
            if (outcome.value.databaseStatements !== undefined) {
              setDbStatements(outcome.value.databaseStatements);
            }
          }

          if (latestValueRef.current !== sourceToRun) {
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
          setTrapLocation(res.trapLocation ?? null);
          setExitStatus(isAwaiting ? "awaiting_input" : res.exitStatus);
          setAwaitingInput(isAwaiting);
          setInputPrompt(isAwaiting ? (res.inputPrompt ?? "") : "");
          if (isAwaiting) {
            setInputPromptSeq((seq) => seq + 1);
          }
          setLastSteps(res.stepsExecuted);

          setStagePackets(res.hasStageOutput ? res.stagePackets : []);
          setHasStageOutput(res.hasStageOutput);

          clearDebugSession();

          if (isAwaiting) {
            requestPanelTab("console");
          } else if (res.hasStageOutput && res.compiled && res.exitStatus === "ok") {
            requestPanelTab("stage");
          } else {
            requestPanelTab("console");
          }
        });
    },
    [
      clearDebugSession,
      requestPanelTab,
      resyncWorkerDatabaseAfterTermination,
      showDebugFile,
      stdinPrefillText,
    ],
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
    dbInspectSchedulerRef.current?.cancelPending();
    setDebugDbLoading(false);
    setIsRunning(true);
    setAwaitingInput(false);
    setInputPrompt("");
    setPendingInputLine("");
    setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
    setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));

    const dbCfg = workerDatabaseConfigRef.current;
    void client
      .runJUnit({
        source: sourceToRun,
        uri: currentUri,
        ...(currentExtras.length > 0 ? { extraFiles: currentExtras } : {}),
        compilationMode,
        ...(dbCfg !== undefined ? { database: dbCfg } : {}),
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

  const syncAfterDebugStep = useCallback((session: JavaDebugSession, rec: DebugStepRecord) => {
    setDebugStep(rec);
    setDebugStepRev((r) => r + 1);
    setDebugNotice(null);
    setStdout(getJavaDebugStdout(session, rec));
    setStderr(getJavaDebugStderr(session, rec));
    setTrap(rec.trap);
    setTrapLocation(rec.trapLocation);
    showDebugFile(rec);
    setLastSteps(rec.vmStepIndex);
    setExitStatus(rec.trap !== null ? "trap" : "ok");
    setHasStageOutput(rec.hasStageOutput);
    setStagePackets(rec.hasStageOutput ? getJavaDebugStagePackets(session, rec) : []);
  }, [showDebugFile]);

  const handleStepBack = useCallback(() => {
    const session = debugSessionRef.current;
    if (!session) return;
    const prev = stepJavaDebugBack(session);
    if (prev !== null) {
      syncAfterDebugStep(session, prev);
    }
  }, [syncAfterDebugStep]);

  const handleStepForward = useCallback(() => {
    const session = debugSessionRef.current;
    if (!session) return;
    const next = stepJavaDebugForward(session, { showVmDetails: showVmDetailsRef.current });
    syncAfterDebugStep(session, next);
  }, [syncAfterDebugStep]);

  const handleContinueDebug = useCallback(() => {
    const session = debugSessionRef.current;
    if (!session) return;
    const { step, paused } = continueJavaDebugSession(session, {
      breakpoints: breakpointsRef.current,
      showVmDetails: showVmDetailsRef.current,
    });
    syncAfterDebugStep(session, step);
    if (paused) {
      setDebugNotice(LONG_RUN_NOTICE_DE);
    }
  }, [syncAfterDebugStep]);

  const handleStopDebug = useCallback(() => {
    clearDebugSession();
  }, [clearDebugSession]);

  const handleResetDebug = useCallback(() => {
    runJava(value, "debug");
  }, [runJava, value]);

  const handlePinCurrentRun = useCallback(() => {
    if (exitStatus === "idle") return;
    const files: { path: string; content: string }[] =
      projectFiles !== undefined && projectFiles.length > 0
        ? projectFiles.map((f) => ({
            path: f.path,
            content: f.path === effectiveActivePath ? latestValueRef.current : f.content,
          }))
        : [{ path: effectiveActivePath ?? "Main.java", content: latestValueRef.current }];
    const snap = createPinnedRunSnapshot({
      workspace: "java",
      label: `Lauf #${pinnedRuns.length + 1} (${javaStatusLabelDe(exitStatus)})`,
      exitStatus,
      files,
      stdinLines: lastRunStdinLines,
      stdout,
      stderr,
      ...(hasStageOutput ? { stagePackets } : {}),
    });
    setPinnedRuns((prev) => pinRunSnapshot(prev, snap));
    setSelectedPinnedRunId(snap.id);
    setShowCompareSourceDiff(false);
  }, [effectiveActivePath, exitStatus, hasStageOutput, lastRunStdinLines, pinnedRuns.length, projectFiles, stagePackets, stderr, stdout]);

  const handleRerunWithPinnedInputs = useCallback(
    (snapshot: PinnedRunSnapshot) => {
      const prefill = snapshot.stdinLines.join("\n");
      setStdinPrefillText(prefill);
      runJava(latestValueRef.current, "fast", {
        stdinLines: snapshot.stdinLines,
        interactiveInput: false,
      });
    },
    [runJava],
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
      if (examMode) {
        return;
      }
      setSelectedExample(exampleId);
      setPendingExampleConfirm(null);
      // Only cancel the execution worker if a run is actually in flight so switching to a
      // non-DB example while `sqlModeEnabled`/`taskDatabase` is active preserves live DB state.
      activeRunTokenRef.current += 1;
      const terminatedWorker = cancelJavaWorkerIfBusy(execClientRef.current);
      setIsRunning(false);
      setShowRunningUi(false);
      setElapsedMs(0);
      setAwaitingInput(false);
      setInputPrompt("");
      setPendingInputLine("");
      setStdinHistoryLines((lines) => (lines.length === 0 ? lines : []));
      setDebugDbLoading(false);
      setStdinPrefillCount(0);
      setStdinCheckpoints([]);
      setStdinEofSent(false);
      setExitStatus((status) => (status === "awaiting_input" ? "idle" : status));
      clearDebugSession();
      setBreakpoints((cur) => moveJavaBreakpoints(cur, activeFileUriRef.current, null));
      setPinnedRuns(clearPinnedRunSnapshots());
      setSelectedPinnedRunId(null);
      setShowCompareSourceDiff(false);
      setStageCompareMode("current");
      const matchedStarter = JAVA_STARTER_EXAMPLES.find((e) => e.id === exampleId);
      const allowExampleDb = canApplyStarterExampleDatabase({
        examMode,
        hasTaskDatabase: taskDatabase !== null,
      });
      if (allowExampleDb && matchedStarter?.databaseSeedSql !== undefined) {
        setDbActivationNonce((n) => n + 1);
        setScopedExampleDatabase({
          sessionKey,
          value: {
            seedSql: matchedStarter.databaseSeedSql,
            labelDe: matchedStarter.labelDe,
            ...(matchedStarter.defaultTestSql !== undefined
              ? { defaultTestSql: matchedStarter.defaultTestSql }
              : {}),
          },
        });
        setDbTestSql(matchedStarter.defaultTestSql ?? "");
      } else {
        if (allowExampleDb) {
          setScopedExampleDatabase({ sessionKey, value: null });
        }
        if (terminatedWorker) {
          resyncWorkerDatabaseAfterTermination();
        }
      }
      baselineSourceByUriRef.current.set(activeFileUriRef.current, nextSource);
      immediateNextLspRef.current = true;
      onChange?.(nextSource);
    },
    [
      clearDebugSession,
      examMode,
      onChange,
      resyncWorkerDatabaseAfterTermination,
      sessionKey,
      taskDatabase,
    ],
  );

  const handleExecuteTestSql = useCallback((sqlText: string) => {
    const client = execClientRef.current;
    const dbCfg = workerDatabaseConfigRef.current;
    if (!client || dbCfg === undefined || isRunning) {
      return;
    }
    const querySeedKey = effectiveDatabaseSeedKeyRef.current;
    dbInspectSchedulerRef.current?.cancelPending();
    const reqSeq = ++dbRequestSeqRef.current;
    setDbBusy(true);
    setDbError(null);
    void client
      .queryDatabase({
        database: dbCfg,
        sql: sqlText,
      })
      .then((outcome) => {
        if (dbRequestSeqRef.current !== reqSeq) {
          return;
        }
        setDbBusy(false);
        if (outcome.status === "cancelled") {
          dbInspectSchedulerRef.current?.invalidate();
          return;
        }
        if (outcome.status === "error") {
          setDbError(outcome.message);
          return;
        }
        if (querySeedKey !== null) {
          dbInspectSchedulerRef.current?.markSynced(querySeedKey);
        }
        setDbQueryResult(outcome.value);
        setDbSnapshot(outcome.value.snapshot);
      });
  }, [isRunning]);

  const handleResetDatabase = useCallback(() => {
    const client = execClientRef.current;
    const dbCfg = workerDatabaseConfigRef.current;
    if (!client || dbCfg === undefined || isRunning) {
      return;
    }
    const resetSeedKey = effectiveDatabaseSeedKeyRef.current;
    dbInspectSchedulerRef.current?.cancelPending();
    const reqSeq = ++dbRequestSeqRef.current;
    setDbBusy(true);
    setDbError(null);
    setDbStatements([]);
    setDbQueryResult(null);
    void client.resetDatabase(dbCfg).then((outcome) => {
      if (dbRequestSeqRef.current !== reqSeq) {
        return;
      }
      setDbBusy(false);
      if (outcome.status === "cancelled") {
        dbInspectSchedulerRef.current?.invalidate();
        return;
      }
      if (outcome.status === "error") {
        setDbError(outcome.message);
        return;
      }
      if (resetSeedKey !== null) {
        dbInspectSchedulerRef.current?.markSynced(resetSeedKey);
      }
      setDbSnapshot(outcome.value);
    });
  }, [isRunning]);

  const handleToggleSqlMode = useCallback(() => {
    if (examMode || taskDatabase !== null) {
      return;
    }
    if (activeExampleDatabase !== null) {
      setScopedExampleDatabase({ sessionKey, value: null });
      setScopedSqlMode({ sessionKey, value: false });
      return;
    }
    const next = !sqlModeEnabled;
    setScopedSqlMode({ sessionKey, value: next });
    if (next) {
      setDbActivationNonce((n) => n + 1);
      requestPanelTab("database");
    }
  }, [activeExampleDatabase, examMode, requestPanelTab, sessionKey, sqlModeEnabled, taskDatabase]);

  const handleSelectExample = useCallback(
    (exampleId: string) => {
      if (effectiveReadOnly || examMode || exampleId.length === 0) {
        return;
      }
      const nextExample =
        exampleId === JAVA_SCANNER_DEMO_ID
          ? { id: JAVA_SCANNER_DEMO_ID, label: JAVA_SCANNER_DEMO_LABEL_DE, source: JAVA_SCANNER_DEMO_SOURCE }
          : (() => {
              const found = visibleStarterExamples.find(
                (e) => e.id === (exampleId as JavaStarterExampleId),
              );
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
    [
      applySelectedExample,
      effectiveActivePath,
      effectiveReadOnly,
      examMode,
      visibleStarterExamples,
    ],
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
    void Promise.resolve(onRenameFile(oldPath, validation.normalized)).then(
      () => {
        const newUri = resolveJavaActiveFileUri(validation.normalized);
        setBreakpoints((cur) => moveJavaBreakpoints(cur, resolveJavaActiveFileUri(oldPath), newUri));
      },
      (err: unknown) => {
        setFileActionError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [examMode, onRenameFile, projectFiles, readOnly, renameValue, renamingPath]);

  const handleRequestDeleteProjectFile = useCallback(
    (path: string) => {
      if (
        !onDeleteFile ||
        readOnly ||
        examMode ||
        projectFiles === undefined ||
        !hasOtherEditableFile(projectFiles, path)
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
      !hasOtherEditableFile(projectFiles, path)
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
    void Promise.resolve(onDeleteFile(path)).then(
      () => setBreakpoints((cur) => moveJavaBreakpoints(cur, resolveJavaActiveFileUri(path), null)),
      (err: unknown) => {
        setFileActionError(err instanceof Error ? err.message : String(err));
      },
    );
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

  const runTooltip = useMemo(
    () =>
      isJavaSource
        ? formatRunTooltipDe("Ausführen")
        : isSqlSource
          ? "Das ist eine SQL-Datei. Öffne zum Ausführen eine Java-Datei oder teste Abfragen im Tab „Datenbank & SQL“."
          : "Das ist eine Textdatei. Öffne zum Ausführen eine Java-Datei.",
    [isJavaSource, isSqlSource],
  );
  const handleRunFast = useCallback(() => {
    if (isJavaSource) {
      runJava(value, "fast");
    }
  }, [isJavaSource, runJava, value]);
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

  const activeDebugLine =
    debugStep !== null && debugStep.uri === activeFileUri ? debugStep.line : null;
  const isMultiFileDebug = (debugSessionRef.current?.sources.size ?? 0) > 1;
  const debugPositionDe =
    debugStep === null || debugStep.uri === null || debugStep.line === null
      ? null
      : `${isMultiFileDebug ? `${formatJavaFileName(debugStep.uri)}, ` : ""}Zeile ${debugStep.line}`;
  const heapSnap = debugStep !== null ? debugStep.heapSnapshot : null;
  const pointerIncidents: readonly PointerIncident[] =
    debugStep !== null ? debugStep.pointerIncidents : EMPTY_POINTER_INCIDENTS;
  const debugHeapDiffs: readonly HeapObjectDiff[] =
    debugStep !== null ? debugStep.heapDiffs : EMPTY_HEAP_DIFFS;
  const canStepBack =
    debugSessionRef.current !== null && debugSessionRef.current.currentIndex > 0;
  const canStepForward =
    debugStep !== null && !debugStep.halted && debugStep.trap === null;

  const sourcePreviewLines = useMemo(
    () => {
      if (debugStep === null || debugStep.uri === null) {
        return [];
      }
      return extractSourcePreviewLines(
        debugSessionRef.current?.sources.get(debugStep.uri)?.join("\n") ?? "",
        debugStep.line,
        breakpoints.get(debugStep.uri) ?? NO_BREAKPOINTS,
        1,
      );
    },
    [breakpoints, debugStep],
  );

  const watchTimeline = useMemo(() => {
    const session = debugSessionRef.current;
    if (session === null || watchedVar.trim().length === 0) {
      return [];
    }
    return buildJavaWatchTimeline(session.steps, session.currentIndex, watchedVar);
  }, [debugStepRev, watchedVar]);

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
      stderr,
    });
  }, [exitStatus, lastRunStdinLines, selectedPinnedRun, stderr, stdout]);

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
    const currentFiles =
      projectFiles !== undefined && projectFiles.length > 0
        ? projectFiles.map((f) => ({
            path: f.path,
            content: f.path === effectiveActivePath ? value : f.content,
          }))
        : [{ path: effectiveActivePath ?? "Main.java", content: value }];
    return computeSourceDiff(selectedPinnedRun.files, currentFiles);
  }, [effectiveActivePath, projectFiles, selectedPinnedRun, showCompareSourceDiff, value]);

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
          {exitStatus !== "idle" && exitStatus !== "awaiting_input" && !isRunning ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={{ ...JAVA_TOUCH_CONTROL_STYLE, fontSize: "12px" }}
              onClick={handlePinCurrentRun}
            >
              Lauf als Vergleich festhalten
            </button>
          ) : null}
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={{ ...JAVA_TOUCH_CONTROL_STYLE, marginLeft: "auto", fontSize: "12px" }}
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

        {/* Above the output: below, a long output would push the message out of sight. */}
        {trap !== null ? (
          <div role="alert" class="oide-card oide-card--error">
            <strong>
              Laufzeitfehler
              {trapLocation !== null
                ? ` in ${formatJavaFileName(trapLocation.uri)}, Zeile ${trapLocation.line}`
                : ""}{" "}
              ({trap.kind}){trap.message !== "" ? ":" : ""}
            </strong>{" "}
            {trap.message}
          </div>
        ) : null}

        {exitStatus === "step_limit" || exitStatus === "time_limit" ? (
          <div role="alert" class="oide-card oide-card--warning">
            <strong>Programm angehalten:</strong> Es lief länger als{" "}
            {exitStatus === "time_limit"
              ? `${(timeLimitMs / 1000).toLocaleString("de-DE")} Sekunden`
              : `${lastSteps.toLocaleString("de-DE")} Schritte`}
            . Entweder enthält es eine Endlosschleife oder es braucht sehr viele Schritte. Prüfe
            zuerst, ob jede Schleife irgendwann endet. Falls ja, probiere es mit kleineren Zahlen.
          </div>
        ) : null}

        {exitStatus === "output_limit" ? (
          <div role="alert" class="oide-card oide-card--warning">
            <strong>Programm angehalten:</strong> Es hat zu viel Text ausgegeben. Unten steht nur der
            Anfang. Prüfe, ob eine Schleife mit einer Ausgabe nie endet.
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
                  minHeight: "var(--oide-touch-min, 44px)",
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
                  style={{ fontSize: "12px", minHeight: "var(--oide-touch-min, 44px)" }}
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
              <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "var(--oide-control-gap, 8px)", marginLeft: "auto" }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  style={JAVA_TOUCH_CONTROL_STYLE}
                  disabled={isRunning}
                  onClick={() => handleRerunWithPinnedInputs(selectedPinnedRun)}
                >
                  Mit gleichen Eingaben erneut ausführen
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  style={JAVA_TOUCH_CONTROL_STYLE}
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
                  style={JAVA_TOUCH_CONTROL_STYLE}
                  onClick={() => handleRemovePinnedRun(selectedPinnedRun.id)}
                >
                  Löschen
                </button>
                {pinnedRuns.length > 1 ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    style={JAVA_TOUCH_CONTROL_STYLE}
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
                  <strong>≠ Status geändert:</strong> {javaStatusLabelDe(selectedPinnedRun.exitStatus)} →{" "}
                  {javaStatusLabelDe(exitStatus)}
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
                          key={`base-l-${entry.lineNumber}`}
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
                  Aktuell ({javaStatusLabelDe(exitStatus)})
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
                          key={`cur-l-${entry.lineNumber}`}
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
      effectiveReadOnly,
      exitStatus,
      handleApplyQuickFix,
      handleClearPinnedRuns,
      handlePinCurrentRun,
      handleRemovePinnedRun,
      handleRerunWithPinnedInputs,
      handleSendStdinEof,
      handleSubmitStdinLine,
      inputPrompt,
      isRunning,
      lastSteps,
      liveLspInfo.inlayHintsCount,
      onChange,
      pendingInputLine,
      pinnedRuns,
      prefilledStdinLines,
      quickFixes,
      readOnly,
      runComparison,
      selectedPinnedRun,
      showCompareSourceDiff,
      showVmMetrics,
      stderr,
      stdinPrefillOpen,
      stdinPrefillText,
      timeLimitMs,
      trap,
      trapLocation,
      userDiagnostics,
      visibleInputPrompt,
    ],
  );

  const renderStageTab = useCallback(
    () =>
      hasStageOutput || (selectedPinnedRun?.stagePackets?.length ?? 0) > 0 ? (
        <div class="oide-workspace-pane" style={{ gap: "6px" }}>
          {selectedPinnedRun !== null &&
          selectedPinnedRun.stagePackets !== undefined &&
          selectedPinnedRun.stagePackets.length > 0 &&
          stageComparison !== null ? (
            <div
              class="oide-toolbar oide-toolbar--bar"
              style={{ fontSize: "12px", gap: "6px", flexWrap: "wrap" }}
            >
              <span style={{ fontWeight: 600 }}>Bühnen-Vergleich:</span>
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
            </div>
          ) : null}

          <div class="oide-workspace-editor-slot" style={{ position: "relative" }}>
            {stageCompareMode === "baseline" && selectedPinnedRun?.stagePackets ? (
              <StageViewport packets={selectedPinnedRun.stagePackets} showDemoPicker={false} />
            ) : stageCompareMode === "overlay" && selectedPinnedRun?.stagePackets ? (
              <>
                <StageViewport packets={stagePackets} showDemoPicker={false} />
                <div
                  aria-label="Überlagerte Vorher-Bühne"
                  style={{
                    position: "absolute",
                    inset: 0,
                    opacity: stageOverlayOpacity / 100,
                    pointerEvents: "none",
                  }}
                >
                  <StageViewport packets={selectedPinnedRun.stagePackets} showDemoPicker={false} />
                </div>
              </>
            ) : (
              <StageViewport packets={stagePackets} showDemoPicker={false} />
            )}
          </div>
        </div>
      ) : (
        <div class="oide-empty-state">
          Noch keine Turtle-Grafik erzeugt. Wähle oben ein Beispiel wie{" "}
          <strong>Java Turtle Koch-Schneeflocke</strong> oder nutze{" "}
          <code>Turtle t = new Turtle();</code> in deinem Code.
        </div>
      ),
    [hasStageOutput, selectedPinnedRun, stageCompareMode, stageComparison, stageOverlayOpacity, stagePackets],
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

  const debugNoticeCard = useMemo(
    () =>
      debugNotice !== null ? (
        <div role="status" class="oide-card oide-card--warning">
          {debugNotice}
        </div>
      ) : null,
    [debugNotice],
  );

  const renderTimeTravelTab = useCallback(
    () => (
      <div class="oide-stack">
        {debugNoticeCard}
        {debugStep === null ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-start" }}>
            <div class="oide-empty-state" style={{ padding: 0 }}>
              Klicke auf <strong>Schrittweise starten</strong>, um am ersten Quellschritt anzuhalten,
              Haltepunkte im Editor-Rand zu setzen und Variablen- sowie Objektveränderungen Schritt für Schritt zu verfolgen.
            </div>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              style={JAVA_TOUCH_CONTROL_STYLE}
              disabled={isRunning || !isJavaSource}
              onClick={() => runJava(value, "debug")}
            >
              <HistoryIcon size={13} />
              <span>Schrittweise starten</span>
            </button>
          </div>
        ) : (
          <>
            <div class="oide-toolbar" style={{ padding: 0, flexWrap: "wrap", gap: "var(--oide-control-gap, 8px)" }}>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={JAVA_TOUCH_CONTROL_STYLE}
                onClick={handleStepBack}
                disabled={!canStepBack}
              >
                <StepBackIcon size={13} />
                <span>Zurück</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact oide-btn--primary"
                style={JAVA_TOUCH_CONTROL_STYLE}
                onClick={handleStepForward}
                disabled={!canStepForward}
              >
                <StepForwardIcon size={13} />
                <span>Weiter</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={JAVA_TOUCH_CONTROL_STYLE}
                onClick={handleContinueDebug}
                disabled={!canStepForward}
              >
                <PlayIcon size={13} />
                <span>Bis Haltepunkt / Ende</span>
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={JAVA_TOUCH_CONTROL_STYLE}
                onClick={handleStopDebug}
              >
                <StopIcon size={13} />
                <span>Stopp</span>
              </button>
              <span style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)", marginLeft: "auto" }}>
                Schritt <strong style={{ color: "var(--oide-fg)" }}>{debugStep.sourceStepIndex}</strong>
                {debugPositionDe !== null ? (
                  <>
                    {" "}
                    · <strong style={{ color: "var(--oide-fg)" }}>{debugPositionDe}</strong>
                  </>
                ) : null}{" "}
                · <code>{debugStep.displayMethodName}</code>
                {debugStep.halted ? " (beendet)" : ""}
              </span>
            </div>

            {/* Compact Source Preview around active line (helpful on phone & tablet, color-independent) */}
            {sourcePreviewLines.length > 0 ? (
              <div
                aria-label="Aktuelle Quelltext-Vorschau"
                class="oide-code oide-console-pre"
                style={{ fontSize: "12px", padding: "6px 8px" }}
              >
                {sourcePreviewLines.map((pl) => (
                  <div
                    key={`src-prev-${pl.lineNumber}`}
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

            {debugStep.returnedFrom !== null ? (
              <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                Zurück aus <code>{debugStep.returnedFrom}</code>. Der Rest dieser Zeile läuft im nächsten Schritt.
              </div>
            ) : null}

            {/* Synchronized Variable Values & Changes */}
            <div class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                <strong style={{ fontSize: "12.5px" }}>Variablen &amp; Veränderungen</strong>
                <span style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}>
                  {debugStep.variableDiffs.filter((v) => v.status !== "unchanged").length} geändert
                </span>
              </div>
              {debugStep.variableDiffs.length === 0 ? (
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Noch keine lokalen Variablen in diesem Schritt sichtbar.
                </div>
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
                      {debugStep.variableDiffs.map((v) => {
                        const isWatched = watchedVar === v.name;
                        const isChanged = v.status === "changed" || v.status === "created";
                        return (
                          <tr
                            key={`jvar-${v.name}`}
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
                                style={{
                                  fontSize: "11.5px",
                                  minHeight: "var(--oide-touch-min, 44px)",
                                  minWidth: "var(--oide-touch-min, 44px)",
                                  padding: "0 8px",
                                }}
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
                    style={{
                      fontSize: "12px",
                      minHeight: "var(--oide-touch-min, 44px)",
                      minWidth: "var(--oide-touch-min, 44px)",
                    }}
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
                        key={`watch-${entry.sourceStepIndex}-${idx}`}
                        class="oide-code"
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          border: `1px solid ${entry.changed ? "var(--oide-accent)" : "var(--oide-border)"}`,
                          background: entry.changed ? "var(--oide-accent-soft)" : "var(--oide-surface-raised)",
                        }}
                      >
                        #{entry.sourceStepIndex}
                        {entry.line !== null ? ` (Z.${entry.line})` : ""}:{" "}
                        {entry.changed ? "Δ " : ""}
                        <strong>{entry.value}</strong>
                      </span>
                    ))}
                  </div>
                )
              ) : (
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Hefte eine Variable an, um ihren Wertverlauf über mehrere Schritte zu verfolgen.
                </div>
              )}
            </div>

            {/* Synchronized Affected Heap Objects Summary */}
            {debugStep.heapDiffs.length > 0 ? (
              <div class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <strong style={{ fontSize: "12.5px" }}>Δ Betroffene Heap-Objekte</strong>
                <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "12px" }}>
                  {debugStep.heapDiffs.map((hd) => (
                    <li key={`step-hd-${hd.objId}-${hd.kind}`}>{hd.summaryDe}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Optional VM-Details Toggle (hidden by default per Issue #121) */}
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
              <span>VM-Details anzeigen (Bytecode-Schritte, $entry, Heap-Metriken)</span>
            </label>

            {showVmDetails ? (
              <>
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  VM-Schritt <strong>{debugStep.vmStepIndex.toLocaleString("de-DE")}</strong> ·{" "}
                  <code>{debugStep.functionName}</code> (PC {debugStep.pc}) · Aufruftiefe{" "}
                  <strong>{debugStep.callDepth}</strong>
                </div>
                <div class="oide-metric-grid">
                  <div class="oide-card">
                    <div class="oide-metric-label">Lebende Heap-Objekte</div>
                    <div class="oide-metric-value">{debugStep.heapStats.liveObjects}</div>
                  </div>
                  <div class="oide-card">
                    <div class="oide-metric-label">Belegte Heap-Bytes</div>
                    <div class="oide-metric-value">
                      {debugStep.heapStats.allocatedBytes.toLocaleString("de-DE")} B
                    </div>
                  </div>
                  <div class="oide-card">
                    <div class="oide-metric-label">Allokationen gesamt</div>
                    <div class="oide-metric-value">{debugStep.heapStats.totalAllocations}</div>
                  </div>
                  <div class="oide-card">
                    <div class="oide-metric-label">GC-Zyklen / Tombstones</div>
                    <div class="oide-metric-value">
                      {debugStep.heapStats.gcCycles} / {debugStep.heapStats.tombstoneCount}
                    </div>
                  </div>
                </div>
              </>
            ) : null}
          </>
        )}
      </div>
    ),
    [
      canStepBack,
      canStepForward,
      debugHeapDiffs,
      debugNoticeCard,
      debugPositionDe,
      debugStep,
      handleContinueDebug,
      handleStepBack,
      handleStepForward,
      handleStopDebug,
      isRunning,
      runJava,
      showVmDetails,
      sourcePreviewLines,
      value,
      watchTimeline,
      watchedVar,
    ],
  );

  const renderCameraTab = useCallback(
    () => (
      <div class="oide-stack" style={{ flex: "1 1 auto" }}>
        {debugNoticeCard}
        <HeapCameraView
          snapshot={heapSnap}
          incidents={pointerIncidents}
          heapDiffs={debugHeapDiffs}
          activeLine={activeDebugLine}
          {...(debugStep !== null
            ? {
                stepLabelDe: `Schritt ${debugStep.sourceStepIndex}${
                  debugPositionDe !== null ? ` · ${debugPositionDe}` : ""
                } · ${debugStep.displayMethodName}`,
              }
            : {})}
          onStepBack={handleStepBack}
          onStepForward={handleStepForward}
          onContinue={handleContinueDebug}
          onStop={handleStopDebug}
          onReset={handleResetDebug}
          canStepBack={canStepBack}
          canStepForward={canStepForward}
        />
      </div>
    ),
    [
      activeDebugLine,
      canStepBack,
      canStepForward,
      debugHeapDiffs,
      debugNoticeCard,
      debugPositionDe,
      debugStep,
      handleContinueDebug,
      handleResetDebug,
      handleStepBack,
      handleStepForward,
      handleStopDebug,
      heapSnap,
      pointerIncidents,
    ],
  );

  const renderDatabaseTab = useCallback(
    () => (
      <JavaDatabasePanel
        {...(effectiveDatabase?.labelDe !== undefined
          ? { labelDe: effectiveDatabase.labelDe }
          : {})}
        readOnly={effectiveDatabase?.readOnly === true}
        snapshot={dbSnapshot}
        lastJavaStatements={dbStatements}
        testSql={dbTestSql}
        queryResult={dbQueryResult}
        busy={dbBusy || debugDbLoading || isRunning}
        error={dbError}
        onTestSqlChange={setDbTestSql}
        onExecuteTestSql={handleExecuteTestSql}
        onResetDatabase={handleResetDatabase}
      />
    ),
    [
      dbBusy,
      dbError,
      dbQueryResult,
      dbSnapshot,
      dbStatements,
      dbTestSql,
      debugDbLoading,
      effectiveDatabase?.labelDe,
      effectiveDatabase?.readOnly,
      handleExecuteTestSql,
      handleResetDatabase,
      isRunning,
    ],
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
      ...(showDatabaseTab
        ? [
            {
              id: "database",
              labelDe: dbSnapshot?.mutated ? "Datenbank & SQL •" : "Datenbank & SQL",
              shortLabelDe: "DB & SQL",
              icon: <DatabaseIcon size={14} />,
              render: renderDatabaseTab,
            } satisfies WorkbenchInspectorTab,
          ]
        : []),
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
      dbSnapshot?.mutated,
      hasStageOutput,
      junitReport,
      pointerIncidents.length,
      renderCameraTab,
      renderConsoleTab,
      renderDatabaseTab,
      renderStageTab,
      renderTestsTab,
      renderTimeTravelTab,
      showDatabaseTab,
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
      {/* Java Control Bar — Responsive Wrap on Narrow Viewports (#129 touch targets) */}
      <div
        role="toolbar"
        aria-label="Java-Steuerung"
        class="oide-toolbar oide-toolbar--bar"
        style={{ gap: "var(--oide-control-gap, 8px)" }}
      >
        {showRunningUi ? (
          <button
            type="button"
            class="oide-btn oide-btn--danger oide-btn--compact"
            style={JAVA_TOUCH_CONTROL_STYLE}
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
            style={JAVA_TOUCH_CONTROL_STYLE}
            title={runTooltip}
            aria-keyshortcuts={RUN_SHORTCUT_ARIA}
            disabled={isRunning || !isJavaSource}
            onClick={handleRunFast}
          >
            <PlayIcon size={13} />
            <span>Ausführen</span>
          </button>
        )}

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          style={JAVA_TOUCH_CONTROL_STYLE}
          disabled={isRunning || !isJavaSource}
          onClick={() => runTests(value)}
        >
          <FlaskIcon size={13} />
          <span>JUnit</span>
        </button>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          style={JAVA_TOUCH_CONTROL_STYLE}
          disabled={isRunning || !isJavaSource}
          onClick={() => runJava(value, "debug")}
        >
          <HistoryIcon size={13} />
          <span>Schrittweise starten</span>
        </button>

        {!examMode && taskDatabase === null ? (
          <button
            type="button"
            class={`oide-btn oide-btn--compact${showDatabaseTab ? " oide-btn--primary" : ""}`}
            style={JAVA_TOUCH_CONTROL_STYLE}
            aria-pressed={showDatabaseTab}
            title="Live-SQLite-Datenbank und Tab „Datenbank & SQL“ für DatabaseConnector ein-/ausblenden"
            onClick={handleToggleSqlMode}
          >
            <DatabaseIcon size={13} />
            <span>Java + SQL</span>
          </button>
        ) : null}

        {showRunningUi ? (
          <span role="status" aria-live="polite" class="oide-toolbar-meta" style={{ marginLeft: 0 }}>
            <span aria-hidden="true" class="oide-running-dot" />
            <span>Läuft… {formatElapsedDe(elapsedMs)}</span>
          </span>
        ) : null}

        {!examMode ? (
          <select
            aria-label="Starter-Beispiel auswählen"
            class="oide-select oide-toolbar-select"
            value={selectedExample}
            disabled={effectiveReadOnly}
            onChange={(e) => handleSelectExample(e.currentTarget.value)}
            style={{ marginLeft: "auto", minHeight: "var(--oide-touch-min, 44px)" }}
          >
            <option value="">Beispiel laden…</option>
            <option value={JAVA_SCANNER_DEMO_ID}>{JAVA_SCANNER_DEMO_LABEL_DE}</option>
            {visibleStarterExamples.map((ex) => (
              <option key={ex.id} value={ex.id}>
                {ex.labelDe}
              </option>
            ))}
          </select>
        ) : null}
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
            gap: "var(--oide-control-gap, 8px)",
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
          <div style={{ display: "inline-flex", gap: "var(--oide-control-gap, 8px)", flexShrink: 0 }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={JAVA_TOUCH_CONTROL_STYLE}
              onClick={() => setPendingExampleConfirm(null)}
            >
              Abbrechen
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              style={JAVA_TOUCH_CONTROL_STYLE}
              onClick={() =>
                applySelectedExample(pendingExampleConfirm.id, pendingExampleConfirm.source)
              }
            >
              Bestätigen
            </button>
          </div>
        </div>
      ) : null}

      {/* Multi-File Java Project Bar (#69, #129 — touch-safe tabs, direct file menu, separated active-file actions) */}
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
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "var(--oide-control-gap, 8px)",
              padding: "4px 8px",
            }}
          >
            {fileBarActions.showFilePicker ? (
              <select
                aria-label="Projektdatei wählen"
                class="oide-select oide-code"
                value={effectiveActivePath ?? ""}
                onChange={(e) => {
                  setFileActionError(null);
                  setRenamingPath(null);
                  setPendingDeletePath(null);
                  onSelectFile?.(e.currentTarget.value);
                }}
                style={{
                  minHeight: "var(--oide-touch-min, 44px)",
                  maxWidth: "min(220px, 100%)",
                  flexShrink: 0,
                  fontSize: "12.5px",
                }}
              >
                {(projectFiles ?? []).map((file) => {
                  const access = describeFileAccessDe(file);
                  return (
                    <option key={file.id} value={file.path}>
                      {access === null ? file.path : `${file.path} (${access})`}
                    </option>
                  );
                })}
              </select>
            ) : null}

            <div
              role="tablist"
              aria-label="Java-Projektdateien"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--oide-control-gap, 8px)",
                overflowX: "auto",
                flex: "1 1 240px",
                minWidth: 0,
              }}
            >
              {(projectFiles ?? []).map((file) => {
                const isActive = file.path === effectiveActivePath;
                const access = describeFileAccessDe(file);
                return (
                  <button
                    key={file.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    class="oide-tab oide-code"
                    title={access === null ? file.path : `${file.path} (${access})`}
                    style={{
                      minHeight: "var(--oide-touch-min, 44px)",
                      minWidth: "var(--oide-touch-min, 44px)",
                      padding: "0 12px",
                      flexShrink: 0,
                      fontSize: "12.5px",
                      fontWeight: isActive ? 600 : 400,
                      borderRadius: "6px",
                      background: isActive ? "var(--oide-surface)" : "transparent",
                      border: isActive
                        ? "1px solid var(--oide-border-strong)"
                        : "1px solid transparent",
                      color: isActive ? "var(--oide-fg)" : "var(--oide-fg-muted)",
                    }}
                    onClick={() => {
                      setFileActionError(null);
                      setRenamingPath(null);
                      setPendingDeletePath(null);
                      onSelectFile?.(file.path);
                    }}
                  >
                    <span>{file.path}</span>
                    {access !== null ? (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "3px",
                          marginLeft: "6px",
                          fontFamily: "var(--oide-font-sans)",
                          fontSize: "11.5px",
                          color: "var(--oide-fg-muted)",
                        }}
                      >
                        <LockIcon size={12} />
                        <span>{access}</span>
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {fileBarActions.canCreate || fileBarActions.canRename || fileBarActions.canDelete ? (
              <div
                role="group"
                aria-label="Aktionen für aktive Java-Datei"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "var(--oide-control-gap, 8px)",
                  flex: "1 1 auto",
                  minWidth: 0,
                  maxWidth: "100%",
                  borderLeft: "1px solid var(--oide-border)",
                  paddingLeft: "8px",
                }}
              >
                {renamingPath !== null && fileBarActions.canRename ? (
                  <form
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: "var(--oide-control-gap, 8px)",
                      minWidth: 0,
                      maxWidth: "100%",
                    }}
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
                      style={JAVA_TOUCH_INPUT_STYLE}
                    />
                    <button
                      type="submit"
                      class="oide-btn oide-btn--compact oide-btn--primary"
                      style={JAVA_TOUCH_CONTROL_STYLE}
                      aria-label="Umbenennen bestätigen"
                    >
                      <CheckIcon size={13} />
                      <span>Speichern</span>
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      style={JAVA_TOUCH_CONTROL_STYLE}
                      aria-label="Umbenennen abbrechen"
                      onClick={() => {
                        setRenamingPath(null);
                        setFileActionError(null);
                      }}
                    >
                      <CloseIcon size={13} />
                      <span>Abbrechen</span>
                    </button>
                  </form>
                ) : creatingFile && fileBarActions.canCreate ? (
                  <form
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: "var(--oide-control-gap, 8px)",
                      minWidth: 0,
                      maxWidth: "100%",
                    }}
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
                      style={JAVA_TOUCH_INPUT_STYLE}
                    />
                    <button
                      type="submit"
                      class="oide-btn oide-btn--compact oide-btn--primary"
                      style={JAVA_TOUCH_CONTROL_STYLE}
                      aria-label="Datei anlegen"
                    >
                      <CheckIcon size={13} />
                      <span>Anlegen</span>
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      style={JAVA_TOUCH_CONTROL_STYLE}
                      aria-label="Abbrechen"
                      onClick={() => {
                        setCreatingFile(false);
                        setNewFileName("");
                        setFileActionError(null);
                      }}
                    >
                      <CloseIcon size={13} />
                      <span>Abbrechen</span>
                    </button>
                  </form>
                ) : (
                  <>
                    {fileBarActions.canCreate ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ ...JAVA_TOUCH_CONTROL_STYLE, flexShrink: 0, fontSize: "12px" }}
                        onClick={() => {
                          setCreatingFile(true);
                          setRenamingPath(null);
                          setPendingDeletePath(null);
                          setFileActionError(null);
                        }}
                      >
                        + Neue Datei
                      </button>
                    ) : null}

                    {fileBarActions.canRename && fileBarActions.activeFile !== null ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ ...JAVA_TOUCH_CONTROL_STYLE, flexShrink: 0, fontSize: "12px" }}
                        title="Aktive Datei umbenennen"
                        aria-label={`${fileBarActions.activeFile.path} umbenennen`}
                        onClick={() => {
                          setRenamingPath(fileBarActions.activeFile!.path);
                          setRenameValue(fileBarActions.activeFile!.path);
                          setCreatingFile(false);
                          setPendingDeletePath(null);
                          setFileActionError(null);
                        }}
                      >
                        Umbenennen
                      </button>
                    ) : null}

                    {fileBarActions.canDelete && fileBarActions.activeFile !== null ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ ...JAVA_TOUCH_CONTROL_STYLE, flexShrink: 0, fontSize: "12px" }}
                        title="Aktive Datei löschen"
                        aria-label={`${fileBarActions.activeFile.path} löschen`}
                        onClick={() => handleRequestDeleteProjectFile(fileBarActions.activeFile!.path)}
                      >
                        <TrashIcon size={13} />
                        <span>Datei löschen</span>
                      </button>
                    ) : null}
                  </>
                )}
              </div>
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
                gap: "var(--oide-control-gap, 8px)",
                padding: "6px 10px",
                fontSize: "12.5px",
                background: "var(--oide-warning-soft)",
                borderTop: "1px solid var(--oide-border)",
              }}
            >
              <span style={{ flex: "1 1 180px" }}>
                Datei <strong>„{pendingDeletePath}“</strong> wirklich löschen?
              </span>
              <div style={{ display: "inline-flex", gap: "var(--oide-control-gap, 8px)", flexShrink: 0 }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  style={JAVA_TOUCH_CONTROL_STYLE}
                  onClick={() => setPendingDeletePath(null)}
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact oide-btn--danger"
                  style={JAVA_TOUCH_CONTROL_STYLE}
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
            language={isSqlSource ? "sql" : "java"}
            filePath={activeFileUri}
            readOnly={effectiveReadOnly}
            diagnostics={editorDiagnostics}
            lspProvider={javaLspProvider}
            breakpoints={activeFileBreakpoints}
            onToggleBreakpoint={handleToggleBreakpoint}
            onBreakpointsMoved={handleBreakpointsMoved}
            activeDebugLine={activeDebugLine}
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
              language={isSqlSource ? "sql" : "java"}
              filePath={activeFileUri}
              readOnly={effectiveReadOnly}
              diagnostics={editorDiagnostics}
              lspProvider={javaLspProvider}
              breakpoints={activeFileBreakpoints}
              onToggleBreakpoint={handleToggleBreakpoint}
              onBreakpointsMoved={handleBreakpointsMoved}
              activeDebugLine={activeDebugLine}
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
              {activeTab === "database" && showDatabaseTab ? renderDatabaseTab() : null}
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
