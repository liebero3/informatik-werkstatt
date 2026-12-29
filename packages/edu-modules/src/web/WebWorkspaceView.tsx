import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { isHtmlPath, type ThemeId } from "@oide/contracts";
import {
  CloseIcon,
  CodeEditorCm6,
  createSizeLimit,
  EditorDocumentContext,
  EyeIcon,
  formatRunTooltipDe,
  isRunShortcutEvent,
  LockIcon,
  PlayIcon,
  resolveEditorLanguage,
  RUN_SHORTCUT_ARIA,
  TerminalIcon,
  TrashIcon,
  type CodeEditorApi,
  type EditorCollabConfig,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import {
  MAX_WEB_FILES,
  MAX_WEB_FILE_BYTES,
  createSandboxHandshakeConfig,
  inferMimeTypeFromPath,
  normalizeWebFilePath,
  openWebProject,
  resolveSandboxUrl,
  serializeWebProjectDocument,
  type WebProjectDocument,
  type WebProjectFile,
  type WebWorkspaceFile,
} from "./web-doc.js";
import { WEB_PRESETS, getWebPreset, type WebPresetId } from "./examples.js";
import { describeDeadLink, describeLoadProblem, type PreviewAddress } from "./preview-messages.js";

export interface WebWorkspaceViewProps {
  /** Text of the open file: a whole project (`oide.web.v1`) or one file of `files`. */
  readonly source: string;
  /** All files of the workspace. Without them, `source` is the only one. */
  readonly files?: readonly WebWorkspaceFile[];
  /** Path of the open file within `files`. */
  readonly activeFilePath?: string;
  readonly onSelectFile?: (path: string) => void;
  /**
   * Missing if files cannot be added or deleted. Both reject with a German message or, without a
   * connection, with a `TypeError`.
   */
  readonly onCreateFile?: (path: string, content: string) => Promise<void>;
  readonly onDeleteFile?: (path: string) => Promise<void>;
  readonly theme?: ThemeId;
  /** The open file must not be changed. */
  readonly readOnly?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional Zone-4 sandbox bootstrap URL or relative path. @default `resolveSandboxUrl()` */
  readonly sandboxUrl?: string;
  /** Pair session of the open file; only for separate files, not for a whole project. */
  readonly collab?: EditorCollabConfig;
  readonly onChange?: (nextSource: string) => void;
  /** A template has replaced all files: their undo steps end. */
  readonly onProjectReplaced?: () => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Sandbox Preview & Console into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

const SANDBOX_HANDSHAKE_TIMEOUT_MS = 4000;
const SANDBOX_HEARTBEAT_INTERVAL_MS = 1000;
/** Unanswered heartbeats before the preview counts as stuck in an endless loop. */
const SANDBOX_MAX_MISSED_HEARTBEATS = 4;
/** Shorter limit for a restart while nobody waits for the blocking program any more. */
const SANDBOX_STALLED_HEARTBEATS = 2;
/**
 * Pause without any sandbox iframe before a stuck preview is mounted again. Chromium assigns a
 * replacement iframe to the same, still blocked process until that process has been discarded
 * (measured: 400 ms is too short, 700 ms is enough).
 */
const SANDBOX_RESTART_DELAY_MS = 1500;
const STATIC_PREVIEW_DELAY_MS = 300;
const MAX_WEB_CONSOLE_ENTRIES = 100;
const LONG_CONSOLE_MESSAGE_CHARS = 160;
const PREVIEW_STAGE_PADDING_PX = 24;

export type ViewportPreset = "desktop" | "ipad" | "mobile";
export type ViewportScaleMode = "fit" | "actual";

const VIEWPORT_BASE_DIMENSIONS: Readonly<
  Record<Exclude<ViewportPreset, "desktop">, { readonly width: number; readonly height: number }>
> = {
  ipad: { width: 768, height: 1024 },
  mobile: { width: 375, height: 667 },
};

export interface WebViewportLayout {
  readonly simulatedWidthPx: number | null;
  readonly simulatedHeightPx: number | null;
  readonly scaledWidthPx: number | null;
  readonly scaledHeightPx: number | null;
  readonly scale: number;
  readonly scalePercent: number;
  readonly labelDe: string;
}

/**
 * Computes true CSS viewport dimensions and visual transform scale for the Web preview.
 * Separates the simulated CSS viewport width (e.g. 768 px for iPad, 375 px for Mobile)
 * from the visible pane width so `@media` queries evaluate against the true device width.
 */
export function computeWebViewportLayout(
  preset: ViewportPreset,
  rotated: boolean,
  scaleMode: ViewportScaleMode,
  containerWidthPx: number,
): WebViewportLayout {
  if (preset === "desktop") {
    return {
      simulatedWidthPx: null,
      simulatedHeightPx: null,
      scaledWidthPx: null,
      scaledHeightPx: null,
      scale: 1,
      scalePercent: 100,
      labelDe: "Desktop (100 %)",
    };
  }
  const base = VIEWPORT_BASE_DIMENSIONS[preset];
  const simulatedWidthPx = rotated ? base.height : base.width;
  const simulatedHeightPx = rotated ? base.width : base.height;
  const availableWidth = Math.max(160, containerWidthPx - PREVIEW_STAGE_PADDING_PX);
  const rawScale =
    scaleMode === "actual" || containerWidthPx <= 0
      ? 1
      : Math.min(1, availableWidth / simulatedWidthPx);
  const scale = Math.max(0.2, rawScale);
  const scalePercent = Math.round(scale * 100);
  const scaledWidthPx = Math.round(simulatedWidthPx * scale);
  const scaledHeightPx = Math.round(simulatedHeightPx * scale);
  return {
    simulatedWidthPx,
    simulatedHeightPx,
    scaledWidthPx,
    scaledHeightPx,
    scale,
    scalePercent,
    labelDe: `${simulatedWidthPx} × ${simulatedHeightPx} px · ${scalePercent} %`,
  };
}

export type WebConsoleLevel = "log" | "info" | "warn" | "error";

export interface WebConsoleEntry {
  readonly id: number;
  readonly runId: number;
  readonly level: WebConsoleLevel;
  readonly message: string;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly count: number;
  readonly timestamp: string;
  /** About a link or a file of the shown page, not from its JavaScript. */
  readonly isAboutPage?: boolean;
}

export type SandboxConsoleInboundMessage =
  | {
      readonly type: "console-clear";
      readonly runId: number;
      readonly entryHtml?: string;
      readonly urlMap?: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "console";
      readonly runId: number;
      readonly level: WebConsoleLevel;
      readonly message: string;
      readonly file: string;
      readonly line: number;
      readonly col: number;
    }
  /** The page has reached the limit for output or errors. */
  | { readonly type: "limit"; readonly runId: number }
  /** A link was clicked. */
  | ({ readonly type: "link"; readonly runId: number } & PreviewAddress)
  /** A file or other content was not loaded, in some cases because of a CSP directive. */
  | ({ readonly type: "load"; readonly runId: number; readonly directive: string } & PreviewAddress);

/** Dialogs are blocked in the sandbox (no `allow-modals`); the bridge reports the calls instead. */
const BLOCKED_DIALOG_HINTS_DE: Readonly<Record<string, string>> = {
  alert:
    "öffnet in der Vorschau kein Fenster. Nutze console.log(…) oder zeige den Text auf der Seite an.",
  prompt:
    "öffnet in der Vorschau kein Fenster und liefert immer null. Nutze ein Eingabefeld (<input>) auf der Seite.",
  confirm:
    "öffnet in der Vorschau kein Fenster und liefert immer false. Nutze Schaltflächen (<button>) auf der Seite.",
};

const ENDLESS_LOOP_MESSAGE_DE =
  "JavaScript angehalten: Die Vorschau hat nicht mehr geantwortet. Vermutlich läuft eine Endlosschleife. Wird die Bedingung deiner Schleife irgendwann falsch?";

/**
 * All that Safari reports about JavaScript written into the HTML file, because the preview has an
 * opaque origin. Errors in script files keep their details.
 */
const HIDDEN_ERROR_MESSAGE = "Script error.";
const HIDDEN_ERROR_HINT_DE =
  "Fehler im JavaScript in der HTML-Datei. Dieser Browser verrät nicht, wo. Verschiebe den Code in eine eigene Datei wie app.js, dann nennt die Konsole Zeile und Grund.";

/** Turns `a%20b.svg` into `a b.svg`. File names may also contain a `%` that encodes nothing. */
function decodeUrlPath(path: string): string {
  try {
    return path.replace(/(?:%[\da-f]{2})+/gi, decodeURIComponent);
  } catch {
    return path;
  }
}

/** Finds script files, `<script>`, `onclick="…"` and other handlers, and `javascript:` links. */
function projectHasJavaScript(doc: WebProjectDocument): boolean {
  if (doc.files.some((f) => /\.m?js$/i.test(f.path))) {
    return true;
  }
  // A link can open any page of the project.
  return doc.files.some(
    (f) =>
      (f.path === doc.entryHtml || isHtmlPath(f.path)) &&
      [
        ...new DOMParser().parseFromString(f.content, "text/html").querySelectorAll("*"),
      ].some(
        (el) =>
          el.localName === "script" ||
          [...el.attributes].some((a) => /^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)),
      ),
  );
}

/**
 * Returns the project without any JavaScript for the preview shown while typing: scripts are
 * removed and a CSP blocks what remains (`onclick="…"`, `javascript:` links). The console
 * bridge still works because `sandbox.ts` inserts it in front of the CSP.
 */
function toStaticPreviewDoc(doc: WebProjectDocument): WebProjectDocument {
  const files = doc.files
    .filter((f) => !/\.m?js$/i.test(f.path))
    .map((f) => {
      if (f.path !== doc.entryHtml) {
        return f;
      }
      const page = new DOMParser().parseFromString(f.content, "text/html");
      page.querySelectorAll("script").forEach((el) => el.remove());
      const csp = page.createElement("meta");
      csp.httpEquiv = "Content-Security-Policy";
      csp.content = "script-src 'none'";
      page.head.prepend(csp);
      const doctype = page.doctype !== null ? "<!doctype html>" : "";
      return { ...f, content: doctype + page.documentElement.outerHTML };
    });
  return { ...doc, files };
}

function hasSameFiles(a: WebProjectDocument, b: WebProjectDocument): boolean {
  return (
    a.entryHtml === b.entryHtml &&
    a.files.length === b.files.length &&
    a.files.every((f, i) => f.path === b.files[i]!.path && f.content === b.files[i]!.content)
  );
}

/**
 * The project with the page that is shown in `rendered`, where a link may have opened another one.
 * Editing the start page leads back to it.
 */
function withShownPage(doc: WebProjectDocument, rendered: WebProjectDocument): WebProjectDocument {
  const contentOf = (d: WebProjectDocument, path: string) =>
    d.files.find((f) => f.path === path)?.content;
  return contentOf(doc, rendered.entryHtml) !== undefined &&
    contentOf(doc, doc.entryHtml) === contentOf(rendered, doc.entryHtml)
    ? { ...doc, entryHtml: rendered.entryHtml }
    : doc;
}

/**
 * Whether a page showing `rendered` must be replaced by the static preview of `doc`: HTML or CSS
 * changed, or the last JavaScript was removed.
 */
function needsStaticRefresh(rendered: WebProjectDocument, doc: WebProjectDocument): boolean {
  return (
    (projectHasJavaScript(rendered) && !projectHasJavaScript(doc)) ||
    !hasSameFiles(toStaticPreviewDoc(rendered), toStaticPreviewDoc(doc))
  );
}

interface SandboxRender {
  readonly doc: WebProjectDocument;
  readonly withJavaScript: boolean;
  /** Another project was opened since: ignore the output and restart silently if it blocks. */
  obsolete: boolean;
}

function isCurrentProgram(render: SandboxRender | null): render is SandboxRender {
  return render !== null && render.withJavaScript && !render.obsolete;
}

/**
 * Maps sandbox `blob:` URLs and `about:srcdoc` locations back to virtual project file paths
 * (`index.html`, `app.js`, etc.) and rewrites blob URLs inside error stack traces.
 */
export function mapSandboxConsoleSource(
  rawFile: string,
  line: number,
  rawMessage: string,
  urlMap: Readonly<Record<string, string>>,
  entryHtml: string,
): { readonly file: string; readonly message: string } {
  let file = Object.hasOwn(urlMap, rawFile) ? urlMap[rawFile]! : "";
  let message = rawMessage;
  for (const [url, path] of Object.entries(urlMap)) {
    if (message.includes(url)) {
      message = message.split(url).join(path);
    }
    if (!file && rawFile.includes(url)) {
      file = path;
    }
  }
  if (!file && rawFile && rawFile !== "about:srcdoc") {
    const normalized = rawFile.replace(/^\.?\//, "");
    if (
      Object.values(urlMap).includes(normalized) ||
      !/^[a-z][a-z0-9+.-]*:/i.test(normalized)
    ) {
      file = normalized;
    }
  }
  if (!file && line > 0 && (!rawFile || rawFile === "about:srcdoc")) {
    file = entryHtml;
  }
  return { file, message };
}

/**
 * Strictly parses structured console/error messages forwarded by Zone-4 `sandbox.ts`
 * over the `MessageChannel` port.
 */
export function parseSandboxConsoleMessage(data: unknown): SandboxConsoleInboundMessage | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const obj = data as Record<string, unknown>;
  const runId = obj["runId"];
  if (typeof runId !== "number" || !Number.isFinite(runId) || runId < 0) {
    return null;
  }
  if (obj["type"] === "console-clear") {
    const rawEntry = typeof obj["entryHtml"] === "string" ? obj["entryHtml"] : undefined;
    const rawUrlMap = obj["urlMap"];
    let urlMap: Record<string, string> | undefined;
    if (rawUrlMap !== null && typeof rawUrlMap === "object" && !Array.isArray(rawUrlMap)) {
      urlMap = {};
      for (const [k, v] of Object.entries(rawUrlMap as Record<string, unknown>)) {
        if (typeof v === "string") {
          urlMap[k] = v;
        }
      }
    }
    return {
      type: "console-clear",
      runId,
      ...(rawEntry !== undefined ? { entryHtml: rawEntry } : {}),
      ...(urlMap !== undefined ? { urlMap } : {}),
    };
  }
  if (obj["type"] !== "console") {
    return null;
  }
  const rawLevel = obj["level"];
  if (rawLevel === "limit") {
    return { type: "limit", runId };
  }
  if (rawLevel === "link" || rawLevel === "load") {
    const address = typeof obj["message"] === "string" ? obj["message"].slice(0, 1000) : "";
    const path = typeof obj["path"] === "string" ? decodeUrlPath(obj["path"]) : null;
    const directive = typeof obj["directive"] === "string" ? obj["directive"] : "";
    return rawLevel === "link"
      ? // Like on a web server, the address of a folder means its index.html.
        { type: "link", runId, address, path: path?.replace(/(^|\/)$/, "$1index.html") ?? null }
      : { type: "load", runId, address, path, directive };
  }
  const dialogHint =
    typeof rawLevel === "string" && Object.hasOwn(BLOCKED_DIALOG_HINTS_DE, rawLevel)
      ? BLOCKED_DIALOG_HINTS_DE[rawLevel]
      : undefined;
  const level = dialogHint !== undefined ? "warn" : rawLevel;
  if (level !== "log" && level !== "info" && level !== "warn" && level !== "error") {
    return null;
  }
  const rawMessage = typeof obj["message"] === "string" ? obj["message"].slice(0, 1000) : "";
  const message =
    dialogHint !== undefined
      ? `${String(rawLevel)}(${JSON.stringify(rawMessage)}) ${dialogHint}`
      : level === "error" && rawMessage === HIDDEN_ERROR_MESSAGE
        ? HIDDEN_ERROR_HINT_DE
        : rawMessage;
  const file = typeof obj["file"] === "string" ? obj["file"] : "";
  const line =
    typeof obj["line"] === "number" && Number.isFinite(obj["line"]) && obj["line"] >= 0
      ? Math.floor(obj["line"])
      : 0;
  const col =
    typeof obj["col"] === "number" && Number.isFinite(obj["col"]) && obj["col"] >= 0
      ? Math.floor(obj["col"])
      : 0;
  return {
    type: "console",
    runId,
    level,
    message,
    file,
    line,
    col,
  };
}

/**
 * Appends a console entry, collapsing consecutive identical entries into a repeat counter
 * and enforcing a bounded maximum entry count against infinite console loops. Errors have a limit
 * of their own, so that they still appear after a lot of output.
 */
export function appendWebConsoleEntry(
  entries: readonly WebConsoleEntry[],
  next: Omit<WebConsoleEntry, "count">,
  maxEntries: number = MAX_WEB_CONSOLE_ENTRIES,
): { readonly entries: readonly WebConsoleEntry[]; readonly truncated: boolean } {
  const prev = entries[entries.length - 1];
  if (
    prev !== undefined &&
    prev.runId === next.runId &&
    prev.level === next.level &&
    prev.message === next.message &&
    prev.file === next.file &&
    prev.line === next.line &&
    prev.col === next.col
  ) {
    return {
      entries: [...entries.slice(0, -1), { ...prev, count: prev.count + 1, timestamp: next.timestamp }],
      truncated: false,
    };
  }
  const isError = next.level === "error";
  if (entries.filter((e) => (e.level === "error") === isError).length >= maxEntries) {
    return { entries, truncated: true };
  }
  return {
    entries: [...entries, { ...next, count: 1 }],
    truncated: false,
  };
}

/**
 * Returns `true` when `doc` matches one of the built-in `WEB_PRESETS` without user edits,
 * allowing instant preset exploration without confirmation friction (#100).
 */
export function isUnmodifiedWebPreset(doc: WebProjectDocument): boolean {
  for (const preset of WEB_PRESETS) {
    const pDoc = preset.document;
    if (pDoc.entryHtml !== doc.entryHtml || pDoc.files.length !== doc.files.length) {
      continue;
    }
    let allMatch = true;
    for (let i = 0; i < pDoc.files.length; i += 1) {
      const a = pDoc.files[i]!;
      const b = doc.files[i]!;
      if (a.path !== b.path || a.content !== b.content) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return true;
    }
  }
  return false;
}

function formatConsoleTimestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

type PendingConfirmAction =
  | { readonly kind: "preset"; readonly presetId: WebPresetId; readonly labelDe: string }
  | { readonly kind: "delete-file"; readonly path: string };

/**
 * Diffkurs Web multi-file workspace (`oide.web.v1`) with strict Zone-4
 * opaque-origin `<iframe sandbox="allow-scripts allow-forms">` + `MessageChannel` preview.
 * Student JavaScript only starts via „Ausführen“; edits merely refresh HTML and CSS.
 * Zero `innerHTML` in Zone 1; tears down `MessagePort` and window listeners cleanly.
 */
export function WebWorkspaceView({
  source,
  files,
  activeFilePath,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
  theme = "light",
  readOnly = false,
  fontSizePx,
  wordWrap,
  tabSize,
  sandboxUrl = resolveSandboxUrl(),
  collab,
  onChange,
  onProjectReplaced,
  onEditorReady,
  onSecondarySlotChange,
}: WebWorkspaceViewProps) {
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  /** The preview stays with this page while a style sheet or script is open. */
  const openedPageRef = useRef<string | undefined>(undefined);
  if (activeFilePath !== undefined && isHtmlPath(activeFilePath)) {
    openedPageRef.current = activeFilePath;
  }
  const openedPage = openedPageRef.current;
  const { doc, startPage, stored, readOnlyPaths, isDamaged } = useMemo(
    () => openWebProject(source, activeFilePath, files, openedPage),
    [activeFilePath, files, openedPage, source],
  );
  const docRef = useRef<WebProjectDocument>(doc);
  docRef.current = doc;

  // Separate files are selected by the parent, files inside a stored project only here.
  const [storedActivePath, setStoredActivePath] = useState<string>(doc.entryHtml);
  const activePath = stored === null ? activeFilePath : storedActivePath;
  const [fileError, setFileError] = useState<string | null>(null);
  const selectFile = useCallback(
    (path: string) => {
      setFileError(null);
      if (stored === null) {
        onSelectFile?.(path);
      } else {
        setStoredActivePath(path);
      }
    },
    [onSelectFile, stored],
  );
  const [newFileName, setNewFileName] = useState<string>("");
  const editorDocument = useContext(EditorDocumentContext);
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("desktop");
  const [viewportRotated, setViewportRotated] = useState<boolean>(false);
  const [viewportScaleMode, setViewportScaleMode] = useState<ViewportScaleMode>("fit");
  const [previewContainerWidth, setPreviewContainerWidth] = useState<number>(0);
  const [sandboxStatus, setSandboxStatus] = useState<
    "connecting" | "ready" | "timeout" | "restarting"
  >("connecting");
  const [reloadCounter, setReloadCounter] = useState<number>(0);

  // Real sandbox console state (#123)
  const [consoleEntries, setConsoleEntries] = useState<readonly WebConsoleEntry[]>([]);
  const [consoleTruncated, setConsoleTruncated] = useState<boolean>(false);
  const [expandedEntryIds, setExpandedEntryIds] = useState<ReadonlySet<number>>(() => new Set());
  const consoleSeqRef = useRef<number>(0);
  const activeRunIdRef = useRef<number>(0);
  const sandboxUrlMapRef = useRef<Readonly<Record<string, string>>>({});
  const sandboxEntryHtmlRef = useRef<string>(doc.entryHtml);

  // Inline confirmation & one-step undo state (#100)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [lastDeletedFile, setLastDeletedFile] = useState<WebProjectFile | null>(null);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const previewStageRef = useRef<HTMLDivElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const lastRenderedDocRef = useRef<WebProjectDocument | null>(null);
  /** Renders sent to the sandbox that it has not started yet; it answers them in order. */
  const pendingRendersRef = useRef<SandboxRender[]>([]);
  /** Last render the sandbox has started, i.e. the program that may be blocking it. */
  const startedRenderRef = useRef<SandboxRender | null>(null);
  /** Version „Ausführen“ was clicked for, until the sandbox confirms the start. */
  const requestedRunRef = useRef<WebProjectDocument | null>(null);
  const missedHeartbeatsRef = useRef<number>(0);
  /** Project whose JavaScript the preview currently runs; `null` = HTML/CSS only. */
  const [runningDoc, setRunningDoc] = useState<WebProjectDocument | null>(null);
  const [stoppedByLoop, setStoppedByLoop] = useState<boolean>(false);
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const pendingJumpRef = useRef<{
    readonly path: string;
    readonly line: number;
    readonly col: number;
  } | null>(null);

  // Keep activePath valid when document files change
  const effectiveActiveFile = useMemo(() => {
    return doc.files.find((f) => f.path === activePath) ?? doc.files[0]!;
  }, [activePath, doc.files]);

  const isActiveReadOnly = readOnly || readOnlyPaths.has(effectiveActiveFile.path);
  const canAddFiles = stored === null ? onCreateFile !== undefined : !readOnly;
  const canDeleteFile = (file: WebProjectFile): boolean =>
    file.path !== startPage &&
    !readOnlyPaths.has(file.path) &&
    (stored !== null
      ? !readOnly
      : // One file to work in has to remain.
        onDeleteFile !== undefined &&
        doc.files.some((f) => f !== file && !readOnlyPaths.has(f.path)));

  // Forward active CodeEditorApi to parent (<CodeSymbolBar> #103) and apply pending console jumps (#123)
  const handleEditorReady = useCallback(
    (api: CodeEditorApi) => {
      editorApiRef.current = api;
      onEditorReady?.(api);
      const pending = pendingJumpRef.current;
      if (pending !== null && pending.path === effectiveActiveFile.path) {
        pendingJumpRef.current = null;
        api.jumpToPosition(pending.line, pending.col, { focus: true });
      }
    },
    [effectiveActiveFile.path, onEditorReady],
  );

  // Measure preview container width via ResizeObserver for true device viewport scaling (#106)
  useEffect(() => {
    const el = previewStageRef.current;
    if (el === null) {
      return;
    }
    const updateWidth = () => {
      const nextWidth = Math.round(el.clientWidth);
      if (nextWidth > 0) {
        setPreviewContainerWidth(nextWidth);
      }
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      updateWidth();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [viewportPreset, reloadCounter]);

  const parentOrigin =
    typeof window !== "undefined" && window.location.origin.startsWith("http")
      ? window.location.origin
      : "http://localhost";

  const handshake = useMemo(() => {
    // Re-create fresh cryptographic nonce whenever sandboxUrl or reloadCounter changes
    void reloadCounter;
    return createSandboxHandshakeConfig(sandboxUrl, parentOrigin);
  }, [parentOrigin, reloadCounter, sandboxUrl]);

  const clearConsole = useCallback(() => {
    setConsoleEntries([]);
    setConsoleTruncated(false);
    setExpandedEntryIds(new Set());
  }, []);

  const sendRenderToSandbox = useCallback(
    (port: MessagePort, nextDoc: WebProjectDocument, withJavaScript: boolean) => {
      port.postMessage(
        handshake.createRenderMessage(withJavaScript ? nextDoc : toStaticPreviewDoc(nextDoc)),
      );
      lastRenderedDocRef.current = nextDoc;
      pendingRendersRef.current.push({ doc: nextDoc, withJavaScript, obsolete: false });
      setRunningDoc(withJavaScript ? nextDoc : null);
    },
    [handshake],
  );

  // Establish fail-closed one-shot MessageChannel handshake with Zone-4 sandbox.html
  useEffect(() => {
    setSandboxStatus("connecting");
    lastRenderedDocRef.current = null;
    pendingRendersRef.current = [];
    startedRenderRef.current = null;
    activeRunIdRef.current = 0;
    missedHeartbeatsRef.current = 0;
    setRunningDoc(null);
    let settled = false;

    const timeoutHandle = setTimeout(() => {
      if (!settled) {
        setSandboxStatus("timeout");
      }
    }, SANDBOX_HANDSHAKE_TIMEOUT_MS);

    const onMessage = (event: MessageEvent<unknown>): void => {
      const iframeWin = iframeRef.current?.contentWindow ?? null;
      if (!handshake.acceptReadyEvent(event, iframeWin)) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      // One-shot teardown matching `sandbox.ts`: remove window listener immediately after valid ready
      window.removeEventListener("message", onMessage);

      if (portRef.current !== null) {
        portRef.current.close();
        portRef.current = null;
      }
      const channel = new MessageChannel();
      portRef.current = channel.port1;
      channel.port1.onmessage = (portEvent: MessageEvent<unknown>) => {
        // Any message, including the heartbeat answer, proves that the sandbox is responsive.
        missedHeartbeatsRef.current = 0;
        const parsedMsg = parseSandboxConsoleMessage(portEvent.data);
        if (parsedMsg === null) {
          return;
        }
        if (parsedMsg.type === "console-clear") {
          activeRunIdRef.current = parsedMsg.runId;
          sandboxUrlMapRef.current = parsedMsg.urlMap ?? {};
          const started = pendingRendersRef.current.shift() ?? null;
          startedRenderRef.current = started;
          sandboxEntryHtmlRef.current =
            parsedMsg.entryHtml ?? started?.doc.entryHtml ?? docRef.current.entryHtml;
          // Output of the last run stays readable while only HTML/CSS is refreshed.
          if (started?.withJavaScript === true) {
            clearConsole();
            if (!pendingRendersRef.current.some((r) => r.withJavaScript)) {
              requestedRunRef.current = null;
            }
          } else {
            setConsoleEntries((prev) => {
              const remaining = prev.filter((e) => e.isAboutPage !== true);
              if (remaining.length === 0) {
                setConsoleTruncated(false);
              }
              return remaining;
            });
          }
          return;
        }
        if (
          parsedMsg.runId < activeRunIdRef.current ||
          startedRenderRef.current?.obsolete === true
        ) {
          return;
        }
        activeRunIdRef.current = parsedMsg.runId;
        if (parsedMsg.type === "limit") {
          setConsoleTruncated(true);
          return;
        }
        const appendEntry = (
          entry: Pick<WebConsoleEntry, "level" | "message" | "file" | "line" | "col" | "isAboutPage">,
        ): void => {
          consoleSeqRef.current += 1;
          const id = consoleSeqRef.current;
          const timestamp = formatConsoleTimestamp();
          setConsoleEntries((prev) => {
            const updated = appendWebConsoleEntry(prev, {
              ...entry,
              id,
              runId: parsedMsg.runId,
              timestamp,
            });
            if (updated.truncated) {
              setConsoleTruncated(true);
            }
            return updated.entries;
          });
        };
        if (parsedMsg.type === "console") {
          const { level, line, col } = parsedMsg;
          const mapped = mapSandboxConsoleSource(
            parsedMsg.file,
            line,
            parsedMsg.message,
            sandboxUrlMapRef.current,
            sandboxEntryHtmlRef.current,
          );
          appendEntry({ level, line, col, ...mapped });
          return;
        }
        const started = startedRenderRef.current;
        const { path } = parsedMsg;
        // Pupils do not know the addresses that the preview uses for the files of the project.
        const { message: address } = mapSandboxConsoleSource(
          "",
          0,
          parsedMsg.address,
          sandboxUrlMapRef.current,
          "",
        );
        const shownDoc = started?.doc ?? docRef.current;
        const isLink = parsedMsg.type === "link";
        if (
          isLink &&
          path !== null &&
          isHtmlPath(path) &&
          shownDoc.files.some((f) => f.path === path)
        ) {
          sendRenderToSandbox(
            channel.port1,
            { ...shownDoc, entryHtml: path },
            started?.withJavaScript === true,
          );
          return;
        }
        appendEntry({
          level: isLink ? "warn" : "error",
          message: isLink
            ? describeDeadLink({ address, path }, shownDoc.files)
            : describeLoadProblem({ address, path }, parsedMsg.directive, shownDoc.files),
          file: "",
          line: 0,
          col: 0,
          isAboutPage: true,
        });
      };
      channel.port1.start();

      const targetOrigin = handshake.getInitTargetOrigin(event.origin);
      iframeWin?.postMessage(handshake.createInitMessage(), targetOrigin, [channel.port2]);
      const requested = requestedRunRef.current;
      if (requested !== null && !needsStaticRefresh(requested, docRef.current)) {
        sendRenderToSandbox(channel.port1, requested, true);
      } else {
        requestedRunRef.current = null;
        sendRenderToSandbox(channel.port1, docRef.current, false);
      }
      setSandboxStatus("ready");
    };

    window.addEventListener("message", onMessage);
    return () => {
      settled = true;
      clearTimeout(timeoutHandle);
      window.removeEventListener("message", onMessage);
      if (portRef.current !== null) {
        portRef.current.close();
        portRef.current = null;
      }
    };
  }, [clearConsole, handshake, sendRenderToSandbox]);

  // Unmounts the iframe so that the browser can discard a blocked sandbox process
  const restartSandbox = useCallback(() => {
    portRef.current?.close();
    portRef.current = null;
    setSandboxStatus("restarting");
  }, []);

  useEffect(() => {
    if (sandboxStatus !== "restarting") {
      return;
    }
    const restartHandle = setTimeout(
      () => setReloadCounter((c) => c + 1),
      SANDBOX_RESTART_DELAY_MS,
    );
    return () => clearTimeout(restartHandle);
  }, [sandboxStatus]);

  // Heartbeat: an endless loop blocks the sandbox, so it stops answering. Counting missed
  // beats instead of elapsed time avoids false alarms after the device was asleep.
  useEffect(() => {
    if (sandboxStatus !== "ready") {
      return;
    }
    const heartbeatHandle = setInterval(() => {
      const started = startedRenderRef.current;
      const maxMissed =
        started?.obsolete === true ? SANDBOX_STALLED_HEARTBEATS : SANDBOX_MAX_MISSED_HEARTBEATS;
      if (missedHeartbeatsRef.current < maxMissed) {
        missedHeartbeatsRef.current += 1;
        portRef.current?.postMessage({ type: "ping" });
        return;
      }
      // A changed program requested while the old one was stuck starts after the restart.
      const requested = requestedRunRef.current;
      if (
        isCurrentProgram(started) &&
        (requested === null || hasSameFiles(started.doc, requested))
      ) {
        requestedRunRef.current = null;
        setStoppedByLoop(true);
        consoleSeqRef.current += 1;
        const entry = {
          id: consoleSeqRef.current,
          runId: activeRunIdRef.current,
          level: "error" as const,
          message: ENDLESS_LOOP_MESSAGE_DE,
          file: "",
          line: 0,
          col: 0,
          count: 1,
          timestamp: formatConsoleTimestamp(),
        };
        setConsoleEntries((prev) => [...prev, entry]);
      }
      restartSandbox();
    }, SANDBOX_HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(heartbeatHandle);
  }, [handshake, restartSandbox, sandboxStatus]);

  // Refresh HTML/CSS shortly after typing. A running page stays untouched while only its
  // JavaScript is edited, unless none is left.
  useEffect(() => {
    if (sandboxStatus !== "ready") {
      return;
    }
    const refreshHandle = setTimeout(() => {
      const port = portRef.current;
      const rendered = lastRenderedDocRef.current;
      if (port === null || rendered === null || rendered === doc) {
        return;
      }
      const nextDoc = withShownPage(doc, rendered);
      if (needsStaticRefresh(rendered, nextDoc)) {
        sendRenderToSandbox(port, nextDoc, false);
      }
    }, STATIC_PREVIEW_DELAY_MS);
    return () => clearTimeout(refreshHandle);
  }, [doc, sandboxStatus, sendRenderToSandbox]);

  /** Replaces the page of another project or version without attributing its output or loop. */
  const resetPreview = useCallback(
    (nextDoc: WebProjectDocument) => {
      requestedRunRef.current = null;
      clearConsole();
      setStoppedByLoop(false);
      for (const render of [startedRenderRef.current, ...pendingRendersRef.current]) {
        if (render !== null) {
          render.obsolete = true;
        }
      }
      const port = portRef.current;
      if (port === null) {
        return; // The sandbox shows the current project as soon as it is ready.
      }
      if (missedHeartbeatsRef.current >= SANDBOX_STALLED_HEARTBEATS) {
        restartSandbox();
      } else {
        sendRenderToSandbox(port, nextDoc, false);
      }
    },
    [clearConsole, restartSandbox, sendRenderToSandbox],
  );

  // Files that were not edited here are another project or version. Another page also starts anew.
  // The layout effect runs before the next keystroke can replace `ownDocRef`.
  const ownDocRef = useRef<WebProjectDocument | null>(null);
  const previousDocRef = useRef(doc);
  useLayoutEffect(() => {
    const previousDoc = previousDocRef.current;
    previousDocRef.current = doc;
    const own = ownDocRef.current;
    // Equal files mean that only another file was opened or metadata such as the Beamer opt-out
    // was changed. Deleting the shown page leads to another one, although the change was made here.
    if (
      previousDoc.entryHtml === doc.entryHtml &&
      (hasSameFiles(previousDoc, doc) || (own !== null && hasSameFiles(own, doc)))
    ) {
      return;
    }
    ownDocRef.current = null;
    resetPreview(doc);
  }, [doc, resetPreview]);

  /** Shows the open file with a new text. */
  const commitSource = useCallback(
    (nextSource: string) => {
      ownDocRef.current = openWebProject(nextSource, activeFilePath, files, openedPage).doc;
      onChange?.(nextSource);
    },
    [activeFilePath, files, onChange, openedPage],
  );

  const commitStored = useCallback(
    (nextDoc: WebProjectDocument) => {
      // Preserve Beamer-Opt-Out flag across edits & preset switches
      const preserved: WebProjectDocument =
        doc.meta?.showcaseOptOut !== undefined && nextDoc.meta?.showcaseOptOut === undefined
          ? {
              ...nextDoc,
              meta: {
                ...nextDoc.meta,
                showcaseOptOut: doc.meta.showcaseOptOut,
              },
            }
          : nextDoc;
      commitSource(serializeWebProjectDocument(preserved));
    },
    [commitSource, doc.meta?.showcaseOptOut],
  );

  const handleEditContent = useCallback(
    (nextContent: string) => {
      if (isActiveReadOnly) {
        return;
      }
      setFileError(null);
      if (stored === null) {
        commitSource(nextContent);
        return;
      }
      const nextFiles = stored.files.map((f) =>
        f.path === effectiveActiveFile.path ? { ...f, content: nextContent } : f,
      );
      commitStored({ ...stored, files: nextFiles });
    },
    [commitSource, commitStored, effectiveActiveFile.path, isActiveReadOnly, stored],
  );

  const sizeLimit = useMemo(
    () => [
      createSizeLimit(MAX_WEB_FILE_BYTES, () =>
        setFileError(
          `Nicht übernommen: Eine Datei darf höchstens ${MAX_WEB_FILE_BYTES / 1024} KB groß sein. Verkleinere zum Beispiel das Bild.`,
        ),
      ),
    ],
    [],
  );

  /** Adds or deletes a file that is stored on its own; only one such request runs at a time. */
  const fileRequestRunningRef = useRef<boolean>(false);
  const requestFileChange = useCallback(
    async (request: () => Promise<void>, nextFiles: readonly WebProjectFile[]) => {
      if (fileRequestRunningRef.current) {
        return false;
      }
      fileRequestRunningRef.current = true;
      ownDocRef.current = openWebProject(source, activeFilePath, nextFiles, openedPage).doc;
      try {
        await request();
        return true;
      } catch (err) {
        setFileError(
          err instanceof TypeError || !(err instanceof Error)
            ? "Der Server ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es noch einmal."
            : err.message,
        );
        return false;
      } finally {
        fileRequestRunningRef.current = false;
      }
    },
    [activeFilePath, openedPage, source],
  );

  const addFile = useCallback(
    async (file: WebProjectFile): Promise<boolean> => {
      if (stored === null) {
        return (
          onCreateFile !== undefined &&
          (await requestFileChange(
            () => onCreateFile(file.path, file.content),
            [...doc.files, file],
          ))
        );
      }
      setStoredActivePath(file.path);
      commitStored({ ...stored, files: [...stored.files, file] });
      return true;
    },
    [commitStored, doc.files, onCreateFile, requestFileChange, stored],
  );

  const handleAddFile = useCallback(async () => {
    if (!canAddFiles) {
      return;
    }
    setFileError(null);
    setPendingConfirm(null);
    const normalized = normalizeWebFilePath(newFileName);
    if (normalized === null) {
      setFileError("Ungültiger Dateiname (keine „..“ oder führendes „/“).");
      return;
    }
    if (doc.files.length >= MAX_WEB_FILES) {
      setFileError(`Maximal ${MAX_WEB_FILES} Dateien pro Web-Projekt erlaubt.`);
      return;
    }
    if (doc.files.some((f) => f.path === normalized)) {
      setFileError(`Datei „${normalized}“ existiert bereits.`);
      return;
    }
    // A deleted file with this name may have left its undo steps. Separate files have ids as keys.
    if (stored !== null) {
      editorDocument?.leftFiles.delete(normalized);
    }
    const added = await addFile({
      path: normalized,
      mimeType: inferMimeTypeFromPath(normalized),
      content: "",
    });
    if (added) {
      setNewFileName("");
    }
  }, [addFile, canAddFiles, doc.files, editorDocument, newFileName, stored]);

  const executeDeleteFile = async (pathToDelete: string) => {
    setPendingConfirm(null);
    const target = doc.files.find((f) => f.path === pathToDelete);
    if (target === undefined || !canDeleteFile(target)) {
      return;
    }
    if (stored === null) {
      const deleted =
        onDeleteFile !== undefined &&
        (await requestFileChange(
          () => onDeleteFile(pathToDelete),
          doc.files.filter((f) => f !== target),
        ));
      if (deleted) {
        setLastDeletedFile(target);
      }
      return;
    }
    if (storedActivePath === pathToDelete) {
      setStoredActivePath(stored.entryHtml);
    }
    setLastDeletedFile(target);
    commitStored({ ...stored, files: stored.files.filter((f) => f.path !== pathToDelete) });
  };

  const handleRequestDeleteFile = useCallback((pathToDelete: string) => {
    setFileError(null);
    setPendingConfirm({ kind: "delete-file", path: pathToDelete });
  }, []);

  const handleUndoDeleteFile = useCallback(async () => {
    if (!canAddFiles || lastDeletedFile === null) {
      return;
    }
    setFileError(null);
    if (doc.files.some((f) => f.path === lastDeletedFile.path)) {
      setLastDeletedFile(null);
      return;
    }
    if (await addFile(lastDeletedFile)) {
      setLastDeletedFile(null);
    }
  }, [addFile, canAddFiles, doc.files, lastDeletedFile]);

  const executeLoadPreset = useCallback(
    (presetId: WebPresetId) => {
      const preset = getWebPreset(presetId);
      setFileError(null);
      setPendingConfirm(null);
      setLastDeletedFile(null);
      setStoredActivePath(preset.document.entryHtml);
      resetPreview(preset.document);
      commitStored(preset.document);
      onProjectReplaced?.();
    },
    [commitStored, onProjectReplaced, resetPreview],
  );

  const handleRequestLoadPreset = useCallback(
    (presetId: WebPresetId) => {
      if (readOnly) {
        return;
      }
      if (isUnmodifiedWebPreset(stored ?? doc)) {
        executeLoadPreset(presetId);
        return;
      }
      const preset = getWebPreset(presetId);
      setFileError(null);
      setPendingConfirm({
        kind: "preset",
        presetId,
        labelDe: preset.labelDe,
      });
    },
    [doc, executeLoadPreset, readOnly, stored],
  );

  const handleJumpToConsoleLocation = useCallback(
    (filePath: string, line: number, col: number) => {
      const exists = docRef.current.files.some((f) => f.path === filePath);
      if (!exists) {
        return;
      }
      const targetLine = Math.max(1, line || 1);
      const targetCol = Math.max(1, col || 1);
      if (effectiveActiveFile.path === filePath && editorApiRef.current !== null) {
        editorApiRef.current.jumpToPosition(targetLine, targetCol, { focus: true });
      } else {
        pendingJumpRef.current = { path: filePath, line: targetLine, col: targetCol };
        selectFile(filePath);
      }
    },
    [effectiveActiveFile.path, selectFile],
  );

  const handleFocusConsoleTab = useCallback(() => {
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: "console", seq: focusSeqRef.current, revealOnCompact: true });
  }, []);

  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunPreview = useCallback(() => {
    requestedRunRef.current = docRef.current;
    setStoppedByLoop(false);
    const port = portRef.current;
    const started = startedRenderRef.current;
    // Clicking again on an unchanged program must not hide that it is an endless loop.
    const sameProgram = isCurrentProgram(started) && hasSameFiles(started.doc, docRef.current);
    if (
      sandboxStatus === "timeout" ||
      (port !== null &&
        !sameProgram &&
        missedHeartbeatsRef.current >= SANDBOX_STALLED_HEARTBEATS)
    ) {
      restartSandbox();
    } else if (port !== null) {
      sendRenderToSandbox(port, docRef.current, true);
    }
    // Otherwise the sandbox is still connecting and runs the project as soon as it is ready.
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: "preview", seq: focusSeqRef.current, revealOnCompact: true });
  }, [restartSandbox, sandboxStatus, sendRenderToSandbox]);

  const hasJavaScript = useMemo(() => projectHasJavaScript(doc), [doc]);
  const previewHint =
    doc.entryHtml === ""
      ? "Für die Vorschau fehlt eine HTML-Datei, zum Beispiel index.html"
      : stoppedByLoop
        ? "Angehalten: vermutlich Endlosschleife"
        : hasJavaScript && (runningDoc === null || !hasSameFiles(runningDoc, withShownPage(doc, runningDoc)))
          ? "JavaScript startet erst mit „Ausführen“"
          : null;

  const activeLanguage = useMemo(
    () => resolveEditorLanguage({ filePath: effectiveActiveFile.path }),
    [effectiveActiveFile.path],
  );

  const viewportLayout = useMemo(
    () =>
      computeWebViewportLayout(
        viewportPreset,
        viewportRotated,
        viewportScaleMode,
        previewContainerWidth,
      ),
    [previewContainerWidth, viewportPreset, viewportRotated, viewportScaleMode],
  );

  const consoleErrorCount = useMemo(
    () =>
      consoleEntries.reduce(
        (sum, entry) => (entry.level === "error" ? sum + entry.count : sum),
        0,
      ),
    [consoleEntries],
  );

  const isSplitSlot = onSecondarySlotChange !== undefined;

  const renderPreviewPane = useCallback(
    () => (
      <div class="oide-workspace-pane" style={{ minHeight: "260px" }}>
        <div
          role="toolbar"
          aria-label="Vorschau-Steuerung"
          class="oide-toolbar oide-toolbar--bar"
        >
          {!isSplitSlot ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              title={runTooltip}
              aria-keyshortcuts={RUN_SHORTCUT_ARIA}
              onClick={handleRunPreview}
            >
              <PlayIcon size={13} />
              <span>Ausführen</span>
            </button>
          ) : null}

          <div
            class="oide-segmented"
            role="group"
            aria-label="Gerätegröße"
            style={{ width: "auto", flexShrink: 0 }}
          >
            {(
              [
                ["desktop", "Desktop"],
                ["ipad", "iPad"],
                ["mobile", "Mobil"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                class="oide-tab"
                aria-selected={viewportPreset === id}
                aria-pressed={viewportPreset === id}
                style={{ padding: "0 10px", fontSize: "12px" }}
                onClick={() => {
                  setViewportPreset(id);
                  if (id === "desktop") {
                    setViewportRotated(false);
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {viewportPreset !== "desktop" ? (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                aria-pressed={viewportRotated}
                title="Hoch- und Querformat umschalten"
                onClick={() => setViewportRotated((prev) => !prev)}
              >
                {viewportRotated ? "Quer" : "Hoch"}
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                aria-pressed={viewportScaleMode === "actual"}
                title="Zwischen skalierter Anpassung und 1:1-Ansicht wechseln"
                onClick={() =>
                  setViewportScaleMode((prev) => (prev === "fit" ? "actual" : "fit"))
                }
              >
                {viewportScaleMode === "fit" ? "Anpassen" : "1:1"}
              </button>
            </div>
          ) : null}

          <span
            class="oide-toolbar-meta"
            data-testid="web-viewport-dimensions"
            style={{ color: "var(--oide-fg-muted)" }}
          >
            {viewportLayout.labelDe}
          </span>

          {consoleErrorCount > 0 ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={{
                color: "var(--oide-danger)",
                borderColor: "var(--oide-danger)",
              }}
              onClick={handleFocusConsoleTab}
            >
              {consoleErrorCount} Fehler · Konsole
            </button>
          ) : null}

          {previewHint !== null ? (
            <span
              role="status"
              class="oide-toolbar-meta"
              style={{ color: stoppedByLoop ? "var(--oide-danger)" : "var(--oide-fg-muted)" }}
            >
              {previewHint}
            </span>
          ) : null}

          <span
            class="oide-toolbar-meta"
            style={{
              color: sandboxStatus === "timeout" ? "var(--oide-warning)" : "var(--oide-fg-muted)",
            }}
          >
            {sandboxStatus === "ready" ? (
              "Sandbox bereit"
            ) : sandboxStatus === "timeout" ? (
              <>
                <span>Sandbox antwortet nicht</span>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={restartSandbox}
                >
                  Erneut verbinden
                </button>
              </>
            ) : sandboxStatus === "restarting" ? (
              "Vorschau startet neu…"
            ) : (
              "Verbinde…"
            )}
          </span>
        </div>

        <div
          ref={previewStageRef}
          style={{
            flex: "1 1 auto",
            display: "flex",
            justifyContent:
              viewportPreset === "desktop" || viewportScaleMode === "actual"
                ? "flex-start"
                : "center",
            alignItems: viewportPreset === "desktop" ? "stretch" : "flex-start",
            padding: viewportPreset === "desktop" ? "0" : "12px",
            background: "var(--oide-surface-sunken)",
            overflow: "auto",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          {/* Wrapper sizes visual box to scaled device dimensions without remounting the iframe */}
          <div
            style={
              viewportPreset === "desktop"
                ? {
                    width: "100%",
                    height: "100%",
                    minHeight: "260px",
                  }
                : {
                    width: `${viewportLayout.scaledWidthPx}px`,
                    height: `${viewportLayout.scaledHeightPx}px`,
                    flexShrink: 0,
                    position: "relative",
                    overflow: "hidden",
                    border: "1px solid var(--oide-border-strong)",
                    borderRadius: "10px",
                    background: "#ffffff",
                  }
            }
          >
            {/* Zone-4 Opaque-Origin Sandbox: scripts and forms only, strictly WITHOUT `allow-same-origin`! */}
            {sandboxStatus !== "restarting" ? (
              <iframe
                key={handshake.nonce}
                ref={iframeRef}
                title="Web-Vorschau (Zone-4 Sandbox)"
                src={handshake.iframeUrl}
                sandbox="allow-scripts allow-forms"
                style={
                  viewportPreset === "desktop"
                    ? {
                        width: "100%",
                        height: "100%",
                        minHeight: "260px",
                        border: 0,
                        display: "block",
                        background: "#ffffff",
                      }
                    : {
                        width: `${viewportLayout.simulatedWidthPx}px`,
                        height: `${viewportLayout.simulatedHeightPx}px`,
                        border: 0,
                        display: "block",
                        background: "#ffffff",
                        transform:
                          viewportLayout.scale < 1
                            ? `scale(${viewportLayout.scale})`
                            : undefined,
                        transformOrigin: "top left",
                      }
                }
              />
            ) : null}
          </div>
        </div>
      </div>
    ),
    [
      consoleErrorCount,
      handleFocusConsoleTab,
      handleRunPreview,
      handshake.iframeUrl,
      handshake.nonce,
      isSplitSlot,
      previewHint,
      restartSandbox,
      runTooltip,
      sandboxStatus,
      stoppedByLoop,
      viewportLayout.labelDe,
      viewportLayout.scale,
      viewportLayout.scaledHeightPx,
      viewportLayout.scaledWidthPx,
      viewportLayout.simulatedHeightPx,
      viewportLayout.simulatedWidthPx,
      viewportPreset,
      viewportRotated,
      viewportScaleMode,
    ],
  );

  const renderConsoleTab = useCallback(
    () => (
      <div class="oide-stack">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span
              class={`oide-status-pill ${
                sandboxStatus === "ready"
                  ? "oide-status-pill--ok"
                  : sandboxStatus === "timeout"
                    ? "oide-status-pill--error"
                    : "oide-status-pill--idle"
              }`}
            >
              {sandboxStatus === "ready"
                ? "Sandbox bereit"
                : sandboxStatus === "timeout"
                  ? "Zeitüberschreitung"
                  : sandboxStatus === "restarting"
                    ? "Startet neu…"
                    : "Verbinde…"}
            </span>
            <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              Startdatei: <code>{doc.entryHtml || "fehlt"}</code> · {doc.files.length} Datei(en)
            </span>
          </div>

          <button
            type="button"
            class="oide-btn oide-btn--compact"
            disabled={consoleEntries.length === 0}
            onClick={clearConsole}
          >
            Leeren
          </button>
        </div>

        {consoleEntries.length === 0 ? (
          <div class="oide-card" style={{ color: "var(--oide-fg-muted)", fontSize: "13px" }}>
            Noch keine Konsolenausgaben oder Fehler. Verwende <code>console.log(...)</code> in
            deinem JavaScript und klicke auf „Ausführen“ — Laufzeitfehler erscheinen hier automatisch.
          </div>
        ) : (
          <ul
            aria-label="Web-Konsolenausgaben"
            style={{
              listStyle: "none",
              margin: 0,
              padding: 0,
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            {consoleEntries.map((entry) => {
              const isLong =
                entry.message.length > LONG_CONSOLE_MESSAGE_CHARS ||
                entry.message.includes("\n");
              const isExpanded = expandedEntryIds.has(entry.id);
              const displayMsg =
                isLong && !isExpanded
                  ? `${entry.message.slice(0, LONG_CONSOLE_MESSAGE_CHARS)}…`
                  : entry.message;
              const canJump =
                entry.file.length > 0 && doc.files.some((f) => f.path === entry.file);
              const levelLabel =
                entry.level === "error"
                  ? "FEHLER"
                  : entry.level === "warn"
                    ? "WARN"
                    : entry.level === "info"
                      ? "INFO"
                      : "LOG";
              const levelColor =
                entry.level === "error"
                  ? "var(--oide-danger)"
                  : entry.level === "warn"
                    ? "var(--oide-warning)"
                    : "var(--oide-fg-muted)";

              return (
                <li
                  key={entry.id}
                  class={entry.level === "error" ? "oide-card oide-card--error" : "oide-card"}
                  style={{
                    padding: "8px 10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    fontSize: "12.5px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      flexWrap: "wrap",
                    }}
                  >
                    <span
                      style={{
                        fontWeight: 700,
                        fontSize: "11px",
                        color: levelColor,
                      }}
                    >
                      {levelLabel}
                    </span>
                    {entry.count > 1 ? (
                      <span
                        class="oide-status-pill oide-status-pill--idle"
                        style={{ fontSize: "11px", padding: "0 6px" }}
                      >
                        ×{entry.count}
                      </span>
                    ) : null}
                    <span style={{ fontSize: "11px", color: "var(--oide-fg-muted)" }}>
                      {entry.timestamp}
                    </span>
                    {canJump ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--ghost oide-btn--compact"
                        style={{ marginLeft: "auto", fontSize: "11.5px" }}
                        onClick={() =>
                          handleJumpToConsoleLocation(entry.file, entry.line, entry.col)
                        }
                      >
                        {entry.line > 0 ? `${entry.file}:${entry.line}` : entry.file}
                      </button>
                    ) : entry.file.length > 0 ? (
                      <span
                        style={{
                          marginLeft: "auto",
                          fontSize: "11.5px",
                          color: "var(--oide-fg-muted)",
                        }}
                      >
                        {entry.line > 0 ? `${entry.file}:${entry.line}` : entry.file}
                      </span>
                    ) : null}
                  </div>
                  <pre
                    class="oide-code"
                    style={{
                      margin: 0,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      fontSize: "12.5px",
                    }}
                  >
                    {displayMsg}
                  </pre>
                  {isLong ? (
                    <div>
                      <button
                        type="button"
                        class="oide-btn oide-btn--ghost oide-btn--compact"
                        onClick={() => {
                          setExpandedEntryIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(entry.id)) {
                              next.delete(entry.id);
                            } else {
                              next.add(entry.id);
                            }
                            return next;
                          });
                        }}
                      >
                        {isExpanded ? "Weniger anzeigen" : "Mehr anzeigen"}
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {consoleTruncated ? (
          <div role="status" class="oide-card" style={{ fontSize: "12px", color: "var(--oide-warning)" }}>
            Ausgaben begrenzt ({MAX_WEB_CONSOLE_ENTRIES} Einträge erreicht). Prüfe auf Endlosschleifen
            mit <code>console.log</code>.
          </div>
        ) : null}
      </div>
    ),
    [
      clearConsole,
      consoleEntries,
      consoleTruncated,
      doc.entryHtml,
      doc.files,
      expandedEntryIds,
      handleJumpToConsoleLocation,
      sandboxStatus,
    ],
  );

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "preview",
        labelDe: "Vorschau",
        icon: <EyeIcon size={14} />,
        keepMounted: true,
        render: renderPreviewPane,
      },
      {
        id: "console",
        labelDe: "Konsole",
        icon: <TerminalIcon size={14} />,
        ...(consoleErrorCount > 0 ? { badgeCount: consoleErrorCount } : {}),
        render: renderConsoleTab,
      },
    ],
    [consoleErrorCount, renderConsoleTab, renderPreviewPane],
  );

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: "preview",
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

  const editorPane = (
    <div
      class="oide-workspace-pane"
      style={
        isSplitSlot
          ? undefined
          : {
              borderRight: "1px solid var(--oide-border)",
              borderBottom: "1px solid var(--oide-border)",
              minHeight: "260px",
            }
      }
    >
      {/* Preset & File Controls — Responsive Wrap Toolbar */}
      <div class="oide-toolbar oide-toolbar--bar">
        {isSplitSlot ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            title={runTooltip}
            aria-keyshortcuts={RUN_SHORTCUT_ARIA}
            onClick={handleRunPreview}
          >
            <PlayIcon size={13} />
            <span>Ausführen</span>
          </button>
        ) : null}

        {/* A template replaces all files at once, which only a stored project can take. */}
        {stored !== null ? (
          <select
            aria-label="Web-Vorlage auswählen"
            class="oide-select oide-toolbar-select"
            disabled={readOnly}
            value={WEB_PRESETS.find((p) => p.document.meta?.title === doc.meta?.title)?.id ?? ""}
            onChange={(e) => {
              const nextVal = e.currentTarget.value;
              if (nextVal.length > 0) {
                handleRequestLoadPreset(nextVal as WebPresetId);
              }
            }}
          >
            <option value="">Vorlage laden…</option>
            {WEB_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.labelDe}
              </option>
            ))}
          </select>
        ) : null}

        {canAddFiles ? (
          <div style={{ display: "inline-flex", gap: "4px", marginLeft: "auto", flexShrink: 0 }}>
            <input
              type="text"
              aria-label="Neuer Dateiname"
              placeholder="z. B. extra.css"
              class="oide-toolbar-input"
              value={newFileName}
              onInput={(e) => setNewFileName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddFile();
                }
              }}
              style={{ width: "110px" }}
            />
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={() => void handleAddFile()}
            >
              + Datei
            </button>
          </div>
        ) : null}
      </div>

      {pendingConfirm !== null ? (
        <div
          role="region"
          aria-label="Aktion bestätigen"
          class="oide-card"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            flexWrap: "wrap",
            padding: "8px 10px",
            borderRadius: 0,
            borderLeft: 0,
            borderRight: 0,
            borderTop: 0,
            fontSize: "12.5px",
          }}
        >
          <span>
            {pendingConfirm.kind === "preset"
              ? `Vorlage „${pendingConfirm.labelDe}“ laden? Deine aktuellen Änderungen werden dadurch ersetzt.`
              : `Datei „${pendingConfirm.path}“ wirklich aus dem Web-Projekt löschen?`}
          </span>
          <div style={{ display: "inline-flex", gap: "6px", flexShrink: 0 }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={() => setPendingConfirm(null)}
            >
              Abbrechen
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              onClick={() => {
                if (pendingConfirm.kind === "preset") {
                  executeLoadPreset(pendingConfirm.presetId);
                } else {
                  void executeDeleteFile(pendingConfirm.path);
                }
              }}
            >
              {pendingConfirm.kind === "preset" ? "Vorlage laden" : "Datei löschen"}
            </button>
          </div>
        </div>
      ) : null}

      {lastDeletedFile !== null && pendingConfirm === null ? (
        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "6px 10px",
            fontSize: "12.5px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
          }}
        >
          <span>Datei „{lastDeletedFile.path}“ wurde gelöscht.</span>
          <div style={{ display: "inline-flex", gap: "6px" }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={() => void handleUndoDeleteFile()}
            >
              Rückgängig
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
              aria-label="Hinweis schließen"
              onClick={() => setLastDeletedFile(null)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
      ) : null}

      {isDamaged || fileError !== null ? (
        <div
          role="alert"
          class="oide-card--error"
          style={{
            padding: "6px 10px",
            fontSize: "12.5px",
            borderBottom: "1px solid var(--oide-border)",
          }}
        >
          {fileError ??
            "Dieses Web-Projekt ist beschädigt und lässt sich nicht öffnen. Du siehst den gespeicherten Text, er bleibt unverändert."}
        </div>
      ) : null}

      {/* File Tabs + Quick-Jump File Picker & Separated Delete Action (#129) */}
      <div class="oide-tabbar-strip oide-web-file-bar">
        <div role="tablist" aria-label="Projektdateien" class="oide-tabs">
          {doc.files.map((file) => {
            const isActive = file.path === effectiveActiveFile.path;
            return (
              <button
                key={file.path}
                type="button"
                role="tab"
                aria-selected={isActive}
                class="oide-tab"
                onClick={() => selectFile(file.path)}
              >
                {file.path}
                {readOnlyPaths.has(file.path) ? (
                  <span
                    role="img"
                    aria-label="schreibgeschützt"
                    title="schreibgeschützt"
                    style={{ marginLeft: "6px" }}
                  >
                    <LockIcon size={12} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div class="oide-web-file-actions">
          {doc.files.length > 1 ? (
            <select
              aria-label="Projektdatei direkt wählen"
              class="oide-select oide-web-file-picker"
              value={effectiveActiveFile.path}
              onChange={(e) => {
                const nextPath = e.currentTarget.value;
                if (nextPath.length > 0) {
                  selectFile(nextPath);
                }
              }}
            >
              {doc.files.map((file) => (
                <option key={file.path} value={file.path}>
                  {file.path}
                </option>
              ))}
            </select>
          ) : null}

          {canDeleteFile(effectiveActiveFile) ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              aria-label={`${effectiveActiveFile.path} löschen`}
              title={`Aktive Datei „${effectiveActiveFile.path}“ löschen`}
              onClick={() => handleRequestDeleteFile(effectiveActiveFile.path)}
            >
              <TrashIcon size={14} />
              <span>Datei löschen</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Source Editor (CodeMirror 6 with dynamic HTML / CSS / JS syntax highlighting) */}
      <div class="oide-workspace-editor-slot">
        <CodeEditorCm6
          key={effectiveActiveFile.path}
          value={effectiveActiveFile.content}
          theme={theme}
          language={activeLanguage}
          filePath={effectiveActiveFile.path}
          // Files of a stored project have no id, so the shell only knows the project as a whole.
          {...(stored !== null ? { fileKey: effectiveActiveFile.path } : {})}
          readOnly={isActiveReadOnly}
          extraExtensions={sizeLimit}
          {...(collab !== undefined && stored === null ? { collab } : {})}
          ariaLabel={`Quelltext von ${effectiveActiveFile.path}`}
          {...(fontSizePx !== undefined ? { fontSizePx } : {})}
          {...(wordWrap !== undefined ? { wordWrap } : {})}
          {...(tabSize !== undefined ? { tabSize } : {})}
          onChange={handleEditContent}
          onRunShortcut={handleRunPreview}
          onEditorReady={handleEditorReady}
        />
      </div>
    </div>
  );

  return (
    <div
      class={isSplitSlot ? "oide-workspace-pane" : "oide-workspace-pane--standalone-grid"}
      onKeyDown={(e) => {
        if (isRunShortcutEvent(e)) {
          e.preventDefault();
          handleRunPreview();
        }
      }}
    >
      {editorPane}
      {!isSplitSlot ? renderPreviewPane() : null}
    </div>
  );
}
