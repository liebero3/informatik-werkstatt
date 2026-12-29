import type { DatabaseSync } from "node:sqlite";
import type { SubmissionPseudonymizer } from "../agent/pii-filter.js";
import { sha256Hex } from "../auth/session-service.js";
import type { DatabaseManager } from "../db/database-manager.js";
import type { UnifiedGradeResponse } from "./types.js";

/**
 * Results of "Prüfen" in `verification_runs`. Results are stored the way learners get them, with
 * hidden tests already redacted. Console output is left out.
 */

const SOURCE = "server_grader";
const MAX_TESTS = 200;
const MAX_DIAGNOSTICS = 50;
const MAX_MESSAGE_LENGTH = 1000;

export interface VerificationDetails {
  readonly passed: boolean;
  readonly summary: string;
  readonly errorCode: string | null;
  readonly tests: readonly {
    readonly name: string;
    readonly hidden: boolean;
    readonly passed: boolean;
    readonly message?: string;
  }[];
  readonly diagnostics: readonly {
    readonly severity: string;
    readonly message: string;
    readonly file?: string;
    readonly line?: number;
    readonly column?: number;
  }[];
}

/** Hash of all files, hidden tests included: a result only holds for exactly this state. */
export function readWorkspaceState(db: DatabaseSync, workspaceId: number): string {
  const rows = db
    .prepare(
      `SELECT path, content_sha256 FROM workspace_files
        WHERE workspace_id = ? AND is_folder = 0
        ORDER BY path`,
    )
    .all(workspaceId) as { path: string; content_sha256: string }[];
  return sha256Hex(JSON.stringify(rows.map((row) => [row.path, row.content_sha256])));
}

const shorten = (text: string) => text.slice(0, MAX_MESSAGE_LENGTH);

function detailsOf(result: UnifiedGradeResponse): VerificationDetails {
  return {
    passed: result.passed,
    summary: shorten(result.summary),
    errorCode: result.errorCode ?? null,
    tests: result.tests.slice(0, MAX_TESTS).map(({ name, hidden, passed, message }) => ({
      name: shorten(name),
      hidden,
      passed,
      ...(message !== undefined ? { message: shorten(message) } : {}),
    })),
    diagnostics: (result.diagnostics ?? []).slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
      ...diagnostic,
      message: shorten(diagnostic.message),
    })),
  };
}

/** Why a check ended before the first test, or null if there simply are no tests. */
function abortReason({ errorCode, totalTests, diagnostics }: UnifiedGradeResponse): string | null {
  const notCompiled =
    totalTests === 0 && diagnostics?.some(({ severity }) => severity === "error") === true;
  return errorCode ?? (notCompiled ? "not_compiled" : null);
}

export interface VerificationRunInput {
  readonly workspaceId: number;
  /** From `readWorkspaceState`, read together with the files that were checked. */
  readonly state: string;
  readonly userId: number;
  readonly result: UnifiedGradeResponse;
}

/** Whether the stored details say more about the workspace than those of a run that ends now. */
function keepsStoredDetails(db: DatabaseSync, { workspaceId, state, result }: VerificationRunInput) {
  const stored = db
    .prepare(
      `SELECT state_sha256 AS state, json_extract(details_json, '$.errorCode') AS error_code
         FROM verification_runs
        WHERE workspace_id = ? AND source = ? AND details_json != '{}'`,
    )
    .get(workspaceId, SOURCE) as { state: string | null; error_code: string | null } | undefined;
  if (stored === undefined) {
    return false;
  }
  if (stored.state === state) {
    // A timeout may only mean that the whole class is checking at once.
    return result.errorCode !== undefined && stored.error_code === null;
  }
  // A check of older files may end after one of the current files.
  return stored.state === readWorkspaceState(db, workspaceId);
}

export function recordVerificationRun(dbManager: DatabaseManager, input: VerificationRunInput): void {
  const { workspaceId, state, userId, result } = input;
  dbManager.writeTx((db) => {
    // Only one run per workspace has details. The counts of all stay for the statistics.
    const keepsStored = keepsStoredDetails(db, input);
    if (!keepsStored) {
      db.prepare(
        `UPDATE verification_runs SET details_json = '{}'
          WHERE workspace_id = ? AND source = ? AND details_json != '{}'`,
      ).run(workspaceId, SOURCE);
    }
    // The workspace may have been deleted while the check was running.
    db.prepare(
      `INSERT INTO verification_runs (
         workspace_id, exam_attempt_id, user_id, kind, source, overall, passed, failed,
         duration_ms, details_json, error_text, state_sha256
       ) SELECT id, exam_attempt_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM workspaces WHERE id = ?`,
    ).run(
      userId,
      result.engine,
      SOURCE,
      result.totalTests,
      result.passedTests,
      result.failedTests,
      Math.max(0, Math.round(result.durationMs)),
      keepsStored ? "{}" : JSON.stringify(detailsOf(result)),
      abortReason(result),
      state,
      workspaceId,
    );
  }, "grader:record-run");
}

export interface VerificationRun extends VerificationDetails {
  readonly checkedAt: string;
  readonly state: string;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
}

/** Bytes of the stored details, 0 without any. */
export function readDetailsSize(db: DatabaseSync, workspaceId: number): number {
  const row = db
    .prepare(
      `SELECT octet_length(details_json) AS bytes
         FROM verification_runs
        WHERE workspace_id = ? AND source = ? AND details_json != '{}'`,
    )
    .get(workspaceId, SOURCE) as { bytes: number } | undefined;
  return row?.bytes ?? 0;
}

/** The run that has the details, with names replaced in what learners can influence. */
export function readLatestVerificationRun(
  db: DatabaseSync,
  workspaceId: number,
  createFilter: SubmissionPseudonymizer["createReportFilter"],
): VerificationRun | null {
  const row = db
    .prepare(
      `SELECT overall, passed, failed, details_json, state_sha256, created_at
         FROM verification_runs
        WHERE workspace_id = ? AND source = ? AND details_json != '{}'`,
    )
    .get(workspaceId, SOURCE) as
    | {
        overall: number;
        passed: number;
        failed: number;
        details_json: string;
        state_sha256: string | null;
        created_at: string;
      }
    | undefined;
  if (row === undefined || row.state_sha256 === null) {
    return null;
  }
  const details = JSON.parse(row.details_json) as VerificationDetails;
  const filter = createFilter(
    [
      details.summary,
      ...details.tests.flatMap(({ name, message }) => [name, message ?? ""]),
      ...details.diagnostics.map(({ message }) => message),
    ],
    details.diagnostics.flatMap(({ file }) => file ?? []),
  );
  return {
    ...details,
    summary: filter.text(details.summary),
    tests: details.tests.map((test) => ({
      ...test,
      name: filter.text(test.name),
      ...(test.message !== undefined ? { message: filter.text(test.message) } : {}),
    })),
    diagnostics: details.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      message: filter.text(diagnostic.message),
      ...(diagnostic.file !== undefined ? { file: filter.path(diagnostic.file) } : {}),
    })),
    checkedAt: row.created_at,
    state: row.state_sha256,
    totalTests: row.overall,
    passedTests: row.passed,
    failedTests: row.failed,
  };
}
