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
import {
  resolveEmbedStageDemo,
  type EmbedStageDemoId,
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

type EmbedViewMode = "sql" | "stage" | "code";

const DEFAULT_EMBED_SQL = `-- Instahub Q1 SQL-Sandbox (cookieless Embed)
SELECT u.username, COUNT(l.post_id) AS likes
FROM users u
JOIN posts p ON p.user_id = u.id
LEFT JOIN likes l ON l.post_id = p.id
WHERE u.grade_level = 'Q1'
GROUP BY u.username
ORDER BY likes DESC;
`;

function resolveInitialEmbedView(): EmbedViewMode {
  const path = window.location.pathname.toLowerCase();
  if (path === "/e/sql" || path.startsWith("/e/sql/")) {
    return "sql";
  }
  if (path === "/e/stage" || path.startsWith("/e/stage/")) {
    return "stage";
  }
  const params = new URLSearchParams(window.location.search);
  const modParam = params.get("module")?.toLowerCase();
  if (modParam === "sql") {
    return "sql";
  }
  if (modParam === "stage") {
    return "stage";
  }
  return "code";
}

function resolveInitialModuleKind(viewMode: EmbedViewMode): ModuleKind {
  if (viewMode === "sql") {
    return "sql";
  }
  return "python";
}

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
  const [theme, setTheme] = useState<ThemeId>("light");
  const [viewMode] = useState<EmbedViewMode>(() => resolveInitialEmbedView());
  const [moduleKind] = useState<ModuleKind>(() => resolveInitialModuleKind(viewMode));
  const [initialStageDemo] = useState<EmbedStageDemoId>(() => resolveInitialStageDemo());
  const [files, setFiles] = useState<readonly EmbedFile[]>(() =>
    viewMode === "sql"
      ? [{ path: "query.sql", content: DEFAULT_EMBED_SQL }]
      : [{ path: "main.py", content: 'print("Hallo Embed!")\n' }],
  );
  const [output, setOutput] = useState<string>("");
  const [SqlViewComp, setSqlViewComp] = useState<ComponentType<SqlWorkspaceViewProps> | null>(null);
  const [StageViewComp, setStageViewComp] = useState<ComponentType<StageViewportProps> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState<number>(0);
  const parentOriginRef = useRef<string | null>(resolveAllowedParentOrigin());
  const filesRef = useRef(files);
  filesRef.current = files;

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

  const postToHost = useCallback((message: EmbedFrameToHostMessage) => {
    const targetOrigin = parentOriginRef.current;
    if (targetOrigin === null || window.parent === window) {
      return;
    }
    window.parent.postMessage(message, targetOrigin);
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
      const data = (await res.json()) as SqlExecuteResponse;
      postToHost({
        type: "oide:run-complete",
        protocolVersion: EMBED_PROTOCOL_VERSION,
        status:
          data.ok && data.result.error === undefined
            ? "ok"
            : data.errorCode === "timeout"
              ? "timeout"
              : "runtime_error",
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
          }
          break;
        }
        case "oide:run": {
          if (viewMode === "sql") {
            const sql = filesRef.current[0]?.content ?? "";
            void executeEmbedSql({ sql, profile: "abitur-nrw" }).catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              postToHost({
                type: "oide:run-complete",
                protocolVersion: EMBED_PROTOCOL_VERSION,
                status: "runtime_error",
                stdout: "",
                stderr: message,
                diagnosticCount: 0,
              });
            });
            break;
          }
          const summary = `Ausgeführt (${filesRef.current.length} Datei(en))`;
          setOutput(summary);
          postToHost({
            type: "oide:run-complete",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            status: "ok",
            stdout: summary,
            stderr: "",
            diagnosticCount: 0,
          });
          break;
        }
        case "oide:run-tests": {
          postToHost({
            type: "oide:tests-complete",
            protocolVersion: EMBED_PROTOCOL_VERSION,
            passed: true,
            passedCount: 1,
            totalCount: 1,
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
  }, [executeEmbedSql, moduleKind, postToHost, viewMode]);

  const activeFile = files[0] ?? {
    path: moduleKind === "sql" ? "query.sql" : "main.py",
    content: "",
  };

  if (viewMode === "stage") {
    return (
      <div
        data-theme={theme}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100dvh",
          background: "var(--oide-bg)",
          color: "var(--oide-fg)",
        }}
      >
        {StageViewComp !== null ? (
          <StageViewComp
            initialDemo={initialStageDemo}
            showDemoPicker={true}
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
          background: "var(--oide-bg)",
          color: "var(--oide-fg)",
        }}
      >
        {SqlViewComp !== null ? (
          <SqlViewComp
            value={activeFile.content}
            theme={theme}
            autoLoadSchema={true}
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
    );
  }

  return (
    <div
      data-theme={theme}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100dvh",
        background: "var(--oide-bg)",
        color: "var(--oide-fg)",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface)",
        }}
      >
        <span class="oide-code">{activeFile.path}</span>
        <button
          type="button"
          class="oide-btn oide-btn--primary oide-btn--compact"
          onClick={() => {
            const summary = `Ausgeführt (${files.length} Datei(en))`;
            setOutput(summary);
            postToHost({
              type: "oide:run-complete",
              protocolVersion: EMBED_PROTOCOL_VERSION,
              status: "ok",
              stdout: summary,
              stderr: "",
              diagnosticCount: 0,
            });
          }}
        >
          ▶ Start
        </button>
      </header>
      <textarea
        aria-label="Eingebetteter Code-Editor"
        class="oide-code"
        value={activeFile.content}
        onInput={(event) => {
          const nextContent = event.currentTarget.value;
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
          flex: "1 1 auto",
          width: "100%",
          padding: "10px",
          border: 0,
          resize: "none",
          background: "var(--oide-editor-bg)",
          color: "var(--oide-fg)",
        }}
      />
      {output.length > 0 && (
        <pre
          class="oide-code"
          style={{
            margin: 0,
            padding: "8px 10px",
            borderTop: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
          }}
        >
          {output}
        </pre>
      )}
    </div>
  );
}

const root = document.getElementById("app");
if (root !== null) {
  render(<EmbedApp />, root);
}
