import { useCallback, useEffect, useState } from "preact/hooks";
import { OIDE_API_PREFIX, type CourseSummary } from "@oide/contracts";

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
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (message: string | null) => void;
  readonly onError: (message: string | null) => void;
}

export function HelpQueuePanel({
  courses,
  selectedCourseId,
  onSelectCourse,
  apiFetch,
  onNotice,
  onError,
}: HelpQueuePanelProps) {
  const [requests, setRequests] = useState<readonly HelpQueueEntryDto[]>([]);
  const [clusterAlerts, setClusterAlerts] = useState<
    readonly HelpClusterAlertDto[]
  >([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadQueue = useCallback(
    async (courseId: string) => {
      if (courseId.length === 0) {
        setRequests([]);
        setClusterAlerts([]);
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
        setRequests(data.requests);
        setClusterAlerts(data.clusterAlerts);
      } catch (err: unknown) {
        onError(
          err instanceof Error
            ? err.message
            : "Fehler beim Laden der Live-Hilfe-Queue",
        );
      } finally {
        setLoading(false);
      }
    },
    [apiFetch, onError],
  );

  useEffect(() => {
    void loadQueue(selectedCourseId);
  }, [loadQueue, selectedCourseId]);

  // Periodic gentle refresh while Live-Hilfe tab is open (every 5 s)
  useEffect(() => {
    if (selectedCourseId.length === 0) {
      return;
    }
    const timer = setInterval(() => {
      void loadQueue(selectedCourseId);
    }, 5_000);
    return () => clearInterval(timer);
  }, [loadQueue, selectedCourseId]);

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
    <section
      aria-label="Ruhige Live-Hilfe-Queue"
      style={{ display: "flex", flexDirection: "column", gap: "16px" }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <div>
          <h2 style={{ margin: 0 }}>Ruhige Live-Hilfe-Queue</h2>
          <p style={{ margin: "4px 0 0 0", fontSize: "0.85rem", opacity: 0.8 }}>
            Reihenfolge nach Meldung (FIFO) · Kurzlebig im RAM (keine Langzeit-Statistik über Meldungen).
          </p>
        </div>

        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <select
            aria-label="Kurs für Live-Hilfe"
            value={selectedCourseId}
            onChange={(e) => onSelectCourse(e.currentTarget.value)}
            style={{ minHeight: "44px", padding: "0 10px" }}
          >
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            class="oide-btn"
            style={{ minHeight: "44px" }}
            disabled={loading || selectedCourseId.length === 0}
            onClick={() => void loadQueue(selectedCourseId)}
          >
            {loading ? "Lädt…" : "↻ Aktualisieren"}
          </button>
        </div>
      </div>

      {clusterAlerts.length > 0 ? (
        <div
          role="alert"
          aria-live="polite"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "14px 16px",
            borderRadius: "8px",
            border: "2px solid #D55E00",
            background: "#FFF4E5",
            color: "#5C2600",
          }}
        >
          <strong style={{ fontSize: "1rem" }}>
            ▲ Sammel-Hinweis-Alarm ({clusterAlerts.length})
          </strong>
          {clusterAlerts.map((alert) => (
            <div
              key={alert.topicTag}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
              }}
            >
              <span>{alert.messageDe}</span>
              <span
                style={{
                  fontWeight: 700,
                  padding: "2px 10px",
                  borderRadius: "999px",
                  background: "#E69F00",
                  color: "#1F1300",
                  fontSize: "0.85rem",
                }}
              >
                {alert.count}× {TOPIC_LABELS_DE[alert.topicTag]}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {selectedCourseId.length === 0 ? (
        <p style={{ margin: 0 }}>Bitte zuerst einen Kurs auswählen.</p>
      ) : requests.length === 0 ? (
        <div
          style={{
            padding: "20px",
            border: "1px dashed var(--oide-border)",
            borderRadius: "8px",
            textAlign: "center",
            opacity: 0.85,
          }}
        >
          Aktuell keine offenen Hilfe-Anfragen in diesem Kurs.
        </div>
      ) : (
        <ol
          style={{
            listStyle: "none",
            padding: 0,
            margin: 0,
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          {requests.map((entry, idx) => {
            const isClaimed = entry.status === "claimed";
            return (
              <li
                key={entry.id}
                style={{
                  padding: "12px 14px",
                  borderRadius: "8px",
                  border: `1.5px solid ${isClaimed ? "#0072B2" : "var(--oide-border)"}`,
                  background: isClaimed ? "#F0F8FF" : "var(--oide-surface, #fff)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <strong>
                      #{idx + 1} · {entry.studentDisplayName}
                    </strong>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: "#0072B2",
                        color: "#FFFFFF",
                        fontSize: "0.8rem",
                        fontWeight: 600,
                      }}
                    >
                      {TOPIC_LABELS_DE[entry.topicTag]}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: isClaimed ? "#009E73" : "#E69F00",
                        color: isClaimed ? "#FFFFFF" : "#1F1300",
                        fontSize: "0.8rem",
                        fontWeight: 600,
                      }}
                    >
                      {isClaimed
                        ? `● Übernommen${entry.claimedByDisplayName ? ` (${entry.claimedByDisplayName})` : ""}`
                        : "○ Wartet"}
                    </span>
                  </div>
                  {entry.note !== undefined && entry.note.length > 0 ? (
                    <div style={{ fontSize: "0.9rem" }}>{entry.note}</div>
                  ) : null}
                  <div style={{ fontSize: "0.8rem", opacity: 0.75 }}>
                    Gemeldet: {new Date(entry.createdAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}
                    {entry.workspaceId !== undefined ? ` · Workspace #${entry.workspaceId}` : ""}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  {!isClaimed ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary"
                      style={{ minHeight: "44px" }}
                      disabled={busyId === entry.id}
                      onClick={() => void handleUpdateStatus(entry.id, "claimed")}
                    >
                      Übernehmen
                    </button>
                  ) : null}
                  <button
                    type="button"
                    class="oide-btn"
                    style={{ minHeight: "44px" }}
                    disabled={busyId === entry.id}
                    onClick={() => void handleUpdateStatus(entry.id, "resolved")}
                  >
                    ✓ Erledigt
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
