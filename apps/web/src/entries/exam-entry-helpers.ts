import type { ExamLifecycleState } from "@oide/contracts";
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
