import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type CourseSummary,
} from "@oide/contracts";
import { buildSubmissionsUrl } from "./speedgrader-helpers.js";
import type { SubmissionItem } from "./SpeedGraderPanel.js";
import {
  ORAL_EXAM_DEFAULT_SECONDS,
  ORAL_RUBRIC_OPTIONS,
  formatCountdownTimer,
  formatOralExamProtocol,
  generateOralExamQuestions,
  type OralRubricLevel,
} from "./oral-exam-helpers.js";

export interface OralExamPanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly assignments: readonly AssignmentSummary[];
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
}

/**
 * 5-Minute Oral Exam Cockpit ("Kurzgespräch") with deterministic line-referenced
 * comprehension questions, 5:00 countdown timer, 4-level rubric chips, and protocol
 * persistence via the existing submission feedback endpoint.
 */
export function OralExamPanel({
  courses,
  selectedCourseId,
  onSelectCourse,
  assignments,
  apiFetch,
  onNotice,
  onError,
}: OralExamPanelProps) {
  const [assignmentId, setAssignmentId] = useState<string>("");
  const [submissions, setSubmissions] = useState<readonly SubmissionItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [selectedFileIndex, setSelectedFileIndex] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);

  // 5:00 countdown timer state
  const [remainingSeconds, setRemainingSeconds] = useState<number>(
    ORAL_EXAM_DEFAULT_SECONDS,
  );
  const [timerRunning, setTimerRunning] = useState<boolean>(false);

  // Assessment protocol state
  const [rubric, setRubric] = useState<OralRubricLevel>("secure");
  const [checkedQuestionIds, setCheckedQuestionIds] = useState<readonly string[]>(
    [],
  );
  const [notes, setNotes] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);

  const loadSubmissions = useCallback(
    async (cId: string, aId: string) => {
      if (cId.length === 0) {
        setSubmissions([]);
        return;
      }
      setLoading(true);
      onError(null);
      try {
        const res = await apiFetch(buildSubmissionsUrl(cId, aId, false));
        if (!res.ok) {
          throw new Error(
            `Abgaben konnten nicht geladen werden (HTTP ${res.status})`,
          );
        }
        const list = (await res.json()) as SubmissionItem[];
        setSubmissions(list);
        setSelectedIndex((prev) =>
          list.length === 0 ? 0 : Math.min(prev, list.length - 1),
        );
        setSelectedFileIndex(0);
      } catch (err: unknown) {
        onError(
          err instanceof Error
            ? err.message
            : "Fehler beim Laden der Abgaben",
        );
      } finally {
        setLoading(false);
      }
    },
    [apiFetch, onError],
  );

  useEffect(() => {
    void loadSubmissions(selectedCourseId, assignmentId);
  }, [assignmentId, loadSubmissions, selectedCourseId]);

  // Clean interval lifecycle for the 5-minute countdown timer
  useEffect(() => {
    if (!timerRunning) {
      return;
    }
    const timerId = window.setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev <= 1) {
          setTimerRunning(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      window.clearInterval(timerId);
    };
  }, [timerRunning]);

  const current = submissions[selectedIndex] ?? null;
  const currentFile =
    current !== null
      ? (current.files[selectedFileIndex] ?? current.files[0] ?? null)
      : null;

  const questions = useMemo(
    () =>
      current !== null
        ? generateOralExamQuestions(
            current.files.map((f) => ({ path: f.path, content: f.content })),
          )
        : [],
    [current],
  );

  // Reset per-student ephemeral protocol state when switching submissions
  useEffect(() => {
    setCheckedQuestionIds([]);
    setNotes("");
    setRubric("secure");
    setTimerRunning(false);
    setRemainingSeconds(ORAL_EXAM_DEFAULT_SECONDS);
  }, [current?.workspaceId]);

  const toggleQuestionChecked = (questionId: string) => {
    setCheckedQuestionIds((prev) =>
      prev.includes(questionId)
        ? prev.filter((id) => id !== questionId)
        : [...prev, questionId],
    );
  };

  const handleSaveProtocol = async (event: Event) => {
    event.preventDefault();
    if (current === null || selectedCourseId.length === 0) {
      return;
    }
    setSaving(true);
    onError(null);
    onNotice(null);
    try {
      const elapsedSeconds = Math.max(
        0,
        ORAL_EXAM_DEFAULT_SECONDS - remainingSeconds,
      );
      const rubricOption =
        ORAL_RUBRIC_OPTIONS.find((opt) => opt.id === rubric) ??
        ORAL_RUBRIC_OPTIONS[0]!;
      const comment = formatOralExamProtocol({
        rubric,
        elapsedSeconds,
        questions,
        checkedQuestionIds,
        notes,
      });

      const bodyPayload: Record<string, unknown> = {
        comment,
        status: rubricOption.reviewStatus,
        targetRef:
          currentFile !== null
            ? {
                v: 1,
                kind: "text_range",
                path: currentFile.path,
                start_line: 1,
                end_line: 1,
              }
            : { v: 1, kind: "workspace" },
      };

      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/submissions/${encodeURIComponent(current.workspaceId)}/feedback`,
        {
          method: "POST",
          body: JSON.stringify(bodyPayload),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          errBody.message ??
            `Kurzgespräch-Protokoll konnte nicht gespeichert werden (HTTP ${res.status})`,
        );
      }

      setTimerRunning(false);
      await loadSubmissions(selectedCourseId, assignmentId);
      onNotice(
        `Kurzgespräch-Protokoll für ${current.studentLabel} gespeichert (${rubricOption.labelDe}).`,
      );
    } catch (err: unknown) {
      onError(
        err instanceof Error
          ? err.message
          : "Fehler beim Speichern des Kurzgespräch-Protokolls",
      );
    } finally {
      setSaving(false);
    }
  };

  const numberedLines = useMemo(() => {
    if (currentFile === null) {
      return [];
    }
    return currentFile.content.split(/\r?\n/);
  }, [currentFile]);

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        <div>
          <h2 style={{ margin: 0 }}>5-Min.-Kurzgespräch-Cockpit</h2>
          <div style={{ fontSize: "0.85rem", opacity: 0.75 }}>
            100 % clientseitige Code-Analyse · Keine Audioaufnahme · Protokoll direkt in der Abgabe
          </div>
        </div>

        <div
          style={{
            display: "flex",
            gap: "8px",
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <select
            aria-label="Kurs für Kurzgespräch"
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
            aria-label="Aufgabe für Kurzgespräch filtern"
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
            class="oide-btn"
            onClick={() => void loadSubmissions(selectedCourseId, assignmentId)}
          >
            Aktualisieren
          </button>
        </div>
      </div>

      {/* Timer & Student Navigation Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "10px 14px",
          border: "1px solid var(--oide-border, #cbd5e1)",
          borderRadius: "8px",
          background: "var(--oide-surface, #f8fafc)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            class="oide-btn"
            disabled={selectedIndex <= 0}
            onClick={() => {
              setSelectedIndex((prev) => Math.max(0, prev - 1));
              setSelectedFileIndex(0);
            }}
          >
            ◀ Zurück
          </button>
          <select
            aria-label="Schülerabgabe auswählen"
            value={String(selectedIndex)}
            disabled={submissions.length === 0}
            onChange={(e) => {
              setSelectedIndex(Number(e.currentTarget.value));
              setSelectedFileIndex(0);
            }}
          >
            {submissions.map((sub, idx) => (
              <option key={sub.workspaceId} value={String(idx)}>
                {idx + 1}/{submissions.length}: {sub.studentLabel} — {sub.assignmentTitle}
              </option>
            ))}
            {submissions.length === 0 ? (
              <option value="0">Keine Abgaben geladen</option>
            ) : null}
          </select>
          <button
            type="button"
            class="oide-btn"
            disabled={selectedIndex >= submissions.length - 1}
            onClick={() => {
              setSelectedIndex((prev) =>
                Math.min(submissions.length - 1, prev + 1),
              );
              setSelectedFileIndex(0);
            }}
          >
            Weiter ▶
          </button>
        </div>

        <div
          aria-label="Kurzgespräch-Timer"
          style={{ display: "flex", alignItems: "center", gap: "8px" }}
        >
          <strong
            role="timer"
            style={{
              fontFamily: "var(--oide-font-mono, monospace)",
              fontSize: "1.25rem",
              padding: "4px 10px",
              borderRadius: "6px",
              border: `1.5px solid ${remainingSeconds <= 30 ? "#dc2626" : "var(--oide-border, #cbd5e1)"}`,
              color: remainingSeconds <= 30 ? "#b91c1c" : "inherit",
              background: "var(--oide-bg, #ffffff)",
            }}
          >
            ⏱ {formatCountdownTimer(remainingSeconds)}
          </strong>
          <button
            type="button"
            class={`oide-btn${timerRunning ? "" : " oide-btn--primary"}`}
            style={{ minHeight: "44px" }}
            onClick={() => setTimerRunning((prev) => !prev)}
          >
            {timerRunning ? "Pause" : "Start"}
          </button>
          <button
            type="button"
            class="oide-btn"
            style={{ minHeight: "44px" }}
            onClick={() => {
              setTimerRunning(false);
              setRemainingSeconds(ORAL_EXAM_DEFAULT_SECONDS);
            }}
          >
            Reset
          </button>
        </div>
      </div>

      {loading ? (
        <p>Abgaben werden geladen…</p>
      ) : current === null ? (
        <p style={{ opacity: 0.8 }}>
          Noch keine Abgaben für den ausgewählten Kurs/Filter vorhanden.
        </p>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 1fr)",
            gap: "16px",
            alignItems: "start",
          }}
        >
          {/* Left: Student Code with Line Numbers */}
          <div
            style={{
              border: "1px solid var(--oide-border, #cbd5e1)",
              borderRadius: "8px",
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
                padding: "8px 12px",
                borderBottom: "1px solid var(--oide-border, #cbd5e1)",
                background: "var(--oide-surface, #f8fafc)",
                flexWrap: "wrap",
              }}
            >
              <strong>
                {current.studentLabel} · {current.assignmentTitle} ({current.moduleKind})
              </strong>
              {current.files.length > 1 ? (
                <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                  {current.files.map((f, idx) => (
                    <button
                      key={f.id}
                      type="button"
                      class={`oide-btn oide-btn--compact${idx === selectedFileIndex ? " oide-btn--primary" : ""}`}
                      onClick={() => setSelectedFileIndex(idx)}
                    >
                      {f.path}
                    </button>
                  ))}
                </div>
              ) : currentFile !== null ? (
                <code style={{ fontSize: "0.85rem" }}>{currentFile.path}</code>
              ) : null}
            </div>

            <div
              style={{
                maxHeight: "520px",
                overflow: "auto",
                padding: "10px 12px",
                fontFamily: "var(--oide-font-mono, monospace)",
                fontSize: "0.85rem",
                lineHeight: 1.5,
                background: "var(--oide-bg, #ffffff)",
              }}
            >
              {currentFile === null ? (
                <p style={{ margin: 0, opacity: 0.75 }}>Keine Dateien in dieser Abgabe.</p>
              ) : (
                numberedLines.map((line, idx) => (
                  <div
                    key={idx}
                    style={{ display: "flex", gap: "12px", whiteSpace: "pre" }}
                  >
                    <span
                      style={{
                        minWidth: "32px",
                        textAlign: "right",
                        opacity: 0.5,
                        userSelect: "none",
                      }}
                    >
                      {idx + 1}
                    </span>
                    <span>{line}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right: Generated Questions + 1-Tap Rubric + Protocol Form */}
          <form
            onSubmit={(e) => void handleSaveProtocol(e)}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "14px",
              padding: "14px",
              border: "1px solid var(--oide-border, #cbd5e1)",
              borderRadius: "8px",
              background: "var(--oide-surface, #f8fafc)",
            }}
          >
            <div>
              <h3 style={{ margin: "0 0 8px 0", fontSize: "1rem" }}>
                Verständnisfragen aus dem Schülercode ({questions.length})
              </h3>
              <ul
                style={{
                  listStyle: "none",
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                {questions.map((q) => {
                  const checked = checkedQuestionIds.includes(q.id);
                  return (
                    <li
                      key={q.id}
                      style={{
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: `1px solid ${checked ? "#009E73" : "var(--oide-border, #cbd5e1)"}`,
                        background: checked ? "#ECFDF5" : "var(--oide-bg, #ffffff)",
                      }}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: "8px",
                          cursor: "pointer",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleQuestionChecked(q.id)}
                          style={{ marginTop: "3px" }}
                        />
                        <span>
                          <strong style={{ fontSize: "0.85rem" }}>
                            {q.labelDe}
                            {q.filePath !== undefined ? ` · ${q.filePath}` : ""}
                          </strong>
                          <div style={{ fontSize: "0.9rem", marginTop: "2px" }}>
                            {q.questionDe}
                          </div>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div>
              <strong style={{ display: "block", marginBottom: "6px", fontSize: "0.9rem" }}>
                Gesamteinschätzung (1-Tap)
              </strong>
              <div
                role="group"
                aria-label="Bewertungsstufe Kurzgespräch"
                style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}
              >
                {ORAL_RUBRIC_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    class={`oide-btn${rubric === opt.id ? " oide-btn--primary" : ""}`}
                    aria-pressed={rubric === opt.id}
                    style={{ minHeight: "44px" }}
                    onClick={() => setRubric(opt.id)}
                  >
                    {opt.labelDe}
                  </button>
                ))}
              </div>
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <strong style={{ fontSize: "0.9rem" }}>Kurze Notiz (optional)</strong>
              <textarea
                rows={3}
                maxLength={2000}
                placeholder="z. B. Nächster Schritt: Leerfall bei Queue sichern, Terminierung sicher erklärt…"
                value={notes}
                onInput={(e) => setNotes(e.currentTarget.value)}
                style={{
                  width: "100%",
                  padding: "8px",
                  borderRadius: "6px",
                  border: "1px solid var(--oide-border, #cbd5e1)",
                  fontFamily: "inherit",
                }}
              />
            </label>

            <button
              type="submit"
              class="oide-btn oide-btn--primary"
              disabled={saving}
              style={{ minHeight: "44px" }}
            >
              {saving ? "Speichert…" : "Kurzgespräch-Protokoll speichern"}
            </button>
          </form>
        </div>
      )}
    </section>
  );
}
