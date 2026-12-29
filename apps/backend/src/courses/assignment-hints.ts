import type { DatabaseSync } from "node:sqlite";
import {
  canCheckSolution,
  normalizeTaskHints,
  type CourseRole,
  type ModuleKind,
  type PedagogicalPreset,
  type Principal,
  type TaskHint,
  type WorkspaceDetail,
  type WorkspaceHints,
} from "@oide/contracts";
import type { UnifiedGraderErrorCode, UnifiedGradeResponse } from "../grader/types.js";
import { hasRunningExam, isWritingExam } from "./assignment-access.js";
import { parseAssignmentConfig, readStarterFiles } from "./assignment-files.js";

/**
 * Tiered hints of an assignment (#188).
 *
 * The browser only ever receives unlocked hints. A hint unlocks after a number of failed checks
 * („Prüfen“), the only runs the server knows about: programs run in the browser, which could claim
 * anything. Nothing else is recorded than the number of failed checks per workspace, and only
 * while a hint is still locked. If no check can recognise a wrong solution (module without checks,
 * assignment without a test), waiting for a failed one would lock the hints for good, so they are
 * all unlocked.
 */
export function readAssignmentHints(row: { readonly config_json: string }): readonly TaskHint[] {
  const hints = parseAssignmentConfig(row.config_json)["hints"];
  return Array.isArray(hints) ? normalizeTaskHints(hints as TaskHint[]) : [];
}

interface HintRow {
  readonly owner_id: number;
  readonly exam_attempt_id: number | null;
  readonly failed_checks: unknown;
  readonly assignment_id: number | null;
  readonly school_id: number | null;
  readonly kind: ModuleKind | null;
  readonly preset: PedagogicalPreset | null;
  readonly config_json: string | null;
  /** Of the viewer in the course of the assignment. */
  readonly course_role: CourseRole | null;
}

function loadHintRow(
  db: DatabaseSync,
  workspaceId: number,
  viewerId: number,
): HintRow | undefined {
  return db
    .prepare(
      `SELECT w.owner_id, w.exam_attempt_id,
              json_extract(w.settings_json, '$.failedChecks') AS failed_checks,
              a.id AS assignment_id, a.school_id, a.kind, a.preset, a.config_json,
              cm.role AS course_role
         FROM workspaces w
         LEFT JOIN assignments a ON a.id = w.assignment_id
         LEFT JOIN course_memberships cm ON cm.course_id = a.course_id AND cm.user_id = ?
        WHERE w.id = ?`,
    )
    .get(viewerId, workspaceId) as unknown as HintRow | undefined;
}

function isHelpDisabled(db: DatabaseSync, row: HintRow, viewer: Principal): boolean {
  return (
    row.exam_attempt_id !== null ||
    row.preset === "exam" ||
    viewer.sessionScope.kind === "exam_only" ||
    isWritingExam(db, Number.parseInt(viewer.userId, 10)) ||
    (row.assignment_id !== null && hasRunningExam(db, row.assignment_id))
  );
}

/**
 * Course staff see every hint. Learners, including tutors with a learner account, see the unlocked
 * ones in their own workspace. Everybody else, e.g. after leaving the course, sees none.
 */
function hintAccess(row: HintRow, viewer: Principal): "all" | "unlocked" | "none" {
  if (viewer.schoolRole === "system_admin") {
    return "all";
  }
  if (row.school_id !== Number.parseInt(viewer.schoolId, 10)) {
    return "none";
  }
  if (viewer.schoolRole === "school_admin") {
    return "all";
  }
  switch (row.course_role) {
    case "teacher":
    case "co_teacher":
    case "substitute":
      return "all";
    case "tutor":
      if (viewer.schoolRole !== "student") {
        return "all";
      }
      break;
    case "student":
      break;
    case null:
      return "none";
  }
  return row.owner_id === Number.parseInt(viewer.userId, 10) ? "unlocked" : "none";
}

/** Hints of a workspace together with the failed checks each of them needs. */
function readHintSteps(
  row: HintRow,
): readonly { readonly hint: TaskHint; readonly failedChecks: number }[] {
  if (row.config_json === null || row.kind === null) {
    return [];
  }
  const canFail = canCheckSolution(row.kind, readStarterFiles({ config_json: row.config_json }));
  let failedChecks = 0;
  return readAssignmentHints({ config_json: row.config_json }).map((hint) => {
    // Never before the previous one, whatever the numbers say.
    failedChecks = Math.max(failedChecks, canFail ? (hint.unlockAfterFailedRuns ?? 0) : 0);
    return { hint, failedChecks };
  });
}

function failedChecksOf(row: HintRow): number {
  return typeof row.failed_checks === "number" ? row.failed_checks : 0;
}

/** The part of a workspace answer that says which help `viewer` gets right now. */
export function readWorkspaceHelp(
  db: DatabaseSync,
  workspaceId: number,
  viewer: Principal,
): Pick<WorkspaceDetail, "hints" | "helpDisabled"> {
  const row = loadHintRow(db, workspaceId, Number.parseInt(viewer.userId, 10));
  if (row === undefined) {
    return {};
  }
  if (isHelpDisabled(db, row, viewer)) {
    return { helpDisabled: true };
  }
  const steps = readHintSteps(row);
  const access = hintAccess(row, viewer);
  if (steps.length === 0 || access === "none") {
    return {};
  }
  const failedChecks = failedChecksOf(row);
  const isUnlocked = (step: (typeof steps)[number]) =>
    access === "all" || step.failedChecks <= failedChecks;
  const next = steps.find((step) => !isUnlocked(step));
  const hints: WorkspaceHints = {
    unlocked: steps.filter(isUnlocked).map((step) => step.hint),
    lockedCount: steps.filter((step) => !isUnlocked(step)).length,
    ...(next !== undefined
      ? { failedChecksUntilNext: next.failedChecks - failedChecks }
      : {}),
  };
  return { hints };
}

const NOT_THE_PROGRAMS_FAULT: ReadonlySet<UnifiedGraderErrorCode> = new Set([
  "crashed",
  "grader_busy",
  "invalid_request",
  "payload_too_large",
  "hidden_tests_invalid",
]);

/** Problems of the server or the request, which say nothing about the program. */
export function isGraderProblem({ errorCode }: Pick<UnifiedGradeResponse, "errorCode">): boolean {
  return errorCode !== undefined && NOT_THE_PROGRAMS_FAULT.has(errorCode);
}

export function isFailedCheck(
  result: Pick<UnifiedGradeResponse, "passed" | "unchecked" | "errorCode">,
): boolean {
  return !result.passed && result.unchecked !== true && !isGraderProblem(result);
}

/**
 * Counts a failed check of a learner in their own workspace, as long as a hint is still waiting
 * for it. `workspaces.updated_at` stays as it is.
 */
export function countFailedCheck(db: DatabaseSync, workspaceId: number, viewer: Principal): void {
  const row = loadHintRow(db, workspaceId, Number.parseInt(viewer.userId, 10));
  if (
    row === undefined ||
    hintAccess(row, viewer) !== "unlocked" ||
    isHelpDisabled(db, row, viewer)
  ) {
    return;
  }
  const failedChecks = failedChecksOf(row);
  if (readHintSteps(row).some((step) => step.failedChecks > failedChecks)) {
    db.prepare(
      "UPDATE workspaces SET settings_json = json_set(settings_json, '$.failedChecks', CAST(? AS INTEGER)) WHERE id = ?",
    ).run(failedChecks + 1, workspaceId);
  }
}
