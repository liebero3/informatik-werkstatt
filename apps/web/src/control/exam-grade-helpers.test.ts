import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_EXAM_LTI_SUMMARY,
  PENDING_OUTBOX_POLL_DELAYS_MS,
  describeAttemptGradeStatusDe,
  describeExamAttemptStateDe,
  formatExamScoreDe,
  formatMoodleExamParam,
  initialScoreDraftForAttempt,
  isAttemptGradable,
  parseExamScoreInputs,
  reconcileScoreDrafts,
  scheduleBoundedPendingSync,
  type ExamAttemptDetail,
  type ScoreDraft,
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

  it("formats scores and canonical Moodle parameters without trailing commas", () => {
    expect(formatExamScoreDe(17.5, 20)).toBe("17,5 / 20");
    expect(formatExamScoreDe(17.25, 20)).toBe("17,25 / 20");
    expect(formatExamScoreDe(10.1, 20)).toBe("10,1 / 20");
    expect(formatExamScoreDe(20, 20)).toBe("20 / 20");
    expect(formatExamScoreDe(10.001, 20)).toBe("10 / 20");
    expect(formatExamScoreDe(17.999, 20)).toBe("18 / 20");
    expect(formatExamScoreDe(0.001, 20)).toBe("0 / 20");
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

  it("reconciles score drafts without discarding unsaved edits on other rows when saving with pointsMax !== 20", () => {
    const anna = makeAttempt({ attemptId: "1", displayName: "Anna" });
    const ben = makeAttempt({ attemptId: "2", displayName: "Ben" });

    // Initial load with defaultMax = "20".
    let drafts: Record<string, ScoreDraft> = reconcileScoreDrafts(
      {},
      [anna, ben],
      "20",
    );
    expect(drafts).toEqual({
      "1": { points: "", pointsMax: "20" },
      "2": { points: "", pointsMax: "20" },
    });

    // Teacher enters scores for both rows with pointsMax = 30 (!== 20), then saves ONLY Anna.
    drafts = {
      "1": { points: "27,5", pointsMax: "30" },
      "2": { points: "19", pointsMax: "30" },
    };

    const annaSaved = makeAttempt({
      attemptId: "1",
      displayName: "Anna",
      resultPoints: 27.5,
      resultPointsMax: 30,
      resultMessage: "Sehr gut",
    });
    const claraNew = makeAttempt({ attemptId: "3", displayName: "Clara" });

    // After saving Anna (pointsMax=30), reload refreshes Anna, preserves Ben's unsaved draft,
    // and initializes newly arrived Clara with the updated defaultMax ("30").
    const afterSave = reconcileScoreDrafts(
      drafts,
      [annaSaved, ben, claraNew],
      "30",
      new Set(["1"]),
    );
    expect(afterSave).toEqual({
      "1": { points: "27.5", pointsMax: "30" },
      "2": { points: "19", pointsMax: "30" },
      "3": { points: "", pointsMax: "30" },
    });

    // Switching to another exam resets drafts and defaultMax back to "20".
    const otherExamAttempt = makeAttempt({ attemptId: "99", displayName: "Dana" });
    expect(initialScoreDraftForAttempt(otherExamAttempt, "20")).toEqual({
      points: "",
      pointsMax: "20",
    });
  });

  it("exposes empty LTI summary fallback and classifies gradable states accurately", () => {
    expect(EMPTY_EXAM_LTI_SUMMARY).toEqual({
      hasGradedLtiBindings: false,
      readyToReleaseCount: 0,
      pendingCount: 0,
      sentCount: 0,
      retryableCount: 0,
      failedCount: 0,
      ungradedCount: 0,
    });

    expect(isAttemptGradable("frozen", "running")).toBe(true);
    expect(isAttemptGradable("writing", "running")).toBe(false);
    expect(isAttemptGradable("writing", "collecting")).toBe(true);
    expect(isAttemptGradable("writing", "closed")).toBe(true);
    expect(describeExamAttemptStateDe("sent")).toBe("Gesendet");
  });

  describe("scheduleBoundedPendingSync", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops early once pending deliveries settle and never polls past the bounded schedule", async () => {
      vi.useFakeTimers();

      // Case 1: settles on tick 1 -> tick 2 & 3 never run.
      let ticksSettled = 0;
      const stopSettled = scheduleBoundedPendingSync({
        onTick: async () => {
          ticksSettled += 1;
          return false;
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ticksSettled).toBe(1);
      stopSettled();

      // Case 2: stays pending -> runs strictly PENDING_OUTBOX_POLL_DELAYS_MS.length times, never forever.
      let ticksBounded = 0;
      const stopBounded = scheduleBoundedPendingSync({
        onTick: async () => {
          ticksBounded += 1;
          return true;
        },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ticksBounded).toBe(PENDING_OUTBOX_POLL_DELAYS_MS.length);
      stopBounded();

      // Case 3: cleanup before first timer fires cancels all work.
      let ticksCancelled = 0;
      const stopCancelled = scheduleBoundedPendingSync({
        onTick: async () => {
          ticksCancelled += 1;
          return true;
        },
      });
      stopCancelled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ticksCancelled).toBe(0);
    });
  });
});
