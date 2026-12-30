import { Type, type Static } from "typebox";
import {
  AssignmentVisibilitySchema,
  CreateCourseRequestSchema,
  UpdateAssignmentRequestSchema,
} from "./workspace.js";
import { CanonicalSlugSchema } from "./common.js";
import { BlocksRuntimeConfigSchema } from "./blocks-runtime.js";
import {
  GradeBandSchema,
  OideTaskYamlV1Schema,
  SingleSegmentSlugSchema,
} from "./oide-yaml.js";

/**
 * `POST /api/v2/agent/courses/sync`: fills a course from a Course-as-Code directory (`oide sync`).
 */

/** 20 Java tasks need well under 1 MiB; this leaves about 400 KiB for each of them. */
export const MAX_COURSE_SYNC_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_COURSE_SYNC_FILE_BYTES = 1024 * 1024;
/** Same limit as for assignments edited in the cockpit. */
export const MAX_COURSE_SYNC_TASK_FILES = 30;

const task = OideTaskYamlV1Schema.properties;

/**
 * The parts of an `oide.yaml` the server needs. The rest, e.g. typical misconceptions, stays with
 * the teacher.
 */
export const CourseSyncManifestSchema = Type.Object({
  slug: task.slug,
  title: task.title,
  module: task.module,
  visibility: task.visibility,
  pedagogy: Type.Object({
    layer: task.pedagogy.properties.layer,
    preset: task.pedagogy.properties.preset,
  }),
  runtime: Type.Optional(
    Type.Object({
      blocks: Type.Optional(BlocksRuntimeConfigSchema),
    }),
  ),
  files: task.files,
  testing: task.testing,
  /** An empty list removes them; missing hints see `valuesOfTask` in the backend. */
  hints: task.hints,
  exam: task.exam,
});
export type CourseSyncManifest = Static<typeof CourseSyncManifestSchema>;

export const CourseSyncTaskSchema = Type.Object({
  /** Place in the directory, from 1 on. Tasks that are left out keep theirs. */
  position: Type.Integer({ minimum: 1, maximum: 10_000 }),
  manifest: CourseSyncManifestSchema,
  blockId: SingleSegmentSlugSchema,
  continueFromSlug: Type.Optional(CanonicalSlugSchema),
  /** Missing if the task has no `files.statement`; the text then belongs to the cockpit. */
  instructionsMarkdown: UpdateAssignmentRequestSchema.properties.instructionsMarkdown,
  /**
   * Paths relative to the task directory. Only files that `mapTaskFilesToAssignment` hands to an
   * assignment; the server refuses solutions and everything else that has to stay with the teacher.
   */
  files: Type.Array(
    Type.Object({
      path: Type.String({ minLength: 1, maxLength: 512 }),
      content: Type.String({ maxLength: MAX_COURSE_SYNC_FILE_BYTES }),
    }),
    { maxItems: MAX_COURSE_SYNC_TASK_FILES },
  ),
});
export type CourseSyncTask = Static<typeof CourseSyncTaskSchema>;

export const CourseSyncRequestSchema = Type.Object({
  /** Looser than `CanonicalSlugSchema`: courses from an LTI launch may be called `lti/inf_q1`. */
  courseSlug: Type.String({ minLength: 1, maxLength: 255 }),
  /** Missing: the course has to exist already and keeps its own title. */
  course: Type.Optional(
    Type.Object({
      title: CreateCourseRequestSchema.properties.title,
      schoolYear: CreateCourseRequestSchema.properties.schoolYear,
      gradeBand: GradeBandSchema,
    }),
  ),
  tasks: Type.Array(CourseSyncTaskSchema, { maxItems: 200 }),
  /**
   * Tasks of the directory that are left out: neither changed nor reported as missing, and the
   * answer does not mention them.
   */
  skip: Type.Optional(Type.Array(CanonicalSlugSchema, { maxItems: 200 })),
  /** Required, so a misspelled name can never turn a trial run into a real one. */
  dryRun: Type.Boolean(),
  /** Replace what was changed in the cockpit since the last sync. */
  overwrite: Type.Optional(Type.Boolean()),
  /** Archive assignments of earlier syncs that are no longer in the directory. */
  archiveMissing: Type.Optional(Type.Boolean()),
});
export type CourseSyncRequest = Static<typeof CourseSyncRequestSchema>;

/** Everything a sync writes to an assignment, named like the fields of `AssignmentPatch`. */
export const COURSE_SYNC_FIELD_LABELS_DE = {
  title: "Titel",
  moduleKind: "Modul",
  preset: "Modus",
  blockId: "Block",
  continueFromSlug: "Vorgängeraufgabe",
  instructionsMarkdown: "Auftrag",
  starterFiles: "Dateien",
  hints: "Hilfen",
  blocksPolicy: "Baustein-Regeln",
} as const;
export type CourseSyncField = keyof typeof COURSE_SYNC_FIELD_LABELS_DE;

export const CourseSyncResponseSchema = Type.Object({
  courseSlug: Type.String(),
  courseTitle: Type.String(),
  dryRun: Type.Boolean(),
  course: Type.Union([
    Type.Literal("created"),
    Type.Literal("updated"),
    Type.Literal("unchanged"),
  ]),
  /** Existing assignments got a new place in the list. */
  orderChanged: Type.Boolean(),
  tasks: Type.Array(
    Type.Object({
      slug: CanonicalSlugSchema,
      title: Type.String(),
      action: Type.Union([
        Type.Literal("created"),
        Type.Literal("updated"),
        Type.Literal("unchanged"),
      ]),
      /** Names from `COURSE_SYNC_FIELD_LABELS_DE`; empty unless `updated`. */
      changes: Type.Array(Type.String()),
      /** The part of `changes` that replaced a change made in the cockpit. */
      overwritten: Type.Array(Type.String()),
      visibility: AssignmentVisibilitySchema,
    }),
  ),
  /** Assignments of the course that are not in the directory. They are never deleted. */
  missing: Type.Array(
    Type.Object({
      slug: Type.String(),
      title: Type.String(),
      action: Type.Union([Type.Literal("kept"), Type.Literal("archived")]),
      /** False for assignments that were never part of a sync; those are not archived. */
      synced: Type.Boolean(),
    }),
  ),
});
export type CourseSyncResponse = Static<typeof CourseSyncResponseSchema>;

/** Why a sync was refused, one entry per reason; `ApiError.details` holds `{ problems }`. */
export const CourseSyncProblemSchema = Type.Object({
  slug: Type.String(),
  code: Type.String(),
  /** German, for teachers. */
  message: Type.String(),
});
export type CourseSyncProblem = Static<typeof CourseSyncProblemSchema>;

export const CourseSyncErrorDetailsSchema = Type.Object({
  problems: Type.Array(CourseSyncProblemSchema),
});

/** `problems[].code` of an assignment that was changed in the cockpit; `overwrite` replaces it. */
export const COURSE_SYNC_CONFLICT_CODE = "assignment_changed_in_cockpit";

/** `problems[].code` of an assignment with an exam that is not archived; `skip` leaves it out. */
export const COURSE_SYNC_EXAM_CODE = "assignment_in_exam";

/** Tests and exams are created as a draft, so learners do not see them ahead of time. */
export function isExamTask(
  manifest: Pick<CourseSyncManifest, "visibility" | "pedagogy" | "exam">,
): boolean {
  return (
    manifest.visibility === "exam_vault" ||
    manifest.pedagogy.layer === "exam" ||
    manifest.pedagogy.preset === "exam" ||
    manifest.exam !== undefined
  );
}
