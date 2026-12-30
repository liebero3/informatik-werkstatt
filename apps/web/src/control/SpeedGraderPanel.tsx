import { useEffect, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  isProgramFile,
  type AssignmentSummary,
  type CourseSummary,
  type ModuleKind,
} from "@oide/contracts";
import {
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  StepBackIcon,
  StepForwardIcon,
} from "@oide/ui";
import { getAssignmentOptionLabel } from "./assignment-editor-helpers.js";
import {
  DIDACTIC_CHIPS,
  buildSubmissionsUrl,
  insertDidacticChip,
  resolveSpeedGraderKeyAction,
} from "./speedgrader-helpers.js";
import { BLANK_FEEDBACK_DRAFT, type FeedbackDraft, type GradingState } from "./grading-drafts.js";
import { useLazyBlocksRenderer } from "./lazy-diagram-renderers.js";
import { UnsavedDrafts } from "./UnsavedDrafts.js";
import { useLoaded } from "./use-loaded.js";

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
  /** Empty: all assignments of the course. */
  readonly assignmentId: string;
  readonly onSelectAssignment: (assignmentId: string) => void;
  readonly grading: GradingState;
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
}

export const NO_SUBMISSIONS: readonly SubmissionItem[] = [];

export function SpeedGraderPanel(props: SpeedGraderPanelProps) {
  const {
    courses,
    selectedCourseId,
    onSelectCourse,
    assignments,
    assignmentId,
    onSelectAssignment,
    grading: { feedback: desk, blindMode, setBlindMode },
    sessionExpired,
    apiFetch,
    onNotice,
    onError,
  } = props;

  const { data, loading, reload } = useLoaded({
    loaded: desk.loaded,
    setLoaded: desk.setLoaded,
    apiFetch,
    url:
      selectedCourseId.length > 0
        ? buildSubmissionsUrl(selectedCourseId, assignmentId, blindMode)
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
  const [showRawBlocksJson, setShowRawBlocksJson] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);

  const selectedIndex = Math.max(
    0,
    submissions.findIndex((s) => s.workspaceId === desk.selectedWorkspaceId),
  );
  const current = submissions[selectedIndex] ?? null;
  const currentFile =
    current !== null ? (current.files[selectedFileIndex] ?? current.files[0] ?? null) : null;

  const isBlocksProgramFile =
    current !== null &&
    current.moduleKind === "blocks" &&
    currentFile !== null &&
    isProgramFile("blocks", currentFile.path);
  const renderBlocksVisually = isBlocksProgramFile && !showRawBlocksJson;
  const blocksRenderer = useLazyBlocksRenderer(renderBlocksVisually);
  const BlocksRendererComp = blocksRenderer.Component;

  const selectSubmission = (submission: SubmissionItem | undefined) => {
    if (submission !== undefined) {
      desk.select(submission.workspaceId);
      setSelectedFileIndex(0);
      setShowRawBlocksJson(false);
    }
  };

  const { comment, scoreText, reviewStatus } =
    (current !== null ? desk.drafts[current.workspaceId] : undefined) ?? BLANK_FEEDBACK_DRAFT;
  const changeDraft = (change: (draft: FeedbackDraft) => Partial<FeedbackDraft>) => {
    if (current !== null) {
      // Stay here when the list gets another order, as for blind grading.
      desk.select(current.workspaceId);
      desk.change(current.workspaceId, change);
    }
  };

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
        selectSubmission(submissions[result.nextIndex]);
      } else if (result.action === "toggle_blind") {
        event.preventDefault();
        setBlindMode(result.nextBlindMode);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blindMode, desk.select, selectedIndex, setBlindMode, submissions]);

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
      desk.discardSaved(current.workspaceId, { comment, scoreText, reviewStatus });
      await reload();
      // Names nobody: it may stay on screen while grading blind.
      onNotice("Feedback gespeichert.");
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Fehler beim Speichern des Feedbacks");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section class="oide-ctrl-section">
      <div class="oide-ctrl-section-header">
        <div>
          <h2 class="oide-ctrl-heading">SpeedGrader 2.0</h2>
          <p class="oide-ctrl-subtitle">
            Tastatur: <kbd class="oide-ctrl-kbd">j</kbd> / <kbd class="oide-ctrl-kbd">k</kbd>{" "}
            Weiter / Zurück · <kbd class="oide-ctrl-kbd">b</kbd> Blind-Korrektur
          </p>
        </div>

        <div class="oide-ctrl-toolbar">
          <select
            aria-label="Kurs für SpeedGrader"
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
            aria-label="Aufgabe filtern"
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
            class={`oide-btn${blindMode ? " oide-btn--primary" : ""}`}
            aria-pressed={blindMode}
            onClick={() => setBlindMode(!blindMode)}
          >
            {blindMode ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
            <span>{blindMode ? "Blind: AN (b)" : "Blind: AUS (b)"}</span>
          </button>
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

      {loading ? <div class="oide-ctrl-empty">Abgaben werden geladen…</div> : null}

      {!loading && isEmpty ? (
        <div class="oide-ctrl-empty">
          Noch keine Schüler-Abgaben in diesem Kurs/dieser Aufgabe vorhanden.
        </div>
      ) : null}

      {sessionExpired && !isLoaded ? (
        <div class="oide-ctrl-empty">Die Abgaben erscheinen wieder, sobald du angemeldet bist.</div>
      ) : null}

      <UnsavedDrafts
        drafts={desk.drafts}
        submissions={submissions}
        isLoaded={isLoaded}
        onSelect={selectSubmission}
      />

      {current !== null ? (
        <>
          <div class="oide-ctrl-toolbar-bar">
            <button
              type="button"
              class="oide-btn"
              disabled={selectedIndex <= 0}
              onClick={() => selectSubmission(submissions[selectedIndex - 1])}
            >
              <StepBackIcon size={14} />
              <span>Zurück (k)</span>
            </button>

            <div style={{ textAlign: "center", minWidth: 0, flex: "1 1 200px" }}>
              <strong style={{ display: "block", fontSize: "14.5px" }}>
                {current.studentLabel} ({selectedIndex + 1} / {submissions.length})
              </strong>
              <div class="oide-ctrl-subtitle" style={{ marginTop: "2px" }}>
                {current.assignmentTitle} · {current.moduleKind} ·{" "}
                <span class="oide-ctrl-badge">{current.submissionStatus}</span>
                {current.score !== undefined && current.score !== null
                  ? ` · Punkte: ${current.score}`
                  : ""}
              </div>
            </div>

            <button
              type="button"
              class="oide-btn"
              disabled={selectedIndex >= submissions.length - 1}
              onClick={() => selectSubmission(submissions[selectedIndex + 1])}
            >
              <span>Weiter (j)</span>
              <StepForwardIcon size={14} />
            </button>
          </div>

          <div class="oide-ctrl-split-code">
            <div class="oide-ctrl-card oide-ctrl-card--flush">
              <div class="oide-ctrl-card-header">
                <div class="oide-ctrl-toolbar">
                  {current.files.map((f, idx) => (
                    <button
                      key={f.id}
                      type="button"
                      class={`oide-btn oide-btn--compact${idx === selectedFileIndex ? " oide-btn--primary" : ""}`}
                      onClick={() => {
                        setSelectedFileIndex(idx);
                        setShowRawBlocksJson(false);
                      }}
                    >
                      {f.path}
                    </button>
                  ))}
                </div>
                <div class="oide-ctrl-toolbar">
                  {isBlocksProgramFile ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      aria-pressed={showRawBlocksJson}
                      onClick={() => setShowRawBlocksJson((prev) => !prev)}
                    >
                      {showRawBlocksJson ? "Als Blöcke anzeigen" : "Roh-JSON"}
                    </button>
                  ) : null}
                  {currentFile !== null ? (
                    <span class="oide-ctrl-subtitle" style={{ margin: 0, fontSize: "12px" }}>
                      {currentFile.sizeBytes} B
                    </span>
                  ) : null}
                </div>
              </div>

              {currentFile !== null ? (
                renderBlocksVisually ? (
                  <div class="oide-ctrl-blocks-preview">
                    {BlocksRendererComp !== null ? (
                      <BlocksRendererComp
                        value={currentFile.content}
                        theme="light"
                        fontScale="sm"
                        compact
                        respectOptOut={false}
                      />
                    ) : blocksRenderer.error !== null ? (
                      <div role="alert" style={{ padding: "16px" }}>
                        <p style={{ margin: "0 0 8px 0" }}>{blocksRenderer.error}</p>
                        <button
                          type="button"
                          class="oide-btn oide-btn--compact"
                          onClick={blocksRenderer.retry}
                        >
                          Erneut versuchen
                        </button>
                      </div>
                    ) : (
                      <p role="status" aria-busy="true" style={{ padding: "16px", margin: 0 }}>
                        Block-Ansicht wird geladen…
                      </p>
                    )}
                  </div>
                ) : (
                  <pre class="oide-ctrl-code oide-ctrl-code--flush">
                    {currentFile.content.split("\n").map((line, i) => (
                      <div key={i} class="oide-ctrl-code-line">
                        <span class="oide-ctrl-code-ln">{i + 1}</span>
                        <span>{line}</span>
                      </div>
                    ))}
                  </pre>
                )
              ) : (
                <div style={{ padding: "18px", color: "var(--oide-fg-muted)" }}>
                  Keine Dateien in diesem Workspace.
                </div>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "14px", minWidth: 0 }}>
              <form onSubmit={(e) => void handleSaveFeedback(e)} class="oide-ctrl-card">
                <h3 class="oide-ctrl-subheading">Feedback &amp; Bewertung</h3>

                <div class="oide-ctrl-toolbar">
                  {DIDACTIC_CHIPS.map((chip) => (
                    <button
                      key={chip.tag}
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() =>
                        changeDraft((d) => ({ comment: insertDidacticChip(d.comment, chip.tag) }))
                      }
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>

                <textarea
                  rows={4}
                  aria-label="Feedback-Kommentar"
                  class="oide-ctrl-textarea"
                  placeholder="Rückmeldung eingeben oder didaktischen Chip antippen…"
                  value={comment}
                  onInput={(e) => {
                    const { value } = e.currentTarget;
                    changeDraft(() => ({ comment: value }));
                  }}
                />

                <div class="oide-ctrl-row-nowrap">
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    class="oide-ctrl-input"
                    placeholder="Punkte (optional)"
                    value={scoreText}
                    onInput={(e) => {
                      const { value } = e.currentTarget;
                      changeDraft(() => ({ scoreText: value }));
                    }}
                    style={{ width: "136px", flexShrink: 0 }}
                  />
                  <select
                    aria-label="Bewertungsstatus"
                    class="oide-select oide-ctrl-select"
                    value={reviewStatus}
                    onChange={(e) => {
                      const value = e.currentTarget.value as FeedbackDraft["reviewStatus"];
                      changeDraft(() => ({ reviewStatus: value }));
                    }}
                    style={{ flex: "1 1 auto" }}
                  >
                    <option value="reviewed">Geprüft (reviewed)</option>
                    <option value="needs_revision">Nachbesserung (needs_revision)</option>
                  </select>
                </div>

                <button
                  type="submit"
                  class="oide-btn oide-btn--primary"
                  disabled={saving}
                >
                  <CheckIcon size={14} />
                  <span>{saving ? "Speichern…" : "Feedback speichern"}</span>
                </button>
              </form>

              <div class="oide-ctrl-card">
                <h3 class="oide-ctrl-subheading">
                  Bisheriges Feedback ({current.feedback.length})
                </h3>
                {current.feedback.length === 0 ? (
                  <p class="oide-ctrl-subtitle" style={{ margin: 0 }}>
                    Noch kein Feedback hinterlegt.
                  </p>
                ) : (
                  <div class="oide-ctrl-list">
                    {current.feedback.map((fb) => (
                      <div key={fb.id} class="oide-ctrl-feedback-item">
                        <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
                          <strong>
                            #{fb.number} · {fb.authorName}
                          </strong>
                          <span class="oide-ctrl-badge">{fb.status}</span>
                        </div>
                        <div style={{ whiteSpace: "pre-wrap", marginTop: "6px" }}>
                          {fb.body}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
