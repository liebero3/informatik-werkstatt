import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { OIDE_API_PREFIX, type CourseSummary } from "@oide/contracts";
import { CheckIcon, HistoryIcon } from "@oide/ui";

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

export interface HelpQueuePanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly selectedAssignmentTitle?: string | null;
  readonly onOpenAssignment?: () => void;
  readonly onQueueCountChange?: (count: number) => void;
  /** Nothing is asked for until somebody has signed in again. */
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (message: string | null) => void;
  readonly onError: (message: string | null) => void;
}

export function HelpQueuePanel({
  courses,
  selectedCourseId,
  onSelectCourse,
  selectedAssignmentTitle,
  onOpenAssignment,
  onQueueCountChange,
  sessionExpired,
  apiFetch,
  onNotice,
  onError,
}: HelpQueuePanelProps) {
  const [queue, setQueue] = useState<
    (HelpQueueResponseDto & { readonly courseId: string }) | null
  >(null);
  const isLoaded = queue !== null && queue.courseId === selectedCourseId;
  const { requests, clusterAlerts } = isLoaded ? queue : EMPTY_QUEUE;
  const [loading, setLoading] = useState<boolean>(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Counts courses and sign-ins: an answer to an earlier one is ignored.
  const periodRef = useRef<number>(0);

  const loadQueue = useCallback(
    async (courseId: string) => {
      const period = periodRef.current;
      const isCurrent = () => period === periodRef.current;
      if (courseId.length === 0) {
        onQueueCountChange?.(0);
        return;
      }
      setLoading(true);
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/help-requests`,
        );
        if (!res.ok) {
          throw new Error(
            `Live-Hilfe-Queue konnte nicht geladen werden (HTTP ${res.status})`,
          );
        }
        const data = (await res.json()) as HelpQueueResponseDto;
        if (!isCurrent()) {
          return;
        }
        setQueue({ ...data, courseId });
        onQueueCountChange?.(data.requests.length);
      } catch (err: unknown) {
        if (isCurrent()) {
          onError(
            err instanceof Error
              ? err.message
              : "Fehler beim Laden der Live-Hilfe-Queue",
          );
        }
      } finally {
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [apiFetch, onError, onQueueCountChange],
  );

  // Loads now, then a periodic gentle refresh while Live-Hilfe tab is open (every 5 s)
  useEffect(() => {
    if (sessionExpired) {
      setLoading(false);
      return;
    }
    void loadQueue(selectedCourseId);
    const timer = setInterval(() => {
      void loadQueue(selectedCourseId);
    }, 5_000);
    return () => {
      clearInterval(timer);
      periodRef.current += 1;
    };
  }, [loadQueue, selectedCourseId, sessionExpired]);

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
      await loadQueue(selectedCourseId);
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
            onClick={() => void loadQueue(selectedCourseId)}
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
      ) : !isLoaded ? (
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
                      Live mitarbeiten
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
