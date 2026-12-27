import type { DatabaseSync } from "node:sqlite";
import type { CreateCourseRequest, GradeBand, SchoolRole } from "@oide/contracts";

/** A course role is not enough to create courses, so teachers from an LTI launch cannot. */
export const COURSE_CREATOR_ROLES: readonly SchoolRole[] = [
  "teacher",
  "school_admin",
  "system_admin",
];

/** Creates a course with `teacherId` as its teacher and returns its id. */
export function createCourse(
  db: DatabaseSync,
  ctx: { readonly schoolId: number; readonly teacherId: number },
  input: CreateCourseRequest & { readonly gradeBand?: GradeBand },
): number {
  const res = db
    .prepare(
      `INSERT INTO courses (school_id, slug, title, school_year, grade_band)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(ctx.schoolId, input.slug, input.title, input.schoolYear, input.gradeBand ?? "sek2");
  const courseId = Number(res.lastInsertRowid);
  db.prepare(
    `INSERT INTO course_memberships (course_id, user_id, role, source)
     VALUES (?, ?, 'teacher', 'manual')`,
  ).run(courseId, ctx.teacherId);
  return courseId;
}
