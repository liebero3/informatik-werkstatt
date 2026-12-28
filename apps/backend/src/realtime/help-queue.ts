import { randomUUID } from "node:crypto";
import type { ModuleKind } from "@oide/contracts";

export const MAX_OPEN_PER_COURSE = 100;
export const MAX_COURSES = 500;
export const DEFAULT_HELP_TTL_MS = 2 * 60 * 60 * 1000;
export const CLUSTER_ALERT_THRESHOLD = 3;
export const MAX_HELP_NOTE_LENGTH = 200;

export const HELP_TOPIC_TAGS = [
  "syntax",
  "logic",
  "pointers",
  "sql",
  "understanding",
  "other",
] as const;

export type HelpTopicTag = (typeof HELP_TOPIC_TAGS)[number];

export type HelpRequestStatus = "open" | "claimed" | "resolved";

export const HELP_TOPIC_LABELS_DE: Readonly<Record<HelpTopicTag, string>> = {
  syntax: "Syntax & Tippfehler",
  logic: "Logik & Algorithmus",
  pointers: "Zeiger & Referenzen",
  sql: "SQL & Datenbanken",
  understanding: "Aufgabenverständnis",
  other: "Sonstiges",
};

export interface HelpRequestItem {
  readonly id: string;
  readonly courseId: string;
  readonly studentUserId: string;
  readonly studentDisplayName: string;
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  readonly workspaceId?: string;
  readonly workspaceKind?: ModuleKind;
  readonly status: HelpRequestStatus;
  readonly claimedByUserId?: string;
  readonly claimedByDisplayName?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HelpClusterAlert {
  readonly topicTag: HelpTopicTag;
  readonly count: number;
  readonly messageDe: string;
}

export interface RaiseHandInput {
  readonly courseId: string;
  readonly studentUserId: string;
  readonly studentDisplayName: string;
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  readonly workspaceId?: string;
  readonly workspaceKind?: ModuleKind;
}

export interface RaiseHandResult {
  readonly request: HelpRequestItem;
  readonly updated: boolean;
  readonly clusterAlerts: readonly HelpClusterAlert[];
}

export interface LowerHandResult {
  readonly removed: boolean;
  readonly requestId?: string;
  readonly clusterAlerts: readonly HelpClusterAlert[];
}

export interface UpdateHelpStatusInput {
  readonly courseId: string;
  readonly requestId: string;
  readonly status: "claimed" | "resolved";
  readonly staffUserId: string;
  readonly staffDisplayName: string;
}

export interface UpdateHelpStatusResult {
  readonly request: HelpRequestItem;
  readonly clusterAlerts: readonly HelpClusterAlert[];
}

/** What learners get to know about their own request; nothing about anybody else's. */
export interface OwnHelpRequest {
  readonly id: string;
  readonly status: "open" | "claimed";
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  /** Place among the requests nobody takes care of yet, starting at 1; only while open. */
  readonly position?: number;
}

export interface CourseHelpQueueSnapshot {
  readonly requests: readonly HelpRequestItem[];
  readonly clusterAlerts: readonly HelpClusterAlert[];
}

export class HelpQueueCapacityError extends Error {
  readonly code = "help_queue_full";

  constructor(message: string) {
    super(message);
    this.name = "HelpQueueCapacityError";
  }
}

interface InternalHelpEntry {
  readonly id: string;
  readonly courseId: string;
  readonly studentUserId: string;
  readonly studentDisplayName: string;
  topicTag: HelpTopicTag;
  note?: string;
  workspaceId?: string;
  workspaceKind?: ModuleKind;
  status: "open" | "claimed";
  claimedByUserId?: string;
  claimedByDisplayName?: string;
  readonly createdAt: string;
  updatedAt: string;
  expiresAtMs: number;
}

interface CourseQueueBucket {
  entries: InternalHelpEntry[];
  lastTouchedMs: number;
}

export interface HelpQueueServiceOptions {
  readonly ttlMs?: number;
  readonly nowFn?: () => number;
}

function toPublicItem(
  entry: InternalHelpEntry,
  statusOverride?: HelpRequestStatus,
): HelpRequestItem {
  return {
    id: entry.id,
    courseId: entry.courseId,
    studentUserId: entry.studentUserId,
    studentDisplayName: entry.studentDisplayName,
    topicTag: entry.topicTag,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
    ...(entry.workspaceId !== undefined
      ? { workspaceId: entry.workspaceId }
      : {}),
    ...(entry.workspaceKind !== undefined
      ? { workspaceKind: entry.workspaceKind }
      : {}),
    status: statusOverride ?? entry.status,
    ...(entry.claimedByUserId !== undefined
      ? { claimedByUserId: entry.claimedByUserId }
      : {}),
    ...(entry.claimedByDisplayName !== undefined
      ? { claimedByDisplayName: entry.claimedByDisplayName }
      : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function sanitizeOptionalText(
  raw: string | undefined,
  maxLength: number,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed.slice(0, maxLength);
}

/**
 * Ephemeral in-memory Quiet Live-Help Queue with automatic TTL expiry
 * and „Sammel-Hinweis-Alarm“ cluster detection.
 *
 * Privacy-by-design: never persists historical hand-raise counts to SQLite.
 */
export class HelpQueueService {
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly courses = new Map<string, CourseQueueBucket>();

  constructor(options?: HelpQueueServiceOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_HELP_TTL_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /**
   * Removes all expired entries across all courses and deletes empty course buckets.
   */
  pruneExpired(): number {
    const nowMs = this.nowFn();
    let removed = 0;
    for (const [courseId, bucket] of this.courses.entries()) {
      const before = bucket.entries.length;
      bucket.entries = bucket.entries.filter((e) => e.expiresAtMs > nowMs);
      removed += before - bucket.entries.length;
      if (bucket.entries.length === 0) {
        this.courses.delete(courseId);
      }
    }
    return removed;
  }

  /**
   * Enqueues a student help request or updates their existing active request
   * in-place (deduplicated per `(courseId, studentUserId)` while open/claimed).
   */
  raiseHand(input: RaiseHandInput): RaiseHandResult {
    this.pruneExpired();
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const cleanNote = sanitizeOptionalText(input.note, MAX_HELP_NOTE_LENGTH);
    const cleanWorkspaceId = sanitizeOptionalText(input.workspaceId, 64);

    let bucket = this.courses.get(input.courseId);
    if (bucket !== undefined) {
      const existing = bucket.entries.find(
        (e) => e.studentUserId === input.studentUserId,
      );
      if (existing !== undefined) {
        existing.topicTag = input.topicTag;
        if (cleanNote !== undefined) {
          existing.note = cleanNote;
        } else {
          delete existing.note;
        }
        if (cleanWorkspaceId !== undefined) {
          existing.workspaceId = cleanWorkspaceId;
        } else {
          delete existing.workspaceId;
        }
        if (input.workspaceKind !== undefined) {
          existing.workspaceKind = input.workspaceKind;
        } else {
          delete existing.workspaceKind;
        }
        existing.updatedAt = nowIso;
        existing.expiresAtMs = nowMs + this.ttlMs;
        bucket.lastTouchedMs = nowMs;

        return {
          request: toPublicItem(existing),
          updated: true,
          clusterAlerts: this.computeClusterAlerts(input.courseId),
        };
      }

      if (bucket.entries.length >= MAX_OPEN_PER_COURSE) {
        throw new HelpQueueCapacityError(
          `Help queue for course ${input.courseId} reached maximum of ${MAX_OPEN_PER_COURSE} active requests`,
        );
      }
    } else {
      if (this.courses.size >= MAX_COURSES) {
        this.evictLeastRecentlyTouchedCourse();
      }
      bucket = { entries: [], lastTouchedMs: nowMs };
      this.courses.set(input.courseId, bucket);
    }

    const entry: InternalHelpEntry = {
      id: randomUUID(),
      courseId: input.courseId,
      studentUserId: input.studentUserId,
      studentDisplayName: input.studentDisplayName,
      topicTag: input.topicTag,
      ...(cleanNote !== undefined ? { note: cleanNote } : {}),
      ...(cleanWorkspaceId !== undefined
        ? { workspaceId: cleanWorkspaceId }
        : {}),
      ...(input.workspaceKind !== undefined
        ? { workspaceKind: input.workspaceKind }
        : {}),
      status: "open",
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAtMs: nowMs + this.ttlMs,
    };

    bucket.entries.push(entry);
    bucket.lastTouchedMs = nowMs;

    return {
      request: toPublicItem(entry),
      updated: false,
      clusterAlerts: this.computeClusterAlerts(input.courseId),
    };
  }

  /**
   * Quietly removes a student's own active help request from the course queue.
   */
  lowerHand(courseId: string, studentUserId: string): LowerHandResult {
    this.pruneExpired();
    const bucket = this.courses.get(courseId);
    if (bucket === undefined) {
      return { removed: false, clusterAlerts: [] };
    }

    const idx = bucket.entries.findIndex(
      (e) => e.studentUserId === studentUserId,
    );
    if (idx < 0) {
      return {
        removed: false,
        clusterAlerts: this.computeClusterAlerts(courseId),
      };
    }

    const [removedEntry] = bucket.entries.splice(idx, 1);
    if (bucket.entries.length === 0) {
      this.courses.delete(courseId);
    } else {
      bucket.lastTouchedMs = this.nowFn();
    }

    return {
      removed: true,
      ...(removedEntry !== undefined ? { requestId: removedEntry.id } : {}),
      clusterAlerts: this.computeClusterAlerts(courseId),
    };
  }

  getOwnRequest(courseId: string, studentUserId: string): OwnHelpRequest | null {
    this.pruneExpired();
    const entries = this.courses.get(courseId)?.entries ?? [];
    const own = entries.find((e) => e.studentUserId === studentUserId);
    if (own === undefined) {
      return null;
    }
    const waiting = entries.filter((e) => e.status === "open");
    return {
      id: own.id,
      status: own.status,
      topicTag: own.topicTag,
      ...(own.note !== undefined ? { note: own.note } : {}),
      ...(own.status === "open" ? { position: waiting.indexOf(own) + 1 } : {}),
    };
  }

  /**
   * Returns active requests in FIFO order and active „Sammel-Hinweis-Alarm“ alerts.
   */
  listCourseQueue(courseId: string): CourseHelpQueueSnapshot {
    this.pruneExpired();
    const bucket = this.courses.get(courseId);
    if (bucket === undefined) {
      return { requests: [], clusterAlerts: [] };
    }
    return {
      requests: bucket.entries.map((entry) => toPublicItem(entry)),
      clusterAlerts: this.computeClusterAlerts(courseId),
    };
  }

  /**
   * Updates a request's status to `"claimed"` or `"resolved"`, verifying course ownership.
   * Resolved requests are immediately removed from active memory (zero long-term tracking).
   */
  updateStatus(input: UpdateHelpStatusInput): UpdateHelpStatusResult | null {
    this.pruneExpired();
    const bucket = this.courses.get(input.courseId);
    if (bucket === undefined) {
      return null;
    }

    const idx = bucket.entries.findIndex(
      (e) => e.id === input.requestId && e.courseId === input.courseId,
    );
    if (idx < 0) {
      return null;
    }

    const entry = bucket.entries[idx]!;
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    entry.updatedAt = nowIso;

    if (input.status === "claimed") {
      entry.status = "claimed";
      entry.claimedByUserId = input.staffUserId;
      entry.claimedByDisplayName = input.staffDisplayName;
      entry.expiresAtMs = nowMs + this.ttlMs;
      bucket.lastTouchedMs = nowMs;

      return {
        request: toPublicItem(entry),
        clusterAlerts: this.computeClusterAlerts(input.courseId),
      };
    }

    // Resolved: remove from active queue immediately (ephemeral privacy-by-design).
    bucket.entries.splice(idx, 1);
    if (bucket.entries.length === 0) {
      this.courses.delete(input.courseId);
    } else {
      bucket.lastTouchedMs = nowMs;
    }

    return {
      request: toPublicItem(entry, "resolved"),
      clusterAlerts: this.computeClusterAlerts(input.courseId),
    };
  }

  /**
   * Computes „Sammel-Hinweis-Alarm“ cluster alerts whenever >= 3 distinct
   * active (open/claimed) students share the same canonical topicTag.
   */
  computeClusterAlerts(courseId: string): readonly HelpClusterAlert[] {
    this.pruneExpired();
    const bucket = this.courses.get(courseId);
    if (bucket === undefined || bucket.entries.length < CLUSTER_ALERT_THRESHOLD) {
      return [];
    }

    const distinctStudentsByTopic = new Map<HelpTopicTag, Set<string>>();
    for (const entry of bucket.entries) {
      let students = distinctStudentsByTopic.get(entry.topicTag);
      if (students === undefined) {
        students = new Set<string>();
        distinctStudentsByTopic.set(entry.topicTag, students);
      }
      students.add(entry.studentUserId);
    }

    const alerts: HelpClusterAlert[] = [];
    for (const [topicTag, students] of distinctStudentsByTopic.entries()) {
      if (students.size >= CLUSTER_ALERT_THRESHOLD) {
        const labelDe = HELP_TOPIC_LABELS_DE[topicTag];
        alerts.push({
          topicTag,
          count: students.size,
          messageDe: `Sammel-Hinweis-Alarm: ${students.size} Lernende haben gerade Fragen zum Thema '${labelDe}' — kurzer 2-Min.-Impuls im Plenum empfohlen.`,
        });
      }
    }

    alerts.sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.topicTag.localeCompare(b.topicTag);
    });

    return alerts;
  }

  getActiveCourseCount(): number {
    this.pruneExpired();
    return this.courses.size;
  }

  private evictLeastRecentlyTouchedCourse(): void {
    let oldestCourseId: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [courseId, bucket] of this.courses.entries()) {
      if (bucket.lastTouchedMs < oldestTs) {
        oldestTs = bucket.lastTouchedMs;
        oldestCourseId = courseId;
      }
    }
    if (oldestCourseId !== null) {
      this.courses.delete(oldestCourseId);
    }
  }
}
