import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  CourseSyncManifestSchema,
  CreateAssignmentRequestSchema,
  DEFAULT_JAVA_TIME_LIMIT_MS,
  JavaRunLimitsSchema,
  mapTaskJavaRunLimitsToAssignment,
  MAX_JAVA_STEP_BUDGET,
  MAX_JAVA_TIME_LIMIT_MS,
  MIN_JAVA_STEP_BUDGET,
  MIN_JAVA_TIME_LIMIT_MS,
  normalizeJavaRunLimits,
  OideTaskYamlV1Schema,
  UpdateAssignmentRequestSchema,
  WorkspaceDetailSchema,
} from "./index.js";

describe("@oide/contracts java-run-limits (#185)", () => {
  it("validates JavaRunLimitsSchema bounds and rejects invalid or extra fields", () => {
    expect(DEFAULT_JAVA_TIME_LIMIT_MS).toBe(10_000);
    expect(Value.Check(JavaRunLimitsSchema, {})).toBe(true);
    expect(Value.Check(JavaRunLimitsSchema, { timeLimitMs: MIN_JAVA_TIME_LIMIT_MS })).toBe(true);
    expect(Value.Check(JavaRunLimitsSchema, { timeLimitMs: MAX_JAVA_TIME_LIMIT_MS })).toBe(true);
    expect(Value.Check(JavaRunLimitsSchema, { stepBudget: MIN_JAVA_STEP_BUDGET })).toBe(true);
    expect(Value.Check(JavaRunLimitsSchema, { stepBudget: MAX_JAVA_STEP_BUDGET })).toBe(true);
    expect(
      Value.Check(JavaRunLimitsSchema, { timeLimitMs: 30_000, stepBudget: 50_000_000 }),
    ).toBe(true);

    for (const invalid of [
      { timeLimitMs: MIN_JAVA_TIME_LIMIT_MS - 1 },
      { timeLimitMs: MAX_JAVA_TIME_LIMIT_MS + 1 },
      { timeLimitMs: 1_500.5 },
      { timeLimitMs: -100 },
      { stepBudget: 0 },
      { stepBudget: -1 },
      { stepBudget: MAX_JAVA_STEP_BUDGET + 1 },
      { stepBudget: 100.5 },
      { timeLimitMs: "10000" },
      { timeLimitMs: 10_000, extra: true },
    ]) {
      expect(Value.Check(JavaRunLimitsSchema, invalid), JSON.stringify(invalid)).toBe(false);
    }
  });

  it("normalizes limits in fixed key order and maps only Java tasks", () => {
    expect(normalizeJavaRunLimits(undefined)).toBeUndefined();
    expect(normalizeJavaRunLimits(null)).toBeUndefined();
    expect(normalizeJavaRunLimits({})).toBeUndefined();
    expect(normalizeJavaRunLimits({ timeLimitMs: 50, stepBudget: 0 })).toBeUndefined();

    const normalized = normalizeJavaRunLimits({ stepBudget: 25_000, timeLimitMs: 15_000 });
    expect(normalized).toEqual({ timeLimitMs: 15_000, stepBudget: 25_000 });
    expect(Object.keys(normalized!)).toEqual(["timeLimitMs", "stepBudget"]);

    expect(
      mapTaskJavaRunLimitsToAssignment({
        module: "java",
        runtime: { java: { timeLimitMs: 20_000, stepBudget: 10_000_000 } },
      }),
    ).toEqual({ timeLimitMs: 20_000, stepBudget: 10_000_000 });
    expect(
      mapTaskJavaRunLimitsToAssignment({
        module: "python",
        runtime: { java: { timeLimitMs: 20_000 } },
      }),
    ).toBeUndefined();
    expect(mapTaskJavaRunLimitsToAssignment({ module: "java" })).toBeUndefined();
  });

  it("validates runtime.java run limits in oide.yaml without requiring profile", () => {
    const baseTask = {
      apiVersion: "oide.dev/v1" as const,
      kind: "Task" as const,
      slug: "q1-algo/laufzeitvergleich",
      title: "Laufzeitvergleich Suchen und Sortieren",
      module: "java" as const,
      visibility: "department" as const,
      materialScope: "oer" as const,
      license: "MIT",
      pedagogy: { layer: "core" as const, preset: "practice" as const },
      files: { starterDir: "starter" },
    };

    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        runtime: { java: { timeLimitMs: 30_000, stepBudget: 100_000_000 } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        runtime: { java: { profile: "nrw-abitur-21", timeLimitMs: 20_000 } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        runtime: { java: { timeLimitMs: 50 } },
      }),
    ).toBe(false);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        runtime: { java: { stepBudget: 0 } },
      }),
    ).toBe(false);
  });

  it("accepts javaRunLimits in workspace, assignment, and course-sync DTO schemas", () => {
    expect(
      Value.Check(WorkspaceDetailSchema, {
        id: "1",
        title: "Sortieren",
        moduleKind: "java",
        showcaseOptOut: false,
        frozen: false,
        updatedAt: "2026-12-29T10:00:00Z",
        javaRunLimits: { timeLimitMs: 25_000, stepBudget: 40_000_000 },
        files: [],
      }),
    ).toBe(true);

    expect(
      Value.Check(UpdateAssignmentRequestSchema, {
        expectedUpdatedAt: "2026-12-29T10:00:00Z",
        javaRunLimits: { timeLimitMs: 25_000 },
      }),
    ).toBe(true);
    expect(
      Value.Check(UpdateAssignmentRequestSchema, {
        expectedUpdatedAt: "2026-12-29T10:00:00Z",
        javaRunLimits: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(UpdateAssignmentRequestSchema, {
        expectedUpdatedAt: "2026-12-29T10:00:00Z",
        javaRunLimits: { timeLimitMs: 50 },
      }),
    ).toBe(false);

    expect(
      Value.Check(CreateAssignmentRequestSchema, {
        courseId: "1",
        slug: "q1/sortieren",
        title: "Sortieren",
        moduleKind: "java",
        javaRunLimits: { stepBudget: 50_000 },
      }),
    ).toBe(true);

    expect(
      Value.Check(CourseSyncManifestSchema, {
        slug: "q1/sortieren",
        title: "Sortieren",
        module: "java",
        visibility: "department",
        pedagogy: { layer: "core", preset: "practice" },
        runtime: { java: { timeLimitMs: 25_000, stepBudget: 50_000_000 } },
        files: { starterDir: "starter" },
      }),
    ).toBe(true);
  });
});
