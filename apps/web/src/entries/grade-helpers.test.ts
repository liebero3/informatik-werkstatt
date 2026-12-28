import { describe, expect, it } from "vitest";
import {
  EMBED_STAGE_DEMO_PARAMS,
  resolveEmbedStageDemo,
} from "./embed-helpers.js";
import {
  GRADABLE_ENGINES,
  buildGradeNextStepDe,
  buildWorkspaceGradeRequest,
  classifyGradeErrorDe,
  computeWorkspaceFilesFingerprint,
  createSavePendingGradeError,
  formatGradeErrorBannerDe,
  formatGradeSuccessBannerDe,
  formatGradeTestLabelDe,
  isGradableModuleKind,
  parseGradeHttpResponse,
  resolveGraderEngine,
} from "./grade-helpers.js";

describe("grade-helpers: engine mapping & request builder", () => {
  it("maps all 5 supported workspace kinds to their grader engine", () => {
    for (const kind of GRADABLE_ENGINES) {
      expect(isGradableModuleKind(kind)).toBe(true);
      expect(resolveGraderEngine(kind)).toBe(kind);
    }
  });

  it("rejects non-gradable module kinds cleanly", () => {
    expect(isGradableModuleKind("web")).toBe(false);
    expect(resolveGraderEngine("web")).toBeNull();
    expect(isGradableModuleKind("struktogramm")).toBe(false);
    expect(resolveGraderEngine("struktogramm")).toBeNull();
  });

  it("builds schema-valid POST /api/v2/workspaces/:wsId/grade requests", () => {
    const javaReq = buildWorkspaceGradeRequest({
      workspaceId: "42",
      moduleKind: "java",
      entryFile: "Main.java",
    });
    expect(javaReq).toEqual({
      engine: "java",
      endpoint: "/api/v2/workspaces/42/grade",
      body: { entryFile: "Main.java" },
    });

    const sqlReq = buildWorkspaceGradeRequest({
      workspaceId: "99",
      moduleKind: "sql",
      entryFile: "query.sql",
    });
    expect(sqlReq).toEqual({
      engine: "sql",
      endpoint: "/api/v2/workspaces/99/grade",
      body: { entryFile: "query.sql", profile: "abitur-nrw" },
    });

    const blocksReq = buildWorkspaceGradeRequest({
      workspaceId: "7",
      moduleKind: "blocks",
    });
    expect(blocksReq).toEqual({
      engine: "blocks",
      endpoint: "/api/v2/workspaces/7/grade",
      body: {},
    });

    expect(
      buildWorkspaceGradeRequest({ workspaceId: "42", moduleKind: "web" }),
    ).toBeNull();
    expect(
      buildWorkspaceGradeRequest({ workspaceId: "   ", moduleKind: "python" }),
    ).toBeNull();
  });
});

describe("grade-helpers: hidden-test formatting & response parsing", () => {
  it("formats hidden tests as 'Versteckter Test #N ✓/✗' and strips sensitive details", () => {
    expect(
      formatGradeTestLabelDe({ name: "secret_edge_case", hidden: true, passed: true }, 1),
    ).toBe("Versteckter Test #1 ✓");
    expect(
      formatGradeTestLabelDe({ name: "secret_edge_case_2", hidden: true, passed: false }, 2),
    ).toBe("Versteckter Test #2 ✗");
    expect(
      formatGradeTestLabelDe({ name: "testSum", hidden: false, passed: true }, 1),
    ).toBe("testSum ✓");
  });

  it("parses a mixed public + hidden 200 grade response and redacts hidden tests defensively", () => {
    const parsed = parseGradeHttpResponse(
      200,
      {
        ok: true,
        engine: "java",
        passed: false,
        summary: "1 of 2 passed",
        totalTests: 2,
        passedTests: 1,
        failedTests: 1,
        durationMs: 148,
        tests: [
          {
            name: "testBasic",
            hidden: false,
            passed: true,
            status: "passed",
            durationMs: 12,
          },
          {
            name: "LEAKED_INTERNAL_NAME",
            hidden: true,
            passed: false,
            message: "Expected 42 but got 0",
          },
        ],
      },
      "java",
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.passed).toBe(false);
    expect(parsed.totalTests).toBe(2);
    expect(parsed.passedTests).toBe(1);
    expect(parsed.failedTests).toBe(1);
    expect(parsed.durationMs).toBe(148);
    expect(parsed.statusBannerDe).toBe("1 von 2 Tests bestanden (148 ms)");

    const hiddenTest = parsed.tests[1];
    expect(hiddenTest).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });
    expect(hiddenTest?.message).toBeUndefined();
  });

  it("gives no verdict without tests, but still reports errors (summary instead of numbers)", () => {
    const base = { ok: true, engine: "java", passed: false, totalTests: 0, tests: [] };
    const summary = "Dein Programm lässt sich übersetzen. Hier sind keine Tests hinterlegt.";
    expect(parseGradeHttpResponse(200, { ...base, unchecked: true, summary }, "java")).toMatchObject({
      unchecked: true,
      badgeDe: "Nicht bewertet",
      statusBannerDe: summary,
      nextStepDe: "Vergleiche dein Ergebnis selbst mit der Aufgabenstellung.",
    });
    expect(
      parseGradeHttpResponse(
        200,
        { ...base, unchecked: true, summary: "Läuft.", checkedFile: "main.py" },
        "python",
      ),
    ).toMatchObject({ statusBannerDe: "Läuft. · Datei: main.py" });
    const diagnostics = [{ severity: "error", file: "Main.java", line: 3, message: "; fehlt" }];
    expect(
      parseGradeHttpResponse(200, { ...base, summary: "Fehlgeschlagen.", diagnostics }, "java"),
    ).toMatchObject({
      unchecked: false,
      badgeDe: "Fehler",
      statusBannerDe: "Fehlgeschlagen.",
      nextStepDe: expect.stringContaining("Main.java (Zeile 3)") as string,
    });
  });

  it("formats success banners cleanly for passing and empty runs", () => {
    expect(formatGradeSuccessBannerDe(true, 4, 4, 85.4)).toBe(
      "Alle Tests bestanden (4/4 · 85 ms)",
    );
    expect(formatGradeSuccessBannerDe(true, 0, 0, 12)).toBe(
      "Prüfung bestanden (12 ms)",
    );
  });
});

describe("grade-helpers: 423 / 403 / 503 / 413 German error formatting", () => {
  it("formats 423 exam_workspace_frozen", () => {
    const res = parseGradeHttpResponse(
      423,
      { error: "exam_workspace_frozen", message: "frozen" },
      "java",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe("exam_workspace_frozen");
    expect(res.statusBannerDe).toContain("eingefroren");
  });

  it("formats 403 exam_check_disallowed", () => {
    const res = parseGradeHttpResponse(
      403,
      { error: "exam_check_disallowed", message: "disabled" },
      "python",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe("exam_check_disallowed");
    expect(res.statusBannerDe).toContain("Klausur deaktiviert");
  });

  it("formats 503 grader_busy", () => {
    const res = parseGradeHttpResponse(
      503,
      { code: "grader_busy", message: "busy" },
      "sql",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe("grader_busy");
    expect(res.statusBannerDe).toContain("ausgelastet");
  });

  it("formats 413 grade_payload_too_large", () => {
    const res = parseGradeHttpResponse(
      413,
      { error: "grade_payload_too_large", message: "too large" },
      "automata",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe("grade_payload_too_large");
    expect(res.statusBannerDe).toContain("zu groß");
  });

  it("explains a missing own program (400) and an invalid hidden test (422)", () => {
    const missing = parseGradeHttpResponse(400, { code: "no_own_program", message: "x" }, "java");
    expect(missing).toMatchObject({ ok: false, errorCode: "no_own_program", retryable: false });
    expect(missing.statusBannerDe).toContain("kein eigenes Programm");

    const invalid = parseGradeHttpResponse(
      422,
      { code: "hidden_tests_invalid", message: "x" },
      "java",
    );
    expect(invalid).toMatchObject({
      ok: false,
      errorCode: "hidden_tests_invalid",
      retryable: false,
    });
    expect(invalid.statusBannerDe).toContain("nicht an deinem Programm");

    const incomplete = parseGradeHttpResponse(
      409,
      { code: "hidden_tests_missing", message: "x" },
      "java",
    );
    expect(incomplete).toMatchObject({
      ok: false,
      errorCode: "hidden_tests_missing",
      retryable: false,
    });
    expect(incomplete.statusBannerDe).toContain("fehlen");
  });

  it("handles network error (status 0), rate limit (429), and 400 validation_error detail", () => {
    expect(formatGradeErrorBannerDe(0).errorCode).toBe("network_error");
    expect(formatGradeErrorBannerDe(429, "rate_limited").errorCode).toBe("rate_limited");

    const validation = parseGradeHttpResponse(
      400,
      { code: "validation_error", message: "Workspace contains no .java files to grade." },
      "java",
    );
    expect(validation.ok).toBe(false);
    if (validation.ok) return;
    expect(validation.errorCode).toBe("validation_error");
    expect(validation.detail).toBe("Workspace contains no .java files to grade.");
  });
});

describe("grade-helpers: HTTP-200 worker abort errors (ok: false)", () => {
  it("maps timeout, oom, output_limit, crashed, and invalid_request to clear German banners", () => {
    const cases: readonly {
      readonly errorCode: string;
      readonly expectedCode: string;
      readonly expectedSubstring: string;
      readonly errorMessage: string;
    }[] = [
      {
        errorCode: "timeout",
        expectedCode: "timeout",
        expectedSubstring: "Zeitlimit überschritten",
        errorMessage: "Worker timed out after 5000ms",
      },
      {
        errorCode: "oom",
        expectedCode: "oom",
        expectedSubstring: "Speicherlimit überschritten",
        errorMessage: "Heap limit exceeded",
      },
      {
        errorCode: "output_limit",
        expectedCode: "output_limit",
        expectedSubstring: "Ausgabelimit überschritten",
        errorMessage: "Stdout exceeded 64 KiB",
      },
      {
        errorCode: "crashed",
        expectedCode: "crashed",
        expectedSubstring: "Prüfprozess abgebrochen",
        errorMessage: "Worker exited with SIGKILL",
      },
      {
        errorCode: "invalid_request",
        expectedCode: "invalid_request",
        expectedSubstring: "Ungültige Prüfungsanfrage",
        errorMessage: "Malformed spec",
      },
    ];

    for (const c of cases) {
      const parsed = parseGradeHttpResponse(
        200,
        {
          ok: false,
          engine: "python",
          passed: false,
          summary: "Aborted",
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          tests: [],
          durationMs: 5000,
          errorCode: c.errorCode,
          errorMessage: c.errorMessage,
        },
        "python",
      );
      expect(parsed.ok).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.errorCode).toBe(c.expectedCode);
      expect(parsed.statusBannerDe).toContain(c.expectedSubstring);
      expect(parsed.detail).toBe(c.errorMessage);
    }
  });
});

describe("embed-helpers: /e/stage ?demo= allowlist validation", () => {
  it("maps every allowlisted demo parameter to its StageViewport demo ID", () => {
    expect(EMBED_STAGE_DEMO_PARAMS).toEqual(["turtle", "grid", "sprite", "plot"]);
    expect(resolveEmbedStageDemo("turtle")).toBe("koch");
    expect(resolveEmbedStageDemo("grid")).toBe("grid-maze");
    expect(resolveEmbedStageDemo("sprite")).toBe("sprite-2d");
    expect(resolveEmbedStageDemo("plot")).toBe("plot-demo");
    expect(resolveEmbedStageDemo("  SPRITE  ")).toBe("sprite-2d");
  });

  it("falls back safely to 'koch' for unknown, empty, or malicious query values", () => {
    expect(resolveEmbedStageDemo(null)).toBe("koch");
    expect(resolveEmbedStageDemo(undefined)).toBe("koch");
    expect(resolveEmbedStageDemo("")).toBe("koch");
    expect(resolveEmbedStageDemo("unknown")).toBe("koch");
    expect(resolveEmbedStageDemo("../etc/passwd")).toBe("koch");
    expect(resolveEmbedStageDemo("<script>alert(1)</script>")).toBe("koch");
  });
});

describe("grade-helpers: technical error separation & next-step guidance (#97, #115)", () => {
  it("separates infrastructure, limit, policy, and save_pending errors cleanly", () => {
    const busy = parseGradeHttpResponse(503, { code: "grader_busy" }, "java");
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.category).toBe("infrastructure");
      expect(busy.badgeDe).toBe("Technikfehler");
      expect(busy.retryable).toBe(true);
      expect(busy.nextStepDe).toContain("kein Fehler in deinem Code");
    }

    const frozen = parseGradeHttpResponse(423, { error: "exam_workspace_frozen" }, "sql");
    expect(frozen.ok).toBe(false);
    if (!frozen.ok) {
      expect(frozen.category).toBe("policy");
      expect(frozen.badgeDe).toBe("Eingefroren");
      expect(frozen.retryable).toBe(false);
    }

    const tooLarge = parseGradeHttpResponse(413, { error: "grade_payload_too_large" }, "java");
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.category).toBe("limit");
      expect(tooLarge.badgeDe).toBe("Abgabe zu groß");
      expect(tooLarge.retryable).toBe(false);
    }

    const saveFailed = createSavePendingGradeError({});
    expect(saveFailed.ok).toBe(false);
    expect(saveFailed.errorCode).toBe("save_failed");
    expect(saveFailed.category).toBe("save_pending");
    expect(saveFailed.retryable).toBe(true);
    expect(saveFailed.statusBannerDe).toContain("Änderung noch nicht gespeichert");

    const saveConflict = createSavePendingGradeError({ conflict: true });
    expect(saveConflict.errorCode).toBe("save_conflict");
    expect(saveConflict.category).toBe("save_pending");

    const saveFrozen = createSavePendingGradeError({ frozen: true });
    expect(saveFrozen.errorCode).toBe("exam_workspace_frozen");
    expect(saveFrozen.category).toBe("policy");

    expect(classifyGradeErrorDe("timeout").category).toBe("limit");
    expect(classifyGradeErrorDe("network_error").category).toBe("infrastructure");
  });

  it("produces actionable German next-step guidance for diagnostics, failed tests, counterexamples, and exam mode", () => {
    expect(
      buildGradeNextStepDe({
        passed: false,
        tests: [],
        diagnostics: [{ severity: "error", file: "Main.java", line: 12, message: "missing ;" }],
      }),
    ).toContain("Main.java (Zeile 12)");

    expect(
      buildGradeNextStepDe({
        passed: false,
        tests: [{ name: "testQueueSize", hidden: false, passed: false, message: "Expected 3" }],
        diagnostics: [],
      }),
    ).toContain("testQueueSize");

    expect(
      buildGradeNextStepDe({
        passed: false,
        tests: [{ name: "Versteckter Test #1", hidden: true, passed: false }],
        diagnostics: [],
      }),
    ).toContain("Live-Hilfe");

    // Exam mode must NOT mention Live-Hilfe or leak hidden test names.
    const examHiddenHint = buildGradeNextStepDe(
      {
        passed: false,
        tests: [{ name: "Versteckter Test #1", hidden: true, passed: false }],
        diagnostics: [],
      },
      { examMode: true },
    );
    expect(examHiddenHint).not.toContain("Live-Hilfe");
    expect(examHiddenHint).toContain("Aufgabenstellung");

    expect(
      buildGradeNextStepDe({
        passed: false,
        tests: [],
        diagnostics: [],
        counterexample: "abba",
      }),
    ).toContain("abba");

    expect(
      buildGradeNextStepDe({
        passed: true,
        tests: [],
        diagnostics: [],
      }),
    ).toContain("Alle Tests sind erfüllt");
  });

  it("computes deterministic order-independent workspace file fingerprints (#97)", () => {
    const a = computeWorkspaceFilesFingerprint([
      { path: "Main.java", content: "class Main {}" },
      { path: "Helper.java", content: "class Helper {}" },
    ]);
    const b = computeWorkspaceFilesFingerprint([
      { path: "Helper.java", content: "class Helper {}" },
      { path: "Main.java", content: "class Main {}" },
    ]);
    const c = computeWorkspaceFilesFingerprint([
      { path: "Main.java", content: "class Main { int x = 1; }" },
      { path: "Helper.java", content: "class Helper {}" },
    ]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
