import { Type, type Static } from "typebox";
import {
  AllowedModulesSchema,
  CanonicalSlugSchema,
  CourseRoleSchema,
  GitOidHexSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  PedagogicalPresetSchema,
  Sha256HexSchema,
  UiProfileIdSchema,
} from "./common.js";
import { TaskHintsSchema, WorkspaceHintsSchema } from "./task-hints.js";

/**
 * Single file inside a student or template workspace.
 */
export const WorkspaceFileSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  content: Type.String(),
  version: Type.Integer({ minimum: 0 }),
  contentSha256: Sha256HexSchema,
  readOnly: Type.Optional(Type.Boolean()),
  hiddenFromStudents: Type.Optional(Type.Boolean()),
  updatedAt: IsoUtcTimestampSchema,
});
export type WorkspaceFile = Static<typeof WorkspaceFileSchema>;

/**
 * Compact workspace metadata for lists and course dashboards.
 */
export const WorkspaceSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  moduleKind: ModuleKindSchema,
  courseId: Type.Optional(Type.String({ minLength: 1 })),
  assignmentId: Type.Optional(Type.String({ minLength: 1 })),
  templateSlug: Type.Optional(CanonicalSlugSchema),
  showcaseOptOut: Type.Boolean(),
  frozen: Type.Boolean(),
  updatedAt: IsoUtcTimestampSchema,
  /** Mode of the assignment; `exam` for exam attempts, missing in free workspaces. */
  preset: Type.Optional(PedagogicalPresetSchema),
  /** Allowed workshops for the assignment's topic focus (#162); missing in free workspaces. */
  allowedModules: Type.Optional(AllowedModulesSchema),
});
export type WorkspaceSummary = Static<typeof WorkspaceSummarySchema>;

/**
 * Full workspace detail payload including files and active UI/pedagogical configuration.
 */
export const WorkspaceDetailSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  moduleKind: ModuleKindSchema,
  courseId: Type.Optional(Type.String({ minLength: 1 })),
  assignmentId: Type.Optional(Type.String({ minLength: 1 })),
  templateSlug: Type.Optional(CanonicalSlugSchema),
  showcaseOptOut: Type.Boolean(),
  frozen: Type.Boolean(),
  updatedAt: IsoUtcTimestampSchema,
  uiProfile: Type.Optional(UiProfileIdSchema),
  preset: Type.Optional(PedagogicalPresetSchema),
  /** Allowed workshops for the assignment's topic focus (#162); missing in free workspaces. */
  allowedModules: Type.Optional(AllowedModulesSchema),
  instructionsMarkdown: Type.Optional(Type.String()),
  /** Hints of the assignment for the signed-in user; missing if there are none. */
  hints: Type.Optional(WorkspaceHintsSchema),
  /** `true` in exams: neither hints nor practice material may be offered. */
  helpDisabled: Type.Optional(Type.Boolean()),
  files: Type.Array(WorkspaceFileSchema),
});
export type WorkspaceDetail = Static<typeof WorkspaceDetailSchema>;

/**
 * Request body for `PUT /api/v2/workspaces/:wsId/files/:fileId` using Same-Session-OCC.
 */
export const FileSaveRequestSchema = Type.Object(
  {
    content: Type.String(),
    expectedVersion: Type.Integer({ minimum: 0 }),
    clientSessionId: Type.String({ minLength: 1 }),
    clientSeq: Type.Integer({ minimum: 0 }),
    isKeepalive: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type FileSaveRequest = Static<typeof FileSaveRequestSchema>;

/**
 * Deterministic Same-Session-OCC file save outcomes.
 */
export const FileSaveOutcomeSchema = Type.Union([
  Type.Literal("saved"),
  Type.Literal("idempotent_replay"),
  Type.Literal("semantic_noop"),
  Type.Literal("continued"),
  Type.Literal("stale_client_seq"),
  Type.Literal("conflict"),
  Type.Literal("exam_late_save"),
]);
export type FileSaveOutcome = Static<typeof FileSaveOutcomeSchema>;

/**
 * Response payload for `PUT /api/v2/workspaces/:wsId/files/:fileId`.
 */
export const FileSaveResponseSchema = Type.Object({
  outcome: FileSaveOutcomeSchema,
  version: Type.Integer({ minimum: 0 }),
  contentSha256: Sha256HexSchema,
  showcaseOptOut: Type.Boolean(),
  conflictBackupArtifactId: Type.Optional(Type.String({ minLength: 1 })),
  serverContent: Type.Optional(Type.String()),
  serverVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Others are working in this workspace right now; the client should join their session. */
  collabActive: Type.Optional(Type.Boolean()),
});
export type FileSaveResponse = Static<typeof FileSaveResponseSchema>;

/**
 * Summary representation of a course for navigation and enrollment lists.
 */
export const CourseSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1 }),
  schoolYear: Type.String({ minLength: 4, maxLength: 32 }),
  role: CourseRoleSchema,
  archived: Type.Boolean(),
  updatedAt: IsoUtcTimestampSchema,
});
export type CourseSummary = Static<typeof CourseSummarySchema>;

/**
 * Ordered instructional block within a course.
 */
export const CourseBlockSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  slug: Type.String({ minLength: 1, maxLength: 128 }),
  title: Type.String({ minLength: 1 }),
  position: Type.Integer({ minimum: 0 }),
  goalsMarkdown: Type.Optional(Type.String()),
  assignmentIds: Type.Array(Type.String({ minLength: 1 })),
});
export type CourseBlock = Static<typeof CourseBlockSchema>;

/**
 * Lifecycle of an assignment. Learners can only start `visible` assignments; `archived` ones
 * keep all existing work.
 */
export const AssignmentVisibilitySchema = Type.Union([
  Type.Literal("draft"),
  Type.Literal("visible"),
  Type.Literal("locked"),
  Type.Literal("archived"),
]);
export type AssignmentVisibility = Static<typeof AssignmentVisibilitySchema>;

/**
 * Summary representation of an assignment within a course.
 */
export const AssignmentSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  courseId: Type.String({ minLength: 1 }),
  blockId: Type.Optional(Type.String({ minLength: 1 })),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1 }),
  moduleKind: ModuleKindSchema,
  /** Allowed workshops for topic focus (#162); defaults to `[moduleKind]`. */
  allowedModules: Type.Optional(AllowedModulesSchema),
  preset: PedagogicalPresetSchema,
  templateSlug: Type.Optional(CanonicalSlugSchema),
  continueFromSlug: Type.Optional(CanonicalSlugSchema),
  dueAt: Type.Optional(IsoUtcTimestampSchema),
  instructionsMarkdown: Type.Optional(Type.String()),
  visibility: Type.Optional(AssignmentVisibilitySchema),
  /** `false`: archived before the signed-in learner ever opened it; opening it is refused. */
  startable: Type.Optional(Type.Boolean()),
});
export type AssignmentSummary = Static<typeof AssignmentSummarySchema>;

/**
 * What learners may do with a file of an assignment:
 * - `editable`: they work in it; it belongs to them from then on.
 * - `readonly`: they can read, but not change, rename, replace or delete it.
 * - `hidden`: a test that only the server uses; learners never see content, name or number.
 */
export const AssignmentFileModeSchema = Type.Union([
  Type.Literal("editable"),
  Type.Literal("readonly"),
  Type.Literal("hidden"),
]);
export type AssignmentFileMode = Static<typeof AssignmentFileModeSchema>;

/**
 * File a learner receives when opening an assignment for the first time. `readonly` and `hidden`
 * files stay under the control of the assignment afterwards.
 */
export const AssignmentStarterFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 256 }),
    content: Type.String(),
    /** Missing means `editable`. */
    mode: Type.Optional(AssignmentFileModeSchema),
  },
  { additionalProperties: false },
);
export type AssignmentStarterFile = Static<typeof AssignmentStarterFileSchema>;

export const AssignmentStarterFilesSchema = Type.Array(AssignmentStarterFileSchema, {
  maxItems: 30,
});

/**
 * Editable view of an assignment for course staff
 * (`GET` / `PATCH /api/v2/assignments/:assignmentId`).
 */
export const AssignmentDetailSchema = Type.Object({
  ...AssignmentSummarySchema.properties,
  visibility: AssignmentVisibilitySchema,
  /** Empty when learners receive the default files of the module. */
  starterFiles: AssignmentStarterFilesSchema,
  /** All hints, including those learners have not unlocked yet. */
  hints: TaskHintsSchema,
  /** Number of workspaces that were already opened for this assignment. */
  workspaceCount: Type.Integer({ minimum: 0 }),
  /** Number of plenum drafts that are deleted together with this assignment. */
  briefingCount: Type.Integer({ minimum: 0 }),
  /**
   * Learners are writing this 'Klausur': only due date, block and visibility can be changed until
   * the due date has passed or the assignment is archived.
   */
  examLocked: Type.Boolean(),
  /** Opaque concurrency token, sent back as `expectedUpdatedAt`. */
  updatedAt: Type.String({ minLength: 1, maxLength: 64 }),
});
export type AssignmentDetail = Static<typeof AssignmentDetailSchema>;

/** Limit for the task text of an assignment. */
export const MAX_INSTRUCTIONS_LENGTH = 100_000;

/**
 * Request body for `PATCH /api/v2/assignments/:assignmentId`.
 * Omitted fields stay unchanged; `null` clears an optional field.
 */
export const UpdateAssignmentRequestSchema = Type.Object(
  {
    expectedUpdatedAt: Type.String({ minLength: 1, maxLength: 64 }),
    /** Immutable identity: accepted only when equal to the current slug. */
    slug: Type.Optional(CanonicalSlugSchema),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    moduleKind: Type.Optional(ModuleKindSchema),
    /** Replaces allowed workshops for topic focus (#162); always normalized to include `moduleKind`. */
    allowedModules: Type.Optional(AllowedModulesSchema),
    preset: Type.Optional(PedagogicalPresetSchema),
    blockId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    templateSlug: Type.Optional(Type.Union([CanonicalSlugSchema, Type.Null()])),
    continueFromSlug: Type.Optional(Type.Union([CanonicalSlugSchema, Type.Null()])),
    dueAt: Type.Optional(Type.Union([IsoUtcTimestampSchema, Type.Null()])),
    instructionsMarkdown: Type.Optional(Type.String({ maxLength: MAX_INSTRUCTIONS_LENGTH })),
    starterFiles: Type.Optional(AssignmentStarterFilesSchema),
    /** Replaces all hints; an empty list removes them. */
    hints: Type.Optional(TaskHintsSchema),
    visibility: Type.Optional(
      Type.Union([Type.Literal("visible"), Type.Literal("archived")]),
    ),
  },
  { additionalProperties: false },
);
export type UpdateAssignmentRequest = Static<typeof UpdateAssignmentRequestSchema>;

/**
 * Request payload for creating a new course.
 */
export const CreateCourseRequestSchema = Type.Object({
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  schoolYear: Type.String({ minLength: 4, maxLength: 32 }),
});
export type CreateCourseRequest = Static<typeof CreateCourseRequestSchema>;

/**
 * Request payload for creating a new assignment inside a course.
 */
export const CreateAssignmentRequestSchema = Type.Object({
  courseId: Type.String({ minLength: 1 }),
  blockId: Type.Optional(Type.String({ minLength: 1 })),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  moduleKind: ModuleKindSchema,
  allowedModules: Type.Optional(AllowedModulesSchema),
  preset: Type.Optional(PedagogicalPresetSchema),
  templateSlug: Type.Optional(CanonicalSlugSchema),
  continueFromSlug: Type.Optional(CanonicalSlugSchema),
  dueAt: Type.Optional(IsoUtcTimestampSchema),
  instructionsMarkdown: Type.Optional(Type.String()),
});
export type CreateAssignmentRequest = Static<typeof CreateAssignmentRequestSchema>;

/**
 * Response payload when creating a 4-hour room-paired `/beamer` display session.
 */
export const BeamerSessionCreateResponseSchema = Type.Object({
  token: Type.String({ minLength: 16 }),
  expiresAt: IsoUtcTimestampSchema,
  courseId: Type.String({ minLength: 1 }),
  streamTopic: Type.String({ minLength: 1 }),
});
export type BeamerSessionCreateResponse = Static<typeof BeamerSessionCreateResponseSchema>;

/**
 * Redacted file slice projected onto `/beamer`.
 */
export const BeamerWorkspaceFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    content: Type.String(),
  },
  { additionalProperties: false },
);
export type BeamerWorkspaceFile = Static<typeof BeamerWorkspaceFileSchema>;

/**
 * Strictly PII-free workspace projection for `/beamer`.
 * Never includes user IDs, names, or workspaces with `showcaseOptOut === true`.
 */
export const BeamerWorkspaceViewSchema = Type.Object(
  {
    slotId: Type.String({ minLength: 1 }),
    anonymousLabel: Type.String({ minLength: 1, maxLength: 64 }),
    moduleKind: ModuleKindSchema,
    files: Type.Array(BeamerWorkspaceFileSchema),
    guideQuestion: Type.Optional(Type.String({ maxLength: 500 })),
    frozenAt: IsoUtcTimestampSchema,
  },
  { additionalProperties: false },
);
export type BeamerWorkspaceView = Static<typeof BeamerWorkspaceViewSchema>;

/**
 * Request body for `POST /api/v2/workspaces/:wsId/files`.
 */
export const CreateWorkspaceFileRequestSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 120 }),
    content: Type.Optional(Type.String()),
    mimeType: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  },
  { additionalProperties: false },
);
export type CreateWorkspaceFileRequest = Static<typeof CreateWorkspaceFileRequestSchema>;

/**
 * Request body for `PATCH /api/v2/workspaces/:wsId/files/:fileId` (rename/move).
 */
export const RenameWorkspaceFileRequestSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 120 }),
  },
  { additionalProperties: false },
);
export type RenameWorkspaceFileRequest = Static<typeof RenameWorkspaceFileRequestSchema>;

/**
 * Response payload for workspace file create, rename, and delete mutations.
 */
export const WorkspaceFileMutationResponseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    file: Type.Optional(WorkspaceFileSchema),
    deletedFileId: Type.Optional(Type.String({ minLength: 1 })),
    fileCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type WorkspaceFileMutationResponse = Static<typeof WorkspaceFileMutationResponseSchema>;

/**
 * Request body for `POST /api/v2/workspaces/:wsId/snapshots`.
 */
export const CreateWorkspaceSnapshotRequestSchema = Type.Object(
  {
    label: Type.Optional(Type.String({ maxLength: 80 })),
    message: Type.Optional(Type.String({ maxLength: 500 })),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type CreateWorkspaceSnapshotRequest = Static<
  typeof CreateWorkspaceSnapshotRequestSchema
>;

/**
 * Snapshot ref classification for workspace history timelines.
 */
export const WorkspaceSnapshotKindSchema = Type.Union([
  Type.Literal("baseline"),
  Type.Literal("auto"),
  Type.Literal("manual"),
  Type.Literal("exam_frozen"),
]);
export type WorkspaceSnapshotKind = Static<typeof WorkspaceSnapshotKindSchema>;

/**
 * Summary entry for a single workspace snapshot in chronological history.
 */
export const WorkspaceSnapshotSummarySchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    label: Type.String(),
    kind: WorkspaceSnapshotKindSchema,
    reason: Type.Optional(Type.String({ minLength: 1 })),
    commitSha: GitOidHexSchema,
    createdAt: IsoUtcTimestampSchema,
    fileCount: Type.Integer({ minimum: 0 }),
    changedFilePaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
        maxItems: 64,
      }),
    ),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotSummary = Static<typeof WorkspaceSnapshotSummarySchema>;

/**
 * Response payload for `GET /api/v2/workspaces/:wsId/snapshots`.
 */
export const WorkspaceSnapshotListResponseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    snapshots: Type.Array(WorkspaceSnapshotSummarySchema),
    hasMore: Type.Optional(Type.Boolean()),
    nextBeforeSeq: Type.Optional(Type.String({ minLength: 1 })),
    totalCount: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotListResponse = Static<typeof WorkspaceSnapshotListResponseSchema>;

/**
 * Single reconstructed file entry inside a read-only workspace snapshot view.
 */
export const WorkspaceSnapshotFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    content: Type.String(),
    sizeBytes: Type.Integer({ minimum: 0 }),
    contentSha256: Sha256HexSchema,
    truncated: Type.Optional(Type.Boolean()),
    isBinary: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotFile = Static<typeof WorkspaceSnapshotFileSchema>;

/**
 * Response payload for `GET /api/v2/workspaces/:wsId/snapshots/:snapId`.
 */
export const WorkspaceSnapshotDetailResponseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    snapshot: WorkspaceSnapshotSummarySchema,
    files: Type.Array(WorkspaceSnapshotFileSchema),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotDetailResponse = Static<
  typeof WorkspaceSnapshotDetailResponseSchema
>;

/**
 * Restore mode for `POST /api/v2/workspaces/:wsId/snapshots/:snapId/restore`.
 */
export const WorkspaceSnapshotRestoreModeSchema = Type.Union([
  Type.Literal("restore"),
  Type.Literal("copy"),
]);
export type WorkspaceSnapshotRestoreMode = Static<
  typeof WorkspaceSnapshotRestoreModeSchema
>;

/**
 * Optional request body for `POST /api/v2/workspaces/:wsId/snapshots/:snapId/restore`.
 * Omit or pass `{}` for a full workspace restore; supply `filePath` to restore a single
 * file or `mode: "copy"` with optional `targetPath` to copy a single file from the snapshot.
 */
export const WorkspaceSnapshotRestoreRequestSchema = Type.Object(
  {
    filePath: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    mode: Type.Optional(WorkspaceSnapshotRestoreModeSchema),
    targetPath: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotRestoreRequest = Static<
  typeof WorkspaceSnapshotRestoreRequestSchema
>;

/**
 * Response payload for `POST /api/v2/workspaces/:wsId/snapshots/:snapId/restore`.
 */
export const WorkspaceSnapshotRestoreResponseSchema = Type.Object(
  {
    workspace: WorkspaceDetailSchema,
    restoredSnapshotId: Type.String({ minLength: 1 }),
    safetySnapshotId: Type.String({ minLength: 1 }),
    restoredFilePath: Type.Optional(Type.String({ minLength: 1 })),
    mode: Type.Optional(WorkspaceSnapshotRestoreModeSchema),
  },
  { additionalProperties: false },
);
export type WorkspaceSnapshotRestoreResponse = Static<
  typeof WorkspaceSnapshotRestoreResponseSchema
>;
