import { Type, type Static } from "typebox";

/** Default browser wall-clock limit for Java runs ("Ausführen") when a task sets none. */
export const DEFAULT_JAVA_TIME_LIMIT_MS = 10_000 as const;

export const MIN_JAVA_TIME_LIMIT_MS = 100 as const;
export const MAX_JAVA_TIME_LIMIT_MS = 120_000 as const;
export const MIN_JAVA_STEP_BUDGET = 1 as const;
export const MAX_JAVA_STEP_BUDGET = 1_000_000_000 as const;

/**
 * Per-task browser execution limits for Java ("Ausführen" in the Web Worker).
 * Strictly separate from server-side grader limits ("Prüfen"), which never read these fields.
 */
export const JavaRunLimitsSchema = Type.Object(
  {
    /** Maximum wall-clock runtime in milliseconds (100 ms .. 120 s). */
    timeLimitMs: Type.Optional(
      Type.Integer({
        minimum: MIN_JAVA_TIME_LIMIT_MS,
        maximum: MAX_JAVA_TIME_LIMIT_MS,
      }),
    ),
    /** Maximum bytecode instructions per browser run (1 .. 1,000,000,000). */
    stepBudget: Type.Optional(
      Type.Integer({
        minimum: MIN_JAVA_STEP_BUDGET,
        maximum: MAX_JAVA_STEP_BUDGET,
      }),
    ),
  },
  { additionalProperties: false },
);
export type JavaRunLimits = Static<typeof JavaRunLimitsSchema>;

export function isValidJavaTimeLimitMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_JAVA_TIME_LIMIT_MS &&
    value <= MAX_JAVA_TIME_LIMIT_MS
  );
}

export function isValidJavaStepBudget(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_JAVA_STEP_BUDGET &&
    value <= MAX_JAVA_STEP_BUDGET
  );
}

/**
 * Canonical form in fixed key order (`timeLimitMs`, then `stepBudget`), omitting unset or
 * out-of-bounds fields. Returns `undefined` when no custom limit applies (defaults).
 */
export function normalizeJavaRunLimits(
  limits:
    | {
        readonly timeLimitMs?: unknown;
        readonly stepBudget?: unknown;
      }
    | null
    | undefined,
): JavaRunLimits | undefined {
  if (limits === null || limits === undefined) {
    return undefined;
  }
  const timeLimitMs = isValidJavaTimeLimitMs(limits.timeLimitMs) ? limits.timeLimitMs : undefined;
  const stepBudget = isValidJavaStepBudget(limits.stepBudget) ? limits.stepBudget : undefined;
  if (timeLimitMs === undefined && stepBudget === undefined) {
    return undefined;
  }
  return {
    ...(timeLimitMs !== undefined ? { timeLimitMs } : {}),
    ...(stepBudget !== undefined ? { stepBudget } : {}),
  };
}

/** Maps `runtime.java` of an `oide.yaml` task to stored assignment browser run limits. */
export function mapTaskJavaRunLimitsToAssignment(task: {
  readonly module?: string | undefined;
  readonly runtime?:
    | {
        readonly java?:
          | {
              readonly timeLimitMs?: number | undefined;
              readonly stepBudget?: number | undefined;
            }
          | undefined;
      }
    | undefined;
}): JavaRunLimits | undefined {
  if (task.module !== undefined && task.module !== "java") {
    return undefined;
  }
  return normalizeJavaRunLimits(task.runtime?.java);
}
