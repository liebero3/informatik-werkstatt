import type { ExamLifecycleState, ModuleKind } from "@oide/contracts";

export type OutboxDeliveryStatus =
  | "pending"
  | "sending"
  | "sent"
  | "failed_retryable"
  | "failed_permanent";

export type LmsPassbackMode = "lti11" | "lti13" | "ungraded" | "none";

export interface ExamGradeSummary {
  readonly graded: number;
  readonly readyToRelease: number;
  readonly released: number;
  readonly outboxPending: number;
  readonly outboxSent: number;
  readonly outboxRetrying: number;
  readonly outboxFailed: number;
}

export interface ExamListItem {
  readonly id: string;
  readonly courseId: string;
  readonly assignmentId?: string;
  readonly assignmentSlug?: string;
  readonly examSlug?: string;
  readonly title: string;
  readonly moduleKind: ModuleKind;
  readonly examMode: "test" | "klausur";
  readonly state: ExamLifecycleState;
  readonly durationMinutes: number;
  readonly startCode?: string;
  readonly attemptSummary?: {
    readonly total: number;
    readonly writing: number;
    readonly submitted: number;
  };
  readonly gradeSummary?: ExamGradeSummary;
  readonly createdAt: string;
}

export interface ExamAttemptLmsPassback {
  readonly mode: LmsPassbackMode;
  readonly outboxId?: string;
  readonly outboxStatus?: OutboxDeliveryStatus;
  readonly attempts?: number;
  readonly nextRetryAt?: string;
  readonly lastError?: string;
  readonly sentAt?: string;
}

export interface ExamAttemptDetail {
  readonly attemptId: string;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly state: string;
  readonly variant: string;
  readonly workspaceId?: string;
  readonly allowanceMinutes: number;
  readonly startedAt?: string;
  readonly deadlineAt?: string;
  readonly submittedAt?: string;
  readonly frozenAt?: string;
  readonly frozenCommitOid?: string;
  readonly receiptSha256?: string;
  readonly checkedAt?: string;
  readonly resultPassed?: number;
  readonly resultOverall?: number;
  readonly resultPoints?: number;
  readonly resultPointsMax?: number;
  readonly resultMessage?: string;
  readonly releasedAt?: string;
  readonly sentAt?: string;
  readonly sentScore?: number;
  readonly errorText?: string;
  readonly lmsPassback?: ExamAttemptLmsPassback;
}

export interface ExamLtiSummary {
  readonly hasGradedLtiBindings: boolean;
  readonly readyToReleaseCount: number;
  readonly pendingCount: number;
  readonly sentCount: number;
  readonly retryableCount: number;
  readonly failedCount: number;
  readonly ungradedCount: number;
}

export interface ExamDetailResponse extends ExamListItem {
  readonly canManage?: boolean;
  readonly attempts: readonly ExamAttemptDetail[];
  readonly ltiSummary?: ExamLtiSummary;
}

export interface ExamOutboxEntry {
  readonly outboxId: string;
  readonly attemptId: string | null;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly protocol: "lti11_outcomes" | "lti13_ags" | "unknown";
  readonly platformName: string;
  readonly scoreGiven: number | null;
  readonly scoreMaximum: number | null;
  readonly status: OutboxDeliveryStatus;
  readonly attempts: number;
  readonly nextRetryAt: string;
  readonly lastError: string | null;
  readonly sentAt: string | null;
  readonly createdAt: string;
}

export interface ExamOutboxResponse {
  readonly examId: string;
  readonly summary: {
    readonly total: number;
    readonly pending: number;
    readonly sending: number;
    readonly sent: number;
    readonly failedRetryable: number;
    readonly failedPermanent: number;
  };
  readonly items: readonly ExamOutboxEntry[];
}

export type GradeStatusTone =
  | "neutral"
  | "accent"
  | "success"
  | "warning"
  | "danger";

export interface AttemptGradeStatusView {
  readonly labelDe: string;
  readonly tone: GradeStatusTone;
  readonly detailDe: string | null;
  readonly canRelease: boolean;
  readonly canRetry: boolean;
}

export interface ParsedScoreResult {
  readonly ok: true;
  readonly points: number;
  readonly pointsMax: number;
}

export interface ParsedScoreError {
  readonly ok: false;
  readonly errorDe: string;
}

function parseLocaleDecimal(raw: string): number {
  const normalized = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return Number.NaN;
  }
  return Number.parseFloat(normalized);
}

/**
 * Validates and parses teacher-entered points and maximum points (accepts comma or dot decimals).
 */
export function parseExamScoreInputs(
  pointsRaw: string,
  pointsMaxRaw: string,
): ParsedScoreResult | ParsedScoreError {
  const points = parseLocaleDecimal(pointsRaw);
  const pointsMax = parseLocaleDecimal(pointsMaxRaw);
  if (!Number.isFinite(points) || points < 0) {
    return {
      ok: false,
      errorDe: "Bitte eine gültige Punktzahl (mindestens 0) eingeben.",
    };
  }
  if (!Number.isFinite(pointsMax) || pointsMax <= 0 || pointsMax > 10_000) {
    return {
      ok: false,
      errorDe: "Bitte eine gültige Maximalpunktzahl (> 0) eingeben.",
    };
  }
  if (points > pointsMax) {
    return {
      ok: false,
      errorDe: "Die erreichten Punkte dürfen nicht höher sein als die Maximalpunktzahl.",
    };
  }
  return { ok: true, points, pointsMax };
}

/**
 * Formats a score in German decimal style (e.g. `17,5 / 20`).
 */
export function formatExamScoreDe(
  points: number | undefined,
  pointsMax: number | undefined,
): string {
  if (points === undefined || pointsMax === undefined) {
    return "—";
  }
  const fmt = (n: number) =>
    Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(".", ",");
  return `${fmt(points)} / ${fmt(pointsMax)}`;
}

/**
 * Returns the canonical custom parameter teachers enter in Moodle for this exam.
 */
export function formatMoodleExamParam(exam: {
  readonly examSlug?: string;
  readonly assignmentSlug?: string;
}): string | null {
  if (exam.examSlug !== undefined && exam.examSlug.trim().length > 0) {
    return `exam_slug=${exam.examSlug.trim()}`;
  }
  if (exam.assignmentSlug !== undefined && exam.assignmentSlug.trim().length > 0) {
    return `assignment_slug=${exam.assignmentSlug.trim()}`;
  }
  return null;
}

const ALWAYS_GRADABLE_STATES: ReadonlySet<string> = new Set([
  "submitted",
  "frozen",
  "checking",
  "checked",
  "sent",
  "error",
]);

export function isAttemptGradable(
  attemptState: string,
  examState: ExamLifecycleState,
): boolean {
  if (ALWAYS_GRADABLE_STATES.has(attemptState)) {
    return true;
  }
  return (
    attemptState === "writing" &&
    (examState === "collecting" || examState === "closed")
  );
}

function buildRetryDetailDe(passback: ExamAttemptLmsPassback): string {
  const parts: string[] = [];
  if (passback.attempts !== undefined && passback.attempts > 0) {
    parts.push(`Versuch ${passback.attempts}`);
  }
  if (passback.lastError !== undefined && passback.lastError.length > 0) {
    parts.push(passback.lastError);
  }
  return parts.length > 0 ? parts.join(" · ") : "Übertragung an Moodle fehlgeschlagen.";
}

/**
 * Computes the German status label, visual tone, and available actions for an exam attempt.
 * Unscored/ungraded LTI activities (`mode: "ungraded"`) and standalone attempts (`mode: "none"`)
 * NEVER emit warnings about Moodle.
 */
export function describeAttemptGradeStatusDe(
  attempt: ExamAttemptDetail,
): AttemptGradeStatusView {
  const hasScore =
    attempt.resultPoints !== undefined && attempt.resultPointsMax !== undefined;
  const passback = attempt.lmsPassback;
  const isGradedLti =
    passback?.mode === "lti11" || passback?.mode === "lti13";

  if (!hasScore) {
    return {
      labelDe: "Noch nicht bewertet",
      tone: "neutral",
      detailDe: null,
      canRelease: false,
      canRetry: false,
    };
  }

  if (attempt.releasedAt === undefined) {
    return {
      labelDe: "Bereit zur Freigabe",
      tone: "accent",
      detailDe: isGradedLti
        ? "Noch nicht freigegeben — Punkte werden erst nach Freigabe an Moodle gesendet."
        : null,
      canRelease: true,
      canRetry: false,
    };
  }

  // Ungraded Moodle activity or standalone learner: release succeeds silently with ZERO warning.
  if (!isGradedLti || passback === undefined) {
    return {
      labelDe: "Freigegeben",
      tone: "success",
      detailDe: null,
      canRelease: false,
      canRetry: false,
    };
  }

  switch (passback.outboxStatus) {
    case "sent":
      return {
        labelDe: "In Moodle angekommen",
        tone: "success",
        detailDe: null,
        canRelease: false,
        canRetry: false,
      };
    case "pending":
    case "sending":
      return {
        labelDe: "Wird an Moodle gesendet…",
        tone: "accent",
        detailDe: null,
        canRelease: false,
        canRetry: false,
      };
    case "failed_retryable":
      return {
        labelDe: "Noch nicht angekommen (Wiederholung geplant)",
        tone: "warning",
        detailDe: buildRetryDetailDe(passback),
        canRelease: false,
        canRetry: passback.outboxId !== undefined,
      };
    case "failed_permanent":
      return {
        labelDe: "Übertragung fehlgeschlagen",
        tone: "danger",
        detailDe: buildRetryDetailDe(passback),
        canRelease: false,
        canRetry: passback.outboxId !== undefined,
      };
    default:
      return {
        labelDe: "Freigegeben",
        tone: "success",
        detailDe: null,
        canRelease: false,
        canRetry: false,
      };
  }
}

export interface ExamPassbackRollup {
  readonly total: number;
  readonly graded: number;
  readonly readyToRelease: number;
  readonly sent: number;
  readonly pending: number;
  readonly retrying: number;
  readonly failed: number;
  readonly notArrivedCount: number;
}

export function summarizeExamPassback(
  attempts: readonly ExamAttemptDetail[],
): ExamPassbackRollup {
  let graded = 0;
  let readyToRelease = 0;
  let sent = 0;
  let pending = 0;
  let retrying = 0;
  let failed = 0;

  for (const attempt of attempts) {
    if (
      attempt.resultPoints !== undefined &&
      attempt.resultPointsMax !== undefined
    ) {
      graded += 1;
      if (attempt.releasedAt === undefined) {
        readyToRelease += 1;
      }
    }
    const status = attempt.lmsPassback?.outboxStatus;
    if (status === "sent") {
      sent += 1;
    } else if (status === "pending" || status === "sending") {
      pending += 1;
    } else if (status === "failed_retryable") {
      retrying += 1;
    } else if (status === "failed_permanent") {
      failed += 1;
    }
  }

  return {
    total: attempts.length,
    graded,
    readyToRelease,
    sent,
    pending,
    retrying,
    failed,
    notArrivedCount: pending + retrying + failed,
  };
}

export function describeExamAttemptStateDe(state: string): string {
  switch (state) {
    case "waiting":
      return "Wartet";
    case "writing":
      return "Schreibt";
    case "submitted":
      return "Abgegeben";
    case "frozen":
      return "Eingefroren";
    case "checking":
      return "Wird geprüft";
    case "checked":
      return "Bewertet";
    case "sent":
      return "Gesendet";
    case "error":
      return "Fehler";
    case "archived":
      return "Archiviert";
    default:
      return state;
  }
}
