import type { CourseRole, SchoolRole } from "@oide/contracts";

/**
 * Whether to offer creating and changing assignments of a course. Mirrors the backend's
 * `canManageCourse`, which has the final say.
 */
export function canManageCourse(courseRole: CourseRole, schoolRole: SchoolRole): boolean {
  return (
    schoolRole === "school_admin" ||
    schoolRole === "system_admin" ||
    courseRole === "teacher" ||
    courseRole === "co_teacher" ||
    courseRole === "substitute"
  );
}
