import { Type, type Static } from "typebox";
import {
  IsoUtcTimestampSchema,
  OIDE_PROTOCOL_VERSION,
  type ModuleKind,
} from "./common.js";
import { TargetRefV1Schema } from "./target-ref.js";
import type { AssignmentVisibility } from "./workspace.js";

/**
 * All twelve canonical Agent-API 2.0 capability scopes.
 */
export const ALL_AGENT_SCOPES = [
  "submissions:read",
  "submissions:solutions",
  "hints:draft",
  "hints:publish",
  "plenum:draft",
  "templates:read",
  "templates:sync",
  "bugs:read",
  "bugs:triage",
  "bugs:verify",
  "analytics:read",
  "events:stream",
] as const;

export const AgentScopeSchema = Type.Union([
  Type.Literal("submissions:read"),
  Type.Literal("submissions:solutions"),
  Type.Literal("hints:draft"),
  Type.Literal("hints:publish"),
  Type.Literal("plenum:draft"),
  Type.Literal("templates:read"),
  Type.Literal("templates:sync"),
  Type.Literal("bugs:read"),
  Type.Literal("bugs:triage"),
  Type.Literal("bugs:verify"),
  Type.Literal("analytics:read"),
  Type.Literal("events:stream"),
]);
export type AgentScope = Static<typeof AgentScopeSchema>;

/**
 * Named TTL and rotation profiles for Agent-API 2.0 keys (`oidea2_<kid12>_<sec43>`).
 */
export const AgentKeyProfileSchema = Type.Union([
  Type.Literal("interactive-mcp"),
  Type.Literal("nightly-daemon"),
  Type.Literal("gitops-ci"),
  Type.Literal("bug-triage"),
]);
export type AgentKeyProfile = Static<typeof AgentKeyProfileSchema>;

/**
 * Response payload for `GET /api/v2/agent/me`, used by `oide mcp` to register
 * only the tools authorized by the active key's granted scopes.
 */
export const AgentMeResponseSchema = Type.Object({
  keyId: Type.String({ minLength: 1 }),
  keyPublicId: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.String({ minLength: 1 }),
  profile: AgentKeyProfileSchema,
  scopes: Type.Array(AgentScopeSchema),
  schoolId: Type.String({ minLength: 1 }),
  expiresAt: IsoUtcTimestampSchema,
  rotatedGraceUntil: Type.Optional(IsoUtcTimestampSchema),
  allowedCourses: Type.Optional(
    Type.Union([Type.Array(Type.String({ minLength: 1 })), Type.Null()]),
  ),
  allowedNamespaces: Type.Optional(
    Type.Union([Type.Array(Type.String({ minLength: 1 })), Type.Null()]),
  ),
  protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
});
export type AgentMeResponse = Static<typeof AgentMeResponseSchema>;

/** Query parameters are strings; unknown ones are rejected. */
const PageLimitSchema = Type.String({ pattern: "^(?:[1-9]\\d?|100)$" });

/** Looser than `CanonicalSlugSchema`: LTI launches and imports also create other course slugs. */
const CourseSlugQuerySchema = Type.String({ minLength: 1, maxLength: 255 });

/**
 * `:id` in `/api/v2/agent/assignments/:id/...` is the number or the URL-encoded slug of an
 * assignment. A slug that several readable courses use needs `courseSlug`.
 */
export const AgentAssignmentQuerySchema = Type.Object(
  { courseSlug: Type.Optional(CourseSlugQuerySchema) },
  { additionalProperties: false },
);
export type AgentAssignmentQuery = Static<typeof AgentAssignmentQuerySchema>;

/** `GET /api/v2/agent/assignments` */
export const AgentAssignmentListQuerySchema = Type.Object(
  {
    courseSlug: Type.Optional(CourseSlugQuerySchema),
    limit: Type.Optional(PageLimitSchema),
    cursor: Type.Optional(Type.String({ pattern: "^[1-9]\\d{0,14}$" })),
  },
  { additionalProperties: false },
);
export type AgentAssignmentListQuery = Static<typeof AgentAssignmentListQuerySchema>;

export interface AgentAssignmentSummary {
  readonly assignmentId: string;
  readonly courseSlug: string;
  readonly slug: string;
  readonly title: string;
  readonly moduleKind: ModuleKind;
  readonly visibility: AssignmentVisibility;
  readonly dueAt: string | null;
  /** Without learners who object to AI feedback. */
  readonly submissionCount: number;
  /** Those that differ from the starter files. */
  readonly changedSubmissionCount: number;
  readonly lastChangedAt: string | null;
}

export interface AgentAssignmentListResponse {
  readonly assignments: readonly AgentAssignmentSummary[];
  /** Send it as `cursor` for the next page; `null` on the last one. */
  readonly nextCursor: string | null;
}

/** `GET /api/v2/agent/assignments/:id/context` */
export interface AgentAssignmentContext {
  readonly assignmentId: string;
  readonly courseSlug: string;
  readonly slug: string;
  readonly title: string;
  readonly moduleKind: ModuleKind;
  readonly visibility: AssignmentVisibility;
  readonly dueAt: string | null;
  readonly instructionsMarkdown: string;
  /** What learners start with, visible tests included. */
  readonly starterFiles: readonly {
    readonly path: string;
    readonly content: string;
    /** Learners can read the file, but not change it. */
    readonly readOnly: boolean;
    readonly sha256: string;
  }[];
  /** Nothing else is said about hidden tests. */
  readonly hasHiddenTests: boolean;
  /** Changes whenever something else in this answer does. */
  readonly revision: string;
}

/** `GET /api/v2/agent/assignments/:id/submissions` */
export const AgentSubmissionsQuerySchema = Type.Object(
  {
    courseSlug: Type.Optional(CourseSlugQuerySchema),
    purpose: Type.Optional(Type.Union([Type.Literal("review"), Type.Literal("plenum")])),
    /** A page may be shorter if files or check results are large: only `nextCursor` tells whether it is the last. */
    limit: Type.Optional(PageLimitSchema),
    cursor: Type.Optional(Type.String({ minLength: 5 })),
    /**
     * Only submissions with this `updatedAt` or a later one. When the teacher changes read-only
     * files, `contentRevision` changes but `updatedAt` does not: use `pending` to resume a run.
     */
    updatedSince: Type.Optional(IsoUtcTimestampSchema),
    /** Only what this key has not acknowledged in its current state. */
    pending: Type.Optional(Type.Literal("1")),
  },
  { additionalProperties: false },
);
export type AgentSubmissionsQuery = Static<typeof AgentSubmissionsQuerySchema>;

/** The latest server-side check. Hidden tests only say whether they passed. */
export interface AgentLatestCheck {
  readonly checkedAt: string;
  /** False if the submission or the tests have changed since. */
  readonly isCurrent: boolean;
  readonly passed: boolean;
  /** 0 if nothing was tested: no tests, no solution yet or not compiled. `details` tells which. */
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  /** For example `timeout`; the program was not checked to the end. */
  readonly errorCode: string | null;
  /** Messages quote output and names from the program. */
  readonly details: {
    readonly untrusted: {
      readonly summary: string;
      readonly tests: readonly {
        readonly name: string;
        readonly hidden: boolean;
        readonly passed: boolean;
        readonly message?: string;
      }[];
      readonly diagnostics: readonly {
        readonly severity: string;
        readonly message: string;
        readonly file?: string;
        readonly line?: number;
        readonly column?: number;
      }[];
    };
  };
}

export interface AgentSubmission {
  readonly submissionId: string;
  readonly moduleKind: ModuleKind;
  /** Changes with every path and content of the files. Differs between keys. */
  readonly contentRevision: string;
  /** Changes by the teacher to read-only files do not count. */
  readonly updatedAt: string;
  readonly showcaseOptOut: boolean;
  /**
   * All files of the learner equal today's starter files: only opened, not worked on. The editor for
   * structograms saves on opening; a structogram counts as equal if diagram and code are.
   */
  readonly unchangedFromStarter: boolean;
  /** This key has not acknowledged `contentRevision`. */
  readonly pending: boolean;
  readonly latestCheck: AgentLatestCheck | null;
  /**
   * Followed by a number they stand for a person, in any case: "Person" for `Person1` and
   * `person2`. Neither the learner nor the task has such words of its own. Addresses always look
   * like `person1@example.invalid`.
   */
  readonly placeholderLabels: readonly string[];
  readonly files: readonly {
    readonly path: { readonly untrusted: string };
    readonly content: { readonly untrusted: string };
    /** Belongs to the assignment. */
    readonly readOnly: boolean;
    readonly redacted: boolean;
    readonly sha256: string;
    readonly updatedAt: string;
  }[];
}

export interface AgentSubmissionsResponse {
  readonly assignmentId: string;
  readonly assignmentSlug: string;
  readonly moduleKind: ModuleKind;
  readonly purpose: "review" | "plenum";
  readonly notice: string;
  /** Both count the whole assignment, not the page. */
  readonly omittedByOptOut: number;
  readonly omittedByAiOptOut: number;
  readonly submissions: readonly AgentSubmission[];
  /** Send it as `cursor` for the next page; `null` on the last one. */
  readonly nextCursor: string | null;
}

/** `POST /api/v2/agent/assignments/:id/acks`: these states are done for the asking key. */
export const AgentAcksRequestSchema = Type.Object(
  {
    acks: Type.Array(
      Type.Object(
        {
          submissionId: Type.String({ minLength: 5 }),
          /** As listed with the submission when it was read. */
          contentRevision: Type.String({ pattern: "^[0-9a-f]{64}$" }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
  },
  { additionalProperties: false },
);
export type AgentAcksRequest = Static<typeof AgentAcksRequestSchema>;

export type AgentAckResult =
  | {
      readonly index: number;
      readonly submissionId: string;
      readonly status: "acknowledged";
      /** False if the learner has gone on working; the submission is still pending then. */
      readonly isCurrent: boolean;
    }
  | {
      readonly index: number;
      readonly submissionId: string;
      readonly status: "rejected";
      readonly code: "invalid_submission_id" | "not_found" | "ai_opt_out_enforced";
      readonly message: string;
    };

/** One result per entry, in the order of the request. HTTP 422 if all were rejected. */
export interface AgentAcksResponse {
  readonly results: readonly AgentAckResult[];
}

/**
 * Names a hint or plenum draft across repeated requests, for example
 * `<run>:<submission>:<number>`. Without one the server derives it from the content.
 * Sending a known key with other content replaces a draft nobody has touched yet.
 */
export const AgentIdempotencyKeySchema = Type.String({ minLength: 1, maxLength: 80 });

export const AgentHintCategorySchema = Type.Union([
  Type.Literal("error"),
  Type.Literal("requirement"),
  Type.Literal("hint"),
  Type.Literal("praise"),
  Type.Literal("question"),
]);
export type AgentHintCategory = Static<typeof AgentHintCategorySchema>;

export const AgentHintVisibilitySchema = Type.Union([
  Type.Literal("draft"),
  Type.Literal("teacher_only"),
  Type.Literal("student_visible"),
]);
export type AgentHintVisibility = Static<typeof AgentHintVisibilitySchema>;

/** One entry of `hints` in `POST /api/v2/agent/assignments/:id/hints`. */
export const AgentHintInputSchema = Type.Object(
  {
    submissionId: Type.String({ minLength: 5 }),
    targetRef: TargetRefV1Schema,
    /** `sha256` of the file as listed with the submission; required if `targetRef` names a file. */
    baseSha256: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    idempotencyKey: Type.Optional(AgentIdempotencyKeySchema),
    category: Type.Optional(AgentHintCategorySchema),
    visibility: Type.Optional(AgentHintVisibilitySchema),
    clusterKey: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    body: Type.String({ minLength: 1, maxLength: 8000 }),
  },
  { additionalProperties: false },
);
export type AgentHintInput = Static<typeof AgentHintInputSchema>;

/** Entries are checked one by one against `AgentHintInputSchema`: a bad one only rejects itself. */
export const CreateAgentHintsRequestSchema = Type.Object(
  { hints: Type.Array(Type.Unknown(), { minItems: 1, maxItems: 100 }) },
  { additionalProperties: false },
);
export type CreateAgentHintsRequest = Static<typeof CreateAgentHintsRequestSchema>;

export type AgentHintRejectionCode =
  | "invalid_hint"
  | "invalid_submission_id"
  | "not_found"
  | "ai_opt_out_enforced"
  /** The submission has no such file. */
  | "unknown_file"
  /** The file has changed since the agent read it. */
  | "stale"
  | "line_out_of_range"
  /** The same key stands for two different hints of one request. */
  | "idempotency_key_reused"
  /**
   * The hint of this key is published, edited or resolved. It is not replaced any more, nor
   * confirmed for a newer state of the file.
   */
  | "already_handled";

/** What became of `hints[index]`. */
export type AgentHintResult =
  | {
      readonly index: number;
      readonly submissionId: string;
      /** `duplicate`: it was there already and stays as it is. */
      readonly status: "created" | "duplicate" | "replaced";
      readonly issueId: string;
      readonly number: number;
      readonly visibility: AgentHintVisibility;
    }
  | {
      readonly index: number;
      readonly submissionId: string | null;
      readonly status: "rejected";
      readonly code: AgentHintRejectionCode;
      readonly message: string;
    };

/**
 * One result per entry, in the order of the request. HTTP 201 if at least one hint was created,
 * 422 with the `code` and `message` of the first result if all were rejected, 200 otherwise.
 */
export interface CreateAgentHintsResponse {
  readonly results: readonly AgentHintResult[];
  readonly code?: AgentHintRejectionCode;
  readonly message?: string;
}

/** A hint the asking key has written itself. */
export interface AgentOwnHint {
  readonly issueId: string;
  readonly number: number;
  readonly submissionId: string;
  readonly idempotencyKey: string | null;
  readonly category: AgentHintCategory;
  readonly visibility: AgentHintVisibility;
  readonly status: "open" | "resolved";
  readonly clusterKey: string | null;
  readonly title: string | null;
  readonly body: string;
  /** Whether the file has changed since; `null` if the hint names no file or it is not known. */
  readonly stale: boolean | null;
  readonly createdAt: string;
}

/** `GET /api/v2/agent/assignments/:id/hints` */
export interface AgentOwnHintsResponse {
  readonly assignmentId: string;
  readonly hints: readonly AgentOwnHint[];
}

/** `POST /api/v2/agent/assignments/:id/plenum-drafts` */
export const CreatePlenumDraftRequestSchema = Type.Object(
  {
    idempotencyKey: Type.Optional(AgentIdempotencyKeySchema),
    modelLabel: Type.String({ minLength: 1, maxLength: 120 }),
    summaryMd: Type.String({ minLength: 1, maxLength: 20_000 }),
    guideQuestion: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    selectedSubmissionIds: Type.Array(Type.String({ minLength: 5 }), {
      maxItems: 20,
    }),
    cards: Type.Optional(
      Type.Array(
        Type.Object(
          {
            submissionId: Type.String({ minLength: 5 }),
            anonymousLabel: Type.String({ minLength: 1, maxLength: 80 }),
            highlightNote: Type.Optional(Type.String({ maxLength: 1000 })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 20 },
      ),
    ),
    clusters: Type.Optional(
      Type.Array(
        Type.Object(
          {
            label: Type.String({ minLength: 1, maxLength: 120 }),
            /** The `clusterKey` of the hints about the same mistake. */
            clusterKey: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
            /** Every submission with this mistake; the server counts the learners itself. */
            submissionIds: Type.Array(Type.String({ minLength: 5 }), {
              minItems: 1,
              maxItems: 500,
            }),
            description: Type.Optional(Type.String({ maxLength: 1000 })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 30 },
      ),
    ),
  },
  { additionalProperties: false },
);
export type CreatePlenumDraftRequest = Static<typeof CreatePlenumDraftRequestSchema>;

/** A mistake several learners made, as stored in `assignment_briefings.briefing_json`. */
export interface PlenumDraftCluster {
  readonly label: string;
  readonly clusterKey: string | null;
  readonly description: string | null;
  readonly workspaceIds: readonly number[];
  /** Distinct learners. */
  readonly count: number;
}
