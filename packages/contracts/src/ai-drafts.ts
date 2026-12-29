import { Type, type Static } from "typebox";
import type { AgentHintCategory } from "./agent.js";

/**
 * What agents wrote about an assignment, for the people it is meant for: teachers review it in the
 * cockpit, learners get what was released.
 */

/** Only `released` hints reach the learner. Agents do not suggest a `rejected` one again. */
export type AiHintState = "open" | "released" | "rejected";

export interface AiHintPlace {
  /** `null` if the hint is about the whole submission. */
  readonly filePath: string | null;
  readonly startLine: number | null;
  readonly endLine: number | null;
  /** Whether the file has changed since the hint was written; `null` if that is not known. */
  readonly stale: boolean | null;
}

export interface AiHintDraft extends AiHintPlace {
  readonly issueId: string;
  readonly workspaceId: string;
  readonly studentLabel: string;
  readonly state: AiHintState;
  /** The agent meant it as a note for the teacher. */
  readonly teacherOnly: boolean;
  readonly category: AgentHintCategory;
  readonly title: string | null;
  readonly body: string;
  /** Name of the agent key. */
  readonly authorName: string;
  /** Names this version of the hint in `AiDraftsDecisionRequest` and `AiDraftsEditRequest`. */
  readonly updatedAt: string;
  /** Today's code around the place. */
  readonly code: { readonly firstLine: number; readonly lines: readonly string[] } | null;
}

export interface AiHintGroup {
  /** `null` for the hints that belong to no common mistake. */
  readonly clusterKey: string | null;
  readonly label: string | null;
  readonly hints: readonly AiHintDraft[];
}

/** `GET /api/v2/assignments/:assignmentId/ai-drafts` and the answer to every change of them. */
export interface AiDraftsResponse {
  /** The assignment belongs to an exam that is not over: nothing can be released or shown. */
  readonly examLocked: boolean;
  /** Largest group first; the hints without a common mistake come last. */
  readonly groups: readonly AiHintGroup[];
}

const HintVersionFields = {
  issueId: Type.String({ pattern: "^[1-9]\\d{0,14}$" }),
  updatedAt: Type.String({ minLength: 1, maxLength: 40 }),
};
const MAX_HINTS_PER_REQUEST = 500;

/**
 * `POST /api/v2/assignments/:assignmentId/ai-drafts/decisions`: for all hints or, with HTTP 409,
 * for none. `reopen` turns a released or rejected hint back into a draft.
 */
export const AiDraftsDecisionRequestSchema = Type.Object(
  {
    action: Type.Union([
      Type.Literal("release"),
      Type.Literal("reject"),
      Type.Literal("reopen"),
    ]),
    hints: Type.Array(Type.Object(HintVersionFields, { additionalProperties: false }), {
      minItems: 1,
      maxItems: MAX_HINTS_PER_REQUEST,
    }),
  },
  { additionalProperties: false },
);
export type AiDraftsDecisionRequest = Static<typeof AiDraftsDecisionRequestSchema>;

/** `PATCH /api/v2/assignments/:assignmentId/ai-drafts`: new texts for open drafts, all or none. */
export const AiDraftsEditRequestSchema = Type.Object(
  {
    hints: Type.Array(
      Type.Object(
        {
          ...HintVersionFields,
          /** Empty for none. */
          title: Type.String({ maxLength: 200 }),
          body: Type.String({ minLength: 1, maxLength: 8000, pattern: "\\S" }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: MAX_HINTS_PER_REQUEST },
    ),
  },
  { additionalProperties: false },
);
export type AiDraftsEditRequest = Static<typeof AiDraftsEditRequestSchema>;

/** A solution the beamer may show; learners can withdraw theirs at any time. */
export interface PlenumSolution {
  readonly workspaceId: string;
  readonly label: string | null;
  readonly note: string | null;
}

export interface PlenumDraft {
  readonly briefingId: string;
  /** An agent replaces a `draft`, but neither an `active` nor an `archived` one. */
  readonly status: "draft" | "active" | "archived";
  readonly modelLabel: string;
  readonly createdAt: string;
  readonly summaryMarkdown: string;
  readonly guideQuestion: string | null;
  /** In the order the agent suggests. */
  readonly solutions: readonly PlenumSolution[];
  readonly clusters: readonly {
    readonly label: string;
    readonly description: string | null;
    /** Distinct learners. */
    readonly count: number;
    readonly solutions: readonly PlenumSolution[];
  }[];
}

/** `GET /api/v2/assignments/:assignmentId/plenum-drafts`, newest first. */
export interface PlenumDraftsResponse {
  /** As in `AiDraftsResponse`; the drafts have no solutions then. */
  readonly examLocked: boolean;
  readonly drafts: readonly PlenumDraft[];
}

/** `PATCH /api/v2/assignments/:assignmentId/plenum-drafts/:briefingId` */
export const PlenumDraftPatchSchema = Type.Object(
  { status: Type.Union([Type.Literal("active"), Type.Literal("archived")]) },
  { additionalProperties: false },
);
export type PlenumDraftPatch = Static<typeof PlenumDraftPatchSchema>;

/** A released hint the way its learner sees it. */
export interface ReleasedAiHint extends AiHintPlace {
  readonly issueId: string;
  readonly category: AgentHintCategory;
  readonly title: string | null;
  readonly body: string;
}

/** `GET /api/v2/workspaces/:workspaceId/ai-hints` */
export interface ReleasedAiHintsResponse {
  readonly hints: readonly ReleasedAiHint[];
}
