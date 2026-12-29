import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AiDraftsDecisionRequestSchema,
  AiDraftsEditRequestSchema,
  OIDE_API_PREFIX,
  PlenumDraftPatchSchema,
  TargetRefV1Schema,
  Value,
  type AgentHintCategory,
  type AiDraftsDecisionRequest,
  type AiDraftsEditRequest,
  type AiDraftsResponse,
  type AiHintDraft,
  type AiHintPlace,
  type AiHintState,
  type PlenumDraft,
  type PlenumDraftCluster,
  type PlenumDraftPatch,
  type PlenumDraftsResponse,
  type PlenumSolution,
  type Principal,
  type ReleasedAiHintsResponse,
} from "@oide/contracts";
import { decodeSubmissionId } from "../agent/submission-token.js";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  AI_OPT_OUT_SQL,
  ASSIGNMENT_ACCESS_SQL,
  belongsToUnfinishedExam,
  nextHintVersion,
  type AssignmentAccessRow,
} from "./agent.js";
import { canManageCourse, isWritingExam } from "../courses/assignment-access.js";
import { NOT_EXAM_WORK } from "./beamer.js";

const CONTEXT_LINES = 2;
const MAX_CODE_LINES = 16;

interface Refusal {
  readonly status: 400 | 403 | 404 | 409;
  readonly code: string;
  readonly message: string;
}

/** Thrown inside a write transaction, so that nothing of a request is stored. */
class RefusedError extends Error {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super(refusal.message);
    this.refusal = refusal;
  }
}

const ASSIGNMENT_NOT_FOUND: Refusal = {
  status: 404,
  code: "assignment_not_found",
  message: "Diese Aufgabe gibt es nicht mehr.",
};
const FORBIDDEN: Refusal = {
  status: 403,
  code: "forbidden",
  message: "KI-Entwürfe sehen nur Lehrkräfte des Kurses.",
};
const DRAFTS_CHANGED: Refusal = {
  status: 409,
  code: "drafts_changed",
  message: "Einige Hinweise haben sich inzwischen geändert. Es wurde nichts gespeichert.",
};
const EXAM_ACTIVE: Refusal = {
  status: 409,
  code: "exam_active",
  message:
    "Die Aufgabe gehört zu einer Prüfung, die noch nicht abgeschlossen ist. Hinweise lassen sich erst danach freigeben.",
};

function parseId(raw: string): number | null {
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
  return id > 0 ? id : null;
}

function readAssignment(
  db: DatabaseSync,
  assignmentId: number,
  userId: number,
): AssignmentAccessRow | undefined {
  // Of any school: the caller decides who may see the assignment.
  return db.prepare(`${ASSIGNMENT_ACCESS_SQL} AND a.id = ?`).get(userId, 1, 0, assignmentId) as
    | AssignmentAccessRow
    | undefined;
}

// ---- Hints -------------------------------------------------------------------------------------

interface HintRow {
  readonly id: number;
  readonly workspace_id: number;
  readonly student: string;
  readonly category: AgentHintCategory;
  readonly visibility: "draft" | "teacher_only" | "student_visible";
  readonly status: "open" | "resolved";
  readonly cluster_key: string | null;
  readonly title: string | null;
  readonly body: string;
  readonly author_name: string;
  readonly updated_at: string;
  readonly target_ref_json: string;
  readonly base_sha256: string | null;
  readonly path: string | null;
  readonly content_text: string | null;
  readonly content_sha256: string | null;
}

/**
 * Continue with a condition. Leaves out submissions of learners who object to AI feedback, and those
 * written in an exam that is not archived.
 */
const HINTS_SQL = `
  SELECT wi.id, wi.workspace_id, wi.category, wi.visibility, wi.status, wi.cluster_key, wi.title,
         wi.body, wi.author_name, wi.updated_at, wi.target_ref_json, wi.base_sha256,
         COALESCE(NULLIF(u.display_name, ''), u.username) AS student,
         wf.path, wf.content_text, wf.content_sha256
    FROM workspace_issues wi
    JOIN workspaces w ON w.id = wi.workspace_id
    JOIN users u ON u.id = w.owner_id
    LEFT JOIN workspace_files wf ON wf.id = wi.file_id
    LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
    LEFT JOIN exams ex ON ex.id = ea.exam_id
   WHERE wi.author_kind = 'agent'
     AND (w.exam_attempt_id IS NULL OR ex.state = 'archived')
     AND NOT ${AI_OPT_OUT_SQL}`;

/** The agent interface treats a hint in any state but `open` as handled and keeps it as it is. */
function stateOf(row: HintRow): AiHintState {
  if (row.visibility === "student_visible") {
    return "released";
  }
  return row.status === "resolved" ? "rejected" : "open";
}

function placeOf(row: HintRow): AiHintPlace {
  const targetRef: unknown = JSON.parse(row.target_ref_json);
  const isFile = Value.Check(TargetRefV1Schema, targetRef) && targetRef.kind !== "workspace_root";
  const lines = isFile && targetRef.kind === "text_range" ? targetRef : null;
  return {
    filePath: isFile ? (row.path ?? targetRef.filePath) : null,
    startLine: lines?.startLine ?? null,
    endLine: lines?.endLine ?? null,
    stale: row.base_sha256 === null ? null : row.content_sha256 !== row.base_sha256,
  };
}

function codeAround(row: HintRow, { startLine, endLine }: AiHintPlace): AiHintDraft["code"] {
  if (startLine === null || endLine === null || row.content_text === null) {
    return null;
  }
  const first = Math.max(startLine - CONTEXT_LINES, 1);
  const last = Math.min(endLine + CONTEXT_LINES, first + MAX_CODE_LINES - 1);
  const lines = row.content_text.split(/\r?\n/).slice(first - 1, last);
  return lines.length > 0 ? { firstLine: first, lines } : null;
}

function readAiDrafts(db: DatabaseSync, assignment: AssignmentAccessRow): AiDraftsResponse {
  const rows = db
    .prepare(`${HINTS_SQL} AND w.assignment_id = ? ORDER BY wi.workspace_id, wi.number`)
    .all(assignment.id) as unknown as HintRow[];

  const labels = new Map<string, string>();
  for (const { clusters } of readBriefings(db, assignment.id)) {
    for (const { clusterKey, label } of clusters) {
      if (clusterKey != null && !labels.has(clusterKey)) {
        labels.set(clusterKey, label);
      }
    }
  }

  const hintsByCluster = new Map<string | null, AiHintDraft[]>();
  for (const row of rows) {
    const place = placeOf(row);
    const hints = hintsByCluster.get(row.cluster_key) ?? [];
    hintsByCluster.set(row.cluster_key, hints);
    hints.push({
      issueId: String(row.id),
      workspaceId: String(row.workspace_id),
      studentLabel: row.student,
      state: stateOf(row),
      teacherOnly: row.visibility === "teacher_only",
      category: row.category,
      title: row.title,
      body: row.body,
      authorName: row.author_name,
      updatedAt: row.updated_at,
      ...place,
      code: codeAround(row, place),
    });
  }
  return {
    examLocked: belongsToUnfinishedExam(assignment),
    groups: [...hintsByCluster]
      .map(([clusterKey, hints]) => ({
        clusterKey,
        label: clusterKey === null ? null : (labels.get(clusterKey) ?? clusterKey),
        hints,
      }))
      .sort(
        (a, b) =>
          Number(a.clusterKey === null) - Number(b.clusterKey === null) ||
          b.hints.length - a.hints.length,
      ),
  };
}

/**
 * Applies `update` to all hints or, if one of them is not in the state the teacher has seen, to
 * none: an agent may replace a draft at any time, and nobody should release a text unread.
 */
function changeHints<T extends { readonly issueId: string; readonly updatedAt: string }>(
  db: DatabaseSync,
  assignment: AssignmentAccessRow,
  hints: readonly T[],
  update: {
    readonly allowed: (state: AiHintState) => boolean;
    readonly set: string;
    readonly values?: (hint: T) => SQLInputValue[];
  },
): void {
  const find = db.prepare(`${HINTS_SQL} AND w.assignment_id = ? AND wi.id = ?`);
  const write = db.prepare(`UPDATE workspace_issues SET ${update.set}, updated_at = ? WHERE id = ?`);
  for (const hint of hints) {
    const row = find.get(assignment.id, Number(hint.issueId)) as HintRow | undefined;
    if (row === undefined || row.updated_at !== hint.updatedAt || !update.allowed(stateOf(row))) {
      throw new RefusedError(DRAFTS_CHANGED);
    }
    // Differs from `created_at` from now on, so that no agent replaces the hint.
    write.run(...(update.values?.(hint) ?? []), nextHintVersion(row.updated_at), row.id);
  }
}

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const DECISIONS = {
  release: {
    allowed: (state) => state === "open",
    set: `visibility_before_release = visibility, visibility = 'student_visible',
          status_changed_at = ${NOW_SQL}, status_by_kind = 'teacher'`,
  },
  reject: {
    allowed: (state) => state === "open",
    set: `status = 'resolved', status_changed_at = ${NOW_SQL}, status_by_kind = 'teacher'`,
  },
  reopen: {
    allowed: (state) => state !== "open",
    // An agent may have published the hint itself; then nothing is known from before.
    set: `visibility = CASE visibility WHEN 'student_visible'
                         THEN COALESCE(visibility_before_release, 'draft') ELSE visibility END,
          status = 'open', status_changed_at = ${NOW_SQL}, status_by_kind = 'teacher'`,
  },
} satisfies Record<
  AiDraftsDecisionRequest["action"],
  { allowed: (state: AiHintState) => boolean; set: string }
>;

// ---- Plenum ------------------------------------------------------------------------------------

/** What agents have stored over time: the clusters of early drafts name no submissions. */
interface Briefing {
  readonly id: number;
  readonly status: PlenumDraft["status"];
  readonly model_label: string;
  readonly summary_md: string;
  readonly created_at: string;
  readonly key_salt_hex: string | null;
  readonly public_id: string | null;
  readonly guideQuestion: string | null;
  readonly selectedWorkspaceIds: readonly number[];
  readonly cards: readonly {
    readonly submissionId: string;
    readonly anonymousLabel: string;
    readonly highlightNote: string | null;
  }[];
  readonly clusters: readonly (Pick<PlenumDraftCluster, "label" | "count"> &
    Partial<PlenumDraftCluster>)[];
}

function readBriefings(db: DatabaseSync, assignmentId: number): Briefing[] {
  const rows = db
    .prepare(
      `SELECT ab.id, ab.status, ab.model_label, ab.summary_md, ab.created_at, ab.briefing_json,
              ak.key_salt_hex, ak.public_id
         FROM assignment_briefings ab
         LEFT JOIN agent_keys ak ON ak.id = ab.author_key_id
        WHERE ab.assignment_id = ?
        ORDER BY ab.id DESC`,
    )
    .all(assignmentId) as unknown as (Briefing & { readonly briefing_json: string })[];
  return rows.map(({ briefing_json, ...row }) => ({
    ...row,
    guideQuestion: null,
    selectedWorkspaceIds: [],
    cards: [],
    clusters: [],
    ...(JSON.parse(briefing_json) as Partial<Briefing>),
  }));
}

function readPlenumDrafts(
  db: DatabaseSync,
  assignment: AssignmentAccessRow,
  masterKey: string,
): PlenumDraftsResponse {
  const examLocked = belongsToUnfinishedExam(assignment);
  // Learners may have objected since the draft was written.
  const workspaces = new Map(
    (
      db
        .prepare(
          `SELECT w.id, w.owner_id,
                  (w.showcase_opt_out = 0 AND ${NOT_EXAM_WORK}) AS may_show
             FROM workspaces w
            WHERE w.assignment_id = ? AND NOT ${AI_OPT_OUT_SQL}`,
        )
        .all(assignment.id) as { id: number; owner_id: number; may_show: number }[]
    ).map((workspace) => [workspace.id, workspace]),
  );
  const canShow = (id: number) => !examLocked && workspaces.get(id)?.may_show === 1;

  const drafts = readBriefings(db, assignment.id).map((briefing): PlenumDraft => {
    const { key_salt_hex: salt, public_id: publicId } = briefing;
    const cards = new Map(
      briefing.cards.map((card) => [
        salt === null || publicId === null
          ? null
          : decodeSubmissionId(masterKey, salt, publicId, assignment.id, card.submissionId),
        card,
      ]),
    );
    const toSolution = (id: number): PlenumSolution => ({
      workspaceId: String(id),
      label: cards.get(id)?.anonymousLabel ?? null,
      note: cards.get(id)?.highlightNote ?? null,
    });
    return {
      briefingId: String(briefing.id),
      status: briefing.status,
      modelLabel: briefing.model_label,
      createdAt: briefing.created_at,
      summaryMarkdown: briefing.summary_md,
      guideQuestion: briefing.guideQuestion,
      solutions: briefing.selectedWorkspaceIds.filter(canShow).map(toSolution),
      clusters: briefing.clusters.map(({ label, description, count, workspaceIds }) => ({
        label,
        description: description ?? null,
        count:
          workspaceIds === undefined
            ? count
            : new Set(workspaceIds.flatMap((id) => workspaces.get(id)?.owner_id ?? [])).size,
        solutions: (workspaceIds ?? []).filter(canShow).map(toSolution),
      })),
    };
  });
  return { examLocked, drafts };
}

// ---- Routes ------------------------------------------------------------------------------------

export function registerAiDraftRoutes(
  app: FastifyInstance,
  options: { readonly config: BackendConfig; readonly dbManager: DatabaseManager },
): void {
  const { config, dbManager } = options;
  const policy = { zones: ["ide", "control"], auth: "user" } as const;

  const loadManagedAssignment = (request: FastifyRequest): AssignmentAccessRow => {
    const principal: Principal = request.authContext!.principal;
    const assignmentId = parseId((request.params as { assignmentId: string }).assignmentId);
    const assignment =
      assignmentId === null
        ? undefined
        : dbManager.read((db) => readAssignment(db, assignmentId, Number(principal.userId)));
    if (assignment === undefined) {
      throw new RefusedError(ASSIGNMENT_NOT_FOUND);
    }
    if (!canManageCourse(dbManager, principal, assignment.course_id, assignment.school_id)) {
      throw new RefusedError(FORBIDDEN);
    }
    return assignment;
  };

  /** Sends what `handle` returns, or the reason why the request was refused. */
  const answer =
    (handle: (request: FastifyRequest) => unknown) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await reply.code(200).send(handle(request));
      } catch (err: unknown) {
        if (!(err instanceof RefusedError)) {
          throw err;
        }
        const { status, code, message } = err.refusal;
        return reply.code(status).send({ code, message });
      }
    };

  app.get(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/ai-drafts`,
    { config: { policy } },
    answer((request) => {
      const assignment = loadManagedAssignment(request);
      return dbManager.read((db) => readAiDrafts(db, assignment));
    }),
  );

  app.post(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/ai-drafts/decisions`,
    { config: { policy }, schema: { body: AiDraftsDecisionRequestSchema } },
    answer((request) => {
      const { action, hints } = request.body as AiDraftsDecisionRequest;
      const assignment = loadManagedAssignment(request);
      return dbManager.writeTx((db) => {
        if (action === "release" && belongsToUnfinishedExam(assignment)) {
          throw new RefusedError(EXAM_ACTIVE);
        }
        changeHints(db, assignment, hints, DECISIONS[action]);
        return readAiDrafts(db, assignment);
      }, "ai-drafts:decide");
    }),
  );

  app.patch(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/ai-drafts`,
    { config: { policy }, schema: { body: AiDraftsEditRequestSchema } },
    answer((request) => {
      const { hints } = request.body as AiDraftsEditRequest;
      const assignment = loadManagedAssignment(request);
      return dbManager.writeTx((db) => {
        changeHints(db, assignment, hints, {
          allowed: (state) => state === "open",
          set: "title = ?, body = ?",
          values: ({ title, body }) => [title.trim() || null, body],
        });
        return readAiDrafts(db, assignment);
      }, "ai-drafts:edit");
    }),
  );

  app.get(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/plenum-drafts`,
    { config: { policy } },
    answer((request) => {
      const assignment = loadManagedAssignment(request);
      return dbManager.read((db) => readPlenumDrafts(db, assignment, config.agentTokenMasterKey));
    }),
  );

  app.patch(
    `${OIDE_API_PREFIX}/assignments/:assignmentId/plenum-drafts/:briefingId`,
    { config: { policy }, schema: { body: PlenumDraftPatchSchema } },
    answer((request) => {
      const { status } = request.body as PlenumDraftPatch;
      const briefingId = parseId((request.params as { briefingId: string }).briefingId);
      const assignment = loadManagedAssignment(request);
      return dbManager.writeTx((db) => {
        const { changes } = db
          .prepare("UPDATE assignment_briefings SET status = ? WHERE id = ? AND assignment_id = ?")
          .run(status, briefingId, assignment.id);
        if (changes === 0) {
          throw new RefusedError({
            status: 404,
            code: "plenum_draft_not_found",
            message: "Diesen Plenumsvorschlag gibt es nicht mehr.",
          });
        }
        return readPlenumDrafts(db, assignment, config.agentTokenMasterKey);
      }, "ai-drafts:plenum-status");
    }),
  );

  // For the learner: only what was released, and nothing while an exam is on. As for the hints of
  // the task, whoever writes an exam gets no help from other tasks either.
  app.get(
    `${OIDE_API_PREFIX}/workspaces/:workspaceId/ai-hints`,
    { config: { policy: { zones: ["ide"], auth: "user" } } },
    answer((request): ReleasedAiHintsResponse => {
      const { principal } = request.authContext!;
      const userId = Number(principal.userId);
      const workspaceId = parseId((request.params as { workspaceId: string }).workspaceId);
      return dbManager.read((db) => {
        const workspace = db
          .prepare("SELECT assignment_id FROM workspaces WHERE id = ? AND owner_id = ?")
          .get(workspaceId, userId) as { assignment_id: number | null } | undefined;
        if (workspace === undefined) {
          throw new RefusedError({
            status: 404,
            code: "workspace_not_found",
            message: "Workspace not found",
          });
        }
        const assignment =
          workspace.assignment_id === null
            ? undefined
            : readAssignment(db, workspace.assignment_id, userId);
        if (
          principal.sessionScope.kind === "exam_only" ||
          isWritingExam(db, userId) ||
          (assignment !== undefined && belongsToUnfinishedExam(assignment))
        ) {
          return { hints: [] };
        }
        const rows = db
          .prepare(
            `${HINTS_SQL} AND w.id = ? AND wi.visibility = 'student_visible' ORDER BY wi.number`,
          )
          .all(workspaceId) as unknown as HintRow[];
        return {
          hints: rows.map((row) => ({
            issueId: String(row.id),
            category: row.category,
            title: row.title,
            body: row.body,
            ...placeOf(row),
          })),
        };
      });
    }),
  );
}
