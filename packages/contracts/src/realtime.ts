import { Type, type Static } from "typebox";
import {
  BugCategorySchema,
  BugClusterStatusSchema,
  BugQuarantineStateSchema,
} from "./bug-reports.js";
import {
  BugPublicIdSchema,
  IsoUtcTimestampSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Allowed `fetch`-SSE 2.0 subscription topic patterns.
 */
export const REALTIME_TOPIC_PATTERN =
  "^(?:user|workspace|course|exam|beamer):[A-Za-z0-9._-]+$" as const;

export const RealtimeTopicSchema = Type.String({
  pattern: REALTIME_TOPIC_PATTERN,
});
export type RealtimeTopic = Static<typeof RealtimeTopicSchema>;

/**
 * Exam lifecycle states communicated over realtime SSE streams.
 */
export const ExamLifecycleStateSchema = Type.Union([
  Type.Literal("preparing"),
  Type.Literal("running"),
  Type.Literal("collecting"),
  Type.Literal("closed"),
  Type.Literal("archived"),
]);
export type ExamLifecycleState = Static<typeof ExamLifecycleStateSchema>;

/**
 * Reasons why an active SSE stream was evicted by the server.
 */
export const StreamEvictionReasonSchema = Type.Union([
  Type.Literal("lru_limit"),
  Type.Literal("session_revoked"),
  Type.Literal("server_shutdown"),
]);
export type StreamEvictionReason = Static<typeof StreamEvictionReasonSchema>;

/**
 * Discriminated union of all `fetch`-SSE 2.0 domain events.
 */
export const RealtimeEventSchema = Type.Union([
  Type.Object({
    type: Type.Literal("workspace.saved"),
    workspaceId: Type.String({ minLength: 1 }),
    fileId: Type.String({ minLength: 1 }),
    version: Type.Integer({ minimum: 0 }),
    contentSha256: Sha256HexSchema,
    clientSessionId: Type.Optional(Type.String({ minLength: 1 })),
  }),
  Type.Object(
    {
      type: Type.Literal("beamer.optout"),
      workspaceId: Type.String({ minLength: 1 }),
      slotId: Type.Optional(Type.String({ minLength: 1 })),
      optedOut: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("beamer.snapshot"),
      courseId: Type.String({ minLength: 1 }),
      slotId: Type.String({ minLength: 1 }),
      anonymousLabel: Type.String({ minLength: 1 }),
      updatedAt: IsoUtcTimestampSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object({
    type: Type.Literal("exam.state"),
    examId: Type.String({ minLength: 1 }),
    state: ExamLifecycleStateSchema,
    endsAt: Type.Optional(IsoUtcTimestampSchema),
  }),
  Type.Object({
    type: Type.Literal("exam.quarantine_alert"),
    examId: Type.String({ minLength: 1 }),
    examAttemptId: Type.String({ minLength: 1 }),
    bugPublicId: BugPublicIdSchema,
    category: BugCategorySchema,
  }),
  Type.Object({
    type: Type.Literal("bug.created"),
    publicId: BugPublicIdSchema,
    clusterId: Type.String({ minLength: 1 }),
    category: BugCategorySchema,
    quarantineState: BugQuarantineStateSchema,
  }),
  Type.Object({
    type: Type.Literal("bug.status"),
    clusterId: Type.String({ minLength: 1 }),
    status: BugClusterStatusSchema,
    publicId: Type.Optional(BugPublicIdSchema),
  }),
  Type.Object({
    type: Type.Literal("server.draining"),
    retryAfterMs: Type.Integer({ minimum: 0 }),
    reason: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal("stream.evicted"),
    reason: StreamEvictionReasonSchema,
  }),
]);
export type RealtimeEvent = Static<typeof RealtimeEventSchema>;

/**
 * Event name union matching `RealtimeEvent["type"]`.
 */
export const RealtimeEventTypeSchema = Type.Union([
  Type.Literal("workspace.saved"),
  Type.Literal("beamer.optout"),
  Type.Literal("beamer.snapshot"),
  Type.Literal("exam.state"),
  Type.Literal("exam.quarantine_alert"),
  Type.Literal("bug.created"),
  Type.Literal("bug.status"),
  Type.Literal("server.draining"),
  Type.Literal("stream.evicted"),
]);
export type RealtimeEventType = Static<typeof RealtimeEventTypeSchema>;

/**
 * Wire envelope for a single SSE event with monotonic ID for `Last-Event-ID` replay.
 */
export const RealtimeEnvelopeSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  event: RealtimeEventTypeSchema,
  ts: IsoUtcTimestampSchema,
  data: RealtimeEventSchema,
});
export type RealtimeEnvelope = Static<typeof RealtimeEnvelopeSchema>;
