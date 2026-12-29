import type { DatabaseSync } from "node:sqlite";
import {
  describeMissingEditableFile,
  isHiddenTestConventionPath,
  isValidJavaStepBudget,
  isValidJavaTimeLimitMs,
  MAX_JAVA_STEP_BUDGET,
  MAX_JAVA_TIME_LIMIT_MS,
  MIN_JAVA_STEP_BUDGET,
  MIN_JAVA_TIME_LIMIT_MS,
  normalizeJavaRunLimits,
  normalizeTaskHints,
  pathsCollide,
  type AssignmentStarterFile,
  type AssignmentVisibility,
  type JavaRunLimits,
  type ModuleKind,
  type PedagogicalPreset,
  type TaskHint,
} from "@oide/contracts";
import { readHiddenTests } from "../grader/hidden-spec.js";
import { isGraderEngine } from "../grader/types.js";
import {
  hasPathHierarchyConflict,
  validateWorkspaceFilePath,
} from "../routes/workspaces.js";
import { hasRunningExam } from "./assignment-access.js";
import {
  fileModeOf,
  parseAssignmentConfig,
  readFileOwner,
  readStarterFiles,
  storedPathOf,
  syncProtectedFiles,
  type WorkspaceFileChange,
} from "./assignment-files.js";
import { readAssignmentHints } from "./assignment-hints.js";
import { readAssignmentJavaRunLimits } from "./assignment-java-limits.js";

/**
 * Creating, changing and deleting course assignments.
 *
 * All functions are synchronous and expect to run inside a `writeTx`, so a caller can combine
 * several of them (e.g. a whole course sync) into one transaction. They throw
 * `AssignmentWriteError` before writing anything of the rejected assignment.
 */

export interface AssignmentRow {
  id: number;
  school_id: number;
  course_id: number;
  block_slug: string;
  slug: string;
  title: string;
  kind: ModuleKind;
  preset: PedagogicalPreset;
  visibility: AssignmentVisibility;
  template_slug_ref: string | null;
  continue_from_slug: string | null;
  due_at: string | null;
  instructions_md: string;
  config_json: string;
  updated_at: string;
}

export const ASSIGNMENT_COLUMNS = `id, school_id, course_id, block_slug, slug, title, kind, preset,
       visibility, template_slug_ref, continue_from_slug, due_at, instructions_md,
       config_json, updated_at`;

/**
 * Changeable content. The slug is missing on purpose: LTI links, `continue_from_slug`, direct
 * links and the course sync all find the assignment through it. Omitted fields keep their value, `null`
 * clears an optional field.
 */
export interface AssignmentPatch {
  readonly title?: string | undefined;
  readonly moduleKind?: ModuleKind | undefined;
  readonly preset?: PedagogicalPreset | undefined;
  readonly blockId?: string | null | undefined;
  readonly templateSlug?: string | null | undefined;
  readonly continueFromSlug?: string | null | undefined;
  readonly dueAt?: string | null | undefined;
  readonly instructionsMarkdown?: string | undefined;
  readonly starterFiles?: readonly AssignmentStarterFile[] | undefined;
  readonly hints?: readonly TaskHint[] | undefined;
  readonly javaRunLimits?: JavaRunLimits | null | undefined;
  readonly visibility?: AssignmentVisibility | undefined;
}

export interface AssignmentInput extends AssignmentPatch {
  readonly slug: string;
  readonly title: string;
  readonly moduleKind: ModuleKind;
}

export interface AssignmentCourseContext {
  readonly courseId: number;
  readonly schoolId: number;
  readonly actorUserId: number;
}

export type AssignmentWriteErrorCode =
  | "invalid_starter_files"
  | "invalid_java_run_limits"
  | "assignment_title_empty"
  | "assignment_hints_incomplete"
  | "assignment_slug_exists"
  | "assignment_slug_immutable"
  | "assignment_changed"
  | "assignment_exam_running"
  | "assignment_kind_locked"
  | "assignment_has_work";

const INVALID_INPUT_CODES: ReadonlySet<AssignmentWriteErrorCode> = new Set([
  "invalid_starter_files",
  "invalid_java_run_limits",
  "assignment_title_empty",
  "assignment_hints_incomplete",
]);

/** Rejected change; `message` is German because the cockpit shows it to teachers. */
export class AssignmentWriteError extends Error {
  readonly code: AssignmentWriteErrorCode;
  readonly statusCode: 400 | 409;

  constructor(code: AssignmentWriteErrorCode, message: string) {
    super(message);
    this.name = "AssignmentWriteError";
    this.code = code;
    this.statusCode = INVALID_INPUT_CODES.has(code) ? 400 : 409;
  }
}

export function getAssignment(
  db: DatabaseSync,
  assignmentId: number,
): AssignmentRow | undefined {
  return db
    .prepare(`SELECT ${ASSIGNMENT_COLUMNS} FROM assignments WHERE id = ?`)
    .get(assignmentId) as unknown as AssignmentRow | undefined;
}

export function findAssignmentBySlug(
  db: DatabaseSync,
  courseId: number,
  slug: string,
): AssignmentRow | undefined {
  return db
    .prepare(
      `SELECT ${ASSIGNMENT_COLUMNS} FROM assignments WHERE course_id = ? AND slug = ?`,
    )
    .get(courseId, slug) as unknown as AssignmentRow | undefined;
}

export function countAssignmentWorkspaces(
  db: DatabaseSync,
  assignmentId: number,
): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM workspaces WHERE assignment_id = ?")
    .get(assignmentId) as { n: number };
  return row.n;
}

/** Plenum drafts (`assignment_briefings`), which the schema deletes along with the assignment. */
export function countAssignmentBriefings(
  db: DatabaseSync,
  assignmentId: number,
): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM assignment_briefings WHERE assignment_id = ?")
    .get(assignmentId) as { n: number };
  return row.n;
}

/** Fixed key order and no explicit `editable`, so equal files always compare equal. */
export function normalizeStarterFiles(
  files: readonly AssignmentStarterFile[],
): readonly AssignmentStarterFile[] {
  return files.map(({ path, content, mode }) =>
    mode === undefined || mode === "editable" ? { path, content } : { path, content, mode },
  );
}

/**
 * Replaces the starter files and keeps every other setting in `config_json`. Returns the very
 * same string when nothing changes.
 */
function withStarterFiles(
  configJson: string,
  files: readonly AssignmentStarterFile[],
): string {
  return withConfigList(
    configJson,
    "starterFiles",
    normalizeStarterFiles(files),
    normalizeStarterFiles(readStarterFiles({ config_json: configJson })),
  );
}

/** Like `withStarterFiles`. */
function withHints(configJson: string, hints: readonly TaskHint[]): string {
  return withConfigList(
    configJson,
    "hints",
    normalizeTaskHints(hints),
    readAssignmentHints({ config_json: configJson }),
  );
}

/** Replaces per-task Java browser run limits and keeps every other setting in `config_json`. */
function withJavaRunLimits(
  configJson: string,
  limits: JavaRunLimits | null | undefined,
): string {
  const next = normalizeJavaRunLimits(limits);
  const previous = readAssignmentJavaRunLimits({ config_json: configJson });
  if (JSON.stringify(next ?? null) === JSON.stringify(previous ?? null)) {
    return configJson;
  }
  const { javaRunLimits: _previous, ...rest } = parseAssignmentConfig(configJson);
  return JSON.stringify(next !== undefined ? { ...rest, javaRunLimits: next } : rest);
}

function assertValidJavaRunLimits(
  kind: ModuleKind,
  limits: JavaRunLimits | null | undefined,
): void {
  if (limits === undefined || limits === null) {
    return;
  }
  if (limits.timeLimitMs !== undefined && !isValidJavaTimeLimitMs(limits.timeLimitMs)) {
    throw new AssignmentWriteError(
      "invalid_java_run_limits",
      `Das Zeitlimit muss zwischen ${(MIN_JAVA_TIME_LIMIT_MS / 1000).toLocaleString("de-DE")} und ${(MAX_JAVA_TIME_LIMIT_MS / 1000).toLocaleString("de-DE")} Sekunden liegen.`,
    );
  }
  if (limits.stepBudget !== undefined && !isValidJavaStepBudget(limits.stepBudget)) {
    throw new AssignmentWriteError(
      "invalid_java_run_limits",
      `Das Schrittlimit muss zwischen ${MIN_JAVA_STEP_BUDGET.toLocaleString("de-DE")} und ${MAX_JAVA_STEP_BUDGET.toLocaleString("de-DE")} liegen.`,
    );
  }
  if (normalizeJavaRunLimits(limits) !== undefined && kind !== "java") {
    throw new AssignmentWriteError(
      "invalid_java_run_limits",
      "Laufzeitgrenzen für „Ausführen“ gibt es nur für Java-Aufgaben.",
    );
  }
}

function withConfigList(
  configJson: string,
  key: "starterFiles" | "hints",
  next: readonly unknown[],
  previous: readonly unknown[],
): string {
  if (JSON.stringify(next) === JSON.stringify(previous)) {
    return configJson;
  }
  const { [key]: _previous, ...rest } = parseAssignmentConfig(configJson);
  return JSON.stringify(next.length > 0 ? { ...rest, [key]: next } : rest);
}

function assertValidHints(hints: readonly TaskHint[]): void {
  if (hints.some(({ title, body }) => title.trim() === "" || body.trim() === "")) {
    throw new AssignmentWriteError(
      "assignment_hints_incomplete",
      "Bitte jeder Hilfe einen Titel und einen Text geben.",
    );
  }
}

/** Title without surrounding spaces; a blank one would leave an unlabelled row in every list. */
function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new AssignmentWriteError("assignment_title_empty", "Bitte einen Titel eingeben.");
  }
  return trimmed;
}

function assertValidStarterFiles(
  kind: ModuleKind,
  files: readonly AssignmentStarterFile[],
): void {
  const seen: string[] = [];
  const accepted: { readonly path: string; readonly isProtected: boolean }[] = [];
  for (const file of files) {
    const mode = fileModeOf(file);
    const storedPath = storedPathOf(file);
    if (
      !validateWorkspaceFilePath(file.path).ok ||
      !validateWorkspaceFilePath(storedPath).ok
    ) {
      throw new AssignmentWriteError(
        "invalid_starter_files",
        `Der Dateiname „${file.path}“ ist nicht erlaubt. Verwende Namen wie „Main.java“ oder „daten/werte.csv“.`,
      );
    }
    if (mode !== "hidden" && isHiddenTestConventionPath(file.path)) {
      throw new AssignmentWriteError(
        "invalid_starter_files",
        `Der Ordner in „${file.path}“ ist für versteckte Tests reserviert. Wähle einen anderen Ordner oder stelle die Datei auf „Versteckter Test“.`,
      );
    }
    const isProtected = mode !== "editable";
    if (
      hasPathHierarchyConflict(file.path, seen) ||
      accepted.some(
        (other) =>
          (isProtected || other.isProtected) && pathsCollide(other.path, storedPath),
      )
    ) {
      throw new AssignmentWriteError(
        "invalid_starter_files",
        `Der Dateiname „${file.path}“ kommt doppelt vor oder ist zugleich ein Ordner.`,
      );
    }
    seen.push(file.path);
    accepted.push({ path: storedPath, isProtected });
  }
  const nothingToEdit = describeMissingEditableFile(kind, files);
  if (nothingToEdit !== undefined) {
    throw new AssignmentWriteError("invalid_starter_files", nothingToEdit);
  }
  const hiddenFiles = files.filter((file) => fileModeOf(file) === "hidden");
  if (hiddenFiles.length > 0 && isGraderEngine(kind)) {
    const hidden = readHiddenTests(kind, hiddenFiles, { strict: true });
    if (!hidden.ok) {
      throw new AssignmentWriteError("invalid_starter_files", hidden.problemDe);
    }
  }
}

/**
 * Writable workspaces of learners. Trial runs of course staff do not count, nor do exam attempts,
 * which `hasRunningExam` covers.
 */
function hasOpenLearnerWork(db: DatabaseSync, assignmentId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS ok
           FROM workspaces w
           JOIN users u ON u.id = w.owner_id
           LEFT JOIN course_memberships cm
                  ON cm.course_id = w.course_id AND cm.user_id = w.owner_id
          WHERE w.assignment_id = ? AND w.is_readonly = 0 AND w.exam_attempt_id IS NULL
            AND COALESCE(cm.role, u.school_role) = 'student'
          LIMIT 1`,
      )
      .get(assignmentId) !== undefined
  );
}

/**
 * Learners may be working on the assignment right now: somebody opened it, its due date has not
 * passed and it is not archived. Nothing ever closes a workspace of a 'Klausur' assignment, so
 * the due date or archiving has to end it.
 */
function isInProgress(db: DatabaseSync, row: AssignmentRow): boolean {
  const isOver = row.due_at !== null && Date.parse(row.due_at) <= Date.now();
  return row.visibility !== "archived" && !isOver && hasOpenLearnerWork(db, row.id);
}

/** True while learners write this 'Klausur', which locks everything they work on. */
export function isExamLocked(db: DatabaseSync, row: AssignmentRow): boolean {
  return row.preset === "exam" && isInProgress(db, row);
}

/** Strictly increasing, so two changes within one millisecond never share a token. */
function nextUpdatedAt(previous: string): string {
  const previousMs = Date.parse(previous);
  const nowMs = Date.now();
  return new Date(
    Number.isNaN(previousMs) ? nowMs : Math.max(nowMs, previousMs + 1),
  ).toISOString();
}

function assertUnchangedSince(
  current: AssignmentRow,
  expectedUpdatedAt: string | undefined,
): void {
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updated_at) {
    throw new AssignmentWriteError(
      "assignment_changed",
      "Diese Aufgabe wurde inzwischen von jemand anderem geändert. Es wurde nichts überschrieben.",
    );
  }
}

function assertNoRunningExam(db: DatabaseSync, assignmentId: number): void {
  if (hasRunningExam(db, assignmentId)) {
    throw new AssignmentWriteError(
      "assignment_exam_running",
      "Zu dieser Aufgabe läuft gerade eine Prüfung. Sie lässt sich erst danach wieder ändern.",
    );
  }
}

export function createAssignment(
  db: DatabaseSync,
  ctx: AssignmentCourseContext,
  input: AssignmentInput,
): AssignmentRow {
  const title = normalizeTitle(input.title);
  const starterFiles = input.starterFiles ?? [];
  assertValidStarterFiles(input.moduleKind, starterFiles);
  assertValidHints(input.hints ?? []);
  assertValidJavaRunLimits(input.moduleKind, input.javaRunLimits);
  if (findAssignmentBySlug(db, ctx.courseId, input.slug) !== undefined) {
    throw new AssignmentWriteError(
      "assignment_slug_exists",
      `In diesem Kurs gibt es schon eine Aufgabe mit der Kennung „${input.slug}“.`,
    );
  }
  const res = db
    .prepare(
      `INSERT INTO assignments (
         school_id, course_id, block_slug, slug, title, kind,
         preset, visibility, template_slug_ref, continue_from_slug, due_at,
         instructions_md, config_json, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.schoolId,
      ctx.courseId,
      input.blockId ?? "",
      input.slug,
      title,
      input.moduleKind,
      input.preset ?? "practice",
      input.visibility ?? "visible",
      input.templateSlug ?? null,
      input.continueFromSlug ?? null,
      input.dueAt ?? null,
      input.instructionsMarkdown ?? "",
      withJavaRunLimits(
        withHints(withStarterFiles("{}", starterFiles), input.hints ?? []),
        input.javaRunLimits,
      ),
      ctx.actorUserId,
    );
  return getAssignment(db, Number(res.lastInsertRowid))!;
}

export interface AssignmentUpdateOptions {
  readonly expectedUpdatedAt?: string | undefined;
}

export interface AssignmentUpdateResult {
  readonly assignment: AssignmentRow;
  readonly changed: boolean;
  /** Workspaces with new protected files; pass them to `announceWorkspaceFileChanges`. */
  readonly fileChanges: readonly WorkspaceFileChange[];
}

/**
 * Applies `patch` to an assignment. Read-only files and hidden tests are updated in all existing
 * workspaces (`syncProtectedFiles`). Editable files are never touched there: they are only copied
 * when somebody opens the assignment for the first time. Instructions are read from the
 * assignment on every load, so everybody sees the new text at once.
 *
 * A patch that changes nothing succeeds even with an outdated token: the reply to the first save
 * may have got lost. The locks look at the stored state, so one request cannot end a 'Klausur'
 * and change its content.
 */
export function updateAssignment(
  db: DatabaseSync,
  current: AssignmentRow,
  patch: AssignmentPatch,
  options: AssignmentUpdateOptions = {},
): AssignmentUpdateResult {
  const nextKind = patch.moduleKind ?? current.kind;
  const changesKind = nextKind !== current.kind;
  if (patch.starterFiles !== undefined || changesKind) {
    assertValidStarterFiles(
      nextKind,
      patch.starterFiles ?? readStarterFiles(current),
    );
  }
  if (patch.hints !== undefined) {
    assertValidHints(patch.hints);
  }
  if (patch.javaRunLimits !== undefined) {
    assertValidJavaRunLimits(nextKind, patch.javaRunLimits);
  }
  const optional = (value: string | null | undefined, kept: string | null) =>
    value === undefined ? kept : value;
  const next: AssignmentRow = {
    ...current,
    title: patch.title !== undefined ? normalizeTitle(patch.title) : current.title,
    kind: nextKind,
    preset: patch.preset ?? current.preset,
    visibility: patch.visibility ?? current.visibility,
    block_slug: optional(patch.blockId, current.block_slug) ?? "",
    template_slug_ref: optional(patch.templateSlug, current.template_slug_ref),
    continue_from_slug: optional(patch.continueFromSlug, current.continue_from_slug),
    due_at: optional(patch.dueAt, current.due_at),
    instructions_md: patch.instructionsMarkdown ?? current.instructions_md,
    config_json:
      patch.starterFiles !== undefined
        ? withStarterFiles(current.config_json, patch.starterFiles)
        : current.config_json,
  };
  if (patch.hints !== undefined) {
    next.config_json = withHints(next.config_json, patch.hints);
  }
  if (patch.javaRunLimits !== undefined) {
    next.config_json = withJavaRunLimits(next.config_json, patch.javaRunLimits);
  } else if (next.kind !== "java") {
    next.config_json = withJavaRunLimits(next.config_json, null);
  }
  if (current.preset === "exam" && next.preset !== "exam") {
    next.config_json = JSON.stringify({
      ...parseAssignmentConfig(next.config_json),
      examEndedAt: new Date().toISOString(),
    });
  }

  const differs = (keys: readonly (keyof AssignmentRow)[]) =>
    keys.some((key) => next[key] !== current[key]);
  // What learners work on; block, due date and visibility only organise the course.
  const contentChanged = differs([
    "title",
    "kind",
    "preset",
    "template_slug_ref",
    "continue_from_slug",
    "instructions_md",
    "config_json",
  ]);
  if (!contentChanged && !differs(["block_slug", "due_at", "visibility"])) {
    return { assignment: current, changed: false, fileChanges: [] };
  }

  assertNoRunningExam(db, current.id);
  if (
    contentChanged &&
    (current.preset === "exam" || next.preset === "exam") &&
    isInProgress(db, current)
  ) {
    throw new AssignmentWriteError(
      "assignment_exam_running",
      current.preset === "exam"
        ? "Lernende bearbeiten diese Klausur gerade. Titel, Auftrag, Hilfen, Modus und Startdateien lassen sich erst wieder ändern, wenn der Abgabetermin vorbei ist oder du die Aufgabe archivierst."
        : "Lernende bearbeiten diese Aufgabe gerade. In eine Klausur lässt sie sich erst umwandeln, wenn der Abgabetermin vorbei ist oder du sie archivierst.",
    );
  }
  assertUnchangedSince(current, options.expectedUpdatedAt);
  if (next.kind !== current.kind && countAssignmentWorkspaces(db, current.id) > 0) {
    throw new AssignmentWriteError(
      "assignment_kind_locked",
      "Die Aufgabe wurde schon geöffnet. Das Modul lässt sich deshalb nicht mehr wechseln. Lege dafür eine neue Aufgabe an.",
    );
  }

  db.prepare(
    `UPDATE assignments
        SET block_slug = ?, title = ?, kind = ?, preset = ?, visibility = ?,
            template_slug_ref = ?, continue_from_slug = ?, due_at = ?,
            instructions_md = ?, config_json = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    next.block_slug,
    next.title,
    next.kind,
    next.preset,
    next.visibility,
    next.template_slug_ref,
    next.continue_from_slug,
    next.due_at,
    next.instructions_md,
    next.config_json,
    nextUpdatedAt(current.updated_at),
    current.id,
  );
  if (next.title !== current.title) {
    // Workspaces carry a copy of the title. Their files, version and timestamps stay as they are.
    db.prepare(
      `UPDATE workspaces SET name = ?
        WHERE assignment_id = ? AND name = ? AND exam_attempt_id IS NULL`,
    ).run(next.title, current.id, current.title);
  }
  const fileChanges = syncProtectedFiles(db, {
    assignment: readFileOwner(next),
    previousFiles: readStarterFiles(current),
    nextFiles: readStarterFiles(next),
  });
  return { assignment: getAssignment(db, current.id)!, changed: true, fileChanges };
}

/**
 * Deletes an assignment nobody has worked on. The schema would only detach workspaces and exams
 * (`ON DELETE SET NULL`), which leaves learners with work that belongs to no assignment, so both
 * block the deletion.
 */
export function deleteAssignment(
  db: DatabaseSync,
  current: AssignmentRow,
  options: Pick<AssignmentUpdateOptions, "expectedUpdatedAt"> = {},
): void {
  assertUnchangedSince(current, options.expectedUpdatedAt);
  assertNoRunningExam(db, current.id);
  const workspaceCount = countAssignmentWorkspaces(db, current.id);
  const exam = db
    .prepare("SELECT 1 AS ok FROM exams WHERE assignment_id = ? LIMIT 1")
    .get(current.id);
  if (workspaceCount > 0 || exam !== undefined) {
    throw new AssignmentWriteError(
      "assignment_has_work",
      workspaceCount > 0
        ? `Zu dieser Aufgabe gibt es schon ${workspaceCount === 1 ? "einen Arbeitsstand" : `${workspaceCount} Arbeitsstände`}. Sie lässt sich deshalb nicht löschen. Du kannst sie archivieren: Dann kann niemand mehr neu damit anfangen, und alle Arbeitsstände bleiben erhalten.`
        : "Zu dieser Aufgabe gehört eine Prüfung. Sie lässt sich deshalb nicht löschen. Du kannst sie archivieren.",
    );
  }
  // `dock_bindings.target_id` has no foreign key; a stale row would send LMS links nowhere.
  db.prepare(
    "DELETE FROM dock_bindings WHERE target_type = 'assignment' AND target_id = ?",
  ).run(current.id);
  db.prepare("DELETE FROM assignments WHERE id = ?").run(current.id);
}
