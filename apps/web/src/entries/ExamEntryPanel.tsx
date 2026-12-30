import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type ExamLifecycleState,
} from "@oide/contracts";
import "../control/exam-grade-release.css";
import { MODULE_LABELS_DE } from "./home-start-helpers.js";
import {
  applyExamLoadFailure,
  canSubmitStartCode,
  describeExamEnterErrorDe,
  describeExamStateDe,
  findOwnExamAttempt,
  resolveLearnerExamEntryView,
  type ExamLoadState,
} from "./exam-entry-helpers.js";
import {
  formatExamScoreDe,
  formatMoodleExamParam,
  type ExamDetailResponse,
} from "../control/exam-grade-helpers.js";
import { ExamGradeReleaseSection } from "../control/ExamGradeReleaseSection.js";

export interface ExamEntryPanelProps {
  readonly examId: string;
  readonly mode: "entry" | "control";
  readonly currentUserId: string | null;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onEnteredExam: (examId: string, workspaceId: string) => Promise<void> | void;
  readonly onOpenWorkspace: (workspaceId: string) => void;
  readonly onOpenControl?: () => void;
  readonly onGoHome: () => void;
}

const NEXT_STATE_ACTIONS: Readonly<
  Record<
    ExamLifecycleState,
    readonly { readonly target: ExamLifecycleState; readonly label: string; readonly confirm?: boolean }[]
  >
> = {
  preparing: [
    { target: "running", label: "Prüfung starten (Freigeben)" },
    { target: "closed", label: "Schließen", confirm: true },
  ],
  running: [
    { target: "collecting", label: "Einsammeln" },
    { target: "closed", label: "Sofort einfrieren & schließen", confirm: true },
  ],
  collecting: [
    { target: "closed", label: "Einfrieren & schließen", confirm: true },
  ],
  closed: [],
  archived: [],
};

/**
 * Exam entry screen (for learners launching an exam from Moodle -> start code only)
 * and inline exam control screen (for teachers launching an exam from Moodle, even inside
 * a Moodle iframe with Safari-ITP cookieless Bearer auth).
 */
export function ExamEntryPanel({
  examId,
  mode,
  currentUserId,
  apiFetch,
  onEnteredExam,
  onOpenWorkspace,
  onOpenControl,
  onGoHome,
}: ExamEntryPanelProps) {
  const [examLoadState, setExamLoadState] = useState<
    ExamLoadState<ExamDetailResponse>
  >({
    exam: null,
    loading: true,
    loadError: null,
    reloadError: null,
  });
  const { exam, loading, loadError, reloadError } = examLoadState;
  const loadSeqRef = useRef<number>(0);
  const [startCode, setStartCode] = useState<string>("");
  const [enterBusy, setEnterBusy] = useState<boolean>(false);
  const [enterError, setEnterError] = useState<string | null>(null);
  const [staffBusy, setStaffBusy] = useState<boolean>(false);
  const [staffNotice, setStaffNotice] = useState<string | null>(null);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [pendingStateConfirm, setPendingStateConfirm] = useState<{
    readonly target: ExamLifecycleState;
    readonly label: string;
  } | null>(null);

  const loadExam = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setExamLoadState((prev) => ({
      ...prev,
      loading: true,
      loadError: null,
      reloadError: null,
    }));
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}`,
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          body.message ?? `Prüfung konnte nicht geladen werden (HTTP ${res.status}).`,
        );
      }
      const data = (await res.json()) as ExamDetailResponse;
      if (seq !== loadSeqRef.current) {
        return;
      }
      setExamLoadState({
        exam: data,
        loading: false,
        loadError: null,
        reloadError: null,
      });
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current) {
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : "Prüfung konnte nicht geladen werden.";
      setExamLoadState((prev) => applyExamLoadFailure(prev, message));
    }
  }, [apiFetch, examId]);

  useEffect(() => {
    setExamLoadState({
      exam: null,
      loading: true,
      loadError: null,
      reloadError: null,
    });
    setPendingStateConfirm(null);
  }, [examId]);

  useEffect(() => {
    void loadExam();
  }, [loadExam]);

  const handleEnterExam = async (codeToSubmit: string) => {
    if (exam === null || enterBusy) {
      return;
    }
    setEnterBusy(true);
    setEnterError(null);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(exam.id)}/enter`,
        {
          method: "POST",
          body: JSON.stringify({ startCode: codeToSubmit.trim() }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          code?: string;
          message?: string;
        };
        setEnterError(
          describeExamEnterErrorDe(res.status, body.code, body.message),
        );
        return;
      }
      const entered = (await res.json()) as {
        attemptId: string;
        workspaceId: string;
      };
      await onEnteredExam(exam.id, entered.workspaceId);
    } catch {
      setEnterError(
        "Verbindung fehlgeschlagen. Bitte prüfe dein Netz und versuche es erneut.",
      );
    } finally {
      setEnterBusy(false);
    }
  };

  const executeStateTransition = async (targetState: ExamLifecycleState) => {
    if (exam === null) {
      return;
    }
    setPendingStateConfirm(null);
    setStaffBusy(true);
    setStaffError(null);
    setStaffNotice(null);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(exam.id)}/state`,
        {
          method: "POST",
          body: JSON.stringify({ state: targetState }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          body.message ?? `Statuswechsel fehlgeschlagen (HTTP ${res.status}).`,
        );
      }
      await loadExam();
      setStaffNotice(`Status aktualisiert: ${targetState}.`);
    } catch (err: unknown) {
      setStaffError(
        err instanceof Error ? err.message : "Statuswechsel fehlgeschlagen.",
      );
    } finally {
      setStaffBusy(false);
    }
  };

  if (loading && exam === null) {
    return (
      <section
        aria-label="Prüfung wird geladen"
        style={{
          maxWidth: "680px",
          margin: "24px auto",
          padding: "20px",
          borderRadius: "var(--oide-radius-lg)",
          border: "1px solid var(--oide-border-strong)",
          background: "var(--oide-surface-raised)",
        }}
      >
        Prüfung wird geladen…
      </section>
    );
  }

  if (exam === null) {
    return (
      <section
        aria-label="Prüfung nicht verfügbar"
        style={{
          maxWidth: "680px",
          margin: "24px auto",
          padding: "20px",
          borderRadius: "var(--oide-radius-lg)",
          border: "1px solid var(--oide-border-strong)",
          background: "var(--oide-surface-raised)",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "18px" }}>Prüfung nicht verfügbar</h2>
        <p style={{ margin: 0, color: "var(--oide-fg-muted)" }}>
          {loadError ?? "Die gewählte Prüfung konnte nicht geladen werden."}
        </p>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            onClick={() => void loadExam()}
          >
            Erneut versuchen
          </button>
          <button type="button" class="oide-btn" onClick={onGoHome}>
            Zur Startseite
          </button>
        </div>
      </section>
    );
  }

  const stateMeta = describeExamStateDe(exam.state);
  const isStaff = exam.canManage === true || exam.startCode !== undefined;
  const isStaffView = mode === "control" && isStaff;

  if (isStaffView) {
    const actions = NEXT_STATE_ACTIONS[exam.state] ?? [];
    const moodleParam = formatMoodleExamParam(exam);
    const cockpitHref = `/cockpit?tab=exams&course=${encodeURIComponent(exam.courseId)}&exam=${encodeURIComponent(exam.id)}`;

    return (
      <section
        aria-labelledby="oide-exam-control-heading"
        style={{
          maxWidth: "960px",
          margin: "20px auto",
          padding: "20px",
          borderRadius: "var(--oide-radius-lg)",
          border: "1px solid var(--oide-border-strong)",
          background: "var(--oide-surface-raised)",
          display: "flex",
          flexDirection: "column",
          gap: "16px",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div>
            <h2
              id="oide-exam-control-heading"
              style={{ margin: 0, fontSize: "20px" }}
            >
              {exam.title}
            </h2>
            <p
              style={{
                margin: "6px 0 0",
                fontSize: "13.5px",
                color: "var(--oide-fg-muted)",
              }}
            >
              {MODULE_LABELS_DE[exam.moduleKind]} ·{" "}
              {exam.examMode === "klausur" ? "Klausur" : "Test"} ·{" "}
              {exam.durationMinutes} Min. · Status:{" "}
              <strong>{stateMeta.labelDe}</strong>
              {moodleParam !== null ? (
                <>
                  {" "}
                  · Moodle: <code>{moodleParam}</code>
                </>
              ) : null}
            </p>
          </div>

          <div
            style={{
              padding: "8px 14px",
              borderRadius: "var(--oide-radius-md)",
              border: "1px solid var(--oide-accent)",
              background: "var(--oide-accent-soft)",
              textAlign: "center",
            }}
          >
            <div style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}>
              Startcode
            </div>
            <div
              style={{
                fontSize: "22px",
                fontWeight: 700,
                fontFamily: "var(--oide-font-mono)",
                letterSpacing: "0.14em",
              }}
            >
              {exam.startCode}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          {actions.map((act) => (
            <button
              key={act.target}
              type="button"
              class={
                act.target === "running"
                  ? "oide-btn oide-btn--primary"
                  : "oide-btn"
              }
              disabled={staffBusy}
              onClick={() => {
                if (act.confirm === true) {
                  setPendingStateConfirm({ target: act.target, label: act.label });
                } else {
                  void executeStateTransition(act.target);
                }
              }}
            >
              {act.label}
            </button>
          ))}
          <a
            href={cockpitHref}
            target="_blank"
            rel="noreferrer"
            class="oide-btn"
            style={{ textDecoration: "none" }}
          >
            Im Cockpit öffnen
          </a>
          <button type="button" class="oide-btn" onClick={onGoHome}>
            Zur Startseite
          </button>
        </div>

        {pendingStateConfirm !== null ? (
          <div role="alertdialog" aria-label="Statuswechsel bestätigen" class="oide-exam-confirm-bar">
            <span>
              Prüfung „{exam.title}“ wirklich in den Status „{describeExamStateDe(pendingStateConfirm.target).labelDe}“ versetzen?
            </span>
            <div class="oide-ctrl-toolbar">
              <button
                type="button"
                class="oide-btn"
                disabled={staffBusy}
                onClick={() => setPendingStateConfirm(null)}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--primary"
                disabled={staffBusy}
                onClick={() => void executeStateTransition(pendingStateConfirm.target)}
              >
                {pendingStateConfirm.label} bestätigen
              </button>
            </div>
          </div>
        ) : null}

        {staffNotice !== null ? (
          <div
            role="status"
            style={{
              padding: "10px 12px",
              borderRadius: "var(--oide-radius-sm)",
              border: "1px solid var(--oide-success)",
              background: "var(--oide-success-soft)",
              fontSize: "13.5px",
            }}
          >
            {staffNotice}
          </div>
        ) : null}

        {(staffError ?? reloadError) !== null ? (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              borderRadius: "var(--oide-radius-sm)",
              border: "1px solid var(--oide-danger)",
              background: "var(--oide-danger-soft)",
              color: "var(--oide-danger)",
              fontSize: "13.5px",
            }}
          >
            {staffError ?? reloadError}
          </div>
        ) : null}

        <ExamGradeReleaseSection
          examId={exam.id}
          examState={exam.state}
          externalDetail={exam}
          onRefreshDetail={loadExam}
          apiFetch={apiFetch}
          onNotice={setStaffNotice}
          onError={setStaffError}
        />
      </section>
    );
  }

  // Learner exam entry / start-code screen.
  // Always match strictly by currentUserId so staff/proctors never see a student's attempt as theirs.
  const ownAttempt = findOwnExamAttempt(exam.attempts, currentUserId);
  const learnerView = resolveLearnerExamEntryView(exam.state, ownAttempt);

  return (
    <section
      aria-labelledby="oide-exam-entry-heading"
      style={{
        maxWidth: "560px",
        margin: "28px auto",
        padding: "22px",
        borderRadius: "var(--oide-radius-lg)",
        border: "1px solid var(--oide-border-strong)",
        background: "var(--oide-surface-raised)",
        color: "var(--oide-fg)",
        display: "flex",
        flexDirection: "column",
        gap: "16px",
      }}
    >
      {isStaff && onOpenControl !== undefined ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            flexWrap: "wrap",
            padding: "10px 12px",
            borderRadius: "var(--oide-radius-md)",
            border: "1px solid var(--oide-border-strong)",
            background: "var(--oide-surface)",
            fontSize: "13.5px",
          }}
        >
          <span>Du siehst die Prüflingsansicht dieser Prüfung.</span>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            onClick={onOpenControl}
          >
            Zur Prüfungssteuerung
          </button>
        </div>
      ) : null}
      <div>
        <div
          style={{
            display: "flex",
            gap: "8px",
            flexWrap: "wrap",
            marginBottom: "8px",
            fontSize: "12.5px",
          }}
        >
          <span class="oide-ctrl-badge">{MODULE_LABELS_DE[exam.moduleKind]}</span>
          <span class="oide-ctrl-badge">
            {exam.examMode === "klausur" ? "Klausur" : "Prüfung"}
          </span>
          <span class="oide-ctrl-badge">{exam.durationMinutes} Min.</span>
          <span class="oide-ctrl-badge">{stateMeta.labelDe}</span>
        </div>
        <h2
          id="oide-exam-entry-heading"
          style={{ margin: 0, fontSize: "20px", lineHeight: 1.3 }}
        >
          {exam.title}
        </h2>
      </div>

      {reloadError !== null ? (
        <div
          role="alert"
          style={{
            padding: "10px 12px",
            borderRadius: "var(--oide-radius-sm)",
            border: "1px solid var(--oide-danger)",
            background: "var(--oide-danger-soft)",
            color: "var(--oide-danger)",
            fontSize: "13.5px",
          }}
        >
          {reloadError}
        </div>
      ) : null}

      {learnerView === "submitted" && ownAttempt !== undefined ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            padding: "14px",
            borderRadius: "var(--oide-radius-md)",
            border: "1px solid var(--oide-success)",
            background: "var(--oide-success-soft)",
          }}
        >
          <strong>Deine Abgabe wurde gespeichert und versiegelt.</strong>
          {ownAttempt.receiptSha256 !== undefined ? (
            <div
              style={{
                fontSize: "12.5px",
                fontFamily: "var(--oide-font-mono)",
                color: "var(--oide-fg-muted)",
              }}
            >
              Quittung: {ownAttempt.receiptSha256.slice(0, 16)}…
            </div>
          ) : null}
          {ownAttempt.releasedAt !== undefined &&
          ownAttempt.resultPoints !== undefined &&
          ownAttempt.resultPointsMax !== undefined ? (
            <div style={{ fontSize: "15px" }}>
              Ergebnis:{" "}
              <strong>
                {formatExamScoreDe(
                  ownAttempt.resultPoints,
                  ownAttempt.resultPointsMax,
                )}{" "}
                Punkte
              </strong>
              {ownAttempt.resultMessage !== undefined &&
              ownAttempt.resultMessage.length > 0 ? (
                <p style={{ margin: "6px 0 0", fontSize: "13.5px" }}>
                  {ownAttempt.resultMessage}
                </p>
              ) : null}
            </div>
          ) : null}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {ownAttempt.workspaceId !== undefined ? (
              <button
                type="button"
                class="oide-btn"
                onClick={() => onOpenWorkspace(ownAttempt.workspaceId!)}
              >
                Abgabe ansehen (schreibgeschützt)
              </button>
            ) : null}
            <button type="button" class="oide-btn" onClick={onGoHome}>
              Zur Startseite
            </button>
          </div>
        </div>
      ) : learnerView === "resume_writing" && ownAttempt !== undefined ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <p style={{ margin: 0, fontSize: "14.5px" }}>
            Deine Prüfung läuft bereits. Du kannst direkt weiterarbeiten.
          </p>
          {enterError !== null ? (
            <div role="alert" style={{ color: "var(--oide-danger)", fontWeight: 500 }}>
              {enterError}
            </div>
          ) : null}
          <div>
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              disabled={enterBusy}
              onClick={() => void handleEnterExam("resume")}
            >
              {enterBusy ? "Wird geöffnet…" : "Prüfung fortsetzen"}
            </button>
          </div>
        </div>
      ) : learnerView === "ended_writing" ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            padding: "14px",
            borderRadius: "var(--oide-radius-md)",
            border: "1px solid var(--oide-border-strong)",
            background: "var(--oide-surface)",
          }}
        >
          <strong>
            {exam.state === "collecting"
              ? "Die Bearbeitungszeit ist abgelaufen."
              : "Die Prüfung ist beendet."}
          </strong>
          <p style={{ margin: 0, fontSize: "14.5px", color: "var(--oide-fg-muted)" }}>
            {exam.state === "collecting"
              ? "Deine gespeicherte Arbeit wird gerade von deiner Lehrkraft eingesammelt. Eine weitere Bearbeitung ist nicht mehr möglich."
              : "Deine gespeicherte Arbeit liegt deiner Lehrkraft vor. Eine weitere Bearbeitung ist nicht mehr möglich."}
          </p>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              class="oide-btn"
              disabled={loading}
              onClick={() => void loadExam()}
            >
              {loading ? "Wird geprüft…" : "Status aktualisieren"}
            </button>
            <button type="button" class="oide-btn" onClick={onGoHome}>
              Zur Startseite
            </button>
          </div>
        </div>
      ) : learnerView === "preparing" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <p style={{ margin: 0, fontSize: "14.5px" }}>
            Die Prüfung wurde noch nicht freigegeben. Sobald deine Lehrkraft sie
            startet, kannst du hier den Startcode eingeben.
          </p>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              disabled={loading}
              onClick={() => void loadExam()}
            >
              {loading ? "Wird geprüft…" : "Status aktualisieren"}
            </button>
            <button type="button" class="oide-btn" onClick={onGoHome}>
              Zur Startseite
            </button>
          </div>
        </div>
      ) : learnerView === "enter_start_code" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmitStartCode(startCode, exam.state, enterBusy)) {
              void handleEnterExam(startCode);
            }
          }}
          style={{ display: "flex", flexDirection: "column", gap: "12px" }}
        >
          <p style={{ margin: 0, fontSize: "14.5px" }}>
            Gib den Startcode deiner Lehrkraft ein, um die Prüfung zu beginnen.
          </p>
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "6px",
              fontSize: "13.5px",
              fontWeight: 600,
            }}
          >
            Startcode
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={16}
              placeholder="z. B. 4821"
              value={startCode}
              onInput={(e) => setStartCode(e.currentTarget.value)}
              style={{
                width: "100%",
                minHeight: "48px",
                padding: "8px 12px",
                borderRadius: "var(--oide-radius-sm)",
                border: "1px solid var(--oide-border-strong)",
                background: "var(--oide-surface)",
                color: "var(--oide-fg)",
                fontSize: "18px",
                fontFamily: "var(--oide-font-mono)",
                letterSpacing: "0.14em",
              }}
            />
          </label>
          {enterError !== null ? (
            <div role="alert" style={{ color: "var(--oide-danger)", fontWeight: 500 }}>
              {enterError}
            </div>
          ) : null}
          <div>
            <button
              type="submit"
              class="oide-btn oide-btn--primary"
              disabled={!canSubmitStartCode(startCode, exam.state, enterBusy)}
            >
              {enterBusy ? "Wird gestartet…" : "Prüfung starten"}
            </button>
          </div>
        </form>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <p style={{ margin: 0, fontSize: "14.5px", color: "var(--oide-fg-muted)" }}>
            Diese Prüfung ist bereits beendet und kann nicht mehr gestartet werden.
          </p>
          <div>
            <button type="button" class="oide-btn" onClick={onGoHome}>
              Zur Startseite
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export interface MissingExamPanelProps {
  readonly courseTitle: string;
  readonly courseId: string;
  readonly canManage: boolean;
  readonly slug: string | null;
  readonly onShowCourse: () => void;
}

/** Shown after an LTI launch whose `exam_slug` does not match any exam in the course yet. */
export function MissingExamPanel({
  courseTitle,
  courseId,
  canManage,
  slug,
  onShowCourse,
}: MissingExamPanelProps) {
  return (
    <section
      aria-labelledby="oide-missing-exam-title"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "18px",
        borderRadius: "var(--oide-radius-lg)",
        border: "1px solid var(--oide-border-strong)",
        background: "var(--oide-surface-raised)",
        color: "var(--oide-fg)",
        fontSize: "14.5px",
        lineHeight: 1.5,
      }}
    >
      <h2 id="oide-missing-exam-title" style={{ margin: 0, fontSize: "18px" }}>
        {canManage
          ? "Diese Prüfung gibt es noch nicht"
          : "Diese Prüfung steht noch nicht bereit"}
      </h2>
      {canManage ? (
        <p style={{ margin: 0 }}>
          Im Kurs „{courseTitle}“ gibt es noch keine Prüfung
          {slug !== null ? (
            <>
              {" "}
              mit der Kennung <code>{slug}</code>
            </>
          ) : null}
          . Lege die Prüfung im Cockpit an oder korrigiere den Parameter{" "}
          <code>exam_slug</code> in Moodle.
        </p>
      ) : (
        <p style={{ margin: 0 }}>
          Im Kurs „{courseTitle}“ steht diese Prüfung noch nicht bereit. Sag
          deiner Lehrkraft Bescheid und öffne den Link danach noch einmal.
        </p>
      )}
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        {canManage ? (
          <a
            href={`/cockpit?tab=exams&course=${encodeURIComponent(courseId)}`}
            target="_blank"
            rel="noreferrer"
            class="oide-btn oide-btn--primary"
            style={{ textDecoration: "none" }}
          >
            Prüfung im Cockpit anlegen
          </a>
        ) : null}
        <button type="button" class="oide-btn" onClick={onShowCourse}>
          Zum Kurs
        </button>
      </div>
    </section>
  );
}
