import type { DatabaseSync } from "node:sqlite";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  normalizeLti11Score,
  sendLti11Outcome,
  sendLti13AgsScore,
  type LtiGradeDeliveryResult,
  type LtiLaunchGrading,
} from "./lti-outcomes.js";
import type { LtiPlatformRow } from "./lti-shared.js";

export type OutboxStatus =
  | "pending"
  | "sending"
  | "sent"
  | "failed_retryable"
  | "failed_permanent";

export type LmsPassbackMode = "lti11" | "lti13" | "ungraded" | "none";

export interface StoredUserLtiOutcome {
  readonly kind: "lti11" | "lti13";
  readonly graded: boolean;
  readonly outcomeServiceUrl?: string;
  readonly sourcedId?: string;
  readonly lineitem?: string;
  readonly lineitems?: string;
  readonly scopes?: readonly string[];
  readonly externalSubject?: string;
  readonly updatedAt: string;
}

export interface Lti11OutboxPayload {
  readonly protocol: "lti11_outcomes";
  readonly platformId: number;
  readonly examId: number;
  readonly attemptId: number;
  readonly scoreGiven: number;
  readonly scoreMaximum: number;
  readonly normalizedScore: number;
  readonly outcomeServiceUrl: string;
  readonly sourcedId: string;
}

export interface Lti13OutboxPayload {
  readonly protocol: "lti13_ags";
  readonly platformId: number;
  readonly examId: number;
  readonly attemptId: number;
  readonly scoreGiven: number;
  readonly scoreMaximum: number;
  readonly lineitem: string;
  readonly scopes: readonly string[];
  readonly externalSubject: string;
  readonly comment?: string;
}

export type LmsGradeOutboxPayload = Lti11OutboxPayload | Lti13OutboxPayload;

export interface ResolvedAttemptPassback {
  readonly mode: LmsPassbackMode;
  readonly bindingId?: number;
  readonly platformId?: number;
  readonly outcome?: StoredUserLtiOutcome;
}

export interface AttemptLatestOutboxSummary {
  readonly outboxId: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextRetryAt: string;
  readonly lastError?: string;
  readonly sentAt?: string;
  readonly createdAt: string;
}

export interface ExamOutboxListItem {
  readonly outboxId: string;
  readonly attemptId: string | null;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly protocol: "lti11_outcomes" | "lti13_ags" | "unknown";
  readonly platformName: string;
  readonly scoreGiven: number | null;
  readonly scoreMaximum: number | null;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextRetryAt: string;
  readonly lastError: string | null;
  readonly sentAt: string | null;
  readonly createdAt: string;
}

export interface ExamOutboxSummaryCounts {
  readonly total: number;
  readonly pending: number;
  readonly sending: number;
  readonly sent: number;
  readonly failedRetryable: number;
  readonly failedPermanent: number;
}

export interface ReleaseExamGradesResult {
  readonly releasedAttemptIds: readonly string[];
  readonly enqueuedCount: number;
  readonly alreadyEnqueuedCount: number;
  readonly skippedUngradedCount: number;
  readonly notGradedAttemptIds: readonly string[];
}

export interface DrainOutboxResult {
  readonly processed: number;
  readonly sent: number;
  readonly retryable: number;
  readonly permanent: number;
}

export interface OutboxLogger {
  info?(details: object, message: string): void;
  warn?(details: object, message: string): void;
  error?(details: object, message: string): void;
}

export interface LmsGradeOutboxWorkerOptions {
  readonly dbManager: DatabaseManager;
  readonly config: BackendConfig;
  readonly fetchImpl?: typeof fetch;
  /** Interval in ms between periodic outbox polls. Set `0` to disable polling timer. @default 15000 */
  readonly pollIntervalMs?: number;
  /** Whether `scheduleImmediateDrain()` triggers an asynchronous drain. @default true */
  readonly autoDrain?: boolean;
  /** Max delivery attempts before marking `failed_permanent`. @default 6 */
  readonly maxAttempts?: number;
  /** Initial retry backoff in ms after attempt 1 fails. @default 30000 */
  readonly baseBackoffMs?: number;
  /** Maximum retry backoff cap in ms. @default 1800000 */
  readonly maxBackoffMs?: number;
  /** Lease duration in ms for recovering rows stuck in `sending`. @default 300000 */
  readonly staleSendingLeaseMs?: number;
  /** Max rows processed per drain batch. @default 20 */
  readonly batchSize?: number;
  readonly log?: OutboxLogger;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 6;
const DEFAULT_BASE_BACKOFF_MS = 30_000;
const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
const DEFAULT_STALE_SENDING_LEASE_MS = 5 * 60_000;
const DEFAULT_BATCH_SIZE = 20;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBindingMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined || raw.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed)) {
      return { ...parsed };
    }
  } catch {
    // ignore malformed legacy JSON
  }
  return {};
}

export function toStoredUserLtiOutcome(
  grading: LtiLaunchGrading,
  nowIso: string,
): StoredUserLtiOutcome {
  if (grading.kind === "lti11") {
    if (!grading.graded) {
      return { kind: "lti11", graded: false, updatedAt: nowIso };
    }
    return {
      kind: "lti11",
      graded: true,
      outcomeServiceUrl: grading.outcomeServiceUrl,
      sourcedId: grading.sourcedId,
      updatedAt: nowIso,
    };
  }
  if (!grading.graded) {
    return { kind: "lti13", graded: false, updatedAt: nowIso };
  }
  return {
    kind: "lti13",
    graded: true,
    lineitem: grading.lineitem,
    ...(grading.lineitems !== undefined ? { lineitems: grading.lineitems } : {}),
    scopes: [...grading.scopes],
    externalSubject: grading.externalSubject,
    updatedAt: nowIso,
  };
}

export function examGradeIdempotencyKey(
  examId: number,
  attemptId: number,
  checkGeneration: number,
): string {
  return `exam-grade:${examId}:attempt:${attemptId}:gen:${checkGeneration}`;
}

/**
 * Deletes all unsent outbox rows (`pending`, `failed_retryable`, `failed_permanent`) for an
 * exam attempt. Called whenever a teacher saves a new score so stale or failed rows from an
 * earlier grading revision can never be retried or delivered after a score edit.
 */
export function purgeUnsentAttemptOutboxEntries(
  db: DatabaseSync,
  attemptId: number,
  excludeIdempotencyKey?: string,
): void {
  if (excludeIdempotencyKey !== undefined) {
    db.prepare(
      `DELETE FROM lms_grade_outbox
        WHERE exam_attempt_id = ?
          AND idempotency_key != ?
          AND status IN ('pending', 'failed_retryable', 'failed_permanent')`,
    ).run(attemptId, excludeIdempotencyKey);
    return;
  }
  db.prepare(
    `DELETE FROM lms_grade_outbox
      WHERE exam_attempt_id = ?
        AND status IN ('pending', 'failed_retryable', 'failed_permanent')`,
  ).run(attemptId);
}

export interface OutboxStatusCounts {
  readonly pending: number;
  readonly sent: number;
  readonly retrying: number;
  readonly failed: number;
}

/**
 * Aggregates current outbox delivery statuses across attempts in one shared place.
 */
export function countOutboxStatuses(
  entries: Iterable<{ readonly status: OutboxStatus }>,
): OutboxStatusCounts {
  let pending = 0;
  let sent = 0;
  let retrying = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.status === "pending" || entry.status === "sending") {
      pending += 1;
    } else if (entry.status === "sent") {
      sent += 1;
    } else if (entry.status === "failed_retryable") {
      retrying += 1;
    } else if (entry.status === "failed_permanent") {
      failed += 1;
    }
  }
  return { pending, sent, retrying, failed };
}

/**
 * Merges new metadata fields and an optional per-user LTI outcome entry into an existing
 * `dock_bindings.metadata_json` payload without losing existing fields or other learners' outcomes.
 * Keys listed in `removeKeys` are explicitly deleted before applying `fields`.
 */
export function mergeDockBindingMetadata(
  existingJson: string | null | undefined,
  updates: {
    readonly fields?: Readonly<Record<string, unknown>>;
    readonly removeKeys?: readonly string[];
    readonly userOutcome?: {
      readonly userId: number;
      readonly grading: LtiLaunchGrading;
      readonly nowIso: string;
    };
  },
): string {
  const base = parseBindingMetadata(existingJson);
  if (updates.removeKeys !== undefined) {
    for (const key of updates.removeKeys) {
      delete base[key];
    }
  }
  if (updates.fields !== undefined) {
    for (const [k, v] of Object.entries(updates.fields)) {
      if (v !== undefined) {
        base[k] = v;
      }
    }
  }
  if (updates.userOutcome !== undefined) {
    const existingOutcomes = isPlainRecord(base["userOutcomes"])
      ? { ...(base["userOutcomes"] as Record<string, unknown>) }
      : {};
    const stored = toStoredUserLtiOutcome(
      updates.userOutcome.grading,
      updates.userOutcome.nowIso,
    );
    existingOutcomes[String(updates.userOutcome.userId)] = stored;
    base["userOutcomes"] = existingOutcomes;
    base["lastGradedLaunch"] = stored.graded;
  }
  return JSON.stringify(base);
}

function parseStoredUserOutcome(raw: unknown): StoredUserLtiOutcome | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const kind = raw["kind"];
  if (kind !== "lti11" && kind !== "lti13") {
    return null;
  }
  const graded = raw["graded"] === true;
  const updatedAt =
    typeof raw["updatedAt"] === "string" ? raw["updatedAt"] : "";
  if (!graded) {
    return { kind, graded: false, updatedAt };
  }
  if (kind === "lti11") {
    const outcomeServiceUrl =
      typeof raw["outcomeServiceUrl"] === "string" ? raw["outcomeServiceUrl"] : "";
    const sourcedId = typeof raw["sourcedId"] === "string" ? raw["sourcedId"] : "";
    if (outcomeServiceUrl.length === 0 || sourcedId.length === 0) {
      return { kind: "lti11", graded: false, updatedAt };
    }
    return { kind: "lti11", graded: true, outcomeServiceUrl, sourcedId, updatedAt };
  }
  const lineitem = typeof raw["lineitem"] === "string" ? raw["lineitem"] : "";
  const lineitems =
    typeof raw["lineitems"] === "string" ? raw["lineitems"] : undefined;
  const externalSubject =
    typeof raw["externalSubject"] === "string" ? raw["externalSubject"] : "";
  const scopes = Array.isArray(raw["scopes"])
    ? (raw["scopes"] as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  if (lineitem.length === 0 || externalSubject.length === 0) {
    return { kind: "lti13", graded: false, updatedAt };
  }
  return {
    kind: "lti13",
    graded: true,
    lineitem,
    ...(lineitems !== undefined ? { lineitems } : {}),
    scopes,
    externalSubject,
    updatedAt,
  };
}

/**
 * Resolves the latest LTI grade passback target for a learner's attempt on an exam
 * from `dock_bindings.metadata_json`.
 */
export function resolveAttemptLmsPassback(
  db: DatabaseSync,
  examId: number,
  examAssignmentId: number | null,
  userId: number,
): ResolvedAttemptPassback {
  const rows = db
    .prepare(
      `SELECT id, platform_id, dock_kind, metadata_json, updated_at
         FROM dock_bindings
        WHERE dock_kind IN ('lti11', 'lti13')
          AND (
            json_extract(metadata_json, '$.examId') = ?
            OR (? IS NOT NULL AND target_type = 'assignment' AND target_id = ?)
          )
        ORDER BY updated_at DESC, id DESC`,
    )
    .all(examId, examAssignmentId, examAssignmentId) as Array<{
    id: number;
    platform_id: number;
    dock_kind: "lti11" | "lti13";
    metadata_json: string;
    updated_at: string;
  }>;

  const userKey = String(userId);
  let best: {
    readonly bindingId: number;
    readonly platformId: number;
    readonly outcome: StoredUserLtiOutcome;
    readonly sortKey: string;
  } | null = null;

  for (const row of rows) {
    const meta = parseBindingMetadata(row.metadata_json);
    if (!isPlainRecord(meta["userOutcomes"])) {
      continue;
    }
    const parsed = parseStoredUserOutcome(
      (meta["userOutcomes"] as Record<string, unknown>)[userKey],
    );
    if (parsed === null) {
      continue;
    }
    const sortKey = parsed.updatedAt.length > 0 ? parsed.updatedAt : row.updated_at;
    if (best === null || sortKey > best.sortKey) {
      best = {
        bindingId: row.id,
        platformId: row.platform_id,
        outcome: parsed,
        sortKey,
      };
    }
  }

  if (best === null) {
    return { mode: "none" };
  }
  if (!best.outcome.graded) {
    return {
      mode: "ungraded",
      bindingId: best.bindingId,
      platformId: best.platformId,
      outcome: best.outcome,
    };
  }
  return {
    mode: best.outcome.kind,
    bindingId: best.bindingId,
    platformId: best.platformId,
    outcome: best.outcome,
  };
}

/**
 * Reads the latest `lms_grade_outbox` status per `exam_attempt_id` for the attempt's
 * current released grading generation (`released_at IS NOT NULL` + matching `check_generation`).
 */
export function readLatestOutboxByAttempt(
  db: DatabaseSync,
  examId: number,
): Map<number, AttemptLatestOutboxSummary> {
  const rows = db
    .prepare(
      `SELECT o.id, o.exam_attempt_id, o.idempotency_key, o.status, o.attempts,
              o.next_retry_at, o.last_error, o.sent_at, o.created_at,
              ea.exam_id, ea.check_generation, ea.released_at
         FROM lms_grade_outbox o
         JOIN exam_attempts ea ON ea.id = o.exam_attempt_id
        WHERE ea.exam_id = ?
          AND ea.released_at IS NOT NULL
        ORDER BY o.id DESC`,
    )
    .all(examId) as Array<{
    id: number;
    exam_attempt_id: number;
    idempotency_key: string;
    status: OutboxStatus;
    attempts: number;
    next_retry_at: string;
    last_error: string | null;
    sent_at: string | null;
    created_at: string;
    exam_id: number;
    check_generation: number;
    released_at: string | null;
  }>;

  const map = new Map<number, AttemptLatestOutboxSummary>();
  for (const row of rows) {
    if (map.has(row.exam_attempt_id)) {
      continue;
    }
    if (
      row.idempotency_key !==
      examGradeIdempotencyKey(row.exam_id, row.exam_attempt_id, row.check_generation)
    ) {
      continue;
    }
    map.set(row.exam_attempt_id, {
      outboxId: String(row.id),
      status: row.status,
      attempts: row.attempts,
      nextRetryAt: row.next_retry_at,
      ...(row.last_error !== null ? { lastError: row.last_error } : {}),
      ...(row.sent_at !== null ? { sentAt: row.sent_at } : {}),
      createdAt: row.created_at,
    });
  }
  return map;
}

/**
 * Explicitly releases graded attempts for an exam, setting `released_at` and enqueueing
 * idempotent `lms_grade_outbox` rows ONLY for LTI-linked graded learners.
 * Unscored/ungraded LTI activities and standalone learners are skipped silently with no warnings.
 */
export function releaseExamAttemptGrades(
  dbManager: DatabaseManager,
  options: {
    readonly examId: number;
    readonly attemptIds?: readonly number[];
    readonly nowIso?: string;
  },
): ReleaseExamGradesResult {
  const nowIso = options.nowIso ?? new Date().toISOString();

  return dbManager.writeTx((db) => {
    const exam = db
      .prepare("SELECT id, assignment_id FROM exams WHERE id = ?")
      .get(options.examId) as { id: number; assignment_id: number | null } | undefined;
    if (exam === undefined) {
      return {
        releasedAttemptIds: [],
        enqueuedCount: 0,
        alreadyEnqueuedCount: 0,
        skippedUngradedCount: 0,
        notGradedAttemptIds: [],
      };
    }

    let attempts: Array<{
      id: number;
      user_id: number;
      check_generation: number;
      result_points: number | null;
      result_points_max: number | null;
      result_message: string | null;
      released_at: string | null;
    }>;

    if (options.attemptIds !== undefined && options.attemptIds.length > 0) {
      const uniqueIds = [...new Set(options.attemptIds)];
      const placeholders = uniqueIds.map(() => "?").join(", ");
      attempts = db
        .prepare(
          `SELECT id, user_id, check_generation, result_points, result_points_max,
                  result_message, released_at
             FROM exam_attempts
            WHERE exam_id = ? AND state != 'archived' AND id IN (${placeholders})
            ORDER BY id ASC`,
        )
        .all(exam.id, ...uniqueIds) as typeof attempts;
    } else {
      attempts = db
        .prepare(
          `SELECT id, user_id, check_generation, result_points, result_points_max,
                  result_message, released_at
             FROM exam_attempts
            WHERE exam_id = ?
              AND state != 'archived'
              AND result_points IS NOT NULL
              AND result_points_max IS NOT NULL
              AND result_points_max > 0
              AND released_at IS NULL
            ORDER BY id ASC`,
        )
        .all(exam.id) as typeof attempts;
    }

    const releasedAttemptIds: string[] = [];
    const notGradedAttemptIds: string[] = [];
    let enqueuedCount = 0;
    let alreadyEnqueuedCount = 0;
    let skippedUngradedCount = 0;

    for (const attempt of attempts) {
      if (
        attempt.result_points === null ||
        attempt.result_points_max === null ||
        attempt.result_points_max <= 0
      ) {
        notGradedAttemptIds.push(String(attempt.id));
        continue;
      }

      db.prepare(
        `UPDATE exam_attempts
            SET released_at = COALESCE(released_at, ?),
                updated_at = ?
          WHERE id = ?`,
      ).run(nowIso, nowIso, attempt.id);
      releasedAttemptIds.push(String(attempt.id));

      const passback = resolveAttemptLmsPassback(
        db,
        exam.id,
        exam.assignment_id,
        attempt.user_id,
      );

      if (
        passback.mode === "none" ||
        passback.mode === "ungraded" ||
        passback.bindingId === undefined ||
        passback.platformId === undefined ||
        passback.outcome === undefined ||
        !passback.outcome.graded
      ) {
        skippedUngradedCount += 1;
        continue;
      }

      const idempotencyKey = examGradeIdempotencyKey(
        exam.id,
        attempt.id,
        attempt.check_generation,
      );
      let payload: LmsGradeOutboxPayload;

      if (
        passback.mode === "lti11" &&
        passback.outcome.outcomeServiceUrl !== undefined &&
        passback.outcome.sourcedId !== undefined
      ) {
        payload = {
          protocol: "lti11_outcomes",
          platformId: passback.platformId,
          examId: exam.id,
          attemptId: attempt.id,
          scoreGiven: attempt.result_points,
          scoreMaximum: attempt.result_points_max,
          normalizedScore: normalizeLti11Score(
            attempt.result_points,
            attempt.result_points_max,
          ),
          outcomeServiceUrl: passback.outcome.outcomeServiceUrl,
          sourcedId: passback.outcome.sourcedId,
        };
      } else if (
        passback.mode === "lti13" &&
        passback.outcome.lineitem !== undefined &&
        passback.outcome.externalSubject !== undefined
      ) {
        payload = {
          protocol: "lti13_ags",
          platformId: passback.platformId,
          examId: exam.id,
          attemptId: attempt.id,
          scoreGiven: attempt.result_points,
          scoreMaximum: attempt.result_points_max,
          lineitem: passback.outcome.lineitem,
          scopes: [...(passback.outcome.scopes ?? [])],
          externalSubject: passback.outcome.externalSubject,
          ...(attempt.result_message !== null &&
          attempt.result_message.trim().length > 0
            ? { comment: attempt.result_message.trim().slice(0, 500) }
            : {}),
        };
      } else {
        skippedUngradedCount += 1;
        continue;
      }

      // Drop any stale unsent/failed rows from earlier grading revisions of the same attempt
      // so an older score can never overwrite or be retried over a newly released score.
      purgeUnsentAttemptOutboxEntries(db, attempt.id, idempotencyKey);

      const ins = db
        .prepare(
          `INSERT OR IGNORE INTO lms_grade_outbox (
             binding_id, user_id, exam_attempt_id, idempotency_key,
             payload_json, status, attempts, next_retry_at
           ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
        )
        .run(
          passback.bindingId,
          attempt.user_id,
          attempt.id,
          idempotencyKey,
          JSON.stringify(payload),
          nowIso,
        );

      if (Number(ins.changes) === 1) {
        enqueuedCount += 1;
      } else {
        alreadyEnqueuedCount += 1;
      }
    }

    return {
      releasedAttemptIds,
      enqueuedCount,
      alreadyEnqueuedCount,
      skippedUngradedCount,
      notGradedAttemptIds,
    };
  }, "exams:release-grades");
}

function parseOutboxPayload(raw: string): LmsGradeOutboxPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return null;
    }
    if (parsed["protocol"] === "lti11_outcomes") {
      if (
        typeof parsed["platformId"] === "number" &&
        typeof parsed["examId"] === "number" &&
        typeof parsed["attemptId"] === "number" &&
        typeof parsed["scoreGiven"] === "number" &&
        typeof parsed["scoreMaximum"] === "number" &&
        typeof parsed["outcomeServiceUrl"] === "string" &&
        typeof parsed["sourcedId"] === "string"
      ) {
        return parsed as unknown as Lti11OutboxPayload;
      }
      return null;
    }
    if (parsed["protocol"] === "lti13_ags") {
      if (
        typeof parsed["platformId"] === "number" &&
        typeof parsed["examId"] === "number" &&
        typeof parsed["attemptId"] === "number" &&
        typeof parsed["scoreGiven"] === "number" &&
        typeof parsed["scoreMaximum"] === "number" &&
        typeof parsed["lineitem"] === "string" &&
        typeof parsed["externalSubject"] === "string" &&
        Array.isArray(parsed["scopes"])
      ) {
        return parsed as unknown as Lti13OutboxPayload;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

export function listExamOutboxEntries(
  dbManager: DatabaseManager,
  examId: number,
): {
  readonly items: readonly ExamOutboxListItem[];
  readonly summary: ExamOutboxSummaryCounts;
} {
  return dbManager.read((db) => {
    const rows = db
      .prepare(
        `SELECT o.id, o.exam_attempt_id, o.user_id, o.payload_json, o.status,
                o.attempts, o.next_retry_at, o.last_error, o.sent_at, o.created_at,
                u.username, u.display_name,
                dp.name AS platform_name
           FROM lms_grade_outbox o
           JOIN exam_attempts ea ON ea.id = o.exam_attempt_id
           JOIN users u ON u.id = o.user_id
           JOIN dock_bindings dbind ON dbind.id = o.binding_id
           JOIN dock_platforms dp ON dp.id = dbind.platform_id
          WHERE ea.exam_id = ?
          ORDER BY o.id DESC`,
      )
      .all(examId) as Array<{
      id: number;
      exam_attempt_id: number | null;
      user_id: number;
      payload_json: string;
      status: OutboxStatus;
      attempts: number;
      next_retry_at: string;
      last_error: string | null;
      sent_at: string | null;
      created_at: string;
      username: string;
      display_name: string;
      platform_name: string;
    }>;

    const summary = {
      total: rows.length,
      pending: 0,
      sending: 0,
      sent: 0,
      failedRetryable: 0,
      failedPermanent: 0,
    };

    const items: ExamOutboxListItem[] = rows.map((row) => {
      switch (row.status) {
        case "pending":
          summary.pending += 1;
          break;
        case "sending":
          summary.sending += 1;
          break;
        case "sent":
          summary.sent += 1;
          break;
        case "failed_retryable":
          summary.failedRetryable += 1;
          break;
        case "failed_permanent":
          summary.failedPermanent += 1;
          break;
      }

      const payload = parseOutboxPayload(row.payload_json);
      return {
        outboxId: String(row.id),
        attemptId:
          row.exam_attempt_id !== null ? String(row.exam_attempt_id) : null,
        userId: String(row.user_id),
        username: row.username,
        displayName:
          row.display_name.length > 0 ? row.display_name : row.username,
        protocol: payload?.protocol ?? "unknown",
        platformName: row.platform_name,
        scoreGiven: payload?.scoreGiven ?? null,
        scoreMaximum: payload?.scoreMaximum ?? null,
        status: row.status,
        attempts: row.attempts,
        nextRetryAt: row.next_retry_at,
        lastError: row.last_error,
        sentAt: row.sent_at,
        createdAt: row.created_at,
      };
    });

    return { items, summary };
  });
}

export type RetryOutboxResult =
  | { readonly kind: "retried"; readonly outboxId: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "already_sent" }
  | { readonly kind: "in_progress" }
  | { readonly kind: "stale" };

export function retryExamOutboxEntry(
  dbManager: DatabaseManager,
  examId: number,
  outboxId: number,
  nowIso = new Date().toISOString(),
): RetryOutboxResult {
  return dbManager.writeTx((db) => {
    const row = db
      .prepare(
        `SELECT o.id, o.status, o.exam_attempt_id, o.idempotency_key,
                ea.exam_id, ea.check_generation, ea.released_at
           FROM lms_grade_outbox o
           JOIN exam_attempts ea ON ea.id = o.exam_attempt_id
          WHERE o.id = ? AND ea.exam_id = ?`,
      )
      .get(outboxId, examId) as
      | {
          id: number;
          status: OutboxStatus;
          exam_attempt_id: number | null;
          idempotency_key: string;
          exam_id: number;
          check_generation: number;
          released_at: string | null;
        }
      | undefined;

    if (row === undefined) {
      return { kind: "not_found" as const };
    }
    if (row.status === "sent") {
      return { kind: "already_sent" as const };
    }
    if (row.status === "sending") {
      return { kind: "in_progress" as const };
    }
    if (
      row.exam_attempt_id !== null &&
      (row.released_at === null ||
        row.idempotency_key !==
          examGradeIdempotencyKey(
            row.exam_id,
            row.exam_attempt_id,
            row.check_generation,
          ))
    ) {
      return { kind: "stale" as const };
    }

    db.prepare(
      `UPDATE lms_grade_outbox
          SET status = 'pending',
              attempts = 0,
              next_retry_at = ?,
              last_error = NULL
        WHERE id = ?`,
    ).run(nowIso, row.id);

    if (row.exam_attempt_id !== null) {
      db.prepare(
        `UPDATE exam_attempts
            SET state = CASE WHEN state = 'error' THEN 'checked' ELSE state END,
                error_text = NULL,
                updated_at = ?
          WHERE id = ?`,
      ).run(nowIso, row.exam_attempt_id);
    }

    return { kind: "retried" as const, outboxId: String(row.id) };
  }, "exams:retry-outbox-entry");
}

export function retryFailedExamOutboxEntries(
  dbManager: DatabaseManager,
  examId: number,
  nowIso = new Date().toISOString(),
): { readonly retriedIds: readonly string[] } {
  return dbManager.writeTx((db) => {
    const rows = db
      .prepare(
        `SELECT o.id, o.exam_attempt_id, o.idempotency_key,
                ea.exam_id, ea.check_generation, ea.released_at
           FROM lms_grade_outbox o
           JOIN exam_attempts ea ON ea.id = o.exam_attempt_id
          WHERE ea.exam_id = ?
            AND ea.released_at IS NOT NULL
            AND o.status IN ('failed_retryable', 'failed_permanent')
          ORDER BY o.id ASC`,
      )
      .all(examId) as Array<{
      id: number;
      exam_attempt_id: number | null;
      idempotency_key: string;
      exam_id: number;
      check_generation: number;
      released_at: string | null;
    }>;

    const retriedIds: string[] = [];
    for (const row of rows) {
      if (
        row.exam_attempt_id !== null &&
        row.idempotency_key !==
          examGradeIdempotencyKey(
            row.exam_id,
            row.exam_attempt_id,
            row.check_generation,
          )
      ) {
        continue;
      }
      db.prepare(
        `UPDATE lms_grade_outbox
            SET status = 'pending',
                attempts = 0,
                next_retry_at = ?,
                last_error = NULL
          WHERE id = ?`,
      ).run(nowIso, row.id);
      if (row.exam_attempt_id !== null) {
        db.prepare(
          `UPDATE exam_attempts
              SET state = CASE WHEN state = 'error' THEN 'checked' ELSE state END,
                  error_text = NULL,
                  updated_at = ?
            WHERE id = ?`,
        ).run(nowIso, row.exam_attempt_id);
      }
      retriedIds.push(String(row.id));
    }

    return { retriedIds };
  }, "exams:retry-failed-outbox");
}

interface ClaimedOutboxRow {
  readonly id: number;
  readonly bindingId: number;
  readonly examAttemptId: number | null;
  readonly expectedCheckGeneration: number | null;
  readonly attempts: number;
  readonly payloadJson: string;
  readonly platform: LtiPlatformRow | undefined;
}

/**
 * Processes due rows in `lms_grade_outbox` with exponential backoff, permanent failure
 * classification, and clean Fastify lifecycle start/stop (zero dangling timers in tests).
 */
export class LmsGradeOutboxWorker {
  private readonly dbManager: DatabaseManager;
  private readonly config: BackendConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly autoDrain: boolean;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly staleSendingLeaseMs: number;
  private readonly batchSize: number;
  private readonly log: OutboxLogger | undefined;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private immediateTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightDrain: Promise<DrainOutboxResult> | null = null;
  private stopped = false;

  constructor(options: LmsGradeOutboxWorkerOptions) {
    this.dbManager = options.dbManager;
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.autoDrain = options.autoDrain ?? true;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseBackoffMs = Math.max(
      1,
      options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.staleSendingLeaseMs = Math.max(
      1_000,
      options.staleSendingLeaseMs ?? DEFAULT_STALE_SENDING_LEASE_MS,
    );
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.log = options.log;
  }

  /**
   * Starts periodic background polling (if `pollIntervalMs > 0`).
   * Safe to call multiple times; always stopped cleanly via `stop()`.
   */
  start(): void {
    if (this.stopped || this.pollTimer !== null || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.drainDue().catch((err: unknown) => {
        this.log?.error?.({ err }, "LmsGradeOutboxWorker poll drain failed");
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  /**
   * Requests a single near-immediate asynchronous drain if running and `autoDrain` is enabled.
   */
  scheduleImmediateDrain(): void {
    if (this.stopped || !this.autoDrain || this.immediateTimer !== null) {
      return;
    }
    this.immediateTimer = setTimeout(() => {
      this.immediateTimer = null;
      if (this.stopped) {
        return;
      }
      void this.drainDue().catch((err: unknown) => {
        this.log?.error?.({ err }, "LmsGradeOutboxWorker immediate drain failed");
      });
    }, 0);
    this.immediateTimer.unref?.();
  }

  /**
   * Stops all timers and waits for any in-flight drain to finish before returning.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.immediateTimer !== null) {
      clearTimeout(this.immediateTimer);
      this.immediateTimer = null;
    }
    if (this.inFlightDrain !== null) {
      await this.inFlightDrain.catch(() => {});
    }
  }

  /**
   * Computes exponential backoff delay (in ms) for a failed attempt number (1-indexed).
   */
  computeBackoffMs(attemptNumber: number): number {
    const exponent = Math.max(0, attemptNumber - 1);
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent);
  }

  /**
   * Claims and delivers due rows in `lms_grade_outbox`.
   * Re-entrant calls share the active drain promise.
   */
  drainDue(now: Date = new Date()): Promise<DrainOutboxResult> {
    if (this.stopped || this.dbManager.isClosed()) {
      return Promise.resolve({
        processed: 0,
        sent: 0,
        retryable: 0,
        permanent: 0,
      });
    }
    if (this.inFlightDrain !== null) {
      return this.inFlightDrain;
    }
    const run = this.executeDrain(now).finally(() => {
      if (this.inFlightDrain === run) {
        this.inFlightDrain = null;
      }
    });
    this.inFlightDrain = run;
    return run;
  }

  private claimDueRows(nowMs: number): ClaimedOutboxRow[] {
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntilIso = new Date(
      nowMs + this.staleSendingLeaseMs,
    ).toISOString();

    return this.dbManager.writeTx((db) => {
      const due = db
        .prepare(
          `SELECT o.id, o.binding_id, o.exam_attempt_id, o.idempotency_key,
                  o.attempts, o.payload_json,
                  dbind.platform_id,
                  ea.exam_id AS attempt_exam_id,
                  ea.check_generation AS attempt_check_generation,
                  ea.released_at AS attempt_released_at
             FROM lms_grade_outbox o
             JOIN dock_bindings dbind ON dbind.id = o.binding_id
             LEFT JOIN exam_attempts ea ON ea.id = o.exam_attempt_id
            WHERE (o.status IN ('pending', 'failed_retryable') AND o.next_retry_at <= ?)
               OR (o.status = 'sending' AND o.next_retry_at <= ?)
            ORDER BY o.next_retry_at ASC, o.id ASC
            LIMIT ?`,
        )
        .all(nowIso, nowIso, this.batchSize) as Array<{
        id: number;
        binding_id: number;
        exam_attempt_id: number | null;
        idempotency_key: string;
        attempts: number;
        payload_json: string;
        platform_id: number;
        attempt_exam_id: number | null;
        attempt_check_generation: number | null;
        attempt_released_at: string | null;
      }>;

      const claimed: ClaimedOutboxRow[] = [];
      for (const row of due) {
        if (row.exam_attempt_id !== null) {
          const isCurrentReleasedGeneration =
            row.attempt_exam_id !== null &&
            row.attempt_check_generation !== null &&
            row.attempt_released_at !== null &&
            row.idempotency_key ===
              examGradeIdempotencyKey(
                row.attempt_exam_id,
                row.exam_attempt_id,
                row.attempt_check_generation,
              );
          if (!isCurrentReleasedGeneration) {
            // Obsolete or unreleased grading revision: purge instead of transmitting old points.
            db.prepare("DELETE FROM lms_grade_outbox WHERE id = ?").run(row.id);
            continue;
          }
        }

        const upd = db
          .prepare(
            `UPDATE lms_grade_outbox
                SET status = 'sending',
                    attempts = attempts + 1,
                    next_retry_at = ?
              WHERE id = ?
                AND (
                  (status IN ('pending', 'failed_retryable') AND next_retry_at <= ?)
                  OR (status = 'sending' AND next_retry_at <= ?)
                )`,
          )
          .run(leaseUntilIso, row.id, nowIso, nowIso);
        if (Number(upd.changes) !== 1) {
          continue;
        }
        const platform = db
          .prepare("SELECT * FROM dock_platforms WHERE id = ?")
          .get(row.platform_id) as unknown as LtiPlatformRow | undefined;
        claimed.push({
          id: row.id,
          bindingId: row.binding_id,
          examAttemptId: row.exam_attempt_id,
          expectedCheckGeneration: row.attempt_check_generation,
          attempts: row.attempts + 1,
          payloadJson: row.payload_json,
          platform,
        });
      }
      return claimed;
    }, "outbox:claim-due");
  }

  private async deliverClaimedRow(
    claimed: ClaimedOutboxRow,
    nowMs: number,
  ): Promise<{
    readonly result: LtiGradeDeliveryResult;
    readonly sentScore: number | null;
  }> {
    const payload = parseOutboxPayload(claimed.payloadJson);
    if (payload === null) {
      return {
        result: {
          ok: false,
          retryable: false,
          error: "Malformed lms_grade_outbox payload",
        },
        sentScore: null,
      };
    }

    if (claimed.platform === undefined) {
      return {
        result: {
          ok: false,
          retryable: false,
          error: "Associated LTI platform no longer exists",
        },
        sentScore: null,
      };
    }
    if (claimed.platform.enabled !== 1) {
      return {
        result: {
          ok: false,
          retryable: true,
          error: "LTI platform is currently disabled",
        },
        sentScore: null,
      };
    }

    if (payload.protocol === "lti11_outcomes") {
      if (claimed.platform.dock_kind !== "lti11") {
        return {
          result: {
            ok: false,
            retryable: false,
            error: "Outbox payload protocol lti11_outcomes does not match platform dock_kind",
          },
          sentScore: null,
        };
      }
      const result = await sendLti11Outcome({
        platform: claimed.platform,
        masterKey: this.config.agentTokenMasterKey,
        outcomeServiceUrl: payload.outcomeServiceUrl,
        sourcedId: payload.sourcedId,
        scoreGiven: payload.scoreGiven,
        scoreMaximum: payload.scoreMaximum,
        allowInsecureLocalhost: this.config.devAuthEnabled,
        fetchImpl: this.fetchImpl,
        nowMs,
      });
      return { result, sentScore: payload.scoreGiven };
    }

    if (claimed.platform.dock_kind !== "lti13") {
      return {
        result: {
          ok: false,
          retryable: false,
          error: "Outbox payload protocol lti13_ags does not match platform dock_kind",
        },
        sentScore: null,
      };
    }

    const result = await sendLti13AgsScore({
      dbManager: this.dbManager,
      platform: claimed.platform,
      lineitem: payload.lineitem,
      scopes: payload.scopes,
      externalSubject: payload.externalSubject,
      scoreGiven: payload.scoreGiven,
      scoreMaximum: payload.scoreMaximum,
      ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
      allowInsecureLocalhost: this.config.devAuthEnabled,
      fetchImpl: this.fetchImpl,
      nowMs,
    });
    return { result, sentScore: payload.scoreGiven };
  }

  private async executeDrain(now: Date): Promise<DrainOutboxResult> {
    if (this.stopped || this.dbManager.isClosed()) {
      return { processed: 0, sent: 0, retryable: 0, permanent: 0 };
    }

    const nowMs = now.getTime();
    const claimedRows = this.claimDueRows(nowMs);
    let sent = 0;
    let retryable = 0;
    let permanent = 0;

    for (const claimed of claimedRows) {
      if (this.dbManager.isClosed()) {
        break;
      }

      const { result, sentScore } = await this.deliverClaimedRow(claimed, nowMs);

      if (this.dbManager.isClosed()) {
        break;
      }

      const doneIso = new Date(nowMs).toISOString();
      if (result.ok) {
        this.dbManager.writeTx((db) => {
          db.prepare(
            `UPDATE lms_grade_outbox
                SET status = 'sent',
                    sent_at = ?,
                    last_error = NULL
              WHERE id = ?`,
          ).run(doneIso, claimed.id);

          if (
            claimed.examAttemptId !== null &&
            claimed.expectedCheckGeneration !== null
          ) {
            db.prepare(
              `UPDATE exam_attempts
                  SET state = 'sent',
                      sent_at = ?,
                      sent_score = ?,
                      error_text = NULL,
                      updated_at = ?
                WHERE id = ?
                  AND released_at IS NOT NULL
                  AND check_generation = ?
                  AND state IN ('submitted', 'frozen', 'checking', 'checked', 'error', 'sent')`,
            ).run(
              doneIso,
              sentScore,
              doneIso,
              claimed.examAttemptId,
              claimed.expectedCheckGeneration,
            );
          }
        }, "outbox:mark-sent");
        sent += 1;
      } else if (result.retryable && claimed.attempts < this.maxAttempts) {
        const backoffMs = this.computeBackoffMs(claimed.attempts);
        const nextRetryIso = new Date(nowMs + backoffMs).toISOString();
        this.dbManager.writeTx((db) => {
          if (
            claimed.examAttemptId !== null &&
            claimed.expectedCheckGeneration !== null
          ) {
            const currentAttempt = db
              .prepare(
                "SELECT check_generation, released_at FROM exam_attempts WHERE id = ?",
              )
              .get(claimed.examAttemptId) as
              | { check_generation: number; released_at: string | null }
              | undefined;
            if (
              currentAttempt === undefined ||
              currentAttempt.released_at === null ||
              currentAttempt.check_generation !== claimed.expectedCheckGeneration
            ) {
              db.prepare("DELETE FROM lms_grade_outbox WHERE id = ?").run(
                claimed.id,
              );
              return;
            }
          }

          db.prepare(
            `UPDATE lms_grade_outbox
                SET status = 'failed_retryable',
                    next_retry_at = ?,
                    last_error = ?
              WHERE id = ?`,
          ).run(nextRetryIso, result.error, claimed.id);

          if (
            claimed.examAttemptId !== null &&
            claimed.expectedCheckGeneration !== null
          ) {
            db.prepare(
              `UPDATE exam_attempts
                  SET error_text = ?,
                      updated_at = ?
                WHERE id = ?
                  AND released_at IS NOT NULL
                  AND check_generation = ?`,
            ).run(
              result.error,
              doneIso,
              claimed.examAttemptId,
              claimed.expectedCheckGeneration,
            );
          }
        }, "outbox:mark-retryable");
        retryable += 1;
      } else {
        this.dbManager.writeTx((db) => {
          if (
            claimed.examAttemptId !== null &&
            claimed.expectedCheckGeneration !== null
          ) {
            const currentAttempt = db
              .prepare(
                "SELECT check_generation, released_at FROM exam_attempts WHERE id = ?",
              )
              .get(claimed.examAttemptId) as
              | { check_generation: number; released_at: string | null }
              | undefined;
            if (
              currentAttempt === undefined ||
              currentAttempt.released_at === null ||
              currentAttempt.check_generation !== claimed.expectedCheckGeneration
            ) {
              db.prepare("DELETE FROM lms_grade_outbox WHERE id = ?").run(
                claimed.id,
              );
              return;
            }
          }

          db.prepare(
            `UPDATE lms_grade_outbox
                SET status = 'failed_permanent',
                    last_error = ?
              WHERE id = ?`,
          ).run(result.error, claimed.id);

          if (
            claimed.examAttemptId !== null &&
            claimed.expectedCheckGeneration !== null
          ) {
            db.prepare(
              `UPDATE exam_attempts
                  SET state = 'error',
                      error_text = ?,
                      updated_at = ?
                WHERE id = ?
                  AND released_at IS NOT NULL
                  AND check_generation = ?
                  AND state IN ('submitted', 'frozen', 'checking', 'checked', 'error', 'sent')`,
            ).run(
              result.error,
              doneIso,
              claimed.examAttemptId,
              claimed.expectedCheckGeneration,
            );
          }
        }, "outbox:mark-permanent");
        permanent += 1;
      }
    }

    return {
      processed: claimedRows.length,
      sent,
      retryable,
      permanent,
    };
  }
}
