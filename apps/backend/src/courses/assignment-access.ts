import type { DatabaseSync } from "node:sqlite";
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

/** Who asks: a signed-in user or the owner of an agent key. */
export type CourseActor = Pick<Principal, "userId" | "schoolId" | "schoolRole">;

export function isSystemAdmin(principal: CourseActor): boolean {
  return principal.schoolRole === "system_admin";
}

export function isSchoolAdminInSchool(principal: CourseActor, schoolId: number): boolean {
  return (
    principal.schoolRole === "school_admin" &&
    Number.parseInt(principal.schoolId, 10) === schoolId
  );
}

/** Course roles that may edit a course; teachers from an LTI launch have nothing else. */
export function isCourseStaffRole(role: string | undefined): boolean {
  return role === "teacher" || role === "co_teacher" || role === "substitute";
}

export function canManageCourse(
  dbManager: DatabaseManager,
  principal: CourseActor,
  courseId: number,
  courseSchoolId: number,
): boolean {
  if (isSystemAdmin(principal)) {
    return true;
  }
  if (courseSchoolId !== Number.parseInt(principal.schoolId, 10)) {
    return false;
  }
  return (
    principal.schoolRole === "school_admin" ||
    isCourseStaffRole(readCourseRole(dbManager, courseId, Number.parseInt(principal.userId, 10)))
  );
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

/** An exam belongs to an assignment directly or through the workspace of an attempt. */
function hasExamWhere(
  db: DatabaseSync,
  assignmentId: number,
  state: "IN ('running', 'collecting')" | "<> 'archived'",
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS ok
           FROM exams e
          WHERE e.state ${state}
            AND (e.assignment_id = ?
                 OR e.id IN (SELECT ea.exam_id
                               FROM workspaces w
                               JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
                              WHERE w.assignment_id = ?))
          LIMIT 1`,
      )
      .get(assignmentId, assignmentId) !== undefined
  );
}

/**
 * True while an exam of this assignment is running or being collected. Only the state of the exam
 * counts: attempts nobody handed in stay 'writing' after the exam is closed.
 */
export function hasRunningExam(db: DatabaseSync, assignmentId: number): boolean {
  return hasExamWhere(db, assignmentId, "IN ('running', 'collecting')");
}

/**
 * Exam firewall for agent keys: until its exam is archived, an assignment does not exist for them.
 * Every route that lets a key read or change an assignment has to ask this first.
 */
export function hasUnarchivedExam(db: DatabaseSync, assignmentId: number): boolean {
  return hasExamWhere(db, assignmentId, "<> 'archived'");
}

/** True while the user is writing an exam that has not been closed yet. */
export function isWritingExam(db: DatabaseSync, userId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS ok
           FROM exam_attempts ea
           JOIN exams e ON e.id = ea.exam_id
          WHERE ea.user_id = ? AND ea.state = 'writing' AND e.state IN ('running', 'collecting')
          LIMIT 1`,
      )
      .get(userId) !== undefined
  );
}
