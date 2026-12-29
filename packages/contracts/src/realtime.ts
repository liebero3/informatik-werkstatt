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

/** Largest file that can be edited together. */
export const COLLAB_DOC_MAX_BYTES = 262_144 as const;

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
 * Role of a participant inside a realtime collaborative editing session.
 */
export const CollabRoleSchema = Type.Union([
  Type.Literal("driver"),
  Type.Literal("navigator"),
  Type.Literal("teacher_guest"),
]);
export type CollabRole = Static<typeof CollabRoleSchema>;

/**
 * Active participant metadata in a collaborative workspace session.
 */
export const CollabParticipantSchema = Type.Object(
  {
    userId: Type.String({ minLength: 1 }),
    displayName: Type.String({ minLength: 1 }),
    role: CollabRoleSchema,
    colorSlot: Type.Integer({ minimum: 0, maximum: 7 }),
    joinedAt: IsoUtcTimestampSchema,
  },
  { additionalProperties: false },
);
export type CollabParticipant = Static<typeof CollabParticipantSchema>;

/**
 * Serialized CodeMirror 6 `ChangeSet.toJSON()` payload:
 * - integer `n >= 0`: retain `n` UTF-16 code units
 * - array `[deleteLen, ...insertedLines]`: delete `deleteLen` and insert `insertedLines.join("\n")`
 * Bounded to prevent operational-transform DoS payloads.
 */
export const CollabChangeSetJsonSchema = Type.Array(
  Type.Union([
    Type.Integer({ minimum: 0 }),
    Type.Array(
      Type.Union([
        Type.Integer({ minimum: 0 }),
        Type.String({ maxLength: COLLAB_DOC_MAX_BYTES }),
      ]),
      // The deleted length and as many lines as the largest document can have.
      { minItems: 1, maxItems: COLLAB_DOC_MAX_BYTES + 2 },
    ),
  ]),
  { maxItems: 512 },
);
export type CollabChangeSetJson = Static<typeof CollabChangeSetJsonSchema>;

/**
 * A change of a file. `clientId` names the page and the number of the edit it ends with.
 */
export const CollabSerializedUpdateSchema = Type.Object(
  {
    clientId: Type.String({ minLength: 1, maxLength: 64 }),
    changes: CollabChangeSetJsonSchema,
  },
  { additionalProperties: false },
);
export type CollabSerializedUpdate = Static<typeof CollabSerializedUpdateSchema>;

export const COLLAB_SESSION_NOTE_MAX_LENGTH = 160 as const;

/** One request may carry this many updates; somebody who typed offline sends several requests. */
export const COLLAB_MAX_UPDATES_PER_PUSH = 256 as const;

/**
 * Active pending keyboard-handover request inside a collaborative session.
 */
export const CollabHandoverRequestStateSchema = Type.Object(
  {
    requesterUserId: Type.String({ minLength: 1 }),
    requesterDisplayName: Type.String({ minLength: 1 }),
    requestedAt: IsoUtcTimestampSchema,
  },
  { additionalProperties: false },
);
export type CollabHandoverRequestState = Static<
  typeof CollabHandoverRequestStateSchema
>;

export const CollabHandoverStatusSchema = Type.Union([
  Type.Literal("requested"),
  Type.Literal("accepted"),
  Type.Literal("declined"),
  Type.Literal("cancelled"),
]);
export type CollabHandoverStatus = Static<typeof CollabHandoverStatusSchema>;

export const CollabHandoverRespondRequestSchema = Type.Object(
  {
    accept: Type.Boolean(),
    requesterUserId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type CollabHandoverRespondRequest = Static<
  typeof CollabHandoverRespondRequestSchema
>;

export const CollabHandoverResponseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    status: CollabHandoverStatusSchema,
    pendingHandover: Type.Optional(CollabHandoverRequestStateSchema),
    resolvedByUserId: Type.Optional(Type.String({ minLength: 1 })),
    newDriverUserId: Type.Optional(Type.String({ minLength: 1 })),
    participants: Type.Array(CollabParticipantSchema),
  },
  { additionalProperties: false },
);
export type CollabHandoverResponse = Static<
  typeof CollabHandoverResponseSchema
>;

export const CollabSessionNoteRequestSchema = Type.Object(
  {
    note: Type.String({ maxLength: COLLAB_SESSION_NOTE_MAX_LENGTH }),
  },
  { additionalProperties: false },
);
export type CollabSessionNoteRequest = Static<
  typeof CollabSessionNoteRequestSchema
>;

export const CollabSessionNoteResponseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    note: Type.String({ maxLength: COLLAB_SESSION_NOTE_MAX_LENGTH }),
    updatedByUserId: Type.String({ minLength: 1 }),
    updatedByDisplayName: Type.String({ minLength: 1 }),
    updatedAt: IsoUtcTimestampSchema,
  },
  { additionalProperties: false },
);
export type CollabSessionNoteResponse = Static<
  typeof CollabSessionNoteResponseSchema
>;

export const CollabJoinRequestSchema = Type.Object(
  {
    preferredRole: Type.Optional(
      Type.Union([Type.Literal("driver"), Type.Literal("navigator")]),
    ),
  },
  { additionalProperties: false },
);
export type CollabJoinRequest = Static<typeof CollabJoinRequestSchema>;

export const CollabJoinResponseSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }),
  role: CollabRoleSchema,
  colorSlot: Type.Integer({ minimum: 0, maximum: 7 }),
  participants: Type.Array(CollabParticipantSchema),
  hasTeacherGuest: Type.Boolean(),
  pendingHandover: Type.Optional(CollabHandoverRequestStateSchema),
  sessionNote: Type.Optional(
    Type.String({ maxLength: COLLAB_SESSION_NOTE_MAX_LENGTH }),
  ),
});
export type CollabJoinResponse = Static<typeof CollabJoinResponseSchema>;

export const CollabLeaveResponseSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }),
  left: Type.Boolean(),
  participants: Type.Array(CollabParticipantSchema),
});
export type CollabLeaveResponse = Static<typeof CollabLeaveResponseSchema>;

export const CollabRoleUpdateRequestSchema = Type.Object(
  {
    targetUserId: Type.String({ minLength: 1 }),
    role: Type.Union([Type.Literal("driver"), Type.Literal("navigator")]),
  },
  { additionalProperties: false },
);
export type CollabRoleUpdateRequest = Static<
  typeof CollabRoleUpdateRequestSchema
>;

export const CollabRoleUpdateResponseSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }),
  participants: Type.Array(CollabParticipantSchema),
});
export type CollabRoleUpdateResponse = Static<
  typeof CollabRoleUpdateResponseSchema
>;

export const CollabFileStateResponseSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }),
  fileId: Type.String({ minLength: 1 }),
  version: Type.Integer({ minimum: 0 }),
  content: Type.String(),
  contentSha256: Sha256HexSchema,
  /**
   * Only for `?since=<version>`: everything that changed after that version, or after `start`.
   * Missing if the server no longer knows all of it; then the client compares its text with
   * `content`.
   */
  updates: Type.Optional(Type.Array(CollabSerializedUpdateSchema)),
  /**
   * The oldest state the server knows, if that is newer than `since`. A client that has saved it
   * itself (`clientId`) can go on from there.
   */
  start: Type.Optional(
    Type.Object({
      clientId: Type.String({ minLength: 1 }),
      version: Type.Integer({ minimum: 0 }),
      content: Type.String(),
    }),
  ),
  participants: Type.Array(CollabParticipantSchema),
  pendingHandover: Type.Optional(CollabHandoverRequestStateSchema),
  sessionNote: Type.Optional(
    Type.String({ maxLength: COLLAB_SESSION_NOTE_MAX_LENGTH }),
  ),
});
export type CollabFileStateResponse = Static<
  typeof CollabFileStateResponseSchema
>;

export const CollabPushUpdatesRequestSchema = Type.Object(
  {
    version: Type.Integer({ minimum: 0 }),
    updates: Type.Array(CollabSerializedUpdateSchema, {
      minItems: 1,
      maxItems: COLLAB_MAX_UPDATES_PER_PUSH,
    }),
  },
  { additionalProperties: false },
);
export type CollabPushUpdatesRequest = Static<
  typeof CollabPushUpdatesRequestSchema
>;

export const CollabPushUpdatesResponseSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }),
  fileId: Type.String({ minLength: 1 }),
  version: Type.Integer({ minimum: 0 }),
  acceptedCount: Type.Integer({ minimum: 0 }),
});
export type CollabPushUpdatesResponse = Static<
  typeof CollabPushUpdatesResponseSchema
>;

export const CollabPresenceRequestSchema = Type.Object(
  {
    fileId: Type.String({ minLength: 1 }),
    anchor: Type.Integer({ minimum: 0 }),
    head: Type.Integer({ minimum: 0 }),
    filePath: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    line: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
    column: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
  },
  { additionalProperties: false },
);
export type CollabPresenceRequest = Static<typeof CollabPresenceRequestSchema>;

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
  /**
   * Files were added, renamed, removed, locked or replaced by the teacher or a partner; clients
   * reload the workspace.
   */
  Type.Object(
    {
      type: Type.Literal("workspace.files_changed"),
      workspaceId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("collab.update"),
      workspaceId: Type.String({ minLength: 1 }),
      fileId: Type.String({ minLength: 1 }),
      version: Type.Integer({ minimum: 0 }),
      /** Empty if they are too large for an event; then the client asks for them. */
      updates: Type.Array(CollabSerializedUpdateSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("collab.presence"),
      workspaceId: Type.String({ minLength: 1 }),
      fileId: Type.String({ minLength: 1 }),
      userId: Type.String({ minLength: 1 }),
      displayName: Type.String({ minLength: 1 }),
      colorSlot: Type.Integer({ minimum: 0, maximum: 7 }),
      role: CollabRoleSchema,
      anchor: Type.Integer({ minimum: 0 }),
      head: Type.Integer({ minimum: 0 }),
      filePath: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      line: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
      column: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("collab.participants"),
      workspaceId: Type.String({ minLength: 1 }),
      participants: Type.Array(CollabParticipantSchema),
      hasTeacherGuest: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("collab.handover"),
      workspaceId: Type.String({ minLength: 1 }),
      status: CollabHandoverStatusSchema,
      request: Type.Optional(CollabHandoverRequestStateSchema),
      resolvedByUserId: Type.Optional(Type.String({ minLength: 1 })),
      newDriverUserId: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("collab.note"),
      workspaceId: Type.String({ minLength: 1 }),
      note: Type.String({ maxLength: COLLAB_SESSION_NOTE_MAX_LENGTH }),
      updatedByUserId: Type.String({ minLength: 1 }),
      updatedByDisplayName: Type.String({ minLength: 1 }),
      updatedAt: IsoUtcTimestampSchema,
    },
    { additionalProperties: false },
  ),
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
      secondarySlotId: Type.Optional(Type.String({ minLength: 1 })),
      secondaryAnonymousLabel: Type.Optional(Type.String({ minLength: 1 })),
      compareMode: Type.Optional(
        Type.Union([
          Type.Literal("single"),
          Type.Literal("split"),
          Type.Literal("toggle"),
        ]),
      ),
      activePane: Type.Optional(
        Type.Union([Type.Literal("a"), Type.Literal("b")]),
      ),
      fontScale: Type.Optional(
        Type.Union([
          Type.Literal("md"),
          Type.Literal("lg"),
          Type.Literal("xl"),
        ]),
      ),
      lineWrap: Type.Optional(Type.Boolean()),
      paused: Type.Optional(Type.Boolean()),
      excerptStartLine: Type.Optional(Type.Integer({ minimum: 1 })),
      excerptEndLine: Type.Optional(Type.Integer({ minimum: 1 })),
      highlightLines: Type.Optional(
        Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 128 }),
      ),
      secondaryExcerptStartLine: Type.Optional(Type.Integer({ minimum: 1 })),
      secondaryExcerptEndLine: Type.Optional(Type.Integer({ minimum: 1 })),
      secondaryHighlightLines: Type.Optional(
        Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 128 }),
      ),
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
  Type.Literal("workspace.files_changed"),
  Type.Literal("collab.update"),
  Type.Literal("collab.presence"),
  Type.Literal("collab.participants"),
  Type.Literal("collab.handover"),
  Type.Literal("collab.note"),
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
