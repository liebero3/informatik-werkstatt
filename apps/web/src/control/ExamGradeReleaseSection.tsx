import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { OIDE_API_PREFIX } from "@oide/contracts";
import {
  EMPTY_EXAM_LTI_SUMMARY,
  describeAttemptGradeStatusDe,
  describeExamAttemptStateDe,
  formatExamScoreDe,
  initialScoreDraftForAttempt,
  isAttemptGradable,
  parseExamScoreInputs,
  reconcileScoreDrafts,
  type ExamAttemptDetail,
  type ExamDetailResponse,
  type GradeStatusTone,
  type ScoreDraft,
} from "./exam-grade-helpers.js";

export interface ExamGradeReleaseSectionProps {
  readonly examId: string;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
  readonly onChanged?: () => void;
}

function badgeClassForTone(tone: GradeStatusTone): string {
  switch (tone) {
    case "accent":
      return "oide-ctrl-badge oide-ctrl-badge--accent";
    case "success":
      return "oide-ctrl-badge oide-ctrl-badge--success";
    case "warning":
      return "oide-ctrl-badge oide-ctrl-badge--warning";
    case "danger":
      return "oide-ctrl-badge oide-ctrl-badge--warning";
    default:
      return "oide-ctrl-badge";
  }
}

function badgeStyleForTone(tone: GradeStatusTone): Record<string, string> | undefined {
  if (tone === "danger") {
    return {
      borderColor: "var(--oide-danger)",
      background: "var(--oide-danger-soft)",
      color: "var(--oide-danger)",
    };
  }
  return undefined;
}

/**
 * Teacher view for entering exam attempt points, explicitly releasing grades to Moodle
 * (LTI 1.1 Outcomes / LTI 1.3 AGS), and monitoring / retrying `lms_grade_outbox` deliveries.
 * Unscored/ungraded activities show no warnings.
 */
export function ExamGradeReleaseSection({
  examId,
  apiFetch,
  onNotice,
  onError,
  onChanged,
}: ExamGradeReleaseSectionProps) {
  const [detail, setDetail] = useState<ExamDetailResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Readonly<Record<string, ScoreDraft>>>({});
  const defaultMaxPointsRef = useRef<string>("20");
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const loadSeqRef = useRef<number>(0);

  const loadDetail = useCallback(
    async (refreshAttemptIds?: ReadonlySet<string>) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}`,
        );
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            message?: string;
          };
          throw new Error(
            errBody.message ?? `Prüfungsdetails konnten nicht geladen werden (HTTP ${res.status})`,
          );
        }
        const next = (await res.json()) as ExamDetailResponse;
        if (seq !== loadSeqRef.current) {
          return;
        }
        setDetail(next);
        setDrafts((prev) =>
          reconcileScoreDrafts(
            prev,
            next.attempts,
            defaultMaxPointsRef.current,
            refreshAttemptIds,
          ),
        );
      } catch (err: unknown) {
        if (seq === loadSeqRef.current) {
          onErrorRef.current(
            err instanceof Error
              ? err.message
              : "Prüfungsdetails konnten nicht geladen werden.",
          );
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [apiFetch, examId],
  );

  useEffect(() => {
    defaultMaxPointsRef.current = "20";
    setDrafts({});
    setDetail(null);
  }, [examId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const updateDraft = (
    attempt: ExamAttemptDetail,
    patch: Partial<ScoreDraft>,
  ) => {
    setDrafts((prev) => {
      const current =
        prev[attempt.attemptId] ??
        initialScoreDraftForAttempt(attempt, defaultMaxPointsRef.current);
      return {
        ...prev,
        [attempt.attemptId]: { ...current, ...patch },
      };
    });
  };

  const handleSaveScore = async (attempt: ExamAttemptDetail) => {
    onError(null);
    onNotice(null);
    const draft =
      drafts[attempt.attemptId] ??
      initialScoreDraftForAttempt(attempt, defaultMaxPointsRef.current);
    const parsed = parseExamScoreInputs(draft.points, draft.pointsMax);
    if (!parsed.ok) {
      onError(parsed.errorDe);
      return;
    }

    setBusyKey(`save:${attempt.attemptId}`);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attempt.attemptId)}/grade`,
        {
          method: "PUT",
          body: JSON.stringify({
            points: parsed.points,
            pointsMax: parsed.pointsMax,
            ...(draft.message.trim().length > 0
              ? { message: draft.message.trim() }
              : {}),
          }),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          errBody.message ?? `Punkte konnten nicht gespeichert werden (HTTP ${res.status})`,
        );
      }
      defaultMaxPointsRef.current = String(parsed.pointsMax);
      await loadDetail(new Set([attempt.attemptId]));
      onChanged?.();
      onNotice(
        `Bewertung für ${attempt.displayName} gespeichert (${formatExamScoreDe(parsed.points, parsed.pointsMax)}). Punkte werden erst nach Freigabe übermittelt.`,
      );
    } catch (err: unknown) {
      onError(
        err instanceof Error
          ? err.message
          : "Bewertung konnte nicht gespeichert werden.",
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleReleaseGrades = async (attemptIds?: readonly string[]) => {
    if (detail === null) {
      return;
    }
    const isBulk = attemptIds === undefined;
    if (
      isBulk &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Alle bewerteten, noch nicht freigegebenen Ergebnisse für „${detail.title}“ jetzt freigeben? Bei benoteten Moodle-Aktivitäten werden die Punkte anschließend ins Bewertungsbuch übertragen.`,
      )
    ) {
      return;
    }

    setBusyKey(isBulk ? "release-all" : `release:${attemptIds[0]}`);
    onError(null);
    onNotice(null);
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}/grades/release`,
        {
          method: "POST",
          body: JSON.stringify(
            attemptIds !== undefined ? { attemptIds } : {},
          ),
        },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          errBody.message ?? `Freigabe fehlgeschlagen (HTTP ${res.status})`,
        );
      }
      const data = (await res.json()) as {
        releasedAttemptIds: string[];
        enqueuedCount: number;
      };
      await loadDetail();
      onChanged?.();
      if (data.releasedAttemptIds.length === 0) {
        onNotice("Keine neuen bewerteten Abgaben zur Freigabe vorhanden.");
      } else if (data.enqueuedCount > 0) {
        onNotice(
          `${data.releasedAttemptIds.length} Ergebnis(se) freigegeben — ${data.enqueuedCount} Übertragung(en) an Moodle gestartet.`,
        );
      } else {
        onNotice(`${data.releasedAttemptIds.length} Ergebnis(se) freigegeben.`);
      }
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Freigabe fehlgeschlagen.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRetryOutbox = async (outboxId?: string) => {
    setBusyKey(outboxId !== undefined ? `retry:${outboxId}` : "retry-all");
    onError(null);
    onNotice(null);
    try {
      const url =
        outboxId !== undefined
          ? `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}/grades/outbox/${encodeURIComponent(outboxId)}/retry`
          : `${OIDE_API_PREFIX}/exams/${encodeURIComponent(examId)}/grades/outbox/retry-failed`;
      const res = await apiFetch(url, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          errBody.message ?? `Erneutes Senden fehlgeschlagen (HTTP ${res.status})`,
        );
      }
      await loadDetail();
      onChanged?.();
      onNotice("Übertragung an Moodle erneut angestoßen.");
    } catch (err: unknown) {
      onError(
        err instanceof Error ? err.message : "Erneutes Senden fehlgeschlagen.",
      );
    } finally {
      setBusyKey(null);
    }
  };

  if (loading && detail === null) {
    return (
      <div class="oide-ctrl-subtitle" style={{ padding: "8px 0" }}>
        Abgaben &amp; Bewertungsstatus werden geladen…
      </div>
    );
  }

  if (detail === null) {
    return null;
  }

  const summary = detail.ltiSummary ?? EMPTY_EXAM_LTI_SUMMARY;
  const canManage = detail.canManage !== false;
  const hasFailedOrRetrying =
    summary.retryableCount > 0 || summary.failedCount > 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        paddingTop: "12px",
        borderTop: "1px solid var(--oide-border)",
        width: "100%",
      }}
    >
      <div
        class="oide-ctrl-row"
        style={{ justifyContent: "space-between", alignItems: "center" }}
      >
        <div class="oide-ctrl-row">
          <strong style={{ fontSize: "13.5px" }}>
            Abgaben, Punkte &amp; Moodle-Rückgabe
          </strong>
          {summary.readyToReleaseCount > 0 ? (
            <span class="oide-ctrl-badge oide-ctrl-badge--accent">
              {summary.readyToReleaseCount} bereit zur Freigabe
            </span>
          ) : null}
          {summary.sentCount > 0 ? (
            <span class="oide-ctrl-badge oide-ctrl-badge--success">
              {summary.sentCount} in Moodle angekommen
            </span>
          ) : null}
          {summary.pendingCount > 0 ? (
            <span class="oide-ctrl-badge oide-ctrl-badge--accent">
              {summary.pendingCount} wird gesendet
            </span>
          ) : null}
          {summary.retryableCount > 0 ? (
            <span class="oide-ctrl-badge oide-ctrl-badge--warning">
              {summary.retryableCount} noch nicht angekommen (Wiederholung)
            </span>
          ) : null}
          {summary.failedCount > 0 ? (
            <span
              class="oide-ctrl-badge"
              style={badgeStyleForTone("danger")}
            >
              {summary.failedCount} fehlgeschlagen
            </span>
          ) : null}
        </div>

        <div class="oide-ctrl-toolbar">
          {canManage && summary.readyToReleaseCount > 0 ? (
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              disabled={busyKey !== null}
              onClick={() => void handleReleaseGrades()}
            >
              {busyKey === "release-all"
                ? "Wird freigegeben…"
                : `Alle bewerteten Punkte freigeben (${summary.readyToReleaseCount})`}
            </button>
          ) : null}
          {canManage && hasFailedOrRetrying ? (
            <button
              type="button"
              class="oide-btn"
              disabled={busyKey !== null}
              onClick={() => void handleRetryOutbox()}
            >
              Fehlgeschlagene erneut senden
            </button>
          ) : null}
          <button
            type="button"
            class="oide-btn"
            disabled={loading || busyKey !== null}
            onClick={() => void loadDetail()}
          >
            Status aktualisieren
          </button>
        </div>
      </div>

      {detail.attempts.length === 0 ? (
        <div class="oide-ctrl-subtitle">
          Es liegen noch keine Prüfungsversuche vor.
        </div>
      ) : (
        <div class="oide-ctrl-list">
          {detail.attempts.map((attempt) => {
            const statusView = describeAttemptGradeStatusDe(attempt);
            const gradable =
              canManage && isAttemptGradable(attempt.state, detail.state);
            const draft =
              drafts[attempt.attemptId] ??
              initialScoreDraftForAttempt(attempt, defaultMaxPointsRef.current);

            return (
              <div
                key={attempt.attemptId}
                class="oide-ctrl-list-item"
                style={{
                  alignItems: "flex-start",
                  background: "var(--oide-surface-raised)",
                }}
              >
                <div style={{ minWidth: "200px", flex: "1 1 240px" }}>
                  <div class="oide-ctrl-row">
                    <strong>{attempt.displayName}</strong>
                    <span class="oide-ctrl-badge">
                      {describeExamAttemptStateDe(attempt.state)}
                    </span>
                    <span
                      class={badgeClassForTone(statusView.tone)}
                      style={badgeStyleForTone(statusView.tone)}
                    >
                      {statusView.labelDe}
                    </span>
                  </div>
                  <div class="oide-ctrl-subtitle" style={{ marginTop: "4px" }}>
                    Punkte:{" "}
                    <strong>
                      {formatExamScoreDe(
                        attempt.resultPoints,
                        attempt.resultPointsMax,
                      )}
                    </strong>
                    {attempt.resultOverall !== undefined &&
                    attempt.resultPassed !== undefined ? (
                      <>
                        {" "}
                        · Tests: {attempt.resultPassed}/{attempt.resultOverall}
                      </>
                    ) : null}
                    {attempt.workspaceId !== undefined ? (
                      <>
                        {" "}
                        ·{" "}
                        <a
                          href={`/app/workspace/${encodeURIComponent(attempt.workspaceId)}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Abgabe ansehen
                        </a>
                      </>
                    ) : null}
                  </div>
                  {statusView.detailDe !== null ? (
                    <div
                      class="oide-ctrl-subtitle"
                      style={{
                        marginTop: "4px",
                        color:
                          statusView.tone === "danger"
                            ? "var(--oide-danger)"
                            : statusView.tone === "warning"
                              ? "var(--oide-warning)"
                              : "var(--oide-fg-muted)",
                      }}
                    >
                      {statusView.detailDe}
                    </div>
                  ) : null}
                </div>

                <div
                  class="oide-ctrl-toolbar"
                  style={{ alignItems: "center", justifyContent: "flex-end" }}
                >
                  {gradable ? (
                    <>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`Punkte für ${attempt.displayName}`}
                        placeholder="Punkte"
                        class="oide-ctrl-input"
                        value={draft.points}
                        onInput={(e) =>
                          updateDraft(attempt, {
                            points: e.currentTarget.value,
                          })
                        }
                        style={{ width: "74px" }}
                      />
                      <span aria-hidden="true">/</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`Maximalpunkte für ${attempt.displayName}`}
                        placeholder="Max"
                        class="oide-ctrl-input"
                        value={draft.pointsMax}
                        onInput={(e) =>
                          updateDraft(attempt, {
                            pointsMax: e.currentTarget.value,
                          })
                        }
                        style={{ width: "68px" }}
                      />
                      <button
                        type="button"
                        class="oide-btn"
                        disabled={busyKey !== null}
                        onClick={() => void handleSaveScore(attempt)}
                      >
                        {busyKey === `save:${attempt.attemptId}`
                          ? "Speichert…"
                          : "Speichern"}
                      </button>
                    </>
                  ) : null}

                  {canManage && statusView.canRelease ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void handleReleaseGrades([attempt.attemptId])
                      }
                    >
                      Freigeben
                    </button>
                  ) : null}

                  {canManage &&
                  statusView.canRetry &&
                  attempt.lmsPassback?.outboxId !== undefined ? (
                    <button
                      type="button"
                      class="oide-btn"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void handleRetryOutbox(attempt.lmsPassback!.outboxId)
                      }
                    >
                      Erneut senden
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
