import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type BeamerWorkspaceView,
  type RealtimeEvent,
  type RealtimeTopic,
} from "@oide/contracts";
import { FetchSSEClient, type FetchSseStatus } from "@oide/client-core";
import { StruktogrammView } from "@oide/edu-modules/struktogramm";
import { parseBeamerFragment, type BeamerFragmentCredentials } from "./beamer-hash.js";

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

  return (
    <div class="oide-shell" data-theme="hc-light" data-profile="sek2">
      <header class="oide-zone-a">
        <div class="oide-topbar-group">
          <strong class="oide-topbar-title">
            Beamer-Ansicht (Anonym · 0 PII)
          </strong>
          {stagedLabel !== null && activeWorkspace !== null ? (
            <span class="oide-badge">{activeWorkspace.anonymousLabel}</span>
          ) : null}
        </div>
        <div class="oide-topbar-group">
          <span>Stream: {sseStatus}</span>
          <span>Freigegebene Lösungen: {workspaces.length}</span>
        </div>
      </header>

      <main style={{ flex: "1 1 auto", minHeight: 0, padding: "24px", overflow: "auto" }}>
        {activeWorkspace !== null && primaryFile !== null ? (
          <section aria-label={activeWorkspace.anonymousLabel} style={{ height: "100%", display: "flex", flexDirection: "column", gap: "12px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h1 style={{ margin: 0, fontSize: "1.5rem" }}>
                {activeWorkspace.anonymousLabel} — {primaryFile.path}
              </h1>
              <span>Modul: {activeWorkspace.moduleKind}</span>
            </div>

            {activeWorkspace.moduleKind === "struktogramm" ? (
              <div style={{ flex: "1 1 auto", minHeight: "420px", border: "2px solid var(--oide-border)" }}>
                <StruktogrammView
                  value={primaryFile.content}
                  theme="hc-light"
                  readOnly
                />
              </div>
            ) : (
              <pre
                class="oide-code"
                style={{
                  margin: 0,
                  padding: "16px",
                  fontSize: "1.15rem",
                  lineHeight: 1.5,
                  border: "2px solid var(--oide-border)",
                  background: "var(--oide-surface)",
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                }}
              >
                {primaryFile.content}
              </pre>
            )}
          </section>
        ) : (
          <div style={{ maxWidth: "640px", margin: "48px auto", textAlign: "center" }}>
            <h1 style={{ fontSize: "1.6rem" }}>Plenum-Beamer bereit</h1>
            <p style={{ fontSize: "1.1rem" }}>{statusMessage}</p>
            {workspaces.length > 0 ? (
              <p>
                Verfügbare anonyme Lösungen:{" "}
                {workspaces.map((ws) => ws.anonymousLabel).join(", ")}
              </p>
            ) : null}
          </div>
        )}
      </main>

      <footer class="oide-zone-e">
        <span>Zone 2 (Beamer · HC Hell ≥ 7:1) · 0 PII · 0 Execution-Worker</span>
        <span>{statusMessage}</span>
      </footer>
    </div>
  );
}
