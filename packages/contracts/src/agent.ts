import { Type, type Static } from "typebox";
import { IsoUtcTimestampSchema, OIDE_PROTOCOL_VERSION } from "./common.js";
import { TargetRefV1Schema } from "./target-ref.js";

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
