import { describe, expect, it } from "vitest";
import {
  describeAttemptGradeStatusDe,
  describeExamAttemptStateDe,
  formatExamScoreDe,
  formatMoodleExamParam,
  isAttemptGradable,
  parseExamScoreInputs,
  summarizeExamPassback,
  type ExamAttemptDetail,
} from "./exam-grade-helpers.js";

function makeAttempt(
  overrides: Partial<ExamAttemptDetail> = {},
): ExamAttemptDetail {
  return {
    attemptId: "1",
    userId: "10",
    username: "anna",
    displayName: "Anna Muster",
    state: "checked",
    variant: "A",
    allowanceMinutes: 0,
    ...overrides,
  };
}

describe("exam-grade-helpers", () => {
  it("parses and validates German and dot decimal scores", () => {
    expect(parseExamScoreInputs("17,5", "20")).toEqual({
      ok: true,
      points: 17.5,
      pointsMax: 20,
    });
    expect(parseExamScoreInputs("0", "15")).toEqual({
      ok: true,
      points: 0,
      pointsMax: 15,
    });
    expect(parseExamScoreInputs("21", "20").ok).toBe(false);
    expect(parseExamScoreInputs("-1", "20").ok).toBe(false);
    expect(parseExamScoreInputs("10", "0").ok).toBe(false);
    expect(parseExamScoreInputs("abc", "20").ok).toBe(false);
  });

  it("formats scores and canonical Moodle parameters", () => {
    expect(formatExamScoreDe(17.5, 20)).toBe("17,5 / 20");
    expect(formatExamScoreDe(20, 20)).toBe("20 / 20");
    expect(formatExamScoreDe(undefined, 20)).toBe("—");

    expect(formatMoodleExamParam({ examSlug: "q1/klausur-1" })).toBe(
      "exam_slug=q1/klausur-1",
    );
    expect(formatMoodleExamParam({ assignmentSlug: "q1/aufgabe-1" })).toBe(
      "assignment_slug=q1/aufgabe-1",
    );
    expect(formatMoodleExamParam({})).toBeNull();
  });

  it("classifies attempt passback statuses and NEVER emits warnings for ungraded or standalone attempts", () => {
    const ungraded = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 16,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: { mode: "ungraded" },
      }),
    );
    expect(ungraded).toEqual({
      labelDe: "Freigegeben",
      tone: "success",
      detailDe: null,
      canRelease: false,
      canRetry: false,
    });

    const standalone = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 16,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: { mode: "none" },
      }),
    );
    expect(standalone.tone).toBe("success");
    expect(standalone.detailDe).toBeNull();

    const ready = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 18,
        resultPointsMax: 20,
        lmsPassback: { mode: "lti13" },
      }),
    );
    expect(ready.canRelease).toBe(true);
    expect(ready.tone).toBe("accent");
    expect(ready.detailDe).toContain("erst nach Freigabe");

    const sent = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 18,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: {
          mode: "lti13",
          outboxId: "5",
          outboxStatus: "sent",
        },
      }),
    );
    expect(sent.labelDe).toBe("In Moodle angekommen");
    expect(sent.tone).toBe("success");
    expect(sent.canRetry).toBe(false);

    const retryable = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 18,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: {
          mode: "lti11",
          outboxId: "6",
          outboxStatus: "failed_retryable",
          attempts: 2,
          lastError: "LTI 1.1 Outcomes HTTP 503",
        },
      }),
    );
    expect(retryable.tone).toBe("warning");
    expect(retryable.canRetry).toBe(true);
    expect(retryable.detailDe).toContain("Versuch 2");
    expect(retryable.detailDe).toContain("503");

    const permanent = describeAttemptGradeStatusDe(
      makeAttempt({
        resultPoints: 18,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: {
          mode: "lti13",
          outboxId: "7",
          outboxStatus: "failed_permanent",
          attempts: 1,
          lastError: "LTI 1.3 token HTTP 401",
        },
      }),
    );
    expect(permanent.tone).toBe("danger");
    expect(permanent.canRetry).toBe(true);
    expect(permanent.detailDe).toContain("401");
  });

  it("summarizes exam passback counts and gradable states accurately", () => {
    const rollup = summarizeExamPassback([
      makeAttempt({ attemptId: "1", resultPoints: 18, resultPointsMax: 20 }),
      makeAttempt({
        attemptId: "2",
        resultPoints: 15,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: { mode: "lti13", outboxStatus: "sent" },
      }),
      makeAttempt({
        attemptId: "3",
        resultPoints: 10,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: { mode: "lti11", outboxStatus: "failed_retryable" },
      }),
      makeAttempt({
        attemptId: "4",
        resultPoints: 12,
        resultPointsMax: 20,
        releasedAt: "2026-12-29T12:00:00.000Z",
        lmsPassback: { mode: "lti13", outboxStatus: "failed_permanent" },
      }),
    ]);

    expect(rollup).toEqual({
      total: 4,
      graded: 4,
      readyToRelease: 1,
      sent: 1,
      pending: 0,
      retrying: 1,
      failed: 1,
      notArrivedCount: 2,
    });

    expect(isAttemptGradable("frozen", "running")).toBe(true);
    expect(isAttemptGradable("writing", "running")).toBe(false);
    expect(isAttemptGradable("writing", "closed")).toBe(true);
    expect(describeExamAttemptStateDe("sent")).toBe("Gesendet");
  });
});
