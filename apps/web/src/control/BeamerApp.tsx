import type { ComponentType } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type BeamerWorkspaceView,
  type RealtimeEvent,
  type RealtimeTopic,
} from "@oide/contracts";
import { FetchSSEClient, type FetchSseStatus } from "@oide/client-core";
import { EyeIcon } from "@oide/ui";
import type { StruktogrammRendererProps } from "@oide/edu-modules/struktogramm/renderer";
import { parseBeamerFragment, type BeamerFragmentCredentials } from "./beamer-hash.js";
import "./control.css";

let cachedStruktogrammRenderer: ComponentType<StruktogrammRendererProps> | null = null;
let struktogrammRendererPromise: Promise<ComponentType<StruktogrammRendererProps>> | null = null;

function loadStruktogrammRenderer(): Promise<ComponentType<StruktogrammRendererProps>> {
  if (cachedStruktogrammRenderer !== null) {
    return Promise.resolve(cachedStruktogrammRenderer);
  }
  if (struktogrammRendererPromise === null) {
    struktogrammRendererPromise = import("@oide/edu-modules/struktogramm/renderer")
      .then((mod) => {
        cachedStruktogrammRenderer = mod.StruktogrammRenderer;
        return mod.StruktogrammRenderer;
      })
      .catch((err: unknown) => {
        struktogrammRendererPromise = null;
        throw err;
      });
  }
  return struktogrammRendererPromise;
}

/**
 * Zone 2 Dual-Screen `/beamer` view.
 *
 * Security & privacy invariants:
 * - Defaults to `data-theme="hc-light"` (>= 7:1 contrast for classroom beamers).
 * - Reads `#token=oideb_...&topic=beamer:...` into RAM and immediately scrubs `window.location.hash`.
 * - Strictly ZERO PII rendered anywhere (`anonymousLabel` only).
 * - Express `< 200 ms` opt-out: `beamer.optout` immediately removes the workspace and blanks the stage.
 */
export function BeamerApp() {
  const [credentials, setCredentials] = useState<BeamerFragmentCredentials | null>(null);
  const [workspaces, setWorkspaces] = useState<readonly BeamerWorkspaceView[]>([]);
  const [stagedSlotId, setStagedSlotId] = useState<string | null>(null);
  const [stagedLabel, setStagedLabel] = useState<string | null>(null);
  const [sseStatus, setSseStatus] = useState<FetchSseStatus>("idle");
  const [statusMessage, setStatusMessage] = useState<string>(
    "Warte auf Kopplung aus dem Lehrer-Cockpit…",
  );
  const [StruktogrammRendererComp, setStruktogrammRendererComp] = useState<
    ComponentType<StruktogrammRendererProps> | null
  >(() => cachedStruktogrammRenderer);
  const [rendererError, setRendererError] = useState<string | null>(null);

  const credentialsRef = useRef<BeamerFragmentCredentials | null>(null);
  const stagedSlotIdRef = useRef<string | null>(null);
  stagedSlotIdRef.current = stagedSlotId;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "hc-light");
  }, []);

  // Extract pairing token from URL fragment into RAM and scrub the address bar immediately.
  useEffect(() => {
    const parsed = parseBeamerFragment(window.location.hash);
    if (window.location.hash.length > 0) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (parsed === null) {
      setStatusMessage(
        "Keine gültige Beamer-Kopplung gefunden. Bitte öffne /beamer über das Lehrer-Cockpit.",
      );
      return;
    }
    credentialsRef.current = parsed;
    setCredentials(parsed);
    setStatusMessage("Verbunden. Warte auf projizierte Lösung…");
  }, []);

  const fetchWorkspaces = useCallback(async (token: string): Promise<BeamerWorkspaceView[]> => {
    const response = await fetch(`${OIDE_API_PREFIX}/beamer/workspaces`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      credentials: "omit",
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const list = (await response.json()) as BeamerWorkspaceView[];
    setWorkspaces(list);
    return list;
  }, []);

  useEffect(() => {
    if (credentials === null) {
      return;
    }

    let cancelled = false;
    void fetchWorkspaces(credentials.token).catch((err: unknown) => {
      if (!cancelled) {
        setStatusMessage(
          `Fehler beim Laden der Beamer-Ansicht: ${err instanceof Error ? err.message : "Unbekannt"}`,
        );
      }
    });

    const sseClient = new FetchSSEClient({
      topics: [credentials.topic as RealtimeTopic],
      getHeaders: () => ({
        Authorization: `Bearer ${credentials.token}`,
      }),
      getCredentialsMode: () => "omit",
      onStatusChange: (status) => {
        if (!cancelled) {
          setSseStatus(status);
        }
      },
      onEvent: (event: RealtimeEvent) => {
        if (cancelled) {
          return;
        }
        if (event.type === "beamer.snapshot") {
          setStagedSlotId(event.slotId);
          setStagedLabel(event.anonymousLabel);
          setStatusMessage(`Projiziert: ${event.anonymousLabel}`);
          void fetchWorkspaces(credentials.token).catch(() => {});
          return;
        }
        if (event.type === "beamer.optout" && event.optedOut) {
          const matchingSlot = event.slotId ?? `slot-${event.workspaceId}`;
          // Immediate RAM removal & blanking (< 200 ms express opt-out guarantee).
          setWorkspaces((prev) => prev.filter((item) => item.slotId !== matchingSlot));
          if (
            stagedSlotIdRef.current !== null &&
            (event.slotId === undefined || stagedSlotIdRef.current === matchingSlot)
          ) {
            setStagedSlotId(null);
            setStagedLabel(null);
            setStatusMessage("Projektion ausgeblendet (Beamer-Schutz aktiviert).");
          }
          void fetchWorkspaces(credentials.token).catch(() => {});
        }
      },
    });

    sseClient.connect();

    return () => {
      cancelled = true;
      void sseClient.disconnect();
    };
  }, [credentials, fetchWorkspaces]);

  const activeWorkspace =
    stagedSlotId !== null
      ? (workspaces.find((ws) => ws.slotId === stagedSlotId) ??
          (stagedLabel !== null
            ? workspaces.find((ws) => ws.anonymousLabel === stagedLabel)
            : undefined) ??
          null)
      : null;

  const primaryFile = activeWorkspace?.files[0] ?? null;
  const needsStruktogrammRenderer = activeWorkspace?.moduleKind === "struktogramm";

  useEffect(() => {
    if (!needsStruktogrammRenderer || StruktogrammRendererComp !== null) {
      return;
    }
    let cancelled = false;
    setRendererError(null);
    void loadStruktogrammRenderer()
      .then((comp) => {
        if (!cancelled) {
          setStruktogrammRendererComp(() => comp);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRendererError("Struktogramm-Ansicht konnte nicht geladen werden.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [needsStruktogrammRenderer, StruktogrammRendererComp]);

  const codeLines = useMemo(() => {
    if (primaryFile === null) {
      return [];
    }
    return primaryFile.content.split(/\r?\n/);
  }, [primaryFile]);

  return (
    <div class="oide-shell" data-theme="hc-light" data-profile="sek2">
      <header class="oide-zone-a">
        <div class="oide-topbar-inner">
          <div class="oide-topbar-group oide-topbar-left">
            <EyeIcon size={16} />
            <strong class="oide-topbar-title">Beamer-Ansicht (Anonym · 0 PII)</strong>
            {stagedLabel !== null && activeWorkspace !== null ? (
              <span class="oide-beamer-pill">{activeWorkspace.anonymousLabel}</span>
            ) : null}
          </div>
          <div class="oide-topbar-group oide-topbar-right" style={{ fontSize: "13px", fontWeight: 600 }}>
            <span>Stream: {sseStatus}</span>
            <span class="oide-ctrl-hide-xs">·</span>
            <span class="oide-ctrl-hide-xs">Lösungen: {workspaces.length}</span>
          </div>
        </div>
      </header>

      <main class="oide-beamer-main">
        {activeWorkspace !== null && primaryFile !== null ? (
          <section aria-label={activeWorkspace.anonymousLabel} class="oide-beamer-stage">
            <div class="oide-beamer-stage-header">
              <h1 class="oide-beamer-title">
                {activeWorkspace.anonymousLabel} — {primaryFile.path}
              </h1>
              <span class="oide-beamer-pill">{activeWorkspace.moduleKind}</span>
            </div>

            {activeWorkspace.moduleKind === "struktogramm" ? (
              <div class="oide-beamer-diagram-frame">
                {StruktogrammRendererComp !== null ? (
                  <StruktogrammRendererComp
                    value={primaryFile.content}
                    theme="hc-light"
                  />
                ) : rendererError !== null ? (
                  <p role="alert" style={{ padding: "16px", margin: 0 }}>
                    {rendererError}
                  </p>
                ) : (
                  <p role="status" aria-busy="true" style={{ padding: "16px", margin: 0 }}>
                    Struktogramm-Ansicht wird geladen…
                  </p>
                )}
              </div>
            ) : (
              <div class="oide-beamer-code-frame">
                <pre class="oide-beamer-code">
                  {codeLines.map((line, idx) => (
                    <div key={idx} class="oide-beamer-code-line">
                      <span class="oide-beamer-code-ln">{idx + 1}</span>
                      <span>{line}</span>
                    </div>
                  ))}
                </pre>
              </div>
            )}
          </section>
        ) : (
          <div class="oide-beamer-empty">
            <EyeIcon size={32} />
            <h1 class="oide-beamer-empty-title">Plenum-Beamer bereit</h1>
            <p class="oide-beamer-empty-desc">{statusMessage}</p>
            {workspaces.length > 0 ? (
              <div class="oide-ctrl-toolbar" style={{ justifyContent: "center", marginTop: "6px" }}>
                {workspaces.map((ws) => (
                  <span key={ws.slotId} class="oide-beamer-pill">
                    {ws.anonymousLabel}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </main>

      <footer class="oide-zone-e">
        <div class="oide-statusbar-left">
          <span>Zone 2 (Beamer · HC Hell ≥ 7:1)</span>
          <span class="oide-statusbar-secondary">· 0 PII · 0 Execution-Worker</span>
        </div>
        <div class="oide-statusbar-right">
          <span>{statusMessage}</span>
        </div>
      </footer>
    </div>
  );
}
