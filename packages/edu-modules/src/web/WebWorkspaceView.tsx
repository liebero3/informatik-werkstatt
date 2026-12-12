import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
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
  /** Optional Zone-4 sandbox bootstrap URL or relative path. @default "/sandbox.html" */
  readonly sandboxUrl?: string;
  readonly onChange?: (nextSource: string) => void;
}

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
  readOnly = false,
  sandboxUrl = "/sandbox.html",
  onChange,
}: WebWorkspaceViewProps) {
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
  const [sandboxStatus, setSandboxStatus] = useState<"connecting" | "ready">("connecting");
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

    const onMessage = (event: MessageEvent<unknown>): void => {
      const iframeWin = iframeRef.current?.contentWindow ?? null;
      if (!handshake.acceptReadyEvent(event, iframeWin)) {
        return;
      }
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

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(300px, 1fr) minmax(300px, 1fr)",
        height: "100%",
        minHeight: "420px",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Left Pane: Multi-File Web Editor */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          borderRight: "1px solid var(--oide-border)",
          overflow: "hidden",
        }}
      >
        {/* Preset & File Controls */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            padding: "8px 10px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
          }}
        >
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
            <span>Vorlage:</span>
            <select
              aria-label="Web-Vorlage auswählen"
              disabled={readOnly}
              value={WEB_PRESETS.find((p) => p.document.meta?.title === doc.meta?.title)?.id ?? ""}
              onChange={(e) => {
                if (e.currentTarget.value.length > 0) {
                  handleLoadPreset(e.currentTarget.value as WebPresetId);
                }
              }}
            >
              <option value="">Benutzerdefiniert</option>
              {WEB_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.labelDe}
                </option>
              ))}
            </select>
          </label>

          {!readOnly ? (
            <div style={{ display: "inline-flex", gap: "4px", marginLeft: "auto" }}>
              <input
                type="text"
                aria-label="Neuer Dateiname"
                placeholder="z. B. extra.css"
                value={newFileName}
                onInput={(e) => setNewFileName(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddFile();
                  }
                }}
                style={{
                  width: "120px",
                  padding: "4px 6px",
                  borderRadius: "4px",
                  border: "1px solid var(--oide-border)",
                  background: "var(--oide-surface)",
                  color: "var(--oide-fg)",
                  fontSize: "0.82rem",
                }}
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
            style={{
              padding: "6px 10px",
              background: "#fef2f2",
              color: "#991b1b",
              fontSize: "0.82rem",
              borderBottom: "1px solid var(--oide-border)",
            }}
          >
            {fileError ?? `Ungültiges Web-Projekt (${parsed.error}) — Standard-Vorlage geladen.`}
          </div>
        ) : null}

        {/* File Tabs */}
        <div
          role="tablist"
          aria-label="Projektdateien"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "4px",
            padding: "6px 8px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface)",
          }}
        >
          {doc.files.map((file) => {
            const isActive = file.path === effectiveActiveFile.path;
            return (
              <div
                key={file.path}
                style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  class={`oide-btn oide-btn--compact${isActive ? " oide-btn--primary" : ""}`}
                  onClick={() => setActivePath(file.path)}
                >
                  {file.path}
                </button>
                {!readOnly && file.path !== doc.entryHtml ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    aria-label={`${file.path} löschen`}
                    onClick={() => handleDeleteFile(file.path)}
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* Source Editor */}
        <textarea
          aria-label={`Quelltext von ${effectiveActiveFile.path}`}
          class="oide-code"
          spellcheck={false}
          readOnly={readOnly}
          value={effectiveActiveFile.content}
          onInput={(e) => handleEditContent(e.currentTarget.value)}
          style={{
            flex: "1 1 auto",
            width: "100%",
            resize: "none",
            border: 0,
            padding: "12px",
            background: "var(--oide-surface)",
            color: "var(--oide-fg)",
            fontSize: "0.9rem",
            lineHeight: 1.5,
            outline: "none",
            boxSizing: "border-box",
          }}
        />
      </div>

      {/* Right Pane: Zone-4 Opaque-Origin Sandbox Preview */}
      <div style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div
          role="toolbar"
          aria-label="Vorschau-Steuerung"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            padding: "8px 10px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
          }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            onClick={() => sendRenderToSandbox(doc)}
          >
            ▶ Ausführen / Neu laden
          </button>

          <div style={{ display: "inline-flex", gap: "4px" }} role="group" aria-label="Gerätegröße">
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
                class={`oide-btn oide-btn--compact${viewportPreset === id ? " oide-btn--primary" : ""}`}
                aria-pressed={viewportPreset === id}
                onClick={() => setViewportPreset(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <span style={{ marginLeft: "auto", fontSize: "0.8rem", opacity: 0.78 }}>
            {sandboxStatus === "ready" ? "Zone-4 Sandbox bereit" : "Verbinde Sandbox…"}
          </span>
        </div>

        <div
          style={{
            flex: "1 1 auto",
            display: "flex",
            justifyContent: "center",
            alignItems: "stretch",
            padding: viewportPreset === "desktop" ? "0" : "12px",
            background: "#e2e8f0",
            overflow: "auto",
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
              minHeight: "320px",
              border: viewportPreset === "desktop" ? "0" : "1px solid #94a3b8",
              borderRadius: viewportPreset === "desktop" ? "0" : "10px",
              background: "#ffffff",
            }}
          />
        </div>
      </div>
    </div>
  );
}
