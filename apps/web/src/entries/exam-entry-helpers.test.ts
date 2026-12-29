import { describe, expect, it } from "vitest";
import {
  canSubmitStartCode,
  describeExamEnterErrorDe,
  describeExamStateDe,
  parseMissingExamLink,
} from "./exam-entry-helpers.js";

describe("exam-entry-helpers", () => {
  it("parses valid missing-exam handoff params and drops unsafe values", () => {
    expect(
      parseMissingExamLink(
        new URLSearchParams("missingExam=1&course=42&slug=q1/klausur-1"),
      ),
    ).toEqual({ courseId: "42", slug: "q1/klausur-1" });

    expect(
      parseMissingExamLink(new URLSearchParams("missingExam=1&course=42")),
    ).toEqual({ courseId: "42", slug: null });

    expect(
      parseMissingExamLink(
        new URLSearchParams("missingExam=1&course=42&slug=<script>"),
      ),
    ).toEqual({ courseId: "42", slug: null });

    expect(
      parseMissingExamLink(new URLSearchParams("course=42&slug=q1/klausur-1")),
    ).toBeNull();
  });

  it("maps exam states and start-code errors to helpful German copy", () => {
    expect(describeExamStateDe("preparing").labelDe).toBe("Noch nicht freigegeben");
    expect(describeExamStateDe("running").labelDe).toBe("Prüfung läuft");
    expect(describeExamStateDe("closed").labelDe).toBe("Beendet");

    expect(describeExamEnterErrorDe(403, "invalid_start_code")).toContain("Startcode");
    expect(describeExamEnterErrorDe(429, "start_code_locked")).toContain("Zu viele");
    expect(describeExamEnterErrorDe(409, "exam_not_running")).toContain("nicht freigegeben");
  });

  it("allows submitting a start code only while running and non-empty", () => {
    expect(canSubmitStartCode("4821", "running", false)).toBe(true);
    expect(canSubmitStartCode("   ", "running", false)).toBe(false);
    expect(canSubmitStartCode("4821", "preparing", false)).toBe(false);
    expect(canSubmitStartCode("4821", "running", true)).toBe(false);
  });
});
