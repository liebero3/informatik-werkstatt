import { Type, type Static } from "typebox";
import {
  BLOCKS_TOOLBOX_PROFILES,
  BlocksProcedureModeSchema,
  BlocksRuntimeConfigSchema,
  BlocksToolboxProfileSchema,
  type BlocksProcedureMode,
  type BlocksRuntimeConfig,
  type BlocksToolboxProfile,
} from "./blocks-runtime.js";
import {
  CanonicalSlugSchema,
  ModuleKindSchema,
  PedagogicalPresetSchema,
} from "./common.js";
import { TaskHintsSchema } from "./task-hints.js";

export {
  BLOCKS_TOOLBOX_PROFILES,
  BlocksProcedureModeSchema,
  BlocksRuntimeConfigSchema,
  BlocksToolboxProfileSchema,
  type BlocksProcedureMode,
  type BlocksRuntimeConfig,
  type BlocksToolboxProfile,
};

/**
 * API version literal for all Course-as-Code YAML manifests.
 */
export const OIDE_YAML_API_VERSION = "oide.dev/v1" as const;

/**
 * Single lowercase DNS-label-style slug segment (e.g. `q1-lds`, `arztpraxis-db`, `block-02-queue`).
 */
export const SINGLE_SEGMENT_SLUG_PATTERN =
  "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$" as const;

export const SingleSegmentSlugSchema = Type.String({
  pattern: SINGLE_SEGMENT_SLUG_PATTERN,
  minLength: 1,
  maxLength: 63,
});
export type SingleSegmentSlug = Static<typeof SingleSegmentSlugSchema>;

/**
 * Task visibility scopes in `oide.yaml`.
 */
export const TaskVisibilitySchema = Type.Union([
  Type.Literal("private"),
  Type.Literal("exam_vault"),
  Type.Literal("department"),
  Type.Literal("school"),
  Type.Literal("embed_public"),
]);
export type TaskVisibility = Static<typeof TaskVisibilitySchema>;

/**
 * Copyright and material scope classification for tasks.
 */
export const MaterialScopeSchema = Type.Union([
  Type.Literal("oer"),
  Type.Literal("urhg_60a"),
  Type.Literal("school_internal"),
]);
export type MaterialScope = Static<typeof MaterialScopeSchema>;

/**
 * Pedagogical layer of an atomic task within an instructional sequence.
 */
export const PedagogyLayerSchema = Type.Union([
  Type.Literal("intro"),
  Type.Literal("worked_example"),
  Type.Literal("core"),
  Type.Literal("checkpoint"),
  Type.Literal("remediation"),
  Type.Literal("extension"),
  Type.Literal("project"),
  Type.Literal("exam"),
]);
export type PedagogyLayer = Static<typeof PedagogyLayerSchema>;

/**
 * Supported automated test runners in `oide.yaml`.
 */
export const TaskTestRunnerSchema = Type.Union([
  Type.Literal("junit5"),
  Type.Literal("sql-equivalence"),
  Type.Literal("automata-equivalence"),
  Type.Literal("blocks-world-replay"),
  Type.Literal("pytest"),
  Type.Literal("web-harness"),
]);
export type TaskTestRunner = Static<typeof TaskTestRunnerSchema>;

/**
 * Grade band classification for `oide-course.yaml`.
 */
export const GradeBandSchema = Type.Union([
  Type.Literal("sek1_56"),
  Type.Literal("sek1_710"),
  Type.Literal("sek2"),
  Type.Literal("ag"),
  Type.Literal("other"),
]);
export type GradeBand = Static<typeof GradeBandSchema>;

/**
 * Standalone dock visibility mode aligned with `courses.standalone_mode` in `001_init.sql`.
 */
export const StandaloneDockModeSchema = Type.Union([
  Type.Literal("full"),
  Type.Literal("companion"),
  Type.Literal("hidden"),
]);
export type StandaloneDockMode = Static<typeof StandaloneDockModeSchema>;

/**
 * Atomic task manifest schema (`oide.yaml`, `apiVersion: oide.dev/v1`, `kind: Task`).
 */
export const OideTaskYamlV1Schema = Type.Object({
  apiVersion: Type.Literal(OIDE_YAML_API_VERSION),
  kind: Type.Literal("Task"),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  module: ModuleKindSchema,
  visibility: TaskVisibilitySchema,
  materialScope: MaterialScopeSchema,
  license: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  pedagogy: Type.Object({
    layer: PedagogyLayerSchema,
    competencies: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    estimatedMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
    preset: PedagogicalPresetSchema,
    aiPolicy: Type.Optional(Type.String()),
    plenumGuideQuestion: Type.Optional(Type.String()),
    expectedApproaches: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    typicalMisconceptions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  }),
  runtime: Type.Optional(
    Type.Object({
      java: Type.Optional(
        Type.Object({
          profile: Type.String({ minLength: 1 }),
          libraries: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          mainClass: Type.Optional(Type.String({ minLength: 1 })),
          autoSemicolons: Type.Optional(Type.Boolean()),
        }),
      ),
      sql: Type.Optional(
        Type.Object({
          databaseSlug: Type.Union([SingleSegmentSlugSchema, CanonicalSlugSchema]),
          readOnly: Type.Optional(Type.Boolean()),
        }),
      ),
      python: Type.Optional(
        Type.Object({
          packages: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          entryFile: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      web: Type.Optional(
        Type.Object({
          entryHtml: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      blocks: Type.Optional(BlocksRuntimeConfigSchema),
    }),
  ),
  files: Type.Object({
    statement: Type.Optional(Type.String({ minLength: 1 })),
    starterDir: Type.String({ minLength: 1 }),
    solutionDir: Type.Optional(Type.String({ minLength: 1 })),
    lockedRegions: Type.Optional(
      Type.Object({
        mode: Type.Union([Type.Literal("markers"), Type.Literal("none")]),
      }),
    ),
  }),
  testing: Type.Optional(
    Type.Object({
      runner: TaskTestRunnerSchema,
      timeoutMs: Type.Optional(Type.Integer({ minimum: 100 })),
      tiers: Type.Array(
        Type.Object({
          name: Type.String({ minLength: 1 }),
          dir: Type.String({ minLength: 1 }),
          visibleToStudents: Type.Boolean(),
          weight: Type.Number({ minimum: 0, maximum: 1 }),
        }),
      ),
      misconceptionChecks: Type.Optional(
        Type.Array(
          Type.Object({
            dir: Type.String({ minLength: 1 }),
            mustFailTier: Type.String({ minLength: 1 }),
          }),
        ),
      ),
    }),
  ),
  hints: Type.Optional(TaskHintsSchema),
  exam: Type.Optional(
    Type.Object({
      mode: Type.Union([
        Type.Literal("test"),
        Type.Literal("exam"),
        Type.Literal("modification"),
      ]),
      durationMinutes: Type.Integer({ minimum: 1 }),
      variantBDir: Type.Optional(Type.String({ minLength: 1 })),
      requireAppAttest: Type.Optional(
        Type.Union([
          Type.Literal("required"),
          Type.Literal("optional"),
          Type.Literal("disabled"),
        ]),
      ),
    }),
  ),
  embed: Type.Optional(
    Type.Object({
      publish: Type.Boolean(),
    }),
  ),
});
export type OideTaskYamlV1 = Static<typeof OideTaskYamlV1Schema>;

/**
 * Course composition manifest schema (`oide-course.yaml`, `apiVersion: oide.dev/v1`, `kind: Course`).
 */
export const OideCourseYamlV1Schema = Type.Object({
  apiVersion: Type.Literal(OIDE_YAML_API_VERSION),
  kind: Type.Literal("Course"),
  namespace: SingleSegmentSlugSchema,
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  schoolYear: Type.String({ minLength: 4, maxLength: 32 }),
  gradeBand: GradeBandSchema,
  databases: Type.Optional(
    Type.Array(
      Type.Object({
        slug: SingleSegmentSlugSchema,
        sqlSeed: Type.String({ minLength: 1 }),
        checkSqlSeed: Type.Optional(Type.String({ minLength: 1 })),
        embedPublic: Type.Optional(Type.Boolean()),
      }),
    ),
  ),
  blocks: Type.Array(
    Type.Object({
      slug: SingleSegmentSlugSchema,
      title: Type.String({ minLength: 1 }),
      goals: Type.Optional(Type.String({ minLength: 1 })),
      tasks: Type.Array(
        Type.Object({
          path: Type.String({ minLength: 1 }),
          continueFromSlug: Type.Optional(CanonicalSlugSchema),
        }),
      ),
    }),
  ),
  docks: Type.Optional(
    Type.Object({
      standalone: Type.Optional(
        Type.Object({
          oidcGroup: Type.Optional(Type.String({ minLength: 1 })),
          mode: Type.Optional(StandaloneDockModeSchema),
        }),
      ),
      moodle: Type.Optional(
        Type.Object({
          ltiVersion: Type.Optional(Type.Union([Type.Literal("1.3"), Type.Literal("1.1")])),
          openExamsInNewWindow: Type.Optional(Type.Boolean()),
        }),
      ),
    }),
  ),
});
export type OideCourseYamlV1 = Static<typeof OideCourseYamlV1Schema>;

/**
 * Semantic safety violation reported by `validateOideTaskInvariants`.
 */
export interface OideTaskInvariantViolation {
  readonly code:
    | "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_VAULT"
    | "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_LAYER"
    | "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_PRESET"
    | "EMBED_PUBLISH_FORBIDDEN_WITH_EXAM_CONFIG"
    | "EXAM_PUBLIC_VISIBILITY_FORBIDDEN"
    | "URHG_60A_PUBLIC_VISIBILITY_FORBIDDEN"
    | "OER_LICENSE_REQUIRED";
  readonly message: string;
}

/**
 * Enforces cross-field safety and licensing invariants on a parsed `OideTaskYamlV1` manifest.
 */
export function validateOideTaskInvariants(
  task: OideTaskYamlV1,
): readonly OideTaskInvariantViolation[] {
  const violations: OideTaskInvariantViolation[] = [];

  if (task.embed?.publish === true) {
    if (task.visibility === "exam_vault") {
      violations.push({
        code: "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_VAULT",
        message: "embed.publish must not be true when visibility is 'exam_vault'.",
      });
    }
    if (task.pedagogy.layer === "exam") {
      violations.push({
        code: "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_LAYER",
        message: "embed.publish must not be true when pedagogy.layer is 'exam'.",
      });
    }
    if (task.pedagogy.preset === "exam") {
      violations.push({
        code: "EMBED_PUBLISH_FORBIDDEN_IN_EXAM_PRESET",
        message: "embed.publish must not be true when pedagogy.preset is 'exam'.",
      });
    }
    if (task.exam !== undefined) {
      violations.push({
        code: "EMBED_PUBLISH_FORBIDDEN_WITH_EXAM_CONFIG",
        message: "embed.publish must not be true when an exam configuration block is present.",
      });
    }
  }

  if (
    task.visibility === "embed_public" &&
    (task.pedagogy.layer === "exam" ||
      task.pedagogy.preset === "exam" ||
      task.exam !== undefined)
  ) {
    violations.push({
      code: "EXAM_PUBLIC_VISIBILITY_FORBIDDEN",
      message:
        "visibility must not be 'embed_public' for exam tasks (layer 'exam', preset 'exam', or exam block).",
    });
  }

  if (task.visibility === "embed_public" && task.materialScope === "urhg_60a") {
    violations.push({
      code: "URHG_60A_PUBLIC_VISIBILITY_FORBIDDEN",
      message: "visibility must not be 'embed_public' when materialScope is 'urhg_60a'.",
    });
  }

  if (task.materialScope === "oer" && (!task.license || task.license.trim().length === 0)) {
    violations.push({
      code: "OER_LICENSE_REQUIRED",
      message: "license is required when materialScope is 'oer'.",
    });
  }

  return violations;
}

/**
 * Directed continuation edge between a task and the upstream task it continues from.
 */
export interface ContinueFromEdge {
  readonly taskSlug: string;
  readonly continueFromSlug?: string;
}

/**
 * Violation reported by `validateContinueFromDag` or `validateOideCourseInvariants`.
 */
export interface OideCourseInvariantViolation {
  readonly code:
    | "DUPLICATE_DATABASE_SLUG"
    | "DUPLICATE_BLOCK_SLUG"
    | "DUPLICATE_TASK_PATH"
    | "CONTINUE_FROM_SELF_REFERENCE"
    | "CONTINUE_FROM_CYCLE";
  readonly message: string;
}

/**
 * Validates that a set of `continueFromSlug` dependencies forms a cycle-free DAG
 * with no self-references.
 */
export function validateContinueFromDag(
  edges: readonly ContinueFromEdge[],
): readonly OideCourseInvariantViolation[] {
  const violations: OideCourseInvariantViolation[] = [];
  const adjacency = new Map<string, string>();

  for (const edge of edges) {
    if (edge.continueFromSlug === undefined) {
      continue;
    }
    if (edge.continueFromSlug === edge.taskSlug) {
      violations.push({
        code: "CONTINUE_FROM_SELF_REFERENCE",
        message: `Task '${edge.taskSlug}' cannot continue from itself.`,
      });
      continue;
    }
    adjacency.set(edge.taskSlug, edge.continueFromSlug);
  }

  // 0 = unvisited, 1 = visiting (on current recursion stack), 2 = visited
  const state = new Map<string, 0 | 1 | 2>();
  const reportedCycles = new Set<string>();

  for (const startNode of adjacency.keys()) {
    if (state.get(startNode) === 2) {
      continue;
    }
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let current: string | undefined = startNode;

    while (current !== undefined) {
      const currentState = state.get(current) ?? 0;
      if (currentState === 2) {
        break;
      }
      if (currentState === 1) {
        const cycleStart = pathIndex.get(current) ?? 0;
        const cycleNodes = [...path.slice(cycleStart), current];
        const canonicalKey = [...cycleNodes.slice(0, -1)].sort().join("|");
        if (!reportedCycles.has(canonicalKey)) {
          reportedCycles.add(canonicalKey);
          violations.push({
            code: "CONTINUE_FROM_CYCLE",
            message: `Cycle detected in continueFromSlug chain: ${cycleNodes.join(" -> ")}.`,
          });
        }
        break;
      }
      state.set(current, 1);
      pathIndex.set(current, path.length);
      path.push(current);
      current = adjacency.get(current);
    }

    for (const node of path) {
      state.set(node, 2);
    }
  }

  return violations;
}

/**
 * Enforces uniqueness and DAG invariants on a parsed `OideCourseYamlV1` manifest.
 * When `taskSlugByPath` is supplied, also verifies the `continueFromSlug` graph for
 * self-references and cycles.
 */
export function validateOideCourseInvariants(
  course: OideCourseYamlV1,
  taskSlugByPath?: ReadonlyMap<string, string>,
): readonly OideCourseInvariantViolation[] {
  const violations: OideCourseInvariantViolation[] = [];

  const seenDbSlugs = new Set<string>();
  for (const db of course.databases ?? []) {
    if (seenDbSlugs.has(db.slug)) {
      violations.push({
        code: "DUPLICATE_DATABASE_SLUG",
        message: `Duplicate database slug '${db.slug}' in course '${course.slug}'.`,
      });
    } else {
      seenDbSlugs.add(db.slug);
    }
  }

  const seenBlockSlugs = new Set<string>();
  const seenTaskPaths = new Set<string>();
  const edges: ContinueFromEdge[] = [];

  for (const block of course.blocks) {
    if (seenBlockSlugs.has(block.slug)) {
      violations.push({
        code: "DUPLICATE_BLOCK_SLUG",
        message: `Duplicate block slug '${block.slug}' in course '${course.slug}'.`,
      });
    } else {
      seenBlockSlugs.add(block.slug);
    }

    for (const taskEntry of block.tasks) {
      if (seenTaskPaths.has(taskEntry.path)) {
        violations.push({
          code: "DUPLICATE_TASK_PATH",
          message: `Duplicate task path '${taskEntry.path}' in course '${course.slug}'.`,
        });
      } else {
        seenTaskPaths.add(taskEntry.path);
      }

      if (taskEntry.continueFromSlug !== undefined && taskSlugByPath !== undefined) {
        const resolvedSlug = taskSlugByPath.get(taskEntry.path);
        if (resolvedSlug !== undefined) {
          edges.push({
            taskSlug: resolvedSlug,
            continueFromSlug: taskEntry.continueFromSlug,
          });
        }
      }
    }
  }

  if (edges.length > 0) {
    violations.push(...validateContinueFromDag(edges));
  }

  return violations;
}
