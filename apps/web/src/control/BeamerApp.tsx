import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type BeamerWorkspaceView,
  type RealtimeEvent,
  type RealtimeTopic,
} from "@oide/contracts";
import { FetchSSEClient, type FetchSseStatus } from "@oide/client-core";
import { EyeIcon } from "@oide/ui";
import {
  parseBeamerFragment,
  type BeamerFragmentCredentials,
} from "./beamer-hash.js";
import {
  applyBeamerOptOutEvent,
  applyBeamerSnapshotEvent,
  clearBeamerProjectionState,
  createBeamerFetchGuard,
  createInitialBeamerProjectionState,
  reconcileBeamerWorkspaces,
  resolveBeamerCompareLayout,
  resolveDisplayedWorkspace,
  type BeamerActivePane,
  type BeamerFetchGuard,
  type BeamerProjectionState,
} from "./beamer-view-helpers.js";
import { BeamerSolutionView } from "./BeamerSolutionView.js";
import "./control.css";

/**
 * Zone 2 Dual-Screen `/beamer` view.
 *
 * Security & privacy invariants:
 * - Defaults to `data-theme="hc-light"` (>= 7:1 contrast for classroom beamers).
 * - Reads `#token=oideb_...&topic=beamer:...` into RAM and immediately scrubs `window.location.hash`.
 * - Strictly ZERO PII rendered anywhere (`anonymousLabel` only) and ZERO code execution.
 * - Express `< 200 ms` opt-out: `beamer.optout` and reconnect reconciliation immediately purge
 *   revoked solutions from RAM (single view, dual comparison, paused, sliced, or highlighted).
 */
export function BeamerApp() {
  const [credentials, setCredentials] =
    useState<BeamerFragmentCredentials | null>(null);
  const [projection, setProjection] = useState<BeamerProjectionState>(() =>
    createInitialBeamerProjectionState(),
  );
  const [sseStatus, setSseStatus] = useState<FetchSseStatus>("idle");
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [localActivePane, setLocalActivePane] = useState<BeamerActivePane>("a");
  const [forceSplitOnCompact, setForceSplitOnCompact] =
    useState<boolean>(false);

  const credentialsRef = useRef<BeamerFragmentCredentials | null>(null);
  const fetchGuardRef = useRef<BeamerFetchGuard | null>(null);
  if (fetchGuardRef.current === null) {
    fetchGuardRef.current = createBeamerFetchGuard();
  }

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "hc-light");
  }, []);

  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Extract pairing token from URL fragment into RAM and scrub the address bar immediately.
  useEffect(() => {
    const parsed = parseBeamerFragment(window.location.hash);
    if (window.location.hash.length > 0) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (parsed === null) {
      setProjection((prev) => ({
        ...prev,
        statusMessage:
          "Keine gültige Beamer-Kopplung gefunden. Bitte öffne /beamer über das Lehrer-Cockpit.",
      }));
      return;
    }
    credentialsRef.current = parsed;
    setCredentials(parsed);
    setProjection((prev) => ({
      ...prev,
      statusMessage: "Verbunden. Warte auf projizierte Lösung…",
    }));
  }, []);

  const fetchWorkspaces = useCallback(
    async (token: string): Promise<BeamerWorkspaceView[] | null> => {
      const guard = fetchGuardRef.current!;
      const { seq, signal } = guard.beginFetch();
      let response: Response;
      try {
        response = await fetch(`${OIDE_API_PREFIX}/beamer/workspaces`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          credentials: "omit",
          signal,
        });
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return null;
        }
        throw err;
      }
      if (!guard.isCurrent(seq)) {
        return null;
      }
      if (response.status === 401 || response.status === 403) {
        setProjection(
          clearBeamerProjectionState(
            "Beamer-Sitzung abgelaufen oder nicht mehr berechtigt. Bitte neu über das Cockpit koppeln.",
          ),
        );
        return null;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const list = (await response.json()) as BeamerWorkspaceView[];
      if (!guard.isCurrent(seq)) {
        return null;
      }
      setProjection((prev) => reconcileBeamerWorkspaces(prev, list));
      return list;
    },
    [],
  );

  useEffect(() => {
    if (credentials === null) {
      return;
    }

    let cancelled = false;
    void fetchWorkspaces(credentials.token).catch((err: unknown) => {
      if (!cancelled) {
        setProjection((prev) => ({
          ...prev,
          statusMessage: `Fehler beim Laden der Beamer-Ansicht: ${err instanceof Error ? err.message : "Unbekannt"}`,
        }));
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
          // Reconcile authoritatively on every (re-)open so opt-outs during disconnect
          // are immediately purged even while paused.
          if (status === "open") {
            void fetchWorkspaces(credentials.token).catch(() => {});
          }
        }
      },
      onEvent: (event: RealtimeEvent) => {
        if (cancelled) {
          return;
        }
        if (event.type === "beamer.snapshot") {
          setProjection((prev) => applyBeamerSnapshotEvent(prev, event));
          if (event.activePane !== undefined) {
            setLocalActivePane(event.activePane);
          }
          if (event.compareMode === "toggle") {
            setForceSplitOnCompact(false);
          }
          void fetchWorkspaces(credentials.token).catch(() => {});
          return;
        }
        if (event.type === "beamer.optout" && event.optedOut) {
          // Immediately invalidate any in-flight stale fetch and purge from RAM (< 200 ms guarantee).
          fetchGuardRef.current?.invalidate();
          setProjection((prev) => applyBeamerOptOutEvent(prev, event));
          void fetchWorkspaces(credentials.token).catch(() => {});
        }
      },
    });

    sseClient.connect();

    return () => {
      cancelled = true;
      fetchGuardRef.current?.invalidate();
      void sseClient.disconnect();
    };
  }, [credentials, fetchWorkspaces]);

  const primaryWorkspace = resolveDisplayedWorkspace(
    projection,
    projection.primarySlotId,
  );
  const secondaryWorkspace = resolveDisplayedWorkspace(
    projection,
    projection.secondarySlotId,
  );

  const primaryDisplayLabel =
    projection.primaryLabel ?? primaryWorkspace?.anonymousLabel ?? "Lösung A";
  const secondaryDisplayLabel =
    projection.secondaryLabel ??
    secondaryWorkspace?.anonymousLabel ??
    "Lösung B";

  const hasDualComparison =
    primaryWorkspace !== null && secondaryWorkspace !== null;

  const effectiveLayout = resolveBeamerCompareLayout(
    viewportWidth,
    projection.compareMode,
    primaryWorkspace !== null,
    secondaryWorkspace !== null,
    forceSplitOnCompact,
  );

  const isCompactBeamer = viewportWidth < 1280;

  return (
    <div class="oide-shell" data-theme="hc-light" data-profile="sek2">
      <header class="oide-zone-a oide-beamer-topbar">
        <div class="oide-topbar-inner">
          <div class="oide-topbar-group oide-topbar-left">
            <EyeIcon size={16} />
            <strong class="oide-topbar-title">Plenum-Beamer</strong>
            {projection.paused && effectiveLayout !== "empty" ? (
              <span class="oide-beamer-pill oide-beamer-pill--highlight">
                Pausiert
              </span>
            ) : null}
          </div>

          <div class="oide-topbar-group oide-topbar-right">
            {hasDualComparison ? (
              <div
                class="oide-beamer-switcher"
                role="group"
                aria-label="Ansicht zwischen Lösung A und Lösung B umschalten"
              >
                {effectiveLayout === "toggle" ? (
                  <>
                    <button
                      type="button"
                      class={`oide-btn oide-beamer-switch-btn${localActivePane === "a" ? " oide-btn--primary" : ""}`}
                      aria-pressed={localActivePane === "a"}
                      onClick={() => setLocalActivePane("a")}
                    >
                      {primaryDisplayLabel}
                    </button>
                    <button
                      type="button"
                      class={`oide-btn oide-beamer-switch-btn${localActivePane === "b" ? " oide-btn--primary" : ""}`}
                      aria-pressed={localActivePane === "b"}
                      onClick={() => setLocalActivePane("b")}
                    >
                      {secondaryDisplayLabel}
                    </button>
                    {isCompactBeamer ? (
                      <button
                        type="button"
                        class="oide-btn oide-beamer-switch-btn"
                        onClick={() => setForceSplitOnCompact(true)}
                      >
                        Nebeneinander
                      </button>
                    ) : null}
                  </>
                ) : isCompactBeamer ? (
                  <button
                    type="button"
                    class="oide-btn oide-beamer-switch-btn"
                    onClick={() => setForceSplitOnCompact(false)}
                  >
                    Einzeln umschalten
                  </button>
                ) : null}
              </div>
            ) : null}

            {sseStatus === "reconnecting" || sseStatus === "disconnected" ? (
              <span role="status" class="oide-beamer-pill">
                Verbindung wird wiederhergestellt…
              </span>
            ) : null}
          </div>
        </div>
      </header>

      <main class="oide-beamer-main">
        {effectiveLayout === "split" &&
        primaryWorkspace !== null &&
        secondaryWorkspace !== null ? (
          <div class="oide-beamer-stage">
            <div class="oide-beamer-compare-grid">
              <BeamerSolutionView
                workspace={primaryWorkspace}
                displayLabel={primaryDisplayLabel}
                fontScale={projection.fontScale}
                lineWrap={projection.lineWrap}
                options={projection.primaryOptions}
              />
              <BeamerSolutionView
                workspace={secondaryWorkspace}
                displayLabel={secondaryDisplayLabel}
                fontScale={projection.fontScale}
                lineWrap={projection.lineWrap}
                options={projection.secondaryOptions}
              />
            </div>
          </div>
        ) : effectiveLayout === "toggle" &&
          primaryWorkspace !== null &&
          secondaryWorkspace !== null ? (
          <div class="oide-beamer-stage">
            {localActivePane === "b" ? (
              <BeamerSolutionView
                workspace={secondaryWorkspace}
                displayLabel={secondaryDisplayLabel}
                fontScale={projection.fontScale}
                lineWrap={projection.lineWrap}
                options={projection.secondaryOptions}
              />
            ) : (
              <BeamerSolutionView
                workspace={primaryWorkspace}
                displayLabel={primaryDisplayLabel}
                fontScale={projection.fontScale}
                lineWrap={projection.lineWrap}
                options={projection.primaryOptions}
              />
            )}
          </div>
        ) : effectiveLayout === "single" &&
          (primaryWorkspace !== null || secondaryWorkspace !== null) ? (
          <div class="oide-beamer-stage">
            <BeamerSolutionView
              workspace={(primaryWorkspace ?? secondaryWorkspace)!}
              displayLabel={
                primaryWorkspace !== null
                  ? primaryDisplayLabel
                  : secondaryDisplayLabel
              }
              fontScale={projection.fontScale}
              lineWrap={projection.lineWrap}
              options={
                primaryWorkspace !== null
                  ? projection.primaryOptions
                  : projection.secondaryOptions
              }
            />
          </div>
        ) : (
          <div class="oide-beamer-empty">
            <EyeIcon size={32} />
            <h1 class="oide-beamer-empty-title">Plenum-Beamer bereit</h1>
            <p class="oide-beamer-empty-desc">{projection.statusMessage}</p>
          </div>
        )}
      </main>
    </div>
  );
}
