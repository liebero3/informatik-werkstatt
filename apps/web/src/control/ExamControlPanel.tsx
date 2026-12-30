import { useEffect, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type CourseSummary,
  type ExamLifecycleState,
  type ModuleKind,
} from "@oide/contracts";
import { DownloadIcon } from "@oide/ui";
import { getAssignmentOptionLabel } from "./assignment-editor-helpers.js";
import {
  formatMoodleExamParam,
  type ExamListItem,
} from "./exam-grade-helpers.js";
import { ExamGradeReleaseSection } from "./ExamGradeReleaseSection.js";
import { useLoaded, type Loaded } from "./use-loaded.js";

export type { ExamListItem } from "./exam-grade-helpers.js";

export interface ExamControlPanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly assignments: readonly AssignmentSummary[];
  readonly initialExamId?: string;
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
}

const MODULE_OPTIONS: readonly { readonly id: ModuleKind; readonly label: string }[] = [
  { id: "java", label: "Java 21" },
  { id: "sql", label: "SQL (SQLite)" },
  { id: "python", label: "Python" },
  { id: "struktogramm", label: "Struktogramm" },
  { id: "automata", label: "Automaten" },
  { id: "web", label: "Web (HTML/CSS/JS)" },
  { id: "blocks", label: "Blöcke (Kl. 6)" },
];

const NEXT_STATE_ACTIONS: Readonly<
  Record<
    ExamLifecycleState,
    readonly { readonly target: ExamLifecycleState; readonly label: string; readonly confirm?: boolean }[]
  >
> = {
  preparing: [
    { target: "running", label: "Starten (Freigeben)" },
    { target: "closed", label: "Abbrechen / Schließen", confirm: true },
  ],
  running: [
    { target: "collecting", label: "Einsammeln (Collecting)" },
    { target: "closed", label: "Sofort einfrieren & schließen", confirm: true },
  ],
  collecting: [
    { target: "closed", label: "Einfrieren & schließen", confirm: true },
  ],
  closed: [
    { target: "archived", label: "Archivieren", confirm: true },
  ],
  archived: [],
};

export function ExamControlPanel(props: ExamControlPanelProps) {
  const {
    courses,
    selectedCourseId,
    onSelectCourse,
    assignments,
    initialExamId,
    sessionExpired,
    apiFetch,
    onNotice,
    onError,
  } = props;

  const [loaded, setLoaded] = useState<Loaded<readonly ExamListItem[]> | null>(null);
  const {
    data: exams,
    loading,
    reload,
  } = useLoaded({
    loaded,
    setLoaded,
    apiFetch,
    url:
      selectedCourseId.length > 0
        ? `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/exams`
        : null,
    sessionExpired,
    failureDe: "Prüfungen konnten nicht geladen werden",
    onError,
  });
  const [title, setTitle] = useState<string>("");
  const [examSlug, setExamSlug] = useState<string>("");
  const [linkedAssignmentId, setLinkedAssignmentId] = useState<string>("");
  const [moduleKind, setModuleKind] = useState<ModuleKind>("java");
  const [examMode, setExamMode] = useState<"test" | "klausur">("klausur");
  const [durationMinutes, setDurationMinutes] = useState<string>("45");
  const [sourceMode, setSourceMode] = useState<"template" | "student_workspace">(
    "template",
  );
  const [sourceAssignmentSlug, setSourceAssignmentSlug] = useState<string>("");
  const [busyExamId, setBusyExamId] = useState<string | null>(null);
  const [pendingTransition, setPendingTransition] = useState<{
    readonly examId: string;
    readonly examTitle: string;
    readonly target: ExamLifecycleState;
    readonly label: string;
  } | null>(null);
  const [expandedExamId, setExpandedExamId] = useState<string | null>(
    initialExamId && initialExamId.length > 0 ? initialExamId : null,
  );

  useEffect(() => {
    if (initialExamId && initialExamId.length > 0) {
      setExpandedExamId(initialExamId);
    }
  }, [initialExamId]);

  useEffect(() => {
    setLinkedAssignmentId("");
    setSourceAssignmentSlug("");
  }, [selectedCourseId]);

  const handleCreateExam = async (event: Event) => {
    event.preventDefault();
    onError(null);
    onNotice(null);
    if (selectedCourseId.length === 0) {
      onError("Bitte zuerst einen Kurs auswählen.");
      return;
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      onError("Bitte einen Prüfungstitel eingeben.");
      return;
    }
    const duration = Number.parseInt(durationMinutes, 10);
    if (!Number.isFinite(duration) || duration < 1 || duration > 360) {
      onError("Dauer muss zwischen 1 und 360 Minuten liegen.");
      return;
    }

    const trimmedSlug = examSlug.trim();
    const payload: Record<string, unknown> = {
      title: trimmedTitle,
      moduleKind,
      examMode,
      durationMinutes: duration,
      sourceMode,
      ...(trimmedSlug.length > 0 ? { examSlug: trimmedSlug } : {}),
      ...(linkedAssignmentId.length > 0
        ? { assignmentId: linkedAssignmentId }
        : {}),
      ...(sourceMode === "student_workspace" && sourceAssignmentSlug.length > 0
        ? { sourceAssignmentSlug }
        : {}),
    };

    const res = await apiFetch(
      `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/exams`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      onError(
        errBody.message ?? `Prüfung konnte nicht erstellt werden (HTTP ${res.status})`,
      );
      return;
    }
    const created = (await res.json()) as ExamListItem;
    setTitle("");
    setExamSlug("");
    setLinkedAssignmentId("");
    setExpandedExamId(created.id);
    await reload();
    onNotice(
      `Prüfung „${created.title}“ angelegt (Startcode: ${created.startCode ?? "—"}).`,
    );
  };

  const executeTransitionState = async (
    exam: ExamListItem,
    targetState: ExamLifecycleState,
  ) => {
    setPendingTransition(null);
    setBusyExamId(exam.id);
    onError(null);
    onNotice(null);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(exam.id)}/state`,
        {
          method: "POST",
          body: JSON.stringify({ state: targetState }),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(
          errBody.message ?? `Statuswechsel fehlgeschlagen (HTTP ${res.status})`,
        );
      }
      await reload();
      onNotice(`Prüfung „${exam.title}“ ist jetzt im Status „${targetState}“.`);
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Fehler beim Statuswechsel");
    } finally {
      setBusyExamId(null);
    }
  };

  const handleDownloadArchive = async (exam: ExamListItem) => {
    setBusyExamId(exam.id);
    onError(null);
    onNotice(null);
    try {
      const exportRes = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(exam.id)}/export`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
      if (!exportRes.ok) {
        const errBody = (await exportRes.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          errBody.message ?? `Archiv-Export fehlgeschlagen (HTTP ${exportRes.status})`,
        );
      }
      const exported = (await exportRes.json()) as {
        exportId: string;
        manifestSha256: string;
      };

      const dlRes = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(exam.id)}/exports/${encodeURIComponent(exported.exportId)}/download`,
      );
      if (!dlRes.ok) {
        throw new Error(`Archiv-Download fehlgeschlagen (HTTP ${dlRes.status})`);
      }
      const blob = await dlRes.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `klausur-${exam.id}-export-${exported.exportId}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);

      onNotice(
        `Signiertes Ed25519-Klausur-ZIP für „${exam.title}“ heruntergeladen (Manifest-SHA256: ${exported.manifestSha256.slice(0, 12)}…).`,
      );
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Fehler beim Archiv-Download");
    } finally {
      setBusyExamId(null);
    }
  };

  return (
    <section class="oide-ctrl-section">
      <div class="oide-ctrl-section-header">
        <div>
          <h2 class="oide-ctrl-heading">Prüfungs- &amp; Klausur-Steuerung</h2>
          <p class="oide-ctrl-subtitle">
            Prüfungen anlegen, Lebenszyklus steuern, Punkte gezielt fürs Moodle-Bewertungsbuch freigeben und signierte Ed25519-Archive exportieren.
          </p>
        </div>

        <select
          aria-label="Kurs für Prüfungen"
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
      </div>

      <form onSubmit={(e) => void handleCreateExam(e)} class="oide-ctrl-card">
        <h3 class="oide-ctrl-subheading">Neue Prüfung anlegen</h3>
        <div class="oide-ctrl-form-grid">
          <input
            type="text"
            class="oide-ctrl-input oide-ctrl-form-full"
            placeholder="Prüfungstitel (z. B. Q1 Klausur 1 — Warteschlangen)"
            value={title}
            onInput={(e) => setTitle(e.currentTarget.value)}
          />

          <input
            type="text"
            class="oide-ctrl-input"
            aria-label="Moodle-Kennung (Slug, optional)"
            placeholder="Moodle-Kennung, optional (z. B. q1/klausur-1)"
            value={examSlug}
            onInput={(e) => setExamSlug(e.currentTarget.value)}
          />

          <select
            aria-label="Verknüpfte Kursaufgabe (optional)"
            class="oide-select oide-ctrl-select"
            value={linkedAssignmentId}
            onChange={(e) => {
              const nextId = e.currentTarget.value;
              setLinkedAssignmentId(nextId);
              const linked = assignments.find((a) => a.id === nextId);
              if (linked !== undefined) {
                setModuleKind(linked.moduleKind);
              }
            }}
          >
            <option value="">Ohne verknüpfte Kursaufgabe</option>
            {assignments.map((a) => (
              <option key={a.id} value={a.id}>
                Aufgabe verknüpfen: {getAssignmentOptionLabel(a)} ({a.slug})
              </option>
            ))}
          </select>

          <select
            aria-label="Prüfungsmodul"
            class="oide-select oide-ctrl-select"
            value={moduleKind}
            disabled={linkedAssignmentId.length > 0}
            onChange={(e) => setModuleKind(e.currentTarget.value as ModuleKind)}
          >
            {MODULE_OPTIONS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>

          <div class="oide-ctrl-row-nowrap">
            <select
              aria-label="Prüfungsmodus"
              class="oide-select oide-ctrl-select"
              value={examMode}
              onChange={(e) =>
                setExamMode(e.currentTarget.value as "test" | "klausur")
              }
              style={{ flex: "1 1 auto" }}
            >
              <option value="klausur">Klausur (Löschschutz + Ed25519-ZIP)</option>
              <option value="test">Kompetenztest / Änderungsaufgabe</option>
            </select>
            <input
              type="number"
              min="1"
              max="360"
              aria-label="Dauer in Minuten"
              class="oide-ctrl-input"
              value={durationMinutes}
              onInput={(e) => setDurationMinutes(e.currentTarget.value)}
              style={{ width: "86px", flexShrink: 0 }}
            />
          </div>

          <select
            aria-label="Quellmodus"
            class="oide-select oide-ctrl-select"
            value={sourceMode}
            onChange={(e) =>
              setSourceMode(
                e.currentTarget.value as "template" | "student_workspace",
              )
            }
          >
            <option value="template">Standard-Vorlage (Template)</option>
            <option value="student_workspace">
              10-Min.-Änderungsaufgabe (eigener Schüler-Workspace)
            </option>
          </select>

          {sourceMode === "student_workspace" ? (
            <select
              aria-label="Quell-Aufgabe für Änderungsaufgabe"
              class="oide-select oide-ctrl-select"
              value={sourceAssignmentSlug}
              onChange={(e) => setSourceAssignmentSlug(e.currentTarget.value)}
            >
              <option value="">Quell-Aufgabe wählen…</option>
              {assignments.map((a) => (
                <option key={a.id} value={a.slug}>
                  {getAssignmentOptionLabel(a)} ({a.slug})
                </option>
              ))}
            </select>
          ) : (
            <div />
          )}

          <button
            type="submit"
            class="oide-btn oide-btn--primary oide-ctrl-form-full"
            disabled={selectedCourseId.length === 0}
          >
            Prüfung anlegen
          </button>
        </div>
      </form>

      <div class="oide-ctrl-list">
        {exams === null && selectedCourseId.length > 0 ? (
          <div class="oide-ctrl-empty">
            {sessionExpired
              ? "Die Prüfungen erscheinen wieder, sobald du angemeldet bist."
              : loading
                ? "Prüfungen werden geladen…"
                : "Die Prüfungen sind gerade nicht verfügbar."}
          </div>
        ) : exams === null || exams.length === 0 ? (
          <div class="oide-ctrl-empty">
            Keine Prüfungen in diesem Kurs vorhanden.
          </div>
        ) : (
          exams.map((exam) => {
            const actions = NEXT_STATE_ACTIONS[exam.state] ?? [];
            const isBusy = busyExamId === exam.id;
            const isExpanded = expandedExamId === exam.id;
            const moodleParam = formatMoodleExamParam(exam);
            const gs = exam.gradeSummary;
            const notArrived =
              (gs?.outboxPending ?? 0) +
              (gs?.outboxRetrying ?? 0) +
              (gs?.outboxFailed ?? 0);

            return (
              <div
                key={exam.id}
                class="oide-ctrl-list-item"
                style={{ flexDirection: "column", alignItems: "stretch" }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "12px",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                    <div class="oide-ctrl-row">
                      <strong>{exam.title}</strong>
                      <span class="oide-ctrl-badge">{exam.moduleKind}</span>
                      <span class="oide-ctrl-badge">{exam.examMode}</span>
                      <span class="oide-ctrl-badge">{exam.durationMinutes} Min.</span>
                      {gs !== undefined && gs.readyToRelease > 0 ? (
                        <span class="oide-ctrl-badge oide-ctrl-badge--accent">
                          {gs.readyToRelease} bereit zur Freigabe
                        </span>
                      ) : null}
                      {gs !== undefined && gs.outboxSent > 0 ? (
                        <span class="oide-ctrl-badge oide-ctrl-badge--success">
                          {gs.outboxSent} in Moodle
                        </span>
                      ) : null}
                      {notArrived > 0 ? (
                        <span class="oide-ctrl-badge oide-ctrl-badge--warning">
                          {notArrived} noch nicht angekommen
                        </span>
                      ) : null}
                    </div>
                    <div class="oide-ctrl-subtitle" style={{ marginTop: "6px" }}>
                      Status: <code>{exam.state}</code>
                      {exam.startCode !== undefined ? (
                        <>
                          {" "}
                          · Startcode: <strong>{exam.startCode}</strong>
                        </>
                      ) : null}
                      {moodleParam !== null ? (
                        <>
                          {" "}
                          · Moodle-Parameter: <code>{moodleParam}</code>
                        </>
                      ) : null}
                      {exam.attemptSummary !== undefined ? (
                        <>
                          {" "}
                          · Versuche: {exam.attemptSummary.total} (schreibend:{" "}
                          {exam.attemptSummary.writing}, abgegeben:{" "}
                          {exam.attemptSummary.submitted})
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div class="oide-ctrl-toolbar">
                    <button
                      type="button"
                      class="oide-btn"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedExamId(isExpanded ? null : exam.id)
                      }
                    >
                      {isExpanded
                        ? "Abgaben ausblenden"
                        : "Abgaben & Punkte"}
                    </button>
                    {actions.map((act) => (
                      <button
                        key={act.target}
                        type="button"
                        class="oide-btn"
                        disabled={isBusy}
                        onClick={() => {
                          if (act.confirm === true) {
                            setPendingTransition({
                              examId: exam.id,
                              examTitle: exam.title,
                              target: act.target,
                              label: act.label,
                            });
                          } else {
                            void executeTransitionState(exam, act.target);
                          }
                        }}
                      >
                        {act.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary"
                      disabled={isBusy}
                      onClick={() => void handleDownloadArchive(exam)}
                    >
                      <DownloadIcon size={14} />
                      <span>Ed25519-Klausur-ZIP herunterladen</span>
                    </button>
                  </div>
                </div>

                {pendingTransition !== null && pendingTransition.examId === exam.id ? (
                  <div
                    role="alertdialog"
                    aria-label="Statuswechsel bestätigen"
                    class="oide-exam-confirm-bar"
                    style={{ width: "100%" }}
                  >
                    <span>
                      Prüfung „{pendingTransition.examTitle}“ wirklich in den Status „{pendingTransition.target}“ versetzen?
                    </span>
                    <div class="oide-ctrl-toolbar">
                      <button
                        type="button"
                        class="oide-btn"
                        disabled={isBusy}
                        onClick={() => setPendingTransition(null)}
                      >
                        Abbrechen
                      </button>
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary"
                        disabled={isBusy}
                        onClick={() =>
                          void executeTransitionState(exam, pendingTransition.target)
                        }
                      >
                        {pendingTransition.label} bestätigen
                      </button>
                    </div>
                  </div>
                ) : null}

                {isExpanded ? (
                  <ExamGradeReleaseSection
                    examId={exam.id}
                    examState={exam.state}
                    apiFetch={apiFetch}
                    onNotice={onNotice}
                    onError={onError}
                    onChanged={() => void reload()}
                  />
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
