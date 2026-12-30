import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  EXAM_PANEL_CHUNK_ERROR_DE,
  applyExamLoadFailure,
  canShowExamSubmitButton,
  canSubmitStartCode,
  describeExamEnterErrorDe,
  describeExamStateDe,
  findCourseForMissingExam,
  findOwnExamAttempt,
  flushAndSubmitExam,
  loadExamPanelModule,
  parseMissingExamLink,
  resolveActiveExamIdForWorkspace,
  resolveLearnerExamEntryView,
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

  it("allows resuming a writing attempt ONLY while exam is running, showing an ended notice in collecting/closed/archived", () => {
    const writing = { state: "writing", workspaceId: "42" };
    expect(resolveLearnerExamEntryView("running", writing)).toBe("resume_writing");
    expect(resolveLearnerExamEntryView("collecting", writing)).toBe("ended_writing");
    expect(resolveLearnerExamEntryView("closed", writing)).toBe("ended_writing");
    expect(resolveLearnerExamEntryView("archived", writing)).toBe("ended_writing");

    for (const submittedState of [
      "submitted",
      "frozen",
      "checking",
      "checked",
      "sent",
      "error",
    ]) {
      expect(
        resolveLearnerExamEntryView("closed", {
          state: submittedState,
          workspaceId: "42",
        }),
      ).toBe("submitted");
    }

    expect(resolveLearnerExamEntryView("preparing", undefined)).toBe("preparing");
    expect(resolveLearnerExamEntryView("running", undefined)).toBe("enter_start_code");
    expect(resolveLearnerExamEntryView("collecting", undefined)).toBe(
      "ended_without_attempt",
    );
    expect(resolveLearnerExamEntryView("closed", undefined)).toBe(
      "ended_without_attempt",
    );
  });

  it("aborts exam submission without calling POST /submit when flushAll reports failed files, conflicts, or throws", async () => {
    const apiFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const failed = await flushAndSubmitExam({
      examId: "12",
      workspaceId: "99",
      flushAll: async () => ({
        ok: false,
        failedFileIds: ["file-1"],
        conflictFileIds: [],
        frozenFileIds: [],
      }),
      apiFetch,
      apiPrefix: "/api/v2",
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.errorDe).toContain("noch nicht abgegeben");
    }
    expect(apiFetch).not.toHaveBeenCalled();

    const conflict = await flushAndSubmitExam({
      examId: "12",
      workspaceId: "99",
      flushAll: async () => ({
        ok: false,
        failedFileIds: [],
        conflictFileIds: ["file-2"],
        frozenFileIds: [],
      }),
      apiFetch,
      apiPrefix: "/api/v2",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.errorDe).toContain("Speicherkonflikt");
    }
    expect(apiFetch).not.toHaveBeenCalled();

    const thrown = await flushAndSubmitExam({
      examId: "12",
      workspaceId: "99",
      flushAll: async () => {
        throw new Error("network offline");
      },
      apiFetch,
      apiPrefix: "/api/v2",
    });
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) {
      expect(thrown.errorDe).toContain("noch nicht abgegeben");
    }
    expect(apiFetch).not.toHaveBeenCalled();

    const ok = await flushAndSubmitExam({
      examId: "12",
      workspaceId: "99",
      flushAll: async () => ({
        ok: true,
        failedFileIds: [],
        conflictFileIds: [],
        frozenFileIds: [],
      }),
      apiFetch,
      apiPrefix: "/api/v2",
    });
    expect(ok).toEqual({ ok: true });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch).toHaveBeenCalledWith("/api/v2/exams/12/submit", {
      method: "POST",
    });
  });

  it("surfaces a clear German error when lazy-loading ExamEntryPanel fails and succeeds on retry", async () => {
    const failed = await loadExamPanelModule(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    expect(failed).toEqual({
      ok: false,
      errorDe: EXAM_PANEL_CHUNK_ERROR_DE,
    });

    const fakeMod = { ExamEntryPanel: "ok", MissingExamPanel: "ok" };
    const recovered = await loadExamPanelModule(async () => fakeMod);
    expect(recovered).toEqual({ ok: true, module: fakeMod });
  });

  it("shows the exam submit button ONLY for the actively writing examinee on their own workspace and gives workspaceExamId precedence", () => {
    const priorTrial = { examId: "7", workspaceId: "ws-teacher-trial" };

    // Server-authoritative workspaceExamId ALWAYS takes precedence over stale enteredExam!
    expect(
      resolveActiveExamIdForWorkspace({
        workspaceId: "ws-student-1",
        workspaceExamId: "99",
        enteredExam: priorTrial,
      }),
    ).toBe("99");

    // Stale enteredExam from another workspace NEVER applies to a different workspace!
    expect(
      resolveActiveExamIdForWorkspace({
        workspaceId: "ws-student-1",
        workspaceExamId: undefined,
        enteredExam: priorTrial,
      }),
    ).toBeNull();

    // Matching workspaceId uses enteredExam before workspace metadata carries examId.
    expect(
      resolveActiveExamIdForWorkspace({
        workspaceId: "ws-teacher-trial",
        workspaceExamId: undefined,
        enteredExam: priorTrial,
      }),
    ).toBe("7");

    // Teacher opens a student's active `writing` workspace via "Abgabe ansehen" —
    // even if a previous trial `enteredExam` was cached for another workspace, button stays hidden!
    expect(
      canShowExamSubmitButton({
        effectiveActiveExamId: "7",
        workspaceId: "ws-student-1",
        enteredExam: priorTrial,
        isExamAttempt: true,
        workspaceFrozen: false,
        principal: {
          sessionScope: { kind: "full" },
        },
      }),
    ).toBe(false);

    // Writing examinee right after entering exam on the matching workspace.
    expect(
      canShowExamSubmitButton({
        effectiveActiveExamId: "7",
        workspaceId: "ws-student-1",
        enteredExam: { examId: "7", workspaceId: "ws-student-1" },
        isExamAttempt: true,
        workspaceFrozen: false,
        principal: {
          sessionScope: { kind: "full" },
          examLockAttemptId: "42",
        },
      }),
    ).toBe(true);

    // Writing examinee after full page reload (enteredExam cleared, examLockAttemptId from /auth/me).
    expect(
      canShowExamSubmitButton({
        effectiveActiveExamId: "7",
        workspaceId: "ws-student-1",
        enteredExam: null,
        isExamAttempt: true,
        workspaceFrozen: false,
        principal: {
          sessionScope: { kind: "full" },
          examLockAttemptId: "42",
        },
      }),
    ).toBe(true);

    // Exam-only session scope examinee.
    expect(
      canShowExamSubmitButton({
        effectiveActiveExamId: "7",
        workspaceId: "ws-student-1",
        enteredExam: null,
        isExamAttempt: true,
        workspaceFrozen: false,
        principal: {
          sessionScope: { kind: "exam_only", examAttemptId: "42" },
        },
      }),
    ).toBe(true);

    // Already frozen/submitted attempt never shows submit button.
    expect(
      canShowExamSubmitButton({
        effectiveActiveExamId: "7",
        workspaceId: "ws-student-1",
        enteredExam: { examId: "7", workspaceId: "ws-student-1" },
        isExamAttempt: true,
        workspaceFrozen: true,
        principal: {
          sessionScope: { kind: "full" },
          examLockAttemptId: "42",
        },
      }),
    ).toBe(false);
  });

  it("resolves the target course for missingExam links across multi-course enrollments", () => {
    const courses = [
      { id: "10", title: "EF Informatik" },
      { id: "42", title: "Q1 Informatik" },
    ];
    expect(
      findCourseForMissingExam(courses, { courseId: "42", slug: "q1/klausur-1" }),
    ).toEqual({ id: "42", title: "Q1 Informatik" });
    expect(
      findCourseForMissingExam(courses, { courseId: "99", slug: "q2/klausur-1" }),
    ).toBeUndefined();
    expect(findCourseForMissingExam(courses, null)).toBeUndefined();
  });

  it("matches only the signed-in user's own attempt and never picks another student's attempt for staff/proctors", () => {
    const classAttempts = [
      { attemptId: "1", userId: "101", state: "writing", workspaceId: "501" },
      { attemptId: "2", userId: "102", state: "submitted", workspaceId: "502" },
    ];

    // Teacher or proctor viewing entry mode has no attempt of their own -> must NOT see student 101's attempt!
    expect(findOwnExamAttempt(classAttempts, "999")).toBeUndefined();
    expect(findOwnExamAttempt(classAttempts, null)).toBeUndefined();
    expect(findOwnExamAttempt(classAttempts, "")).toBeUndefined();

    // Matching learner receives strictly their own attempt.
    expect(findOwnExamAttempt(classAttempts, "102")).toEqual(classAttempts[1]);
    expect(
      resolveLearnerExamEntryView(
        "running",
        findOwnExamAttempt(classAttempts, "999"),
      ),
    ).toBe("enter_start_code");
  });

  it("preserves already-loaded exam details on reload error instead of unmounting child grading drafts", () => {
    // Initial load failure -> full error screen (`exam` stays null, `loadError` set).
    const initialFail = applyExamLoadFailure(
      { exam: null, loading: true, loadError: null, reloadError: null },
      "Netzwerkfehler",
    );
    expect(initialFail).toEqual({
      exam: null,
      loading: false,
      loadError: "Netzwerkfehler",
      reloadError: null,
    });

    // Reload failure while exam is already mounted -> preserves `exam` non-destructively!
    const loadedExam = { id: "42", title: "Q1 Klausur" };
    const reloadFail = applyExamLoadFailure(
      { exam: loadedExam, loading: true, loadError: null, reloadError: null },
      "HTTP 503",
    );
    expect(reloadFail.exam).toBe(loadedExam);
    expect(reloadFail.loading).toBe(false);
    expect(reloadFail.loadError).toBeNull();
    expect(reloadFail.reloadError).toBe("HTTP 503");
  });

  it("never relies on window.confirm() in Moodle cross-origin iframe exam flows and ships shared Zone-1 exam styles", async () => {
    // 1. Even if window.confirm always returns false (Chromium 92+/Safari cross-origin iframe),
    //    flushAndSubmitExam completes cleanly without invoking window.confirm.
    const confirmSpy = vi.fn(() => false);
    const prevWindow = (globalThis as Record<string, unknown>)["window"];
    (globalThis as Record<string, unknown>)["window"] = { confirm: confirmSpy };
    try {
      const apiFetch = vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
      const res = await flushAndSubmitExam({
        examId: "12",
        workspaceId: "99",
        flushAll: async () => ({
          ok: true,
          failedFileIds: [],
          conflictFileIds: [],
          frozenFileIds: [],
        }),
        apiFetch,
        apiPrefix: "/api/v2",
      });
      expect(res).toEqual({ ok: true });
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>)["window"];
      } else {
        (globalThis as Record<string, unknown>)["window"] = prevWindow;
      }
    }

    // 2. Static guard: zero window.confirm() calls across exam submission/control/release views.
    const entriesDir = path.dirname(fileURLToPath(import.meta.url));
    const examUiFiles = [
      path.join(entriesDir, "ide.tsx"),
      path.join(entriesDir, "ExamEntryPanel.tsx"),
      path.join(entriesDir, "..", "control", "ExamGradeReleaseSection.tsx"),
      path.join(entriesDir, "..", "control", "ExamControlPanel.tsx"),
    ];
    for (const filePath of examUiFiles) {
      const src = readFileSync(filePath, "utf8");
      expect(src, `window.confirm forbidden in ${path.basename(filePath)}`).not.toMatch(
        /\bwindow\.confirm\s*\(/,
      );
    }

    // 3. Shared Zone-1 exam stylesheet defines all classes used in ExamEntryPanel & ExamGradeReleaseSection.
    const sharedCss = readFileSync(
      path.join(entriesDir, "..", "control", "exam-grade-release.css"),
      "utf8",
    );
    for (const cls of [
      ".oide-ctrl-subtitle",
      ".oide-ctrl-toolbar",
      ".oide-ctrl-row",
      ".oide-ctrl-input",
      ".oide-ctrl-list",
      ".oide-ctrl-list-item",
      ".oide-ctrl-badge",
      ".oide-ctrl-badge--accent",
      ".oide-ctrl-badge--success",
      ".oide-ctrl-badge--warning",
      ".oide-exam-confirm-bar",
    ]) {
      expect(sharedCss).toContain(cls);
    }
  });
});
