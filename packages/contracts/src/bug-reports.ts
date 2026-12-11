import { Type, type Static } from "typebox";
import { DeviceKindSchema } from "./auth.js";
import {
  BugPublicIdSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  UiProfileIdSchema,
  ZoneIdSchema,
} from "./common.js";
import { NativeDiagnosticsSchema } from "./native-bridge.js";
import { StageReproBundleSchema } from "./stage-protocol.js";
import { DiagnosticItemSchema } from "./target-ref.js";

/**
 * Categories for 1-click and 2-second student bug reports.
 */
export const BugCategorySchema = Type.Union([
  Type.Literal("compiler_wrong"),
  Type.Literal("runtime_bug"),
  Type.Literal("editor_ui_ipad"),
  Type.Literal("other"),
  Type.Literal("auto_ice"),
]);
export type BugCategory = Static<typeof BugCategorySchema>;

/**
 * Exam isolation state for bug reports filed during active assessments.
 */
export const BugQuarantineStateSchema = Type.Union([
  Type.Literal("none"),
  Type.Literal("exam_quarantine"),
  Type.Literal("released"),
]);
export type BugQuarantineState = Static<typeof BugQuarantineStateSchema>;

/**
 * Triage and self-healing lifecycle statuses of a deduplicated bug cluster.
 */
export const BugClusterStatusSchema = Type.Union([
  Type.Literal("new"),
  Type.Literal("needs_oracle"),
  Type.Literal("confirmed_engine_bug"),
  Type.Literal("confirmed_ui_bug"),
  Type.Literal("student_code_error"),
  Type.Literal("duplicate"),
  Type.Literal("wontfix"),
  Type.Literal("queued_for_agent"),
  Type.Literal("pr_ready"),
  Type.Literal("fixed_verified"),
]);
export type BugClusterStatus = Static<typeof BugClusterStatusSchema>;

/**
 * All nine differential oracle verdicts comparing the clean-room engine against reference tooling.
 */
export const OracleVerdictSchema = Type.Union([
  Type.Literal("ORACLE_ACCEPTS_ENGINE_REJECTS"),
  Type.Literal("ORACLE_REJECTS_ENGINE_ACCEPTS"),
  Type.Literal("RUNTIME_OUTPUT_DIVERGENCE"),
  Type.Literal("RUNTIME_EXCEPTION_DIVERGENCE"),
  Type.Literal("ENGINE_ICE_OR_TIMEOUT"),
  Type.Literal("BOTH_MATCH"),
  Type.Literal("BOTH_COMPILE_FAIL_SAME_LINE"),
  Type.Literal("ORACLE_UNSUPPORTED_API"),
  Type.Literal("ORACLE_ERROR"),
]);
export type OracleVerdict = Static<typeof OracleVerdictSchema>;

/**
 * Strictly non-PII client environment metadata attached to a bug report.
 */
export const EnvSummarySchema = Type.Object(
  {
    zone: ZoneIdSchema,
    moduleKind: ModuleKindSchema,
    uiProfile: UiProfileIdSchema,
    deviceKind: DeviceKindSchema,
    osFamily: Type.String({ minLength: 1, maxLength: 64 }),
    browserFamily: Type.String({ minLength: 1, maxLength: 64 }),
    viewportWidth: Type.Integer({ minimum: 0 }),
    viewportHeight: Type.Integer({ minimum: 0 }),
    appBuildSha: Type.String({ minLength: 1, maxLength: 64 }),
    nativeDiagnostics: Type.Optional(NativeDiagnosticsSchema),
  },
  { additionalProperties: false },
);
export type EnvSummary = Static<typeof EnvSummarySchema>;

/**
 * Single file entry inside a `ReproBundleV1` relevance slice.
 */
export const ReproBundleFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    content: Type.String(),
  },
  { additionalProperties: false },
);
export type ReproBundleFile = Static<typeof ReproBundleFileSchema>;

/**
 * Minimal, scrubbed reproduction bundle captured with zero overhead for engine and UI bugs.
 */
export const ReproBundleV1Schema = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    moduleKind: ModuleKindSchema,
    files: Type.Array(ReproBundleFileSchema, { maxItems: 30 }),
    diagnostics: Type.Array(DiagnosticItemSchema),
    vmTraceTail: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 20 })),
    prngSeed: Type.Optional(Type.Integer({ minimum: 0, maximum: 0xffffffff })),
    stdinLog: Type.Optional(Type.String({ maxLength: 4096 })),
    stageEventTail: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 50 })),
    stageRepro: Type.Optional(StageReproBundleSchema),
    errorStack: Type.Optional(Type.String({ maxLength: 16384 })),
  },
  { additionalProperties: false },
);
export type ReproBundleV1 = Static<typeof ReproBundleV1Schema>;

/**
 * Request payload for `POST /api/v2/bug-reports` (strictly zero-PII shape).
 */
export const CreateBugReportRequestSchema = Type.Object(
  {
    category: BugCategorySchema,
    summary: Type.Optional(Type.String({ maxLength: 500 })),
    env: EnvSummarySchema,
    reproBundle: ReproBundleV1Schema,
    examMode: Type.Optional(Type.Boolean()),
    fingerprintHint: Type.Optional(Type.String({ maxLength: 128 })),
  },
  { additionalProperties: false },
);
export type CreateBugReportRequest = Static<typeof CreateBugReportRequestSchema>;

/**
 * Response payload for `POST /api/v2/bug-reports`, including the 5-second undo capability.
 */
export const CreateBugReportResponseSchema = Type.Object({
  publicId: BugPublicIdSchema,
  clusterId: Type.String({ minLength: 1 }),
  quarantineState: BugQuarantineStateSchema,
  undoToken: Type.String({ minLength: 1 }),
  undoExpiresAt: IsoUtcTimestampSchema,
});
export type CreateBugReportResponse = Static<typeof CreateBugReportResponseSchema>;

/**
 * Summary of a deduplicated bug cluster displayed in the teacher cockpit and agent triage views.
 */
export const BugClusterSummarySchema = Type.Object({
  clusterId: Type.String({ minLength: 1 }),
  fingerprint: Type.String({ minLength: 1 }),
  status: BugClusterStatusSchema,
  category: BugCategorySchema,
  moduleKind: ModuleKindSchema,
  quarantineState: BugQuarantineStateSchema,
  reportCount: Type.Integer({ minimum: 1 }),
  bestSamplePublicId: BugPublicIdSchema,
  oracleVerdict: Type.Optional(OracleVerdictSchema),
  agentApproved: Type.Boolean(),
  prUrl: Type.Optional(Type.String({ minLength: 1 })),
  firstSeenAt: IsoUtcTimestampSchema,
  lastSeenAt: IsoUtcTimestampSchema,
});
export type BugClusterSummary = Static<typeof BugClusterSummarySchema>;

/**
 * Request payload for triaging a bug cluster from the teacher cockpit or agent API.
 */
export const TriageBugClusterRequestSchema = Type.Object(
  {
    status: Type.Optional(BugClusterStatusSchema),
    oracleVerdict: Type.Optional(OracleVerdictSchema),
    agentApproved: Type.Optional(Type.Boolean()),
    duplicateOfClusterId: Type.Optional(Type.String({ minLength: 1 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: false },
);
export type TriageBugClusterRequest = Static<typeof TriageBugClusterRequestSchema>;
