import { Type, type Static } from "typebox";
import { ModuleKindSchema } from "./common.js";
import { DiagnosticItemSchema, TargetRefV1Schema } from "./target-ref.js";

/**
 * All eight forensic pointer/reference incident kinds detected by the time-travel camera.
 */
export const PointerIncidentKindSchema = Type.Union([
  Type.Literal("ORPHANED_SUBCHAIN"),
  Type.Literal("DESTRUCTIVE_TRAVERSAL"),
  Type.Literal("NULL_DEREF_IMMINENT"),
  Type.Literal("ALIASING_MUTATION"),
  Type.Literal("CYCLE_DETECTED"),
  Type.Literal("DANGLING_TAIL_OR_HEAD"),
  Type.Literal("STRING_IDENTITY_TRAP"),
  Type.Literal("ARRAY_OOB"),
]);
export type PointerIncidentKind = Static<typeof PointerIncidentKindSchema>;

/**
 * Forensic incident captured during execution tracing.
 */
export const PointerIncidentSchema = Type.Object({
  kind: PointerIncidentKindSchema,
  stepIndex: Type.Integer({ minimum: 0 }),
  messageDe: Type.String({ minLength: 1 }),
  hintDe: Type.Optional(Type.String()),
  targetRef: Type.Optional(TargetRefV1Schema),
  involvedObjectIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});
export type PointerIncident = Static<typeof PointerIncidentSchema>;

/**
 * Single stack frame within a reconstructed time-travel trace snapshot.
 */
export const TraceCallFrameSchema = Type.Object({
  functionName: Type.String({ minLength: 1 }),
  targetRef: Type.Optional(TargetRefV1Schema),
  locals: Type.Record(Type.String(), Type.Unknown()),
});
export type TraceCallFrame = Static<typeof TraceCallFrameSchema>;

/**
 * Reconstructed execution trace frame rendered by the unified Zone E time-travel scrubber.
 */
export const TraceFrameSchema = Type.Object({
  stepIndex: Type.Integer({ minimum: 0 }),
  targetRef: TargetRefV1Schema,
  callStack: Type.Array(TraceCallFrameSchema),
  stageSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  stdoutDelta: Type.Optional(Type.String()),
  incidents: Type.Optional(Type.Array(PointerIncidentSchema)),
});
export type TraceFrame = Static<typeof TraceFrameSchema>;

/**
 * Compact delta or keyframe emitted by worker execution runtimes into the ring buffer.
 */
export const ExecutionFrameDeltaSchema = Type.Object({
  stepIndex: Type.Integer({ minimum: 0 }),
  isKeyframe: Type.Boolean(),
  targetRef: TargetRefV1Schema,
  changedLocals: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  heapDelta: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  stageSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  stdoutDelta: Type.Optional(Type.String()),
  incidents: Type.Optional(Type.Array(PointerIncidentSchema)),
});
export type ExecutionFrameDelta = Static<typeof ExecutionFrameDeltaSchema>;

/**
 * In-memory file payload passed to execution runtimes, graders, and language services.
 */
export const RuntimeSourceFileSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  content: Type.String(),
});
export type RuntimeSourceFile = Static<typeof RuntimeSourceFileSchema>;

/**
 * Request payload for executing student code in a browser worker or headless runtime.
 */
export const RuntimeRunRequestSchema = Type.Object({
  runId: Type.String({ minLength: 1 }),
  moduleKind: ModuleKindSchema,
  files: Type.Array(RuntimeSourceFileSchema),
  entryPoint: Type.Optional(Type.String({ minLength: 1 })),
  stdin: Type.Optional(Type.String()),
  prngSeed: Type.Optional(Type.Integer({ minimum: 0, maximum: 0xffffffff })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  enableTrace: Type.Optional(Type.Boolean()),
});
export type RuntimeRunRequest = Static<typeof RuntimeRunRequestSchema>;

/**
 * Terminal execution status returned by a runtime port.
 */
export const RuntimeRunStatusSchema = Type.Union([
  Type.Literal("ok"),
  Type.Literal("compile_error"),
  Type.Literal("runtime_error"),
  Type.Literal("timeout"),
  Type.Literal("cancelled"),
  Type.Literal("internal_error"),
]);
export type RuntimeRunStatus = Static<typeof RuntimeRunStatusSchema>;

/**
 * Result payload returned by an execution runtime port.
 */
export const RuntimeRunResultSchema = Type.Object({
  runId: Type.String({ minLength: 1 }),
  status: RuntimeRunStatusSchema,
  stdout: Type.String(),
  stderr: Type.String(),
  durationMs: Type.Number({ minimum: 0 }),
  diagnostics: Type.Array(DiagnosticItemSchema),
  traceFrames: Type.Optional(Type.Array(TraceFrameSchema)),
  incidents: Type.Optional(Type.Array(PointerIncidentSchema)),
  errorStack: Type.Optional(Type.String()),
});
export type RuntimeRunResult = Static<typeof RuntimeRunResultSchema>;

/**
 * Outcome of a single automated grader test case.
 */
export const GraderTestCaseResultSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  tier: Type.String({ minLength: 1 }),
  passed: Type.Boolean(),
  messageDe: Type.Optional(Type.String()),
  durationMs: Type.Number({ minimum: 0 }),
  targetRef: Type.Optional(TargetRefV1Schema),
});
export type GraderTestCaseResult = Static<typeof GraderTestCaseResultSchema>;

/**
 * Request payload for grading a submission against visible and/or hidden test suites.
 */
export const GraderRequestSchema = Type.Object({
  moduleKind: ModuleKindSchema,
  submissionFiles: Type.Array(RuntimeSourceFileSchema),
  testFiles: Type.Array(RuntimeSourceFileSchema),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  prngSeed: Type.Optional(Type.Integer({ minimum: 0, maximum: 0xffffffff })),
  includeHidden: Type.Optional(Type.Boolean()),
});
export type GraderRequest = Static<typeof GraderRequestSchema>;

/**
 * Aggregated result returned by a grader engine port.
 */
export const GraderResultSchema = Type.Object({
  passed: Type.Boolean(),
  score: Type.Number({ minimum: 0, maximum: 1 }),
  durationMs: Type.Number({ minimum: 0 }),
  diagnostics: Type.Array(DiagnosticItemSchema),
  testCases: Type.Array(GraderTestCaseResultSchema),
  stdout: Type.Optional(Type.String()),
  stderr: Type.Optional(Type.String()),
});
export type GraderResult = Static<typeof GraderResultSchema>;

/**
 * Completion suggestion returned by a module language service.
 */
export interface LanguageCompletionItem {
  readonly label: string;
  readonly detail?: string;
  readonly documentationDe?: string;
  readonly insertText?: string;
}

/**
 * Port for executing code and optionally streaming execution trace deltas.
 */
export interface ExecutionRuntimePort {
  readonly moduleKind: Static<typeof ModuleKindSchema>;
  run(request: RuntimeRunRequest, signal?: AbortSignal): Promise<RuntimeRunResult>;
  dispose?(): Promise<void> | void;
}

/**
 * Port for isolated, deterministic grading engines (Node 26 worker or in-process verify).
 */
export interface GraderEnginePort {
  readonly moduleKind: Static<typeof ModuleKindSchema>;
  grade(request: GraderRequest, signal?: AbortSignal): Promise<GraderResult>;
}

/**
 * Port for module-specific diagnostics, completions, and formatting in `@oide/editor-cm6`.
 */
export interface LanguageServicePort {
  readonly moduleKind: Static<typeof ModuleKindSchema>;
  analyze(files: readonly RuntimeSourceFile[]): Promise<readonly Static<typeof DiagnosticItemSchema>[]>;
  complete?(
    files: readonly RuntimeSourceFile[],
    filePath: string,
    line: number,
    col: number,
  ): Promise<readonly LanguageCompletionItem[]>;
}
