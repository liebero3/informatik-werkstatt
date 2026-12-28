import { useCallback, useEffect, useState } from "preact/hooks";
import { OIDE_API_PREFIX, type CourseSummary, type ModuleKind } from "@oide/contracts";
import { CheckIcon, HistoryIcon } from "@oide/ui";
import { COLLAB_SUPPORTED_MODULES } from "../collab-modules.js";
import { POLL_REQUEST_TIMEOUT_MS, usePolling } from "../use-polling.js";
import { useLoaded, type Loaded } from "./use-loaded.js";

export type HelpTopicTag =
  | "syntax"
  | "logic"
  | "pointers"
  | "sql"
  | "understanding"
  | "other";

export interface HelpQueueEntryDto {
  readonly id: string;
  readonly courseId: string;
  readonly studentUserId: string;
  readonly studentDisplayName: string;
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  readonly workspaceId?: string;
  readonly workspaceKind?: ModuleKind;
  readonly status: "open" | "claimed" | "resolved";
  readonly claimedByUserId?: string;
  readonly claimedByDisplayName?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HelpClusterAlertDto {
  readonly topicTag: HelpTopicTag;
  readonly count: number;
  readonly messageDe: string;
}

interface HelpQueueResponseDto {
  readonly requests: readonly HelpQueueEntryDto[];
  readonly clusterAlerts: readonly HelpClusterAlertDto[];
}

const EMPTY_QUEUE: HelpQueueResponseDto = { requests: [], clusterAlerts: [] };

const TOPIC_LABELS_DE: Readonly<Record<HelpTopicTag, string>> = {
  syntax: "Syntax",
  logic: "Logik",
  pointers: "Zeiger",
  sql: "SQL",
  understanding: "Verständnis",
  other: "Sonstiges",
};

const FAILURE_DE = "Live-Hilfe-Queue konnte nicht geladen werden";

export interface UseHelpQueueOptions {
  /** Empty: no course is selected or nobody is signed in. */
  readonly courseId: string;
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
}

/** A queue that was empty may have filled up since; nobody can tell while it cannot be loaded. */
function forgetEmptyQueue(
  last: Loaded<HelpQueueResponseDto> | null,
): Loaded<HelpQueueResponseDto> | null {
  return last?.data.requests.length === 0 ? null : last;
}

/** The help requests of a course, kept up to date in every tab of the cockpit. */
export function useHelpQueue({ courseId, sessionExpired, apiFetch }: UseHelpQueueOptions) {
  const [loaded, setLoaded] = useState<Loaded<HelpQueueResponseDto> | null>(null);
  /** The address the last request failed for. */
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url =
    courseId.length > 0
      ? `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/help-requests`
      : null;
  const { data: queue, loading, reload, refresh } = useLoaded({
    loaded,
    setLoaded: useCallback((next: Loaded<HelpQueueResponseDto>) => {
      setLoaded(next);
      setFailedUrl(null);
    }, []),
    apiFetch: useCallback(
      (path: string) => apiFetch(path, { signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) }),
      [apiFetch],
    ),
    url,
    sessionExpired,
    failureDe: FAILURE_DE,
    // Only an answer ends a failure, not the next attempt.
    onError: useCallback(
      (message: string | null) => {
        if (message !== null) {
          setFailedUrl(url);
          setLoaded(forgetEmptyQueue);
        }
      },
      [url],
    ),
  });
  const hasFailed = url !== null && failedUrl === url;
  usePolling(refresh, courseId.length > 0 && !sessionExpired);

  useEffect(() => {
    if (sessionExpired) {
      setLoaded(forgetEmptyQueue);
    }
  }, [sessionExpired]);

  const count = courseId.length === 0 ? 0 : (queue?.requests.length ?? null);

  // Also visible while another browser tab is in front.
  useEffect(() => {
    if (count === null || count === 0) {
      return;
    }
    const title = document.title;
    document.title = `(${count}) ${title}`;
    return () => {
      document.title = title;
    };
  }, [count]);

  return {
    queue,
    /** `null`: not known yet. */
    count,
    hasFailed,
    loading,
    reload,
  };
}

/** What is not known yet must not look like „nobody needs help“. */
export function HelpCountBadge({ count }: { readonly count: number | null }) {
  if (count === null) {
    return <span class="oide-ctrl-badge">Hilferufe gerade nicht bekannt</span>;
  }
  return (
    <span
      class={`oide-ctrl-badge${count > 0 ? " oide-ctrl-badge--warning" : " oide-ctrl-badge--success"}`}
    >
      {count === 0
        ? "Keine offenen Hilferufe"
        : `${count} offene${count === 1 ? "r Hilferuf" : " Hilferufe"}`}
    </span>
  );
}

export interface HelpQueuePanelProps {
  readonly helpQueue: ReturnType<typeof useHelpQueue>;
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly selectedAssignmentTitle?: string | null;
  readonly onOpenAssignment?: () => void;
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (message: string | null) => void;
  readonly onError: (message: string | null) => void;
}

export function HelpQueuePanel({
  helpQueue: { queue, hasFailed, loading, reload },
  courses,
  selectedCourseId,
  onSelectCourse,
  selectedAssignmentTitle,
  onOpenAssignment,
  sessionExpired,
  apiFetch,
  onNotice,
  onError,
}: HelpQueuePanelProps) {
  const { requests, clusterAlerts } = queue ?? EMPTY_QUEUE;
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleUpdateStatus = async (
    requestId: string,
    status: "claimed" | "resolved",
  ) => {
    if (selectedCourseId.length === 0) {
      return;
    }
    setBusyId(requestId);
    onError(null);
    onNotice(null);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/help-requests/${encodeURIComponent(requestId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ status }),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        onError(
          errBody.message ?? `Statuswechsel fehlgeschlagen (HTTP ${res.status})`,
        );
        return;
      }
      await reload();
      onNotice(
        status === "claimed"
          ? "Hilfe-Anfrage übernommen."
          : "Hilfe-Anfrage als erledigt abgeschlossen.",
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-label="Ruhige Live-Hilfe-Queue" class="oide-ctrl-section">
      <div class="oide-ctrl-section-header">
        <div>
          <h2 class="oide-ctrl-heading">Ruhige Live-Hilfe-Queue</h2>
          <p class="oide-ctrl-subtitle">
            Reihenfolge nach Meldung (FIFO) · Kurzlebig im RAM (keine Langzeit-Statistik über
            Meldungen).
          </p>
        </div>

        <div class="oide-ctrl-toolbar">
          <select
            aria-label="Kurs für Live-Hilfe"
            class="oide-select oide-ctrl-select oide-ctrl-touch-select"
            value={selectedCourseId}
            onChange={(e) => onSelectCourse(e.currentTarget.value)}
          >
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            class="oide-btn oide-ctrl-touch-btn"
            disabled={loading || selectedCourseId.length === 0}
            onClick={() => void reload()}
          >
            <HistoryIcon size={14} />
            <span>{loading ? "Lädt…" : "Aktualisieren"}</span>
          </button>
          {onOpenAssignment !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              onClick={onOpenAssignment}
            >
              <span>
                {selectedAssignmentTitle !== undefined &&
                selectedAssignmentTitle !== null &&
                selectedAssignmentTitle.length > 0
                  ? `Zur Aufgabe`
                  : "Zum Unterricht"}
              </span>
            </button>
          ) : null}
        </div>
      </div>

      {selectedAssignmentTitle !== undefined &&
      selectedAssignmentTitle !== null &&
      selectedAssignmentTitle.length > 0 ? (
        <div class="oide-ctrl-context-strip">
          <span class="oide-ctrl-context-label">Aktive Aufgabe:</span>
          <span class="oide-ctrl-context-title">{selectedAssignmentTitle}</span>
        </div>
      ) : null}

      {hasFailed && !sessionExpired ? (
        <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
          <span>{FAILURE_DE}</span>
        </div>
      ) : null}

      {clusterAlerts.length > 0 ? (
        <div
          role="alert"
          aria-live="polite"
          class="oide-ctrl-banner oide-ctrl-banner--warning"
        >
          <strong style={{ fontSize: "14px" }}>
            Sammel-Hinweis ({clusterAlerts.length})
          </strong>
          {clusterAlerts.map((alert) => (
            <div
              key={alert.topicTag}
              class="oide-ctrl-row"
              style={{ justifyContent: "space-between" }}
            >
              <span>{alert.messageDe}</span>
              <span class="oide-ctrl-badge oide-ctrl-badge--warning">
                {alert.count}× {TOPIC_LABELS_DE[alert.topicTag]}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {selectedCourseId.length === 0 ? (
        <div class="oide-ctrl-empty">Bitte zuerst einen Kurs auswählen.</div>
      ) : queue === null ? (
        <div class="oide-ctrl-empty">
          {sessionExpired
            ? "Die Hilfe-Anfragen erscheinen wieder, sobald du angemeldet bist."
            : loading
              ? "Hilfe-Anfragen werden geladen…"
              : "Die Hilfe-Anfragen sind gerade nicht verfügbar."}
        </div>
      ) : requests.length === 0 ? (
        <div class="oide-ctrl-empty">
          Aktuell keine offenen Hilfe-Anfragen in diesem Kurs.
        </div>
      ) : (
        <ol class="oide-ctrl-list">
          {requests.map((entry, idx) => {
            const isClaimed = entry.status === "claimed";
            return (
              <li
                key={entry.id}
                class={`oide-ctrl-list-item${isClaimed ? " oide-ctrl-list-item--accent" : ""}`}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 240px" }}>
                  <div class="oide-ctrl-row">
                    <strong>
                      #{idx + 1} · {entry.studentDisplayName}
                    </strong>
                    <span class="oide-ctrl-badge oide-ctrl-badge--accent">
                      {TOPIC_LABELS_DE[entry.topicTag]}
                    </span>
                    <span
                      class={`oide-ctrl-badge ${isClaimed ? "oide-ctrl-badge--success" : "oide-ctrl-badge--warning"}`}
                    >
                      <span
                        class={`oide-ctrl-dot ${isClaimed ? "oide-ctrl-dot--success" : "oide-ctrl-dot--warning"}`}
                      />
                      {isClaimed
                        ? `Übernommen${entry.claimedByDisplayName ? ` (${entry.claimedByDisplayName})` : ""}`
                        : "Wartet"}
                    </span>
                  </div>
                  {entry.note !== undefined && entry.note.length > 0 ? (
                    <div style={{ fontSize: "13.5px", color: "var(--oide-fg)" }}>
                      {entry.note}
                    </div>
                  ) : null}
                  <div class="oide-ctrl-subtitle" style={{ margin: 0, fontSize: "12px" }}>
                    Gemeldet:{" "}
                    {new Date(entry.createdAt).toLocaleTimeString("de-DE", {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                    {entry.workspaceId !== undefined ? ` · Workspace #${entry.workspaceId}` : ""}
                  </div>
                </div>

                <div class="oide-ctrl-toolbar">
                  {entry.workspaceId !== undefined ? (
                    <a
                      href={`/app/workspace/${encodeURIComponent(entry.workspaceId)}?collab=help`}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="oide-btn oide-ctrl-touch-btn oide-ctrl-link-btn"
                    >
                      {entry.workspaceKind === undefined ||
                      COLLAB_SUPPORTED_MODULES.has(entry.workspaceKind)
                        ? "Live mitarbeiten"
                        : "Ansehen"}
                    </a>
                  ) : null}
                  {!isClaimed ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
                      disabled={busyId === entry.id}
                      onClick={() => void handleUpdateStatus(entry.id, "claimed")}
                    >
                      Übernehmen
                    </button>
                  ) : null}
                  <button
                    type="button"
                    class="oide-btn oide-ctrl-touch-btn"
                    disabled={busyId === entry.id}
                    onClick={() => void handleUpdateStatus(entry.id, "resolved")}
                  >
                    <CheckIcon size={14} />
                    <span>Erledigt</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
