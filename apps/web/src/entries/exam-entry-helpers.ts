import type { ExamLifecycleState, Principal } from "@oide/contracts";
import { displayableSlug } from "./missing-assignment-helpers.js";

/** An LTI launch whose `exam_slug` does not match any exam in the course yet. */
export interface MissingExamLink {
  readonly courseId: string;
  /** Canonical slug from the link (only sent to teachers). */
  readonly slug: string | null;
}

export function parseMissingExamLink(
  params: URLSearchParams,
): MissingExamLink | null {
  const courseId = params.get("course") ?? "";
  if (params.get("missingExam") !== "1" || !/^\d+$/.test(courseId)) {
    return null;
  }
  const rawSlug = params.get("slug");
  const slug = rawSlug !== null ? displayableSlug(rawSlug) : null;
  return { courseId, slug };
}

/** Resolves the course referenced by a `missingExam=1` handoff link among the user's courses. */
export function findCourseForMissingExam<T extends { readonly id: string }>(
  courses: readonly T[],
  link: MissingExamLink | null,
): T | undefined {
  if (link === null) {
    return undefined;
  }
  return courses.find((course) => course.id === link.courseId);
}

export function describeExamStateDe(state: ExamLifecycleState): {
  readonly labelDe: string;
  readonly tone: "neutral" | "accent" | "warning" | "success";
} {
  switch (state) {
    case "preparing":
      return { labelDe: "Noch nicht freigegeben", tone: "neutral" };
    case "running":
      return { labelDe: "Prüfung läuft", tone: "accent" };
    case "collecting":
      return { labelDe: "Abgabe wird eingesammelt", tone: "warning" };
    case "closed":
      return { labelDe: "Beendet", tone: "neutral" };
    case "archived":
      return { labelDe: "Archiviert", tone: "neutral" };
  }
}

export function describeExamEnterErrorDe(
  status: number,
  code?: string,
  fallbackMessage?: string,
): string {
  switch (code) {
    case "invalid_start_code":
      return "Der Startcode stimmt nicht. Bitte prüfe die Ziffern und versuche es erneut.";
    case "start_code_locked":
      return "Zu viele falsche Versuche. Bitte warte kurz oder melde dich bei deiner Lehrkraft.";
    case "exam_not_running":
      return "Die Prüfung ist gerade nicht freigegeben. Warte, bis deine Lehrkraft sie startet.";
    case "attempt_already_submitted":
      return "Du hast diese Prüfung bereits abgegeben.";
    case "forbidden":
      return "Du bist für den Kurs dieser Prüfung nicht eingeschrieben.";
    default:
      if (status === 403) {
        return "Der Startcode stimmt nicht oder der Zugang ist nicht freigegeben.";
      }
      if (status === 429) {
        return "Zu viele falsche Versuche. Bitte warte kurz.";
      }
      return fallbackMessage ?? `Prüfung konnte nicht gestartet werden (HTTP ${status}).`;
  }
}

export function canSubmitStartCode(
  rawCode: string,
  examState: ExamLifecycleState,
  busy: boolean,
): boolean {
  return !busy && examState === "running" && rawCode.trim().length > 0;
}

/**
 * Selects strictly the signed-in user's own attempt from `exam.attempts`.
 * Never falls back to `attempts[0]`, because staff/proctors receive the whole class's
 * attempts from `GET /api/v2/exams/:examId`.
 */
export function findOwnExamAttempt<T extends { readonly userId: string }>(
  attempts: readonly T[],
  currentUserId: string | null | undefined,
): T | undefined {
  if (
    currentUserId === null ||
    currentUserId === undefined ||
    currentUserId.length === 0
  ) {
    return undefined;
  }
  return attempts.find((attempt) => attempt.userId === currentUserId);
}

export const SUBMITTED_EXAM_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  "submitted",
  "frozen",
  "checking",
  "checked",
  "sent",
  "error",
]);

export type LearnerExamEntryView =
  | "submitted"
  | "resume_writing"
  | "ended_writing"
  | "preparing"
  | "enter_start_code"
  | "ended_without_attempt";

/**
 * Determines which learner screen `ExamEntryPanel` should show for a given exam lifecycle
 * state and optional own attempt. Importantly, an unsubmitted `writing` attempt may only
 * resume via `POST /enter` while `examState === "running"` — once the exam moves to
 * `collecting`, `closed`, or `archived`, learners see a status notice instead of triggering
 * a 409 `exam_not_running` error.
 */
export function resolveLearnerExamEntryView(
  examState: ExamLifecycleState,
  attempt: { readonly state: string; readonly workspaceId?: string } | undefined,
): LearnerExamEntryView {
  if (attempt !== undefined && SUBMITTED_EXAM_ATTEMPT_STATES.has(attempt.state)) {
    return "submitted";
  }
  if (attempt !== undefined && attempt.state === "writing") {
    if (examState === "running" && attempt.workspaceId !== undefined) {
      return "resume_writing";
    }
    if (
      examState === "collecting" ||
      examState === "closed" ||
      examState === "archived"
    ) {
      return "ended_writing";
    }
  }
  if (examState === "preparing") {
    return "preparing";
  }
  if (examState === "running") {
    return "enter_start_code";
  }
  return "ended_without_attempt";
}

export interface ExamFlushSummary {
  readonly ok: boolean;
  readonly failedFileIds: readonly string[];
  readonly conflictFileIds: readonly string[];
  readonly frozenFileIds: readonly string[];
}

export type SubmitExamResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errorDe: string };

/**
 * Flushes all unsaved edits in the active exam workspace BEFORE issuing `POST /exams/:id/submit`.
 * Because submission permanently freezes the workspace on the server, any save failure, conflict,
 * or thrown error MUST abort submission and MUST NOT call `/submit`.
 */
export async function flushAndSubmitExam(params: {
  readonly examId: string;
  readonly workspaceId: string;
  readonly flushAll: (workspaceId: string) => Promise<ExamFlushSummary>;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly apiPrefix: string;
}): Promise<SubmitExamResult> {
  let flush: ExamFlushSummary;
  try {
    flush = await params.flushAll(params.workspaceId);
  } catch {
    return {
      ok: false,
      errorDe:
        "Deine letzten Änderungen konnten nicht gespeichert werden. Die Prüfung wurde noch nicht abgegeben — bitte prüfe deine Verbindung und versuche es erneut.",
    };
  }

  if (flush.conflictFileIds.length > 0) {
    return {
      ok: false,
      errorDe:
        "Mindestens eine Datei hat einen Speicherkonflikt. Die Prüfung wurde noch nicht abgegeben — bitte löse den Konflikt zuerst.",
    };
  }

  if (flush.failedFileIds.length > 0) {
    return {
      ok: false,
      errorDe:
        "Deine letzten Änderungen konnten noch nicht gespeichert werden. Die Prüfung wurde noch nicht abgegeben — bitte prüfe deine Verbindung und versuche es erneut.",
    };
  }

  try {
    const res = await params.apiFetch(
      `${params.apiPrefix}/exams/${encodeURIComponent(params.examId)}/submit`,
      { method: "POST" },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      return {
        ok: false,
        errorDe: body.message ?? `Abgabe fehlgeschlagen (HTTP ${res.status}).`,
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      errorDe:
        err instanceof Error
          ? err.message
          : "Prüfung konnte nicht abgegeben werden.",
    };
  }
}

export const EXAM_PANEL_CHUNK_ERROR_DE =
  "Die Prüfungsansicht konnte nicht geladen werden. Bitte prüfe deine Verbindung und versuche es erneut.";

export type ExamPanelChunkLoadResult<T> =
  | { readonly ok: true; readonly module: T }
  | { readonly ok: false; readonly errorDe: string };

/**
 * Loads the lazy ExamEntryPanel/MissingExamPanel chunk and surfaces failures as a clear
 * German error message instead of leaving the route stuck on a loading skeleton.
 */
export async function loadExamPanelModule<T>(
  importer: () => Promise<T>,
): Promise<ExamPanelChunkLoadResult<T>> {
  try {
    const mod = await importer();
    return { ok: true, module: mod };
  } catch {
    return { ok: false, errorDe: EXAM_PANEL_CHUNK_ERROR_DE };
  }
}

/** Exam session explicitly entered by the signed-in user for one concrete workspace. */
export interface EnteredExamWorkspace {
  readonly examId: string;
  readonly workspaceId: string;
}

/**
 * Resolves the active exam ID for the currently opened workspace.
 * The server-authoritative `workspaceExamId` always takes precedence; a locally cached
 * `enteredExam` applies ONLY when its `workspaceId` matches the currently opened workspace.
 */
export function resolveActiveExamIdForWorkspace(params: {
  readonly workspaceId: string | null;
  readonly workspaceExamId: string | undefined;
  readonly enteredExam: EnteredExamWorkspace | null;
}): string | null {
  if (params.workspaceExamId !== undefined) {
    return params.workspaceExamId;
  }
  if (
    params.workspaceId !== null &&
    params.enteredExam !== null &&
    params.enteredExam.workspaceId === params.workspaceId
  ) {
    return params.enteredExam.examId;
  }
  return null;
}

/**
 * True ONLY for the learner currently writing this active, unfrozen exam workspace —
 * never for teachers or proctors opening another student's `writing` workspace via "Abgabe ansehen".
 */
export function canShowExamSubmitButton(params: {
  readonly effectiveActiveExamId: string | null;
  readonly workspaceId: string | null;
  readonly enteredExam: EnteredExamWorkspace | null;
  readonly isExamAttempt: boolean;
  readonly workspaceFrozen: boolean;
  readonly principal: Pick<Principal, "examLockAttemptId" | "sessionScope"> | null;
}): boolean {
  if (
    params.effectiveActiveExamId === null ||
    params.workspaceId === null ||
    !params.isExamAttempt ||
    params.workspaceFrozen
  ) {
    return false;
  }
  const matchesEnteredWorkspace =
    params.enteredExam !== null &&
    params.enteredExam.workspaceId === params.workspaceId &&
    params.enteredExam.examId === params.effectiveActiveExamId;
  return (
    matchesEnteredWorkspace ||
    params.principal?.examLockAttemptId !== undefined ||
    params.principal?.sessionScope.kind === "exam_only"
  );
}

export interface ExamLoadState<T> {
  readonly exam: T | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly reloadError: string | null;
}

/**
 * Applies a failed `GET /exams/:id` fetch non-destructively:
 * - Before initial load (`exam === null`), sets `loadError` so the full error screen is shown.
 * - After initial load (`exam !== null`), preserves `exam` and records `reloadError` inline
 *   so child panels (such as `ExamGradeReleaseSection` score drafts) are never unmounted.
 */
export function applyExamLoadFailure<T>(
  prev: ExamLoadState<T>,
  errorMessage: string,
): ExamLoadState<T> {
  if (prev.exam !== null) {
    return {
      exam: prev.exam,
      loading: false,
      loadError: null,
      reloadError: errorMessage,
    };
  }
  return {
    exam: null,
    loading: false,
    loadError: errorMessage,
    reloadError: null,
  };
}
