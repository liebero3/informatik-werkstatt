import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import {
  CloseIcon,
  CodeEditorCm6,
  EyeIcon,
  formatRunTooltipDe,
  isRunShortcutEvent,
  PlayIcon,
  resolveEditorLanguage,
  RUN_SHORTCUT_ARIA,
  TerminalIcon,
  TrashIcon,
  type CodeEditorApi,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import {
  MAX_WEB_FILES,
  createSandboxHandshakeConfig,
  inferMimeTypeFromPath,
  normalizeWebFilePath,
  parseWebProjectDocument,
  resolveSandboxUrl,
  serializeWebProjectDocument,
  type WebProjectDocument,
  type WebProjectFile,
} from "./web-doc.js";
import { WEB_PRESETS, getWebPreset, type WebPresetId } from "./examples.js";

export interface WebWorkspaceViewProps {
  readonly source: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional Zone-4 sandbox bootstrap URL or relative path. @default `resolveSandboxUrl()` */
  readonly sandboxUrl?: string;
  readonly onChange?: (nextSource: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Sandbox Preview & Console into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

const SANDBOX_HANDSHAKE_TIMEOUT_MS = 4000;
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
    };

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
    if (!/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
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
  const level = obj["level"];
  if (level !== "log" && level !== "info" && level !== "warn" && level !== "error") {
    return null;
  }
  const message = typeof obj["message"] === "string" ? obj["message"].slice(0, 1000) : "";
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
 * and enforcing a bounded maximum entry count against infinite console loops.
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
  if (entries.length >= maxEntries) {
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
 * opaque-origin `<iframe sandbox="allow-scripts">` + `MessageChannel` preview.
 * Zero `innerHTML` in Zone 1; tears down `MessagePort` and window listeners cleanly.
 */
export function WebWorkspaceView({
  source,
  theme = "light",
  readOnly = false,
  fontSizePx,
  wordWrap,
  tabSize,
  sandboxUrl = resolveSandboxUrl(),
  onChange,
  onEditorReady,
  onSecondarySlotChange,
}: WebWorkspaceViewProps) {
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const parsed = useMemo(() => {
    try {
      return { doc: parseWebProjectDocument(source), error: null as string | null };
    } catch (err) {
      return {
        doc: getWebPreset("business-card").document,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [source]);

  const doc = parsed.doc;
  const docRef = useRef<WebProjectDocument>(doc);
  docRef.current = doc;

  const [activePath, setActivePath] = useState<string>(doc.entryHtml);
  const [newFileName, setNewFileName] = useState<string>("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("desktop");
  const [viewportRotated, setViewportRotated] = useState<boolean>(false);
  const [viewportScaleMode, setViewportScaleMode] = useState<ViewportScaleMode>("fit");
  const [previewContainerWidth, setPreviewContainerWidth] = useState<number>(0);
  const [sandboxStatus, setSandboxStatus] = useState<"connecting" | "ready" | "timeout">(
    "connecting",
  );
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

  // Establish fail-closed one-shot MessageChannel handshake with Zone-4 sandbox.html
  useEffect(() => {
    setSandboxStatus("connecting");
    lastRenderedDocRef.current = null;
    activeRunIdRef.current = 0;
    setConsoleEntries([]);
    setConsoleTruncated(false);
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
        const parsedMsg = parseSandboxConsoleMessage(portEvent.data);
        if (parsedMsg === null) {
          return;
        }
        if (parsedMsg.type === "console-clear") {
          activeRunIdRef.current = parsedMsg.runId;
          sandboxUrlMapRef.current = parsedMsg.urlMap ?? {};
          sandboxEntryHtmlRef.current = parsedMsg.entryHtml ?? docRef.current.entryHtml;
          setConsoleEntries([]);
          setConsoleTruncated(false);
          setExpandedEntryIds(new Set());
          return;
        }
        if (parsedMsg.runId < activeRunIdRef.current) {
          return;
        }
        activeRunIdRef.current = parsedMsg.runId;
        const mapped = mapSandboxConsoleSource(
          parsedMsg.file,
          parsedMsg.line,
          parsedMsg.message,
          sandboxUrlMapRef.current,
          sandboxEntryHtmlRef.current,
        );
        consoleSeqRef.current += 1;
        const entryId = consoleSeqRef.current;
        const timestamp = formatConsoleTimestamp();
        setConsoleEntries((prev) => {
          const updated = appendWebConsoleEntry(prev, {
            id: entryId,
            runId: parsedMsg.runId,
            level: parsedMsg.level,
            message: mapped.message,
            file: mapped.file,
            line: parsedMsg.line,
            col: parsedMsg.col,
            timestamp,
          });
          if (updated.truncated) {
            setConsoleTruncated(true);
          }
          return updated.entries;
        });
      };
      channel.port1.start();

      const targetOrigin = handshake.getInitTargetOrigin(event.origin);
      iframeWin?.postMessage(handshake.createInitMessage(), targetOrigin, [channel.port2]);
      const currentDoc = docRef.current;
      channel.port1.postMessage(handshake.createRenderMessage(currentDoc));
      lastRenderedDocRef.current = currentDoc;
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
  }, [handshake]);

  const sendRenderToSandbox = useCallback(
    (nextDoc: WebProjectDocument) => {
      const port = portRef.current;
      if (port !== null) {
        port.postMessage(handshake.createRenderMessage(nextDoc));
        lastRenderedDocRef.current = nextDoc;
      } else {
        setReloadCounter((c) => c + 1);
      }
    },
    [handshake],
  );

  // Re-render live preview only when document actually changes after initial handshake render
  useEffect(() => {
    if (
      sandboxStatus === "ready" &&
      portRef.current !== null &&
      lastRenderedDocRef.current !== doc
    ) {
      portRef.current.postMessage(handshake.createRenderMessage(doc));
      lastRenderedDocRef.current = doc;
    }
  }, [doc, handshake, sandboxStatus]);

  const commitDoc = useCallback(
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
      onChange?.(serializeWebProjectDocument(preserved));
    },
    [doc.meta?.showcaseOptOut, onChange],
  );

  const handleEditContent = useCallback(
    (nextContent: string) => {
      if (readOnly) {
        return;
      }
      const nextFiles = doc.files.map((f) =>
        f.path === effectiveActiveFile.path ? { ...f, content: nextContent } : f,
      );
      commitDoc({ ...doc, files: nextFiles });
    },
    [commitDoc, doc, effectiveActiveFile.path, readOnly],
  );

  const handleAddFile = useCallback(() => {
    if (readOnly) {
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
    const nextDoc: WebProjectDocument = {
      ...doc,
      files: [
        ...doc.files,
        {
          path: normalized,
          mimeType: inferMimeTypeFromPath(normalized),
          content: "",
        },
      ],
    };
    setNewFileName("");
    setActivePath(normalized);
    commitDoc(nextDoc);
  }, [commitDoc, doc, newFileName, readOnly]);

  const executeDeleteFile = useCallback(
    (pathToDelete: string) => {
      if (readOnly || pathToDelete === doc.entryHtml || doc.files.length <= 1) {
        return;
      }
      const target = doc.files.find((f) => f.path === pathToDelete) ?? null;
      const remaining = doc.files.filter((f) => f.path !== pathToDelete);
      if (activePath === pathToDelete) {
        setActivePath(doc.entryHtml);
      }
      setPendingConfirm(null);
      setLastDeletedFile(target);
      commitDoc({ ...doc, files: remaining });
    },
    [activePath, commitDoc, doc, readOnly],
  );

  const handleRequestDeleteFile = useCallback(
    (pathToDelete: string) => {
      if (readOnly || pathToDelete === doc.entryHtml || doc.files.length <= 1) {
        return;
      }
      setFileError(null);
      setPendingConfirm({ kind: "delete-file", path: pathToDelete });
    },
    [doc.entryHtml, doc.files.length, readOnly],
  );

  const handleUndoDeleteFile = useCallback(() => {
    if (readOnly || lastDeletedFile === null) {
      return;
    }
    if (doc.files.some((f) => f.path === lastDeletedFile.path)) {
      setLastDeletedFile(null);
      return;
    }
    const restored = lastDeletedFile;
    setLastDeletedFile(null);
    setActivePath(restored.path);
    commitDoc({
      ...doc,
      files: [...doc.files, restored],
    });
  }, [commitDoc, doc, lastDeletedFile, readOnly]);

  const executeLoadPreset = useCallback(
    (presetId: WebPresetId) => {
      const preset = getWebPreset(presetId);
      setFileError(null);
      setPendingConfirm(null);
      setLastDeletedFile(null);
      setActivePath(preset.document.entryHtml);
      commitDoc(preset.document);
    },
    [commitDoc],
  );

  const handleRequestLoadPreset = useCallback(
    (presetId: WebPresetId) => {
      if (readOnly) {
        return;
      }
      if (isUnmodifiedWebPreset(doc)) {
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
    [doc, executeLoadPreset, readOnly],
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
        setActivePath(filePath);
      }
    },
    [effectiveActiveFile.path],
  );

  const handleFocusConsoleTab = useCallback(() => {
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: "console", seq: focusSeqRef.current, revealOnCompact: true });
  }, []);

  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunPreview = useCallback(() => {
    sendRenderToSandbox(docRef.current);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: "preview", seq: focusSeqRef.current, revealOnCompact: true });
  }, [sendRenderToSandbox]);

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
                  onClick={() => setReloadCounter((c) => c + 1)}
                >
                  Erneut verbinden
                </button>
              </>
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
            {/* Zone-4 Opaque-Origin Sandbox: strictly `sandbox="allow-scripts"` WITHOUT `allow-same-origin`! */}
            <iframe
              key={handshake.nonce}
              ref={iframeRef}
              title="Web-Vorschau (Zone-4 Sandbox)"
              src={handshake.iframeUrl}
              sandbox="allow-scripts"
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
      runTooltip,
      sandboxStatus,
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
                  : "Verbinde…"}
            </span>
            <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              Startdatei: <code>{doc.entryHtml}</code> · {doc.files.length} Datei(en)
            </span>
          </div>

          <button
            type="button"
            class="oide-btn oide-btn--compact"
            disabled={consoleEntries.length === 0}
            onClick={() => {
              setConsoleEntries([]);
              setConsoleTruncated(false);
              setExpandedEntryIds(new Set());
            }}
          >
            Leeren
          </button>
        </div>

        {consoleEntries.length === 0 ? (
          <div class="oide-card" style={{ color: "var(--oide-fg-muted)", fontSize: "13px" }}>
            Noch keine Konsolenausgaben oder Fehler. Verwende <code>console.log(...)</code> in
            deinem JavaScript — Laufzeitfehler erscheinen hier automatisch.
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

        {!readOnly ? (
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
                  handleAddFile();
                }
              }}
              style={{ width: "110px" }}
            />
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={handleAddFile}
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
                  executeDeleteFile(pendingConfirm.path);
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
              onClick={handleUndoDeleteFile}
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

      {parsed.error !== null || fileError !== null ? (
        <div
          role="alert"
          class="oide-card--error"
          style={{
            padding: "6px 10px",
            fontSize: "12.5px",
            borderBottom: "1px solid var(--oide-border)",
          }}
        >
          {fileError ?? `Ungültiges Web-Projekt (${parsed.error}) — Standard-Vorlage geladen.`}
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
                onClick={() => setActivePath(file.path)}
              >
                {file.path}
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
                  setActivePath(nextPath);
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

          {!readOnly && effectiveActiveFile.path !== doc.entryHtml ? (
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
          readOnly={readOnly}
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
