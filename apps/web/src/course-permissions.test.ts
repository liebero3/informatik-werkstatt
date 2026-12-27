import { describe, expect, it } from "vitest";
import { canManageCourse } from "./course-permissions.js";

describe("canManageCourse (#181, #182)", () => {
  it("goes by the course role, whatever the school role of a teacher is", () => {
    expect(canManageCourse("teacher", "student")).toBe(true);
    expect(canManageCourse("co_teacher", "student")).toBe(true);
    expect(canManageCourse("substitute", "teacher")).toBe(true);
    expect(canManageCourse("tutor", "teacher")).toBe(false);
    expect(canManageCourse("student", "teacher")).toBe(false);
  });

  it("lets school and system admins manage courses they attend as student or tutor", () => {
    for (const courseRole of ["student", "tutor"] as const) {
      expect(canManageCourse(courseRole, "school_admin")).toBe(true);
      expect(canManageCourse(courseRole, "system_admin")).toBe(true);
    }
  });
});
