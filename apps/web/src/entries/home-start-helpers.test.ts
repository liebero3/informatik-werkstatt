import { describe, expect, it } from "vitest";
import type { AssignmentSummary, CourseSummary } from "@oide/contracts";
import {
  filterAssignmentsByQuery,
  filterCoursesByQuery,
  formatDueMeta,
  formatRoleLabelDe,
  formatWorkStatusMeta,
  resolveAssignmentWorkStatus,
  type HomeSummaryResponse,
} from "./home-start-helpers.js";

describe("home-start-helpers (#118)", () => {
  it("never interprets missing summary or missing assignment entry as completed", () => {
    expect(resolveAssignmentWorkStatus("a-1", null)).toBe("unknown");
    expect(formatWorkStatusMeta("unknown").labelDe).toBe("Stand nicht geladen");

    const emptySummary: HomeSummaryResponse = {
      latestItem: null,
      upcomingDue: [],
      assignmentStatuses: [],
    };
    expect(resolveAssignmentWorkStatus("a-1", emptySummary)).toBe("open");
    expect(formatWorkStatusMeta("open").labelDe).toBe("Offen");
  });

  it("maps confirmed server work statuses distinctly", () => {
    const summary: HomeSummaryResponse = {
      latestItem: null,
      upcomingDue: [],
      assignmentStatuses: [
        { assignmentId: "1", workspaceId: "w1", updatedAt: "2026-12-12T10:00:00Z", status: "in_progress" },
        { assignmentId: "2", workspaceId: "w2", updatedAt: "2026-12-12T11:00:00Z", status: "submitted" },
        { assignmentId: "3", workspaceId: "w3", updatedAt: "2026-12-12T12:00:00Z", status: "reviewed" },
        { assignmentId: "4", workspaceId: "w4", updatedAt: "2026-12-12T13:00:00Z", status: "needs_revision" },
      ],
    };

    expect(formatWorkStatusMeta(resolveAssignmentWorkStatus("1", summary)).labelDe).toBe("In Arbeit");
    expect(formatWorkStatusMeta(resolveAssignmentWorkStatus("2", summary)).labelDe).toBe("Abgegeben");
    expect(formatWorkStatusMeta(resolveAssignmentWorkStatus("3", summary)).labelDe).toBe("Rückmeldung da");
    expect(formatWorkStatusMeta(resolveAssignmentWorkStatus("4", summary)).labelDe).toBe("Überarbeiten");
    expect(formatWorkStatusMeta(resolveAssignmentWorkStatus("99", summary)).labelDe).toBe("Offen");
  });

  it("distinguishes upcoming vs overdue due dates cleanly", () => {
    const now = Date.parse("2026-12-12T12:00:00.000Z");
    const future = formatDueMeta("2026-12-20T12:00:00.000Z", now);
    expect(future?.isOverdue).toBe(false);
    expect(future?.labelDe).toContain("Fällig am");

    const past = formatDueMeta("2026-12-01T12:00:00.000Z", now);
    expect(past?.isOverdue).toBe(true);
    expect(past?.labelDe).toContain("Überfällig");

    expect(formatDueMeta(undefined, now)).toBeNull();
    expect(formatDueMeta("invalid-date", now)).toBeNull();
  });

  it("filters courses and assignments by human-readable title, workshop, and status", () => {
    const courses: readonly CourseSummary[] = [
      {
        id: "c1",
        slug: "2026-27/q1-inf",
        title: "Q1 Informatik Grundkurs",
        schoolYear: "2026/27",
        role: "student",
        archived: false,
        updatedAt: "2026-12-12T10:00:00Z",
      },
      {
        id: "c2",
        slug: "2026-27/diff-9",
        title: "Diffkurs Klasse 9",
        schoolYear: "2026/27",
        role: "student",
        archived: false,
        updatedAt: "2026-12-12T10:00:00Z",
      },
    ];

    expect(filterCoursesByQuery(courses, "diffkurs")).toHaveLength(1);
    expect(filterCoursesByQuery(courses, "")).toHaveLength(2);

    const assignments: readonly AssignmentSummary[] = [
      {
        id: "a1",
        courseId: "c1",
        slug: "q1/left-join",
        title: "Instahub Abfragen",
        moduleKind: "sql",
        preset: "practice",
      },
      {
        id: "a2",
        courseId: "c1",
        slug: "q1/queue",
        title: "Warteschlange zählen",
        moduleKind: "java",
        preset: "practice",
      },
    ];

    const summary: HomeSummaryResponse = {
      latestItem: null,
      upcomingDue: [],
      assignmentStatuses: [
        { assignmentId: "a2", workspaceId: "w2", updatedAt: "2026-12-12T10:00:00Z", status: "in_progress" },
      ],
    };

    expect(filterAssignmentsByQuery(assignments, "sql", summary).map((a) => a.id)).toEqual(["a1"]);
    expect(filterAssignmentsByQuery(assignments, "in arbeit", summary).map((a) => a.id)).toEqual(["a2"]);
    expect(formatRoleLabelDe("student")).toBe("Schüler:in");
    expect(formatRoleLabelDe("teacher")).toBe("Lehrkraft");
  });
});
