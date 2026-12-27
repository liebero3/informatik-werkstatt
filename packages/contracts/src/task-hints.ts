import { Type, type Static } from "typebox";

/**
 * One level of the tiered hints of a task. `oide.yaml`, the course API and the stored assignment
 * share this schema.
 */
export const TaskHintSchema = Type.Object({
  /** Order in which learners open the hints. */
  level: Type.Integer({ minimum: 1 }),
  /** Failed checks („Prüfen“) before the hint is handed out; missing means at once. */
  unlockAfterFailedRuns: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
  title: Type.String({ minLength: 1, maxLength: 200 }),
  /** Markdown. */
  body: Type.String({ minLength: 1, maxLength: 20_000 }),
});
export type TaskHint = Static<typeof TaskHintSchema>;

export const MAX_TASK_HINTS = 10;

export const TaskHintsSchema = Type.Array(TaskHintSchema, { maxItems: MAX_TASK_HINTS });

/**
 * What a workspace shows of the hints of its assignment. Texts and titles of locked hints stay on
 * the server.
 */
export const WorkspaceHintsSchema = Type.Object({
  unlocked: TaskHintsSchema,
  lockedCount: Type.Integer({ minimum: 0 }),
  /** Failed checks still missing until the next hint; only present while hints are locked. */
  failedChecksUntilNext: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type WorkspaceHints = Static<typeof WorkspaceHintsSchema>;

/**
 * Stored form: sorted by level, numbered 1, 2, 3, … without gaps or duplicates, and in a fixed key
 * order, so equal hints always compare equal.
 */
export function normalizeTaskHints(hints: readonly TaskHint[]): TaskHint[] {
  return [...hints]
    .sort((a, b) => a.level - b.level)
    .map(({ unlockAfterFailedRuns = 0, title, body }, index) => ({
      level: index + 1,
      ...(unlockAfterFailedRuns > 0 ? { unlockAfterFailedRuns } : {}),
      title: title.trim(),
      body,
    }));
}

/** Maps the `hints` of an `oide.yaml` task to `AssignmentInput.hints`. */
export function mapTaskHintsToAssignment(task: {
  readonly hints?: readonly TaskHint[] | undefined;
}): TaskHint[] {
  return normalizeTaskHints(task.hints ?? []);
}
