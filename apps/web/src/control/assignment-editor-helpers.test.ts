import type { AssignmentDetail } from "@oide/contracts";
import { describe, expect, it } from "vitest";
import {
  buildAssignmentChanges,
  canEditAssignments,
  createAssignmentForm,
  getAssignmentOptionLabel,
  sortArchivedLast,
  toLocalInputValue,
  validateAssignmentChanges,
} from "./assignment-editor-helpers.js";

const DETAIL: AssignmentDetail = {
  id: "7",
  courseId: "1",
  slug: "q1/schlange",
  title: "Warteschlange",
  moduleKind: "java",
  preset: "practice",
  dueAt: "2027-01-31T10:00:30.500Z",
  instructionsMarkdown: "Auftrag",
  visibility: "visible",
  starterFiles: [{ path: "Main.java", content: "class Main {}\r\n" }],
  workspaceCount: 0,
  updatedAt: "2026-12-26T10:00:00.000Z",
};

describe("Assignment editor helpers (#181)", () => {
  it("sends nothing for an untouched form, not even a rounded due date", () => {
    expect(buildAssignmentChanges(DETAIL, createAssignmentForm(DETAIL))).toEqual({});
  });

  it("sends only changed fields and clears the due date with null", () => {
    const form = createAssignmentForm(DETAIL);
    expect(
      buildAssignmentChanges(DETAIL, { ...form, title: " Neu ", dueLocal: "" }),
    ).toEqual({ title: "Neu", dueAt: null });
    expect(buildAssignmentChanges(DETAIL, { ...form, instructions: "" })).toEqual({
      instructionsMarkdown: "",
    });
  });

  it("converts the due date between UTC and the local input value", () => {
    const local = toLocalInputValue("2027-03-28T10:15:00.000Z");
    expect(local).toMatch(/^2027-03-2[789]T\d{2}:\d{2}$/);
    const { dueAt: _dueAt, ...withoutDue } = DETAIL;
    expect(
      buildAssignmentChanges(withoutDue, {
        ...createAssignmentForm(withoutDue),
        dueLocal: local,
      }),
    ).toEqual({ dueAt: "2027-03-28T10:15:00.000Z" });
  });

  it("ignores empty file rows and asks for missing names", () => {
    const form = createAssignmentForm(DETAIL);
    expect(
      buildAssignmentChanges(DETAIL, {
        ...form,
        files: [...form.files, { path: " ", content: "" }],
      }),
    ).toEqual({});
    const unnamed = buildAssignmentChanges(DETAIL, {
      ...form,
      files: [{ path: "", content: "class A {}" }],
    });
    expect(validateAssignmentChanges(unnamed)).toMatch(/Namen/);
    expect(validateAssignmentChanges({ title: "" })).toMatch(/Titel/);
    expect(validateAssignmentChanges({ starterFiles: [] })).toBeNull();
  });

  it("keeps archived assignments selectable but last and labelled", () => {
    const { starterFiles: _files, workspaceCount: _count, updatedAt: _at, ...summary } = DETAIL;
    const archived = { ...summary, id: "1", visibility: "archived" as const };
    const sorted = sortArchivedLast([archived, summary]);
    expect(sorted.map((a) => a.id)).toEqual(["7", "1"]);
    expect(sorted.map(getAssignmentOptionLabel)).toEqual([
      "Warteschlange",
      "Warteschlange (archiviert)",
    ]);
  });

  it("offers editing to teaching roles only", () => {
    expect((["teacher", "co_teacher", "substitute"] as const).every(canEditAssignments)).toBe(true);
    expect(([undefined, "student", "tutor"] as const).some(canEditAssignments)).toBe(false);
  });
});
