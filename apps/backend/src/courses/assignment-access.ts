import type {
  ApiError,
  AssignmentVisibility,
  CourseRole,
  Principal,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";

export function readCourseRole(
  dbManager: DatabaseManager,
  courseId: number,
  userId: number,
): CourseRole | undefined {
  return dbManager.read((db) => {
    const mem = db
      .prepare(
        "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
      )
      .get(courseId, userId) as { role: CourseRole } | undefined;
    return mem?.role;
  });
}

/** Only learners are bound to `assignments.visibility`; administrators and course staff are not. */
export function isLearnerInCourse(
  principal: Principal,
  courseRole: CourseRole | undefined,
): boolean {
  return (
    principal.schoolRole !== "school_admin" &&
    principal.schoolRole !== "system_admin" &&
    courseRole === "student"
  );
}

/** Answer for learners who try to start an assignment that is not (or no longer) open to them. */
export function assignmentNotAvailableError(visibility: AssignmentVisibility): ApiError {
  return {
    code: "assignment_not_available",
    message:
      visibility === "archived"
        ? "Diese Aufgabe ist archiviert und lässt sich nicht mehr neu beginnen. Frag deine Lehrkraft, wenn du sie noch brauchst."
        : "Diese Aufgabe steht noch nicht bereit.",
  };
}
