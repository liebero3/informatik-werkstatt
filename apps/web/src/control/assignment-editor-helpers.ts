import type {
  AssignmentDetail,
  AssignmentStarterFile,
  AssignmentSummary,
  CourseRole,
  ModuleKind,
  PedagogicalPreset,
  UpdateAssignmentRequest,
} from "@oide/contracts";

/** Course roles that may change assignments; mirrors `canManageCourse` in the backend. */
export function canEditAssignments(role: CourseRole | undefined): boolean {
  return role === "teacher" || role === "co_teacher" || role === "substitute";
}

/** Archived assignments go last, so they never become the default selection of a course. */
export function sortArchivedLast(
  assignments: readonly AssignmentSummary[],
): readonly AssignmentSummary[] {
  return [
    ...assignments.filter((a) => a.visibility !== "archived"),
    ...assignments.filter((a) => a.visibility === "archived"),
  ];
}

export function getAssignmentOptionLabel(assignment: AssignmentSummary): string {
  return assignment.visibility === "archived"
    ? `${assignment.title} (archiviert)`
    : assignment.title;
}

export interface AssignmentForm {
  readonly title: string;
  readonly instructions: string;
  readonly moduleKind: ModuleKind;
  readonly preset: PedagogicalPreset;
  /** Value of `<input type="datetime-local">` in local time, empty without a due date. */
  readonly dueLocal: string;
  readonly files: readonly AssignmentStarterFile[];
}

/** `2027-01-31T10:00:00.000Z` -> `2027-01-31T11:00` (local time of the browser). */
export function toLocalInputValue(iso: string | undefined): string {
  if (iso === undefined) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInputValue(value: string): string | null {
  const date = new Date(value);
  return value.length === 0 || Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function createAssignmentForm(detail: AssignmentDetail): AssignmentForm {
  return {
    title: detail.title,
    instructions: detail.instructionsMarkdown ?? "",
    moduleKind: detail.moduleKind,
    preset: detail.preset,
    dueLocal: toLocalInputValue(detail.dueAt),
    files: detail.starterFiles,
  };
}

export type AssignmentChanges = Omit<UpdateAssignmentRequest, "expectedUpdatedAt">;

/** Only what the teacher really changed; an empty object means there is nothing to save. */
export function buildAssignmentChanges(
  detail: AssignmentDetail,
  form: AssignmentForm,
): AssignmentChanges {
  const saved = createAssignmentForm(detail);
  const title = form.title.trim();
  // A row that was added but never filled in is not a file.
  const files = form.files
    .map((f) => ({ path: f.path.trim(), content: f.content }))
    .filter((f) => f.path.length > 0 || f.content.length > 0);
  return {
    ...(title !== saved.title ? { title } : {}),
    ...(form.instructions !== saved.instructions
      ? { instructionsMarkdown: form.instructions }
      : {}),
    ...(form.moduleKind !== saved.moduleKind ? { moduleKind: form.moduleKind } : {}),
    ...(form.preset !== saved.preset ? { preset: form.preset } : {}),
    ...(form.dueLocal !== saved.dueLocal
      ? { dueAt: fromLocalInputValue(form.dueLocal) }
      : {}),
    ...(JSON.stringify(files) !==
    JSON.stringify(saved.files.map((f) => ({ path: f.path, content: f.content })))
      ? { starterFiles: files }
      : {}),
  };
}

/** First problem the teacher has to fix before saving, or `null`. */
export function validateAssignmentChanges(changes: AssignmentChanges): string | null {
  if (changes.title !== undefined && changes.title.length === 0) {
    return "Bitte einen Titel eingeben.";
  }
  if (changes.starterFiles?.some((f) => f.path.length === 0) === true) {
    return "Bitte jeder Startdatei einen Namen geben.";
  }
  return null;
}
