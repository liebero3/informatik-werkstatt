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
  type CodeEditorApi,
  type EditorCollabConfig,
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
  serializeWebProjectDocument,
  type WebProjectDocument,
} from "./web-doc.js";
import { WEB_PRESETS, getWebPreset, type WebPresetId } from "./examples.js";

export interface WebWorkspaceViewProps {
  readonly source: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional realtime pair-programming collaboration config forwarded to CodeEditorCm6. */
  readonly collab?: EditorCollabConfig;
  /** Optional Zone-4 sandbox bootstrap URL or relative path. @default "/sandbox.html" */
  readonly sandboxUrl?: string;
  readonly onChange?: (nextSource: string) => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Sandbox Preview & Console into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

const SANDBOX_HANDSHAKE_TIMEOUT_MS = 4000;

type ViewportPreset = "desktop" | "ipad" | "mobile";

const VIEWPORT_WIDTHS: Readonly<Record<ViewportPreset, string>> = {
  desktop: "100%",
  ipad: "768px",
  mobile: "390px",
};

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
  collab,
  sandboxUrl = "/sandbox.html",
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
  const [sandboxStatus, setSandboxStatus] = useState<"connecting" | "ready" | "timeout">(
    "connecting",
  );
  const [reloadCounter, setReloadCounter] = useState<number>(0);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const lastRenderedDocRef = useRef<WebProjectDocument | null>(null);

  // Keep activePath valid when document files change
  const effectiveActiveFile = useMemo(() => {
    return doc.files.find((f) => f.path === activePath) ?? doc.files[0]!;
  }, [activePath, doc.files]);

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

  const handleDeleteFile = useCallback(
    (pathToDelete: string) => {
      if (readOnly || pathToDelete === doc.entryHtml || doc.files.length <= 1) {
        return;
      }
      const remaining = doc.files.filter((f) => f.path !== pathToDelete);
      if (activePath === pathToDelete) {
        setActivePath(doc.entryHtml);
      }
      commitDoc({ ...doc, files: remaining });
    },
    [activePath, commitDoc, doc, readOnly],
  );

  const handleLoadPreset = useCallback(
    (presetId: WebPresetId) => {
      const preset = getWebPreset(presetId);
      setFileError(null);
      setActivePath(preset.document.entryHtml);
      commitDoc(preset.document);
    },
    [commitDoc],
  );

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
                style={{ minHeight: "26px", padding: "0 8px", fontSize: "12px" }}
                onClick={() => setViewportPreset(id)}
              >
                {label}
              </button>
            ))}
          </div>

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
          style={{
            flex: "1 1 auto",
            display: "flex",
            justifyContent: "center",
            alignItems: "stretch",
            padding: viewportPreset === "desktop" ? "0" : "12px",
            background: "var(--oide-surface-sunken)",
            overflow: "auto",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          {/* Zone-4 Opaque-Origin Sandbox: strictly `sandbox="allow-scripts"` WITHOUT `allow-same-origin`! */}
          <iframe
            key={handshake.nonce}
            ref={iframeRef}
            title="Web-Vorschau (Zone-4 Sandbox)"
            src={handshake.iframeUrl}
            sandbox="allow-scripts"
            style={{
              width: VIEWPORT_WIDTHS[viewportPreset],
              maxWidth: "100%",
              height: "100%",
              minHeight: "260px",
              border: viewportPreset === "desktop" ? "0" : "1px solid var(--oide-border-strong)",
              borderRadius: viewportPreset === "desktop" ? "0" : "10px",
              background: "#ffffff",
            }}
          />
        </div>
      </div>
    ),
    [handleRunPreview, handshake.iframeUrl, handshake.nonce, isSplitSlot, runTooltip, sandboxStatus, viewportPreset],
  );

  const renderConsoleTab = useCallback(
    () => (
      <div class="oide-stack">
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
        <div class="oide-card">
          Die Vorschau läuft isoliert in einer Zone-4-Sandbox ohne Zugriff auf Cookies oder Speicher.
          Änderungen im Editor werden automatisch über <code>MessageChannel</code> übertragen.
        </div>
      </div>
    ),
    [doc.entryHtml, doc.files.length, sandboxStatus],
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
        render: renderConsoleTab,
      },
    ],
    [renderConsoleTab, renderPreviewPane],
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
            if (e.currentTarget.value.length > 0) {
              handleLoadPreset(e.currentTarget.value as WebPresetId);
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

      {/* File Tabs */}
      <div class="oide-tabbar-strip">
        <div role="tablist" aria-label="Projektdateien" class="oide-tabs">
          {doc.files.map((file) => {
            const isActive = file.path === effectiveActiveFile.path;
            return (
              <div
                key={file.path}
                style={{ display: "inline-flex", alignItems: "center", gap: "2px", flexShrink: 0 }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  class="oide-tab"
                  onClick={() => setActivePath(file.path)}
                >
                  {file.path}
                </button>
                {!readOnly && file.path !== doc.entryHtml ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                    style={{ width: "22px", minWidth: "22px", height: "22px", minHeight: "22px" }}
                    aria-label={`${file.path} löschen`}
                    onClick={() => handleDeleteFile(file.path)}
                  >
                    <CloseIcon size={11} />
                  </button>
                ) : null}
              </div>
            );
          })}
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
          {...(collab !== undefined ? { collab } : {})}
          {...(fontSizePx !== undefined ? { fontSizePx } : {})}
          {...(wordWrap !== undefined ? { wordWrap } : {})}
          {...(tabSize !== undefined ? { tabSize } : {})}
          onChange={handleEditContent}
          onRunShortcut={handleRunPreview}
          {...(onEditorReady !== undefined ? { onEditorReady } : {})}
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
