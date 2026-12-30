import { render, type ComponentType } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { OIDE_API_PREFIX, type ModuleKind, type ThemeId } from "@oide/contracts/common";
import type {
  EmbedFile,
  EmbedFrameToHostMessage,
} from "@oide/contracts/embed-protocol";
import type {
  SqlExecuteResponse,
  SqlWorkspaceViewProps,
} from "@oide/edu-modules/sql";
import type { StageViewportProps } from "@oide/edu-modules/stage";
import {
  EMBED_PROTOCOL_VERSION,
  isEmbedHostToFrameMessage,
  isValidEmbedParentMessageEvent,
} from "./embed-protocol-guard.js";

const IS_STATIC_EMBED = import.meta.env.VITE_OIDE_STATIC_MODE === "1";
import {
  EMBED_UNSUPPORTED_RUN_MESSAGE_DE,
  EMBED_UNSUPPORTED_TESTS_MESSAGE_DE,
  LOW_EMBED_MAX_HEIGHT_PX,
  computeExpandedEmbedHeightPx,
  decodeEmbedHashState,
  defaultEmbedFileForModule,
  defaultEmbedFilePathForModule,
  embedNoticeDe,
  embedWorkbenchHref,
  isCompactEmbedHeight,
  isEmbedStageDemoParam,
  resolveEmbedModuleKind,
  resolveEmbedStageDemo,
  resolveEmbedTemplate,
  resolveEmbedViewMode,
  resolveInitialEmbedTheme,
  type EmbedStageDemoId,
  type EmbedViewMode,
} from "./embed-helpers.js";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";

/**
 * Zone 3 standalone embed shell:
 * - Strictly cookieless (`credentials: "omit"`), zero storage, zero auth/admin/cockpit/exam code.
 * - Supports `/e/sql` cookieless interactive SQL sandbox (`POST /api/v2/embed/sql/execute`)
 *   and `/e/stage` cookieless interactive StageViewport (`?demo=turtle|grid|sprite|plot`).
 * - Communicates with host pages solely via `@oide/contracts/embed-protocol` v1 `postMessage`
 *   with strict `event.source === window.parent` and `targetOrigin` validation.
 */

function resolveInitialStageDemo(): EmbedStageDemoId {
  const params = new URLSearchParams(window.location.search);
  return resolveEmbedStageDemo(params.get("demo"));
}

function resolveAllowedParentOrigin(): string | null {
  const params = new URLSearchParams(window.location.search);
  const explicit = params.get("parentOrigin");
  if (explicit !== null) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      return null;
    }
  }
  if (document.referrer) {
    try {
      const refUrl = new URL(document.referrer);
      if (refUrl.protocol === "https:" || refUrl.protocol === "http:") {
        return refUrl.origin;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function EmbedApp() {
  const [theme, setTheme] = useState<ThemeId>(() =>
    resolveInitialEmbedTheme(window.location.search),
  );
  const [requestedViewMode] = useState<EmbedViewMode>(() =>
    resolveEmbedViewMode(window.location.pathname, window.location.search),
  );
  const [moduleKind] = useState<ModuleKind>(() => {
    const hashState = decodeEmbedHashState(window.location.hash);
    if (requestedViewMode === "sql") {
      return "sql";
    }
    return (
      hashState?.moduleKind ??
      resolveEmbedModuleKind(window.location.pathname, window.location.search)
    );
  });
  const [initialStageDemo] = useState<EmbedStageDemoId>(() => resolveInitialStageDemo());
  const [template] = useState<string | null>(() => resolveEmbedTemplate(window.location.search));
  const [hostFiles] = useState<readonly EmbedFile[] | null>(
    () => decodeEmbedHashState(window.location.hash)?.files ?? null,
  );
  const [hasHostFiles, setHasHostFiles] = useState<boolean>(hostFiles !== null);
  // The stage only plays its built-in demos: code from the host page must stay readable instead,
  // and a demo nobody asked for must not pass for the requested template.
  const [showsStageDemo] = useState<boolean>(
    () =>
      template === null ||
      isEmbedStageDemoParam(new URLSearchParams(window.location.search).get("demo")),
  );
  const viewMode: EmbedViewMode =
    requestedViewMode === "stage" && (hasHostFiles || !showsStageDemo) ? "code" : requestedViewMode;
  const [files, setFiles] = useState<readonly EmbedFile[]>(() => {
    if (hostFiles !== null) {
      return hostFiles;
    }
    const starter = defaultEmbedFileForModule(moduleKind);
    // Never pass the generic starter off as the requested template (SQL keeps its sandbox query).
    return [template !== null && viewMode === "code" ? { ...starter, content: "" } : starter];
  });
  const [output, setOutput] = useState<string>("");
  const [SqlViewComp, setSqlViewComp] = useState<ComponentType<SqlWorkspaceViewProps> | null>(null);
  const [StageViewComp, setStageViewComp] = useState<ComponentType<StageViewportProps> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState<number>(0);
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerHeight : 420,
  );
  const [isExpanded, setIsExpanded] = useState<boolean>(false);
  const [codeCompactPane, setCodeCompactPane] = useState<"editor" | "result">("editor");
  const [sqlExternalRunSeq, setSqlExternalRunSeq] = useState<number>(0);
  const initialHeightRef = useRef<number>(
    typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 420,
  );
  const codeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savedSelectionRef = useRef<{ readonly start: number; readonly end: number }>({
    start: 0,
    end: 0,
  });
  const parentOriginRef = useRef<string | null>(resolveAllowedParentOrigin());
  const filesRef = useRef(files);
  filesRef.current = files;

  useEffect(() => {
    const onResize = () => {
      if (typeof window !== "undefined") {
        setViewportHeight(window.innerHeight);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (viewMode !== "sql" && viewMode !== "stage") {
      return;
    }
    let cancelled = false;
    setLoadError(null);
    if (viewMode === "sql") {
      void import("@oide/edu-modules/sql")
        .then((mod) => {
          if (!cancelled) {
            setSqlViewComp(() => mod.SqlWorkspaceView);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setLoadError("SQL-Ansicht konnte nicht geladen werden.");
          }
        });
    } else {
      void import("@oide/edu-modules/stage")
        .then((mod) => {
          if (!cancelled) {
            setStageViewComp(() => mod.StageViewport);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setLoadError("Grafik-Bühne konnte nicht geladen werden.");
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [loadAttempt, viewMode]);

  const postRawToHost = useCallback((message: Record<string, unknown>) => {
    const targetOrigin = parentOriginRef.current;
    if (targetOrigin === null || window.parent === window) {
      return;
    }
    window.parent.postMessage(message, targetOrigin);
  }, []);

  const postToHost = useCallback(
    (message: EmbedFrameToHostMessage) => {
      postRawToHost(message);
    },
    [postRawToHost],
  );

  const handleToggleExpand = useCallback(() => {
    const next = !isExpanded;
    setIsExpanded(next);
    const targetHeight = next
      ? computeExpandedEmbedHeightPx(
          initialHeightRef.current,
          typeof window !== "undefined" ? window.screen?.availHeight : undefined,
        )
      : initialHeightRef.current;
    postToHost({
      type: "oide:resize",
      protocolVersion: EMBED_PROTOCOL_VERSION,
      heightPx: targetHeight,
    });
    postRawToHost({
      type: "oide:expand",
      protocolVersion: EMBED_PROTOCOL_VERSION,
      expanded: next,
      heightPx: targetHeight,
    });
  }, [isExpanded, postRawToHost, postToHost]);

  const handleReturnFocusToHost = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
    postRawToHost({
      type: "oide:focus-host",
      protocolVersion: EMBED_PROTOCOL_VERSION,
    });
  }, [postRawToHost]);

  const handleCodeBackToEditor = useCallback(() => {
    setCodeCompactPane("editor");
    const restore = () => {
      const ta = codeTextareaRef.current;
      if (ta !== null) {
        ta.focus();
        ta.setSelectionRange(savedSelectionRef.current.start, savedSelectionRef.current.end);
      }
    };
    if (typeof requestAnimationFrame !== "undefined") {
      requestAnimationFrame(restore);
    } else {
      restore();
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const executeEmbedSql = useCallback(
    async ({
      sql,
      profile,
    }: {
      readonly sql: string;
      readonly profile: "abitur-nrw" | "sqlite-standard";
    }): Promise<SqlExecuteResponse> => {
      let data: SqlExecuteResponse;
      if (IS_STATIC_EMBED) {
        const { executeStaticSql } = await import("./static-sql.js");
        data = await executeStaticSql({
          sql,
          profile,
          dataset: "instahub",
        });
      } else {
        const res = await fetch(`${OIDE_API_PREFIX}/embed/sql/execute`, {
          method: "POST",
          credentials: "omit",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            sql,
            profile,
            dataset: "instahub",
          }),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        data = (await res.json()) as SqlExecuteResponse;
      }
      postToHost({
        type: "oide:run-complete",
        protocolVersion: EMBED_PROTOCOL_VERSION,
        status:
          data.ok && data.result.error === undefined
            ? "ok"
            : data.errorCode === "timeout"
              ? "timeout"
              : "runtime_error",
        executed: true,
        stdout: `${data.result.rowCount} Zeile(n)`,
        stderr: data.result.error ?? "",
        diagnosticCount: data.profileDiagnostics.length,
      });
      return data;
    },
    [postToHost],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const allowedOrigin = parentOriginRef.current;
      if (!isValidEmbedParentMessageEvent(event, window, allowedOrigin)) {
        return;
      }
      if (!isEmbedHostToFrameMessage(event.data)) {
        return;
      }

      const msg = event.data;
      switch (msg.type) {
        case "oide:set-theme": {
          setTheme(msg.theme);
          break;
        }
        case "oide:set-files": {
          if (msg.files.length > 0) {
            setFiles(msg.files);
            setHasHostFiles(true);
          }
          break;
        }
        case "oide:run": {
          if (requestedViewMode === "sql") {
            setSqlExternalRunSeq((prev) => prev + 1);
            break;
          }
          setOutput(EMBED_UNSUPPORTED_RUN_MESSAGE_DE);
          setCodeCompactPane("result");
          postToHost({
            type: "oide:run-complete",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            status: "unsupported",
            executed: false,
            stdout: "",
            stderr: EMBED_UNSUPPORTED_RUN_MESSAGE_DE,
            diagnosticCount: 0,
          });
          break;
        }
        case "oide:run-tests": {
          setOutput(EMBED_UNSUPPORTED_TESTS_MESSAGE_DE);
          setCodeCompactPane("result");
          postToHost({
            type: "oide:tests-complete",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            passed: false,
            passedCount: 0,
            totalCount: 0,
            status: "unsupported",
            executed: false,
            message: EMBED_UNSUPPORTED_TESTS_MESSAGE_DE,
          });
          break;
        }
        case "oide:request-snapshot": {
          postToHost({
            type: "oide:export-snapshot",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            moduleKind,
            files: [...filesRef.current],
          });
          break;
        }
      }
    };

    window.addEventListener("message", onMessage);
    postToHost({
      type: "oide:ready",
      protocolVersion: EMBED_PROTOCOL_VERSION,
      moduleKind,
    });

    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [executeEmbedSql, moduleKind, postToHost, requestedViewMode]);

  const activeFile = files[0] ?? {
    path: defaultEmbedFilePathForModule(moduleKind),
    content: "",
  };
  const isCompactHeight = isCompactEmbedHeight(viewportHeight);

  const notice = embedNoticeDe(template, requestedViewMode, moduleKind, hasHostFiles);
  const showCodeView = viewMode === "code" && (notice === null || hasHostFiles);
  const showFrameLabel = viewportHeight > LOW_EMBED_MAX_HEIGHT_PX && (viewMode !== "code" || showCodeView);

  const workbenchHref = IS_STATIC_EMBED
    ? template !== null
      ? "./index.html"
      : `./index.html#/werkstatt/${moduleKind}`
    : embedWorkbenchHref(template, moduleKind);

  const workbenchLink = (
    <a
      class="oide-btn oide-btn--compact"
      href={workbenchHref}
      target="_blank"
      rel="noopener"
      style={{ textDecoration: "none" }}
    >
      In der Werkbank öffnen
    </a>
  );

  const embedNotice =
    notice !== null ? (
      <div
        role="note"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px 10px",
          padding: "6px 8px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          fontSize: "13px",
          overflowWrap: "anywhere",
          flexShrink: 0,
        }}
      >
        <span>{notice}</span>
        {showCodeView ? null : workbenchLink}
      </div>
    ) : null;

  const embedFrameBar = (
    <div
      role="toolbar"
      aria-label="Einbettungs-Steuerung"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          handleReturnFocusToHost();
        }
      }}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: showFrameLabel ? "space-between" : "flex-end",
        gap: "6px",
        padding: "4px 8px",
        borderBottom: "1px solid var(--oide-border)",
        background: "var(--oide-surface-raised)",
        fontSize: "12px",
        flexShrink: 0,
      }}
    >
      {showFrameLabel ? (
        <span class="oide-code" style={{ color: "var(--oide-fg-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {viewMode === "stage" ? "Bühne" : activeFile.path}
        </span>
      ) : null}
      <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
        <button
          type="button"
          class={`oide-btn oide-btn--compact${isExpanded ? " oide-btn--primary" : ""}`}
          aria-pressed={isExpanded}
          onClick={handleToggleExpand}
        >
          {isExpanded ? "Verkleinern" : "Arbeitsfläche vergrößern"}
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          title="Tastaturfokus zurück zur Lernseite geben (Escape)"
          onClick={handleReturnFocusToHost}
        >
          Fokus zurück zur Seite
        </button>
      </div>
    </div>
  );

  if (viewMode === "stage") {
    return (
      <div
        data-theme={theme}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100dvh",
          minHeight: 0,
          background: "var(--oide-bg)",
          color: "var(--oide-fg)",
        }}
      >
        {embedFrameBar}
        {embedNotice}
        <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0 }}>
          {StageViewComp !== null ? (
            <StageViewComp
              initialDemo={initialStageDemo}
              showDemoPicker={true}
              compactControls={isCompactHeight}
              ariaLabel="Eingebettete Grafik-Bühne"
            />
          ) : loadError !== null ? (
            <div role="alert" style={{ padding: "16px", display: "flex", gap: "10px", alignItems: "center" }}>
              <span>{loadError}</span>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={() => setLoadAttempt((prev) => prev + 1)}
              >
                Erneut versuchen
              </button>
            </div>
          ) : (
            <div role="status" aria-busy="true" style={{ padding: "16px", color: "var(--oide-fg-muted)" }}>
              Grafik-Bühne wird geladen…
            </div>
          )}
        </div>
      </div>
    );
  }

  if (viewMode === "sql") {
    return (
      <div
        data-theme={theme}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100dvh",
          minHeight: 0,
          background: "var(--oide-bg)",
          color: "var(--oide-fg)",
        }}
      >
        {embedFrameBar}
        {embedNotice}
        <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0 }}>
          {SqlViewComp !== null ? (
            <SqlViewComp
              value={activeFile.content}
              theme={theme}
              autoLoadSchema={true}
              compactEmbed={isCompactHeight}
              externalRunSeq={sqlExternalRunSeq}
              onChange={(nextContent) => {
                setFiles((prev) => [
                  { path: activeFile.path, content: nextContent },
                  ...prev.slice(1),
                ]);
                postToHost({
                  type: "oide:state-changed",
                  protocolVersion: EMBED_PROTOCOL_VERSION,
                  dirty: true,
                });
              }}
              onExecute={executeEmbedSql}
            />
          ) : loadError !== null ? (
            <div role="alert" style={{ padding: "16px", display: "flex", gap: "10px", alignItems: "center" }}>
              <span>{loadError}</span>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={() => setLoadAttempt((prev) => prev + 1)}
              >
                Erneut versuchen
              </button>
            </div>
          ) : (
            <div role="status" aria-busy="true" style={{ padding: "16px", color: "var(--oide-fg-muted)" }}>
              SQL-Werkstatt wird geladen…
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!showCodeView) {
    return (
      <div
        data-theme={theme}
        style={{
          minHeight: "100dvh",
          background: "var(--oide-bg)",
          color: "var(--oide-fg)",
        }}
      >
        {embedNotice}
        {embedFrameBar}
      </div>
    );
  }

  const showCodeEditor = !isCompactHeight || codeCompactPane === "editor";
  const showCodeOutput = !isCompactHeight ? output.length > 0 : codeCompactPane === "result";

  return (
    <div
      data-theme={theme}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100dvh",
        minHeight: 0,
        background: "var(--oide-bg)",
        color: "var(--oide-fg)",
      }}
    >
      {embedFrameBar}
      {embedNotice}
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "6px",
          padding: "4px 8px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface)",
        }}
      >
        {isCompactHeight ? (
          <div
            role="tablist"
            aria-label="Ansicht in kompakter Einbettung"
            style={{ display: "inline-flex", gap: "4px" }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={codeCompactPane === "editor"}
              class={`oide-btn oide-btn--compact${codeCompactPane === "editor" ? " oide-btn--primary" : ""}`}
              onClick={handleCodeBackToEditor}
            >
              Editor
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={codeCompactPane === "result"}
              class={`oide-btn oide-btn--compact${codeCompactPane === "result" ? " oide-btn--primary" : ""}`}
              onClick={() => setCodeCompactPane("result")}
            >
              Ergebnis
            </button>
          </div>
        ) : (
          <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
            {EMBED_UNSUPPORTED_RUN_MESSAGE_DE}
          </span>
        )}
        {workbenchLink}
      </header>
      <textarea
        ref={codeTextareaRef}
        aria-label="Eingebetteter Code-Editor"
        class="oide-code"
        value={activeFile.content}
        onSelect={(event) => {
          savedSelectionRef.current = {
            start: event.currentTarget.selectionStart ?? 0,
            end: event.currentTarget.selectionEnd ?? 0,
          };
        }}
        onInput={(event) => {
          const nextContent = event.currentTarget.value;
          savedSelectionRef.current = {
            start: event.currentTarget.selectionStart ?? nextContent.length,
            end: event.currentTarget.selectionEnd ?? nextContent.length,
          };
          setFiles((prev) => [
            { path: activeFile.path, content: nextContent },
            ...prev.slice(1),
          ]);
          postToHost({
            type: "oide:state-changed",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            dirty: true,
          });
        }}
        style={{
          display: showCodeEditor ? "block" : "none",
          flex: "1 1 auto",
          width: "100%",
          minHeight: 0,
          padding: "10px",
          border: 0,
          resize: "none",
          background: "var(--oide-editor-bg)",
          color: "var(--oide-fg)",
        }}
      />
      {showCodeOutput ? (
        <div
          style={{
            flex: isCompactHeight ? "1 1 auto" : "0 0 auto",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            padding: "8px 10px",
            borderTop: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
            overflow: "auto",
          }}
        >
          {isCompactHeight ? (
            <div>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleCodeBackToEditor}
              >
                ← Zurück zum Code
              </button>
            </div>
          ) : null}
          <pre class="oide-code" style={{ margin: 0, whiteSpace: "pre-wrap" }}>
            {output.length > 0 ? output : EMBED_UNSUPPORTED_RUN_MESSAGE_DE}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

const root = document.getElementById("app");
if (root !== null) {
  render(<EmbedApp />, root);
}
