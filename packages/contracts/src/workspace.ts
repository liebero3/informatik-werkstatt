import { Type, type Static } from "typebox";
import {
  CanonicalSlugSchema,
  CourseRoleSchema,
  IsoUtcTimestampSchema,
  ModuleKindSchema,
  PedagogicalPresetSchema,
  Sha256HexSchema,
  UiProfileIdSchema,
} from "./common.js";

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
  instructionsMarkdown: Type.Optional(Type.String()),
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
 * Summary representation of an assignment within a course.
 */
export const AssignmentSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  courseId: Type.String({ minLength: 1 }),
  blockId: Type.Optional(Type.String({ minLength: 1 })),
  slug: CanonicalSlugSchema,
  title: Type.String({ minLength: 1 }),
  moduleKind: ModuleKindSchema,
  preset: PedagogicalPresetSchema,
  templateSlug: Type.Optional(CanonicalSlugSchema),
  continueFromSlug: Type.Optional(CanonicalSlugSchema),
  dueAt: Type.Optional(IsoUtcTimestampSchema),
  instructionsMarkdown: Type.Optional(Type.String()),
});
export type AssignmentSummary = Static<typeof AssignmentSummarySchema>;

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
