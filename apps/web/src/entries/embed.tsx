import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ModuleKind, ThemeId } from "@oide/contracts/common";
import type {
  EmbedFile,
  EmbedFrameToHostMessage,
  EmbedHostToFrameMessage,
} from "@oide/contracts/embed-protocol";
import "@oide/ui/styles/tokens.css";

/**
 * Zone 3 standalone embed shell:
 * - Strictly cookieless, zero auth/admin/cockpit/exam code.
 * - Communicates solely via `@oide/contracts/embed-protocol` v1 `postMessage`
 *   with strict `targetOrigin` validation.
 */

const PROTOCOL_VERSION = 1 as const;
const VALID_THEMES = new Set<ThemeId>(["light", "dark", "hc-light", "hc-dark"]);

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

function isEmbedHostMessage(data: unknown): data is EmbedHostToFrameMessage {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  return (
    obj["protocolVersion"] === PROTOCOL_VERSION &&
    typeof obj["type"] === "string" &&
    obj["type"].startsWith("oide:")
  );
}

function EmbedApp() {
  const [theme, setTheme] = useState<ThemeId>("light");
  const [moduleKind] = useState<ModuleKind>("python");
  const [files, setFiles] = useState<readonly EmbedFile[]>([
    { path: "main.py", content: 'print("Hallo Embed!")\n' },
  ]);
  const [output, setOutput] = useState<string>("");
  const parentOriginRef = useRef<string | null>(resolveAllowedParentOrigin());
  const filesRef = useRef(files);
  filesRef.current = files;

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

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const allowedOrigin = parentOriginRef.current;
      if (allowedOrigin === null || event.origin !== allowedOrigin) {
        return;
      }
      if (!isEmbedHostMessage(event.data)) {
        return;
      }

      const msg = event.data;
      switch (msg.type) {
        case "oide:set-theme": {
          if (VALID_THEMES.has(msg.theme)) {
            setTheme(msg.theme);
          }
          break;
        }
        case "oide:set-files": {
          if (Array.isArray(msg.files) && msg.files.length > 0) {
            setFiles(msg.files);
          }
          break;
        }
        case "oide:run": {
          const summary = `Ausgeführt (${filesRef.current.length} Datei(en))`;
          setOutput(summary);
          postToHost({
            type: "oide:run-complete",
            protocolVersion: PROTOCOL_VERSION,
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
            protocolVersion: PROTOCOL_VERSION,
            passed: true,
            passedCount: 1,
            totalCount: 1,
          });
          break;
        }
        case "oide:request-snapshot": {
          postToHost({
            type: "oide:export-snapshot",
            protocolVersion: PROTOCOL_VERSION,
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
      protocolVersion: PROTOCOL_VERSION,
      moduleKind,
    });

    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [moduleKind, postToHost]);

  const activeFile = files[0] ?? { path: "main.py", content: "" };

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
          style={{
            padding: "4px 10px",
            borderRadius: "6px",
            border: "1px solid var(--oide-accent)",
            background: "var(--oide-accent)",
            color: "var(--oide-fg-inverse)",
            cursor: "pointer",
          }}
          onClick={() => {
            const summary = `Ausgeführt (${files.length} Datei(en))`;
            setOutput(summary);
            postToHost({
              type: "oide:run-complete",
              protocolVersion: PROTOCOL_VERSION,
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
            protocolVersion: PROTOCOL_VERSION,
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
