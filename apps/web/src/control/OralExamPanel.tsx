import { useEffect, useMemo, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type CourseSummary,
} from "@oide/contracts";
import {
  CheckIcon,
  HistoryIcon,
  PlayIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
} from "@oide/ui";
import { getAssignmentOptionLabel } from "./assignment-editor-helpers.js";
import {
  BLANK_ORAL_EXAM_DRAFT,
  type GradingState,
  type OralExamDraft,
} from "./grading-drafts.js";
import { buildSubmissionsUrl } from "./speedgrader-helpers.js";
import { NO_SUBMISSIONS, type SubmissionItem } from "./SpeedGraderPanel.js";
import { UnsavedDrafts } from "./UnsavedDrafts.js";
import { useLoaded } from "./use-loaded.js";
import {
  ORAL_EXAM_DEFAULT_SECONDS,
  ORAL_RUBRIC_OPTIONS,
  formatCountdownTimer,
  formatOralExamProtocol,
  generateOralExamQuestions,
} from "./oral-exam-helpers.js";

export interface OralExamPanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly assignments: readonly AssignmentSummary[];
  /** Empty: all assignments of the course. */
  readonly assignmentId: string;
  readonly onSelectAssignment: (assignmentId: string) => void;
  readonly grading: GradingState;
  readonly sessionExpired: boolean;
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
  assignmentId,
  onSelectAssignment,
  grading: { oralExam: desk },
  sessionExpired,
  apiFetch,
  onNotice,
  onError,
}: OralExamPanelProps) {
  const { data, loading, reload } = useLoaded({
    loaded: desk.loaded,
    setLoaded: desk.setLoaded,
    apiFetch,
    url:
      selectedCourseId.length > 0
        ? buildSubmissionsUrl(selectedCourseId, assignmentId, false)
        : null,
    sessionExpired,
    failureDe: "Abgaben konnten nicht geladen werden",
    onError,
  });
  const isLoaded = data !== null;
  const submissions = data ?? NO_SUBMISSIONS;
  // Nothing was handed in, as opposed to: not loaded.
  const isEmpty = selectedCourseId.length === 0 || data?.length === 0;
  const [selectedFileIndex, setSelectedFileIndex] = useState<number>(0);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);

  const selectedIndex = Math.max(
    0,
    submissions.findIndex((s) => s.workspaceId === desk.selectedWorkspaceId),
  );
  const current = submissions[selectedIndex] ?? null;
  const currentId = current?.workspaceId ?? null;
  const currentFile =
    current !== null
      ? (current.files[selectedFileIndex] ?? current.files[0] ?? null)
      : null;

  const selectSubmission = (submission: SubmissionItem | undefined) => {
    if (submission !== undefined) {
      desk.select(submission.workspaceId);
      setSelectedFileIndex(0);
    }
  };

  const { rubric, checkedQuestionIds, notes, remainingSeconds } =
    (currentId !== null ? desk.drafts[currentId] : undefined) ?? BLANK_ORAL_EXAM_DRAFT;
  const changeDraft = (change: (draft: OralExamDraft) => Partial<OralExamDraft>) => {
    if (currentId !== null) {
      desk.select(currentId);
      desk.change(currentId, change);
    }
  };

  // The countdown belongs to one learner and pauses when another one is selected.
  useEffect(() => setTimerRunning(false), [currentId]);

  const isTimeUp = remainingSeconds === 0;
  useEffect(() => {
    if (!timerRunning || isTimeUp || currentId === null) {
      return;
    }
    const timerId = window.setInterval(() => {
      desk.change(currentId, (d) => ({
        remainingSeconds: Math.max(0, d.remainingSeconds - 1),
      }));
    }, 1000);
    return () => {
      window.clearInterval(timerId);
    };
  }, [currentId, desk.change, isTimeUp, timerRunning]);

  const questions = useMemo(
    () =>
      current !== null
        ? generateOralExamQuestions(
            current.files.map((f) => ({ path: f.path, content: f.content })),
          )
        : [],
    [current],
  );

  const toggleQuestionChecked = (questionId: string) => {
    changeDraft((d) => ({
      checkedQuestionIds: d.checkedQuestionIds.includes(questionId)
        ? d.checkedQuestionIds.filter((id) => id !== questionId)
        : [...d.checkedQuestionIds, questionId],
    }));
  };

  const handleSaveProtocol = async (event: Event) => {
    event.preventDefault();
    if (current === null || selectedCourseId.length === 0) {
      return;
    }
    setSaving(true);
    setTimerRunning(false);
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

      desk.discardSaved(current.workspaceId, { rubric, checkedQuestionIds, notes });
      await reload();
      // Names nobody: it may stay on screen while grading blind.
      onNotice(`Kurzgespräch-Protokoll gespeichert (${rubricOption.labelDe}).`);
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
    <section class="oide-ctrl-section">
      <div class="oide-ctrl-section-header">
        <div>
          <h2 class="oide-ctrl-heading">5-Min.-Kurzgespräch-Cockpit</h2>
          <p class="oide-ctrl-subtitle">
            100 % clientseitige Code-Analyse · Keine Audioaufnahme · Protokoll direkt in der Abgabe
          </p>
        </div>

        <div class="oide-ctrl-toolbar">
          <select
            aria-label="Kurs für Kurzgespräch"
            class="oide-select oide-ctrl-select"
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
            class="oide-select oide-ctrl-select"
            value={assignmentId}
            onChange={(e) => onSelectAssignment(e.currentTarget.value)}
          >
            <option value="">Alle Aufgaben</option>
            {assignments.map((a) => (
              <option key={a.id} value={a.id}>
                {getAssignmentOptionLabel(a)} ({a.moduleKind})
              </option>
            ))}
          </select>
          <button
            type="button"
            class="oide-btn"
            onClick={() => void reload()}
          >
            <HistoryIcon size={14} />
            <span>Aktualisieren</span>
          </button>
        </div>
      </div>

      {/* Timer & Student Navigation Bar */}
      <div class="oide-ctrl-toolbar-bar">
        <div class="oide-ctrl-toolbar" style={{ flex: "1 1 260px" }}>
          <button
            type="button"
            class="oide-btn"
            disabled={selectedIndex <= 0}
            onClick={() => selectSubmission(submissions[selectedIndex - 1])}
          >
            <StepBackIcon size={14} />
            <span>Zurück</span>
          </button>
          <select
            aria-label="Schülerabgabe auswählen"
            class="oide-select oide-ctrl-select"
            value={String(selectedIndex)}
            disabled={submissions.length === 0}
            style={{ flex: "1 1 180px", maxWidth: "360px" }}
            onChange={(e) => selectSubmission(submissions[Number(e.currentTarget.value)])}
          >
            {submissions.map((sub, idx) => (
              <option key={sub.workspaceId} value={String(idx)}>
                {idx + 1}/{submissions.length}: {sub.studentLabel} — {sub.assignmentTitle}
                {desk.drafts[sub.workspaceId] !== undefined ? " · nicht gespeichert" : ""}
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
            onClick={() => selectSubmission(submissions[selectedIndex + 1])}
          >
            <span>Weiter</span>
            <StepForwardIcon size={14} />
          </button>
        </div>

        <div aria-label="Kurzgespräch-Timer" class="oide-ctrl-toolbar">
          <strong
            role="timer"
            class={`oide-ctrl-timer${remainingSeconds <= 30 ? " oide-ctrl-timer--urgent" : ""}`}
          >
            <HistoryIcon size={15} />
            <span>{formatCountdownTimer(remainingSeconds)}</span>
          </strong>
          <button
            type="button"
            class={`oide-btn${timerRunning ? "" : " oide-btn--primary"}`}
            disabled={current === null || isTimeUp}
            onClick={() => setTimerRunning((prev) => !prev)}
          >
            {timerRunning ? <StopIcon size={14} /> : <PlayIcon size={14} />}
            <span>{timerRunning ? "Pause" : "Start"}</span>
          </button>
          <button
            type="button"
            class="oide-btn"
            onClick={() => {
              setTimerRunning(false);
              changeDraft(() => ({ remainingSeconds: ORAL_EXAM_DEFAULT_SECONDS }));
            }}
          >
            Reset
          </button>
        </div>
      </div>

      <UnsavedDrafts
        drafts={desk.drafts}
        submissions={submissions}
        isLoaded={isLoaded}
        onSelect={selectSubmission}
      />

      {current === null ? (
        loading ? (
          <div class="oide-ctrl-empty">Abgaben werden geladen…</div>
        ) : isEmpty ? (
          <div class="oide-ctrl-empty">
            Noch keine Abgaben für den ausgewählten Kurs/Filter vorhanden.
          </div>
        ) : sessionExpired ? (
          <div class="oide-ctrl-empty">
            Die Abgaben erscheinen wieder, sobald du angemeldet bist.
          </div>
        ) : null
      ) : (
        <div class="oide-ctrl-split-code">
          {/* Left: Student Code with Line Numbers */}
          <div class="oide-ctrl-card oide-ctrl-card--flush">
            <div class="oide-ctrl-card-header">
              <strong style={{ fontSize: "13.5px" }}>
                {current.studentLabel} · {current.assignmentTitle} ({current.moduleKind})
              </strong>
              {current.files.length > 1 ? (
                <div class="oide-ctrl-toolbar">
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
                <code style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                  {currentFile.path}
                </code>
              ) : null}
            </div>

            <div class="oide-ctrl-code oide-ctrl-code--flush">
              {currentFile === null ? (
                <p style={{ margin: 0, color: "var(--oide-fg-muted)" }}>
                  Keine Dateien in dieser Abgabe.
                </p>
              ) : (
                numberedLines.map((line, idx) => (
                  <div key={idx} class="oide-ctrl-code-line">
                    <span class="oide-ctrl-code-ln">{idx + 1}</span>
                    <span>{line}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right: Generated Questions + 1-Tap Rubric + Protocol Form */}
          <form onSubmit={(e) => void handleSaveProtocol(e)} class="oide-ctrl-card">
            <div>
              <h3 class="oide-ctrl-subheading" style={{ marginBottom: "10px" }}>
                Verständnisfragen aus dem Schülercode ({questions.length})
              </h3>
              <ul class="oide-ctrl-list">
                {questions.map((q) => {
                  const checked = checkedQuestionIds.includes(q.id);
                  return (
                    <li
                      key={q.id}
                      class={`oide-ctrl-question${checked ? " oide-ctrl-question--checked" : ""}`}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: "10px",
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
                          <strong style={{ fontSize: "12.5px", color: "var(--oide-fg)" }}>
                            {q.labelDe}
                            {q.filePath !== undefined ? ` · ${q.filePath}` : ""}
                          </strong>
                          <div style={{ fontSize: "13.5px", marginTop: "2px", lineHeight: 1.45 }}>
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
              <strong
                style={{
                  display: "block",
                  marginBottom: "8px",
                  fontSize: "13px",
                  color: "var(--oide-fg)",
                }}
              >
                Gesamteinschätzung (1-Tap)
              </strong>
              <div
                role="group"
                aria-label="Bewertungsstufe Kurzgespräch"
                class="oide-ctrl-toolbar"
              >
                {ORAL_RUBRIC_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    class={`oide-btn${rubric === opt.id ? " oide-btn--primary" : ""}`}
                    aria-pressed={rubric === opt.id}
                    onClick={() => changeDraft(() => ({ rubric: opt.id }))}
                  >
                    {opt.labelDe}
                  </button>
                ))}
              </div>
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <strong style={{ fontSize: "13px" }}>Kurze Notiz (optional)</strong>
              <textarea
                rows={3}
                maxLength={2000}
                class="oide-ctrl-textarea"
                placeholder="z. B. Nächster Schritt: Leerfall bei Queue sichern, Terminierung sicher erklärt…"
                value={notes}
                onInput={(e) => {
                  const { value } = e.currentTarget;
                  changeDraft(() => ({ notes: value }));
                }}
              />
            </label>

            <button
              type="submit"
              class="oide-btn oide-btn--primary"
              disabled={saving}
            >
              <CheckIcon size={14} />
              <span>{saving ? "Speichert…" : "Kurzgespräch-Protokoll speichern"}</span>
            </button>
          </form>
        </div>
      )}
    </section>
  );
}
