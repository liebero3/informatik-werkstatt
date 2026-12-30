import type { DatabaseSync } from "node:sqlite";
import {
  CanonicalSlugSchema,
  COURSE_SYNC_CONFLICT_CODE,
  COURSE_SYNC_EXAM_CODE,
  COURSE_SYNC_FIELD_LABELS_DE,
  isExamTask,
  mapTaskFilesToAssignment,
  mapTaskHintsToAssignment,
  Value,
  type CourseSyncField,
  type CourseSyncProblem,
  type CourseSyncRequest,
  type CourseSyncResponse,
  type CourseSyncTask,
} from "@oide/contracts";
import { validateBlocksPolicyConfig } from "@oide/edu-modules/blocks/core";
import type { AgentKeyContext } from "../agent/agent-auth.js";
import { sha256Hex } from "../auth/session-service.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { canManageCourse, hasUnarchivedExam, isCourseStaffRole } from "./assignment-access.js";
import {
  normalizeBlocksPolicyConfig,
  parseAssignmentConfig,
  readAssignmentBlocksPolicy,
  readStarterFiles,
  type WorkspaceFileChange,
} from "./assignment-files.js";
import { readAssignmentHints } from "./assignment-hints.js";
import {
  ASSIGNMENT_COLUMNS,
  AssignmentWriteError,
  createAssignment,
  findAssignmentBySlug,
  isExamLocked,
  normalizeStarterFiles,
  updateAssignment,
  type AssignmentPatch,
  type AssignmentRow,
} from "./assignment-store.js";
import { COURSE_CREATOR_ROLES, createCourse } from "./course-store.js";

/**
 * Fills a course from a Course-as-Code directory (`oide sync`, #181).
 *
 * Everything runs in one transaction: either the whole directory is taken over or nothing. A trial
 * run does the same work and rolls it back, so it cannot promise anything else than the real run.
 *
 * Changes made in the cockpit are safe: the assignment remembers a hash of every field as the last
 * sync left it (`courseSync` in `config_json`). A field that would be replaced but no longer
 * matches its hash was changed by somebody else, and the sync is refused unless `overwrite` is set.
 */

const REJECTED_DE = "Der Abgleich wurde abgelehnt. Es wurde nichts geändert.";

export class CourseSyncError extends Error {
  constructor(
    readonly statusCode: 400 | 403 | 404 | 409,
    readonly code: string,
    /** German, for teachers. */
    message: string,
    readonly problems: readonly CourseSyncProblem[] = [],
  ) {
    super(message);
    this.name = "CourseSyncError";
  }
}

/** Carries the result of a trial run out of the transaction that is rolled back. */
class TrialRunRollback extends Error {
  constructor(readonly result: CourseSyncResult) {
    super("trial run");
  }
}

export interface CourseSyncResult {
  readonly response: CourseSyncResponse;
  /** Pass them to `announceWorkspaceFileChanges`; empty after a trial run. */
  readonly fileChanges: readonly WorkspaceFileChange[];
}

export type CourseSyncActor = Pick<
  AgentKeyContext,
  "ownerUserId" | "ownerSchoolRole" | "schoolId" | "allowedCourses" | "allowedNamespaces"
>;

type SyncedValues = { readonly [K in CourseSyncField]: AssignmentPatch[K] };
type SyncedHashes = Partial<Record<CourseSyncField, string>>;

const SYNC_FIELDS = Object.keys(COURSE_SYNC_FIELD_LABELS_DE) as readonly CourseSyncField[];

/** Files are compared and stored in this order, whatever order they arrive in. */
function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * What the directory says. `undefined`: the directory does not say anything about it. Hints that
 * are gone from `oide.yaml` are removed if they came from there; others belong to the cockpit.
 */
function valuesOfTask(task: CourseSyncTask, synced: SyncedHashes | undefined): SyncedValues {
  const { manifest, files } = task;
  const mapping = mapTaskFilesToAssignment(manifest, files);
  const refused = [
    ...mapping.withheld.map(({ path }) => path),
    ...mapping.conflicts.map(({ droppedSource }) => droppedSource),
  ];
  if (refused.length > 0) {
    throw new CourseSyncError(400, "task_files_not_allowed", "", [
      {
        slug: manifest.slug,
        code: "task_files_not_allowed",
        message: `Diese Dateien gehören nicht in die Hände von Lernenden oder kommen doppelt vor: ${refused.join(", ")}. Musterlösungen und Beispiele für Fehlvorstellungen bleiben auf deinem Rechner. Ist deine Version von „oide“ aktuell?`,
      },
    ]);
  }
  if (manifest.runtime?.blocks !== undefined) {
    const validatedBlocks = validateBlocksPolicyConfig(manifest.runtime.blocks);
    if (!validatedBlocks.ok) {
      throw new CourseSyncError(400, "invalid_blocks_policy", "", [
        {
          slug: manifest.slug,
          code: "invalid_blocks_policy",
          message: validatedBlocks.reasonDe,
        },
      ]);
    }
  }
  return {
    title: manifest.title.trim(),
    moduleKind: manifest.module,
    preset: manifest.pedagogy.preset,
    blockId: task.blockId,
    continueFromSlug: task.continueFromSlug ?? null,
    instructionsMarkdown: task.instructionsMarkdown,
    starterFiles: [...mapping.starterFiles].sort(byPath),
    hints:
      manifest.hints !== undefined || synced?.hints !== undefined
        ? mapTaskHintsToAssignment(manifest)
        : undefined,
    blocksPolicy:
      manifest.runtime?.blocks !== undefined
        ? (normalizeBlocksPolicyConfig(manifest.runtime.blocks) ?? null)
        : synced?.blocksPolicy !== undefined
          ? null
          : undefined,
  };
}

function valuesOfAssignment(row: AssignmentRow): SyncedValues {
  return {
    title: row.title,
    moduleKind: row.kind,
    preset: row.preset,
    blockId: row.block_slug,
    continueFromSlug: row.continue_from_slug,
    instructionsMarkdown: row.instructions_md,
    starterFiles: [...normalizeStarterFiles(readStarterFiles(row))].sort(byPath),
    hints: [...readAssignmentHints(row)],
    blocksPolicy: readAssignmentBlocksPolicy(row) ?? null,
  };
}

function hashOf(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** Hashes of the filled fields as the last sync left them; `undefined` if the assignment was never part of a sync. */
function readSyncedHashes(row: AssignmentRow): SyncedHashes | undefined {
  const hashes = parseAssignmentConfig(row.config_json)["courseSync"];
  return typeof hashes === "object" && hashes !== null ? (hashes as SyncedHashes) : undefined;
}

/** Not a change of the assignment, so its concurrency token stays valid. */
function rememberSyncedValues(db: DatabaseSync, row: AssignmentRow, values: SyncedValues): void {
  const courseSync = Object.fromEntries(
    SYNC_FIELDS.filter((field) => !isEmptyValue(values[field])).map((field) => [
      field,
      hashOf(values[field]),
    ]),
  );
  const configJson = JSON.stringify({ ...parseAssignmentConfig(row.config_json), courseSync });
  if (configJson !== row.config_json) {
    db.prepare("UPDATE assignments SET config_json = ? WHERE id = ?").run(configJson, row.id);
  }
}

/** Fields that would lose a value nobody has in the directory. */
function editedInCockpit(
  synced: SyncedHashes | undefined,
  current: SyncedValues,
  differing: readonly CourseSyncField[],
): readonly CourseSyncField[] {
  return differing.filter((field) => {
    const hash = synced?.[field];
    // The last sync left it empty, or there was none, e.g. for an assignment created from the LMS.
    return hash === undefined ? !isEmptyValue(current[field]) : hash !== hashOf(current[field]);
  });
}

function describeConflict(
  synced: SyncedHashes | undefined,
  fields: readonly CourseSyncField[],
): string {
  const labels = fields.map((field) => COURSE_SYNC_FIELD_LABELS_DE[field]).join(", ");
  return synced === undefined
    ? `Diese Aufgabe gibt es im Kurs schon, sie kommt aber nicht aus einem Abgleich und weicht ab (${labels}).`
    : `Diese Aufgabe wurde seit dem letzten Abgleich im Cockpit geändert (${labels}).`;
}

interface SyncRun {
  readonly db: DatabaseSync;
  readonly dbManager: DatabaseManager;
  readonly actor: CourseSyncActor;
  readonly request: CourseSyncRequest;
}

interface CourseRow {
  readonly id: number;
  readonly school_id: number;
  readonly title: string;
  readonly school_year: string;
  readonly grade_band: string;
}

function assertCourseAllowed(actor: CourseSyncActor, keys: readonly string[]): void {
  if (actor.allowedCourses !== null && !keys.some((key) => actor.allowedCourses!.includes(key))) {
    throw new CourseSyncError(
      403,
      "course_not_allowed",
      "Dieser Zugangsschlüssel gilt nicht für den Kurs. Erstelle einen Schlüssel, der ihn einschließt.",
    );
  }
}

/** The own courses of the key owner, because the slug of a course from the LMS is hard to guess. */
function describeOwnCourses({ db, actor }: SyncRun): string {
  const courses = (
    db
      .prepare(
        `SELECT c.id, c.slug, c.title, cm.role
           FROM course_memberships cm
           JOIN courses c ON c.id = cm.course_id
          WHERE cm.user_id = ? AND c.school_id = ? AND c.archived_at IS NULL
          ORDER BY c.updated_at DESC, c.id DESC`,
      )
      .all(actor.ownerUserId, actor.schoolId) as Array<{
      id: number;
      slug: string;
      title: string;
      role: string;
    }>
  ).filter(
    ({ id, slug, role }) =>
      isCourseStaffRole(role) &&
      (actor.allowedCourses === null ||
        actor.allowedCourses.includes(slug) ||
        actor.allowedCourses.includes(String(id))),
  );
  return courses.length === 0
    ? ""
    : ` Deine Kurse: ${courses
        .slice(0, 20)
        .map(({ slug, title }) => `${slug} („${title}“)`)
        .join(", ")}.`;
}

/** Finds the course by its slug, never by a number, and creates or updates it. */
function syncCourseRow(run: SyncRun): {
  readonly course: CourseRow;
  readonly action: CourseSyncResponse["course"];
} {
  const { db, dbManager, actor, request } = run;
  const { courseSlug: slug, course: wanted } = request;
  const find = () =>
    db
      .prepare(
        "SELECT id, school_id, title, school_year, grade_band FROM courses WHERE school_id = ? AND slug = ?",
      )
      .get(actor.schoolId, slug) as unknown as CourseRow | undefined;
  const existing = find();

  // First, so a key for some courses does not learn which other ones exist.
  assertCourseAllowed(actor, existing === undefined ? [slug] : [slug, String(existing.id)]);
  if (existing === undefined) {
    const mayCreate = COURSE_CREATOR_ROLES.includes(actor.ownerSchoolRole);
    if (wanted === undefined || !mayCreate) {
      throw new CourseSyncError(
        404,
        "course_not_found",
        `Den Kurs „${slug}“ gibt es nicht${wanted === undefined ? "" : ", und du darfst keine neuen Kurse anlegen"}.${describeOwnCourses(run)}`,
      );
    }
    if (!Value.Check(CanonicalSlugSchema, slug)) {
      throw new CourseSyncError(
        400,
        "invalid_course_slug",
        `„${slug}“ ist keine gültige Kennung für einen neuen Kurs. Verwende Namen wie „2026-27/q1-inf-gk1“.`,
      );
    }
    createCourse(
      db,
      { schoolId: actor.schoolId, teacherId: actor.ownerUserId },
      { slug, ...wanted },
    );
    return { course: find()!, action: "created" };
  }

  const principal = {
    userId: String(actor.ownerUserId),
    schoolId: String(actor.schoolId),
    schoolRole: actor.ownerSchoolRole,
  };
  if (!canManageCourse(dbManager, principal, existing.id, existing.school_id)) {
    throw new CourseSyncError(
      403,
      "forbidden",
      `Du darfst die Aufgaben des Kurses „${slug}“ nicht bearbeiten.`,
    );
  }
  if (
    wanted === undefined ||
    (existing.title === wanted.title &&
      existing.school_year === wanted.schoolYear &&
      existing.grade_band === wanted.gradeBand)
  ) {
    return { course: existing, action: "unchanged" };
  }
  db.prepare(
    `UPDATE courses
        SET title = ?, school_year = ?, grade_band = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id = ?`,
  ).run(wanted.title, wanted.schoolYear, wanted.gradeBand, existing.id);
  return { course: find()!, action: "updated" };
}

function namespaceOf(slug: string): string {
  return slug.split("/")[0]!;
}

function assertUsableSlugs({ actor, request }: SyncRun): void {
  const seen = new Set<string>();
  const problems: CourseSyncProblem[] = [];
  for (const { manifest } of request.tasks) {
    const { slug } = manifest;
    if (seen.has(slug)) {
      problems.push({
        slug,
        code: "duplicate_task_slug",
        message: "Diese Kennung kommt in mehreren Aufgaben vor. Jede Aufgabe braucht eine eigene.",
      });
    }
    seen.add(slug);
    if (
      actor.allowedNamespaces !== null &&
      !actor.allowedNamespaces.includes(namespaceOf(slug))
    ) {
      problems.push({
        slug,
        code: "namespace_not_allowed",
        message: `Dieser Zugangsschlüssel gilt nicht für Aufgaben, die mit „${namespaceOf(slug)}/“ beginnen.`,
      });
    }
  }
  if (problems.length > 0) {
    throw new CourseSyncError(
      problems.some(({ code }) => code === "namespace_not_allowed") ? 403 : 400,
      "course_sync_rejected",
      REJECTED_DE,
      problems,
    );
  }
}

/** Runs `write` and notes why the assignment cannot be written; anything unexpected is rethrown. */
function collectProblems<T>(
  slug: string,
  problems: { statusCode: number; problem: CourseSyncProblem }[],
  write: () => T,
): T | undefined {
  try {
    return write();
  } catch (err: unknown) {
    if (err instanceof AssignmentWriteError) {
      const { code, message, statusCode } = err;
      problems.push({ statusCode, problem: { slug, code, message } });
      return undefined;
    }
    if (err instanceof CourseSyncError) {
      const { statusCode } = err;
      problems.push(...err.problems.map((problem) => ({ statusCode, problem })));
      return undefined;
    }
    throw err;
  }
}

function runSync(run: SyncRun): CourseSyncResult {
  const { db, actor, request } = run;
  assertUsableSlugs(run);
  const { course, action } = syncCourseRow(run);

  const problems: { statusCode: number; problem: CourseSyncProblem }[] = [];
  const fileChanges: WorkspaceFileChange[] = [];
  const tasks: CourseSyncResponse["tasks"] = [];
  const missing: CourseSyncResponse["missing"] = [];
  let orderChanged = false;

  const writeTask = (task: CourseSyncTask): void => {
    const { slug } = task.manifest;
    const existing = findAssignmentBySlug(db, course.id, slug);
    // Before anything else is said about the assignment, and the same whatever the exam does.
    if (existing !== undefined && hasUnarchivedExam(db, existing.id)) {
      throw new CourseSyncError(409, COURSE_SYNC_EXAM_CODE, "", [
        {
          slug,
          code: COURSE_SYNC_EXAM_CODE,
          message:
            "Diese Aufgabe gehört zu einer Prüfung. Sie lässt sich erst wieder abgleichen, wenn du die Prüfung archiviert hast.",
        },
      ]);
    }
    const synced = existing !== undefined ? readSyncedHashes(existing) : undefined;
    const wanted = valuesOfTask(task, synced);
    let row: AssignmentRow;
    let changes: readonly CourseSyncField[] = [];
    let edited: readonly CourseSyncField[] = [];
    if (existing === undefined) {
      row = createAssignment(
        db,
        { courseId: course.id, schoolId: course.school_id, actorUserId: actor.ownerUserId },
        {
          ...wanted,
          slug,
          title: wanted.title!,
          moduleKind: wanted.moduleKind!,
          visibility: isExamTask(task.manifest) ? "draft" : "visible",
        },
      );
    } else {
      const current = valuesOfAssignment(existing);
      changes = SYNC_FIELDS.filter(
        (field) => wanted[field] !== undefined && hashOf(wanted[field]) !== hashOf(current[field]),
      );
      edited = editedInCockpit(synced, current, changes);
      if (edited.length > 0 && request.overwrite !== true) {
        throw new CourseSyncError(409, COURSE_SYNC_CONFLICT_CODE, "", [
          { slug, code: COURSE_SYNC_CONFLICT_CODE, message: describeConflict(synced, edited) },
        ]);
      }
      const updated = updateAssignment(
        db,
        existing,
        Object.fromEntries(changes.map((field) => [field, wanted[field]])) as AssignmentPatch,
      );
      row = updated.assignment;
      fileChanges.push(...updated.fileChanges);
    }
    rememberSyncedValues(db, row, wanted);
    const moved = db
      .prepare("UPDATE assignments SET position = ? WHERE id = ? AND position <> ?")
      .run(task.position, row.id, task.position);
    orderChanged ||= existing !== undefined && Number(moved.changes) > 0;
    tasks.push({
      slug,
      title: row.title,
      action: existing === undefined ? "created" : changes.length > 0 ? "updated" : "unchanged",
      changes: [...changes],
      overwritten: [...edited],
      visibility: row.visibility,
    });
  };
  for (const task of request.tasks) {
    collectProblems(task.manifest.slug, problems, () => writeTask(task));
  }

  const listed = new Set([
    ...request.tasks.map(({ manifest }) => manifest.slug),
    ...(request.skip ?? []),
  ]);
  const others = (
    db
      .prepare(
        `SELECT ${ASSIGNMENT_COLUMNS} FROM assignments
          WHERE course_id = ? AND visibility <> 'archived'
          ORDER BY position ASC, id ASC`,
      )
      .all(course.id) as unknown as AssignmentRow[]
  ).filter(
    ({ id, slug }) =>
      !listed.has(slug) &&
      !hasUnarchivedExam(db, id) &&
      (actor.allowedNamespaces === null || actor.allowedNamespaces.includes(namespaceOf(slug))),
  );
  for (const row of others) {
    const { slug, title } = row;
    const synced = readSyncedHashes(row) !== undefined;
    const archive = synced && request.archiveMissing === true;
    if (archive) {
      collectProblems(slug, problems, () => {
        if (isExamLocked(db, row)) {
          throw new AssignmentWriteError(
            "assignment_exam_running",
            "Lernende bearbeiten diese Klausur gerade. Ein Abgleich beendet sie nicht; archiviere sie bei Bedarf im Cockpit.",
          );
        }
        updateAssignment(db, row, { visibility: "archived" });
      });
    }
    missing.push({ slug, title, action: archive ? "archived" : "kept", synced });
  }

  if (problems.length > 0) {
    throw new CourseSyncError(
      problems.some(({ statusCode }) => statusCode === 409) ? 409 : 400,
      "course_sync_rejected",
      REJECTED_DE,
      problems.map(({ problem }) => problem),
    );
  }
  return {
    response: {
      courseSlug: request.courseSlug,
      courseTitle: course.title,
      dryRun: request.dryRun,
      course: action,
      orderChanged,
      tasks,
      missing,
    },
    fileChanges,
  };
}

/** Throws `CourseSyncError` without having written anything. */
export function syncCourse(
  dbManager: DatabaseManager,
  actor: CourseSyncActor,
  request: CourseSyncRequest,
): CourseSyncResult {
  try {
    return dbManager.writeTx((db) => {
      const result = runSync({
        db,
        dbManager,
        actor,
        request,
      });
      if (request.dryRun) {
        throw new TrialRunRollback(result);
      }
      return result;
    }, "courses:sync");
  } catch (err: unknown) {
    if (err instanceof TrialRunRollback) {
      return { response: err.result.response, fileChanges: [] };
    }
    throw err;
  }
}
