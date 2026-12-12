import { useCallback, useEffect, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type CourseSummary,
  type ModuleKind,
} from "@oide/contracts";
import {
  DIDACTIC_CHIPS,
  buildSubmissionsUrl,
  formatBlindSubmissionLabel,
  insertDidacticChip,
  resolveSpeedGraderKeyAction,
} from "./speedgrader-helpers.js";

export interface SubmissionFileItem {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly content: string;
  readonly sizeBytes: number;
}

export interface SubmissionFeedbackItem {
  readonly id: string;
  readonly number: number;
  readonly body: string;
  readonly status: string;
  readonly authorName: string;
  readonly createdAt: string;
}

export interface SubmissionItem {
  readonly workspaceId: string;
  readonly assignmentId?: string;
  readonly assignmentTitle: string;
  readonly moduleKind: ModuleKind;
  readonly updatedAt: string;
  readonly showcaseOptOut: boolean;
  readonly blind: boolean;
  readonly studentLabel: string;
  readonly submissionStatus: "pending" | "reviewed" | "needs_revision";
  readonly score?: number | null;
  readonly scoreMax?: number | null;
  readonly files: readonly SubmissionFileItem[];
  readonly feedback: readonly SubmissionFeedbackItem[];
}

export interface SpeedGraderPanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly assignments: readonly AssignmentSummary[];
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
}

export function SpeedGraderPanel(props: SpeedGraderPanelProps) {
  const {
    courses,
    selectedCourseId,
    onSelectCourse,
    assignments,
    apiFetch,
    onNotice,
    onError,
  } = props;

  const [assignmentId, setAssignmentId] = useState<string>("");
  const [blindMode, setBlindMode] = useState<boolean>(false);
  const [submissions, setSubmissions] = useState<readonly SubmissionItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [selectedFileIndex, setSelectedFileIndex] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);

  // Feedback form state
  const [comment, setComment] = useState<string>("");
  const [scoreText, setScoreText] = useState<string>("");
  const [reviewStatus, setReviewStatus] = useState<"reviewed" | "needs_revision">(
    "reviewed",
  );
  const [saving, setSaving] = useState<boolean>(false);

  const loadSubmissions = useCallback(
    async (cId: string, aId: string, blind: boolean) => {
      if (cId.length === 0) {
        setSubmissions([]);
        return;
      }
      setLoading(true);
      onError(null);
      try {
        const res = await apiFetch(buildSubmissionsUrl(cId, aId, blind));
        if (!res.ok) {
          throw new Error(`Abgaben konnten nicht geladen werden (HTTP ${res.status})`);
        }
        const list = (await res.json()) as SubmissionItem[];
        setSubmissions(list);
        setSelectedIndex((prev) =>
          list.length === 0 ? 0 : Math.min(prev, list.length - 1),
        );
        setSelectedFileIndex(0);
      } catch (err: unknown) {
        onError(err instanceof Error ? err.message : "Fehler beim Laden der Abgaben");
      } finally {
        setLoading(false);
      }
    },
    [apiFetch, onError],
  );

  useEffect(() => {
    void loadSubmissions(selectedCourseId, assignmentId, blindMode);
  }, [assignmentId, blindMode, loadSubmissions, selectedCourseId]);

  // Dual keyboard ergonomics: j/k navigate next/prev, b toggles blind grading (ignored inside inputs/textareas!)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const result = resolveSpeedGraderKeyAction(
        {
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          target: event.target as HTMLElement | null,
        },
        {
          currentIndex: selectedIndex,
          totalCount: submissions.length,
          blindMode,
        },
      );
      if (result.action === "next" || result.action === "prev") {
        event.preventDefault();
        setSelectedIndex(result.nextIndex);
        setSelectedFileIndex(0);
      } else if (result.action === "toggle_blind") {
        event.preventDefault();
        setBlindMode(result.nextBlindMode);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blindMode, selectedIndex, submissions.length]);

  const current = submissions[selectedIndex] ?? null;
  const currentFile =
    current !== null ? (current.files[selectedFileIndex] ?? current.files[0] ?? null) : null;

  const handleSaveFeedback = async (event: Event) => {
    event.preventDefault();
    if (current === null || selectedCourseId.length === 0) {
      return;
    }
    const trimmed = comment.trim();
    if (trimmed.length === 0) {
      onError("Bitte einen Feedback-Kommentar eingeben oder einen Chip auswählen.");
      return;
    }
    setSaving(true);
    onError(null);
    onNotice(null);
    try {
      const parsedScore =
        scoreText.trim().length > 0 ? Number(scoreText.trim()) : undefined;
      const bodyPayload: Record<string, unknown> = {
        comment: trimmed,
        status: reviewStatus,
        ...(currentFile !== null
          ? {
              targetRef: {
                v: 1,
                kind: "text_range",
                path: currentFile.path,
                start_line: 1,
                end_line: 1,
              },
            }
          : { targetRef: { v: 1, kind: "workspace" } }),
        ...(parsedScore !== undefined && Number.isFinite(parsedScore)
          ? { score: parsedScore }
          : {}),
      };

      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/submissions/${encodeURIComponent(current.workspaceId)}/feedback`,
        {
          method: "POST",
          body: JSON.stringify(bodyPayload),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(
          errBody.message ?? `Feedback konnte nicht gespeichert werden (HTTP ${res.status})`,
        );
      }
      setComment("");
      setScoreText("");
      await loadSubmissions(selectedCourseId, assignmentId, blindMode);
      onNotice(
        `Feedback für ${current.blind ? formatBlindSubmissionLabel(selectedIndex) : current.studentLabel} gespeichert.`,
      );
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Fehler beim Speichern des Feedbacks");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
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
          <h2 style={{ margin: 0 }}>SpeedGrader 2.0</h2>
          <div style={{ fontSize: "0.85rem", opacity: 0.75 }}>
            Tastatur: <code>j</code> / <code>k</code> (Weiter / Zurück) · <code>b</code> (Blind-Korrektur)
          </div>
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <select
            aria-label="Kurs für SpeedGrader"
            value={selectedCourseId}
            onChange={(e) => onSelectCourse(e.currentTarget.value)}
          >
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <select
            aria-label="Aufgabe filtern"
            value={assignmentId}
            onChange={(e) => setAssignmentId(e.currentTarget.value)}
          >
            <option value="">Alle Aufgaben</option>
            {assignments.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title} ({a.moduleKind})
              </option>
            ))}
          </select>
          <button
            type="button"
            class={`oide-btn${blindMode ? " oide-btn--primary" : ""}`}
            onClick={() => setBlindMode((prev) => !prev)}
            style={{ minHeight: "44px" }}
          >
            {blindMode ? "Blind-Modus: AN (b)" : "Blind-Modus: AUS (b)"}
          </button>
          <button
            type="button"
            class="oide-btn"
            style={{ minHeight: "44px" }}
            onClick={() => void loadSubmissions(selectedCourseId, assignmentId, blindMode)}
          >
            Aktualisieren
          </button>
        </div>
      </div>

      {loading ? <p>Abgaben werden geladen…</p> : null}

      {!loading && submissions.length === 0 ? (
        <p>Noch keine Schüler-Abgaben in diesem Kurs/dieser Aufgabe vorhanden.</p>
      ) : null}

      {current !== null ? (
        <>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 14px",
              border: "1px solid var(--oide-border)",
              borderRadius: "6px",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              class="oide-btn"
              style={{ minHeight: "44px", minWidth: "110px" }}
              disabled={selectedIndex <= 0}
              onClick={() => {
                setSelectedIndex((i) => Math.max(0, i - 1));
                setSelectedFileIndex(0);
              }}
            >
              ◀ Zurück (k)
            </button>

            <div style={{ textAlign: "center" }}>
              <strong>
                {current.studentLabel} ({selectedIndex + 1} / {submissions.length})
              </strong>
              <div style={{ fontSize: "0.85rem", opacity: 0.8 }}>
                {current.assignmentTitle} · {current.moduleKind} · Status:{" "}
                <code>{current.submissionStatus}</code>
                {current.score !== undefined && current.score !== null
                  ? ` · Punkte: ${current.score}`
                  : ""}
              </div>
            </div>

            <button
              type="button"
              class="oide-btn"
              style={{ minHeight: "44px", minWidth: "110px" }}
              disabled={selectedIndex >= submissions.length - 1}
              onClick={() => {
                setSelectedIndex((i) => Math.min(submissions.length - 1, i + 1));
                setSelectedFileIndex(0);
              }}
            >
              Weiter (j) ▶
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: "16px" }}>
            <div
              style={{
                border: "1px solid var(--oide-border)",
                borderRadius: "6px",
                padding: "12px",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {current.files.map((f, idx) => (
                  <button
                    key={f.id}
                    type="button"
                    class={`oide-btn${idx === selectedFileIndex ? " oide-btn--primary" : ""}`}
                    onClick={() => setSelectedFileIndex(idx)}
                  >
                    {f.path}
                  </button>
                ))}
              </div>
              {currentFile !== null ? (
                <pre
                  style={{
                    margin: 0,
                    padding: "12px",
                    background: "#f8fafc",
                    border: "1px solid var(--oide-border)",
                    borderRadius: "4px",
                    overflow: "auto",
                    maxHeight: "420px",
                    fontSize: "0.88rem",
                    lineHeight: 1.45,
                  }}
                >
                  {currentFile.content.split("\n").map((line, i) => (
                    <div key={i} style={{ display: "flex", gap: "12px" }}>
                      <span
                        style={{
                          minWidth: "2.5ch",
                          textAlign: "right",
                          opacity: 0.5,
                          userSelect: "none",
                        }}
                      >
                        {i + 1}
                      </span>
                      <span>{line}</span>
                    </div>
                  ))}
                </pre>
              ) : (
                <p>Keine Dateien in diesem Workspace.</p>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <form
                onSubmit={(e) => void handleSaveFeedback(e)}
                style={{
                  border: "1px solid var(--oide-border)",
                  borderRadius: "6px",
                  padding: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <h3 style={{ margin: 0 }}>Feedback &amp; Bewertung</h3>
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {DIDACTIC_CHIPS.map((chip) => (
                    <button
                      key={chip.tag}
                      type="button"
                      class="oide-btn"
                      style={{ minHeight: "38px" }}
                      onClick={() =>
                        setComment((prev) => insertDidacticChip(prev, chip.tag))
                      }
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
                <textarea
                  rows={4}
                  aria-label="Feedback-Kommentar"
                  placeholder="Rückmeldung eingeben oder didaktischen Chip antippen…"
                  value={comment}
                  onInput={(e) => setComment(e.currentTarget.value)}
                />
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    placeholder="Punkte (optional)"
                    value={scoreText}
                    onInput={(e) => setScoreText(e.currentTarget.value)}
                    style={{ width: "140px" }}
                  />
                  <select
                    aria-label="Bewertungsstatus"
                    value={reviewStatus}
                    onChange={(e) =>
                      setReviewStatus(
                        e.currentTarget.value as "reviewed" | "needs_revision",
                      )
                    }
                    style={{ flex: 1 }}
                  >
                    <option value="reviewed">Geprüft (reviewed)</option>
                    <option value="needs_revision">Nachbesserung (needs_revision)</option>
                  </select>
                </div>
                <button
                  type="submit"
                  class="oide-btn oide-btn--primary"
                  style={{ minHeight: "44px" }}
                  disabled={saving}
                >
                  {saving ? "Speichern…" : "Feedback speichern"}
                </button>
              </form>

              <div
                style={{
                  border: "1px solid var(--oide-border)",
                  borderRadius: "6px",
                  padding: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <h3 style={{ margin: 0 }}>
                  Bisheriges Feedback ({current.feedback.length})
                </h3>
                {current.feedback.length === 0 ? (
                  <p style={{ margin: 0, opacity: 0.75 }}>Noch kein Feedback hinterlegt.</p>
                ) : (
                  current.feedback.map((fb) => (
                    <div
                      key={fb.id}
                      style={{
                        padding: "8px",
                        border: "1px solid var(--oide-border)",
                        borderRadius: "4px",
                        fontSize: "0.9rem",
                      }}
                    >
                      <div style={{ fontWeight: 600 }}>
                        #{fb.number} · {fb.authorName} · <code>{fb.status}</code>
                      </div>
                      <div style={{ whiteSpace: "pre-wrap", marginTop: "4px" }}>
                        {fb.body}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
