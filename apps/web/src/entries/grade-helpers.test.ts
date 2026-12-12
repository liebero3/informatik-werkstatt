import { describe, expect, it } from "vitest";
import {
  EMBED_STAGE_DEMO_PARAMS,
  GRADABLE_ENGINES,
  buildWorkspaceGradeRequest,
  formatGradeErrorBannerDe,
  formatGradeSuccessBannerDe,
  formatGradeTestLabelDe,
  isGradableModuleKind,
  parseGradeHttpResponse,
  resolveEmbedStageDemo,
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

  it("handles network error (status 0) and rate limit (429)", () => {
    expect(formatGradeErrorBannerDe(0).errorCode).toBe("network_error");
    expect(formatGradeErrorBannerDe(429, "rate_limited").errorCode).toBe("rate_limited");
  });
});

describe("grade-helpers: /e/stage ?demo= allowlist validation", () => {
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
