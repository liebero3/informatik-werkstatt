import { describe, expect, it } from "vitest";
import {
  canCreateAssignments,
  displayableSlug,
  isCanonicalSlug,
  NO_ASSIGNMENT_SUGGESTIONS,
  parseAssignmentSuggestions,
  parseUnusableLink,
} from "./missing-assignment-helpers.js";

describe("missing assignment helpers (#182)", () => {
  it("reads valid suggestions from the handoff fragment", () => {
    expect(
      parseAssignmentSuggestions(
        new URLSearchParams({
          title: " Listen üben ",
          kind: "python",
          template: "vorlagen/listen",
          continueFrom: "q1-java/felder",
        }),
      ),
    ).toEqual({
      title: "Listen üben",
      moduleKind: "python",
      templateSlug: "vorlagen/listen",
      continueFromSlug: "q1-java/felder",
    });
    expect(parseAssignmentSuggestions(new URLSearchParams())).toEqual(NO_ASSIGNMENT_SUGGESTIONS);
  });

  it("drops invalid values and strips characters that could disguise the title", () => {
    const parsed = parseAssignmentSuggestions(
      new URLSearchParams({
        title: `A\u202eB\u0000C${"x".repeat(500)}`,
        kind: "javascript:alert(1)",
        template: "../../etc",
        continueFrom: "4711",
      }),
    );
    expect(parsed.title.startsWith("A B C")).toBe(true);
    expect(parsed.title).toHaveLength(200);
    expect(parsed).toMatchObject({
      moduleKind: null,
      templateSlug: null,
      continueFromSlug: null,
    });
  });

  it("reads links with an unusable slug and cleans the shown value", () => {
    expect(parseUnusableLink(new URLSearchParams({ course: "7" }))).toBeNull();
    expect(parseUnusableLink(new URLSearchParams({ badLink: "1", course: "x" }))).toBeNull();
    expect(parseUnusableLink(new URLSearchParams({ badLink: "1", course: "7" }))).toEqual({
      courseId: "7",
      shownSlug: null,
    });
    const parsed = parseUnusableLink(
      new URLSearchParams({ badLink: "1", course: "7", badSlug: `47\u202e11${"x".repeat(500)}` }),
    );
    expect(parsed?.shownSlug).toMatch(/^47 11x+$/);
    expect(parsed?.shownSlug).toHaveLength(61);
  });

  it("separates creatable, displayable and arbitrary slugs", () => {
    expect(isCanonicalSlug("q1-java/listen")).toBe(true);
    // The launch keeps `_` and `.`, but the create route rejects them.
    expect(isCanonicalSlug("q1_java/listen.1")).toBe(false);
    expect(displayableSlug("q1_java/listen.1")).toBe("q1_java/listen.1");
    expect(displayableSlug("Bitte Passwort eingeben")).toBeNull();
    expect(displayableSlug(`a/${"b".repeat(300)}`)).toBeNull();
  });

  it("offers creation by course role, not by school role", () => {
    expect(canCreateAssignments("teacher", "student")).toBe(true);
    expect(canCreateAssignments("co_teacher", "student")).toBe(true);
    expect(canCreateAssignments("tutor", "teacher")).toBe(false);
    expect(canCreateAssignments("student", "teacher")).toBe(false);
    expect(canCreateAssignments("student", "school_admin")).toBe(true);
  });
});
