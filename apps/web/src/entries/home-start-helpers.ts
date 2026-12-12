import type {
  AssignmentSummary,
  CourseSummary,
  ModuleKind,
} from "@oide/contracts";

export type ConfirmedHomeWorkStatus =
  | "open"
  | "in_progress"
  | "submitted"
  | "reviewed"
  | "needs_revision";

export type HomeWorkStatus = ConfirmedHomeWorkStatus | "unknown";

export interface HomeContinueItem {
  readonly workspaceId: string;
  readonly assignmentId: string;
  readonly assignmentSlug: string;
  readonly assignmentTitle: string;
  readonly courseId: string;
  readonly courseSlug: string;
  readonly courseTitle: string;
  readonly moduleKind: ModuleKind;
  readonly dueAt?: string;
  readonly updatedAt: string;
  readonly status: Exclude<ConfirmedHomeWorkStatus, "open">;
}

export interface HomeDueItem {
  readonly assignmentId: string;
  readonly assignmentSlug: string;
  readonly assignmentTitle: string;
  readonly courseId: string;
  readonly courseSlug: string;
  readonly courseTitle: string;
  readonly moduleKind: ModuleKind;
  readonly dueAt: string;
  readonly status: ConfirmedHomeWorkStatus;
  readonly workspaceId?: string;
}

export interface HomeAssignmentStatusItem {
  readonly assignmentId: string;
  readonly workspaceId: string;
  readonly updatedAt: string;
  readonly status: Exclude<ConfirmedHomeWorkStatus, "open">;
}

export interface HomeSummaryResponse {
  readonly latestItem: HomeContinueItem | null;
  readonly upcomingDue: readonly HomeDueItem[];
  readonly assignmentStatuses: readonly HomeAssignmentStatusItem[];
}

export interface WorkStatusBadgeMeta {
  readonly labelDe: string;
  readonly tone: "neutral" | "accent" | "success" | "warning";
}

export interface DueDateMeta {
  readonly labelDe: string;
  readonly isOverdue: boolean;
}

export const MODULE_LABELS_DE: Readonly<Record<ModuleKind, string>> = {
  java: "Java 21",
  python: "Python",
  sql: "SQL",
  blocks: "Blöcke (Kl. 6)",
  web: "Web",
  automata: "Automaten",
  struktogramm: "Struktogramm",
};

/**
 * Resolves the server-confirmed work status for an assignment.
 * Missing summary data is NEVER treated as completed or submitted:
 * - `summary === null` -> `"unknown"` (data unavailable / still loading / error)
 * - assignment not present in `summary.assignmentStatuses` -> `"open"` (not started yet)
 */
export function resolveAssignmentWorkStatus(
  assignmentId: string,
  summary: HomeSummaryResponse | null,
): HomeWorkStatus {
  if (summary === null) {
    return "unknown";
  }
  const found = summary.assignmentStatuses.find(
    (entry) => entry.assignmentId === assignmentId,
  );
  return found?.status ?? "open";
}

export function formatWorkStatusMeta(status: HomeWorkStatus): WorkStatusBadgeMeta {
  switch (status) {
    case "in_progress":
      return { labelDe: "In Arbeit", tone: "accent" };
    case "submitted":
      return { labelDe: "Abgegeben", tone: "success" };
    case "reviewed":
      return { labelDe: "Rückmeldung da", tone: "success" };
    case "needs_revision":
      return { labelDe: "Überarbeiten", tone: "warning" };
    case "open":
      return { labelDe: "Offen", tone: "neutral" };
    case "unknown":
      return { labelDe: "Stand nicht geladen", tone: "neutral" };
  }
}

export function formatDueMeta(
  iso: string | undefined,
  nowMs: number = Date.now(),
): DueDateMeta | null {
  if (iso === undefined || iso.trim().length === 0) {
    return null;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const formatted = date.toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const isOverdue = date.getTime() < nowMs;
  return {
    labelDe: isOverdue ? `Überfällig (${formatted})` : `Fällig am ${formatted}`,
    isOverdue,
  };
}

export function formatRoleLabelDe(role: string): string {
  switch (role) {
    case "student":
      return "Schüler:in";
    case "teacher":
      return "Lehrkraft";
    case "co_teacher":
      return "Co-Lehrkraft";
    case "tutor":
      return "Tutor:in";
    case "substitute":
      return "Vertretung";
    case "school_admin":
      return "Schuladmin";
    case "system_admin":
      return "Systemadmin";
    default:
      return role;
  }
}

export function filterCoursesByQuery(
  courses: readonly CourseSummary[],
  query: string,
): readonly CourseSummary[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return courses;
  }
  return courses.filter(
    (course) =>
      course.title.toLowerCase().includes(normalized) ||
      course.schoolYear.toLowerCase().includes(normalized),
  );
}

export function filterAssignmentsByQuery(
  assignments: readonly AssignmentSummary[],
  query: string,
  summary: HomeSummaryResponse | null,
): readonly AssignmentSummary[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return assignments;
  }
  return assignments.filter((assignment) => {
    const statusLabel = formatWorkStatusMeta(
      resolveAssignmentWorkStatus(assignment.id, summary),
    ).labelDe.toLowerCase();
    const moduleLabel = MODULE_LABELS_DE[assignment.moduleKind].toLowerCase();
    return (
      assignment.title.toLowerCase().includes(normalized) ||
      moduleLabel.includes(normalized) ||
      statusLabel.includes(normalized) ||
      (assignment.instructionsMarkdown?.toLowerCase().includes(normalized) ?? false)
    );
  });
}
