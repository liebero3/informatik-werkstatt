import { Type, type Static } from "typebox";
import {
  CanonicalSlugSchema,
  ModuleKindSchema,
  PedagogicalPresetSchema,
} from "./common.js";

/**
 * API version literal for all Course-as-Code YAML manifests.
 */
export const OIDE_YAML_API_VERSION = "oide.dev/v1" as const;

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
          databaseSlug: Type.String({ minLength: 1 }),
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
      blocks: Type.Optional(
        Type.Object({
          toolboxProfile: Type.Optional(Type.String({ minLength: 1 })),
          maxBlocks: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
      ),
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
  hints: Type.Optional(
    Type.Array(
      Type.Object({
        level: Type.Integer({ minimum: 1 }),
        unlockAfterFailedRuns: Type.Optional(Type.Integer({ minimum: 0 })),
        title: Type.String({ minLength: 1 }),
        body: Type.String({ minLength: 1 }),
      }),
    ),
  ),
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
  namespace: Type.String({
    pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$",
    minLength: 1,
    maxLength: 63,
  }),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  schoolYear: Type.String({ minLength: 4, maxLength: 32 }),
  gradeBand: GradeBandSchema,
  databases: Type.Optional(
    Type.Array(
      Type.Object({
        slug: Type.String({ minLength: 1, maxLength: 128 }),
        sqlSeed: Type.String({ minLength: 1 }),
        checkSqlSeed: Type.Optional(Type.String({ minLength: 1 })),
        embedPublic: Type.Optional(Type.Boolean()),
      }),
    ),
  ),
  blocks: Type.Array(
    Type.Object({
      slug: Type.String({ minLength: 1, maxLength: 128 }),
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
          mode: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("readonly")])),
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
    | "EXAM_PUBLIC_VISIBILITY_FORBIDDEN"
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
  }

  if (task.pedagogy.layer === "exam" && task.visibility === "embed_public") {
    violations.push({
      code: "EXAM_PUBLIC_VISIBILITY_FORBIDDEN",
      message: "visibility must not be 'embed_public' when pedagogy.layer is 'exam'.",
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
