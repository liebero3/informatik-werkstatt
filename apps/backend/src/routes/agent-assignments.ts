import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import {
  AgentAcksRequestSchema,
  AgentAssignmentListQuerySchema,
  AgentAssignmentQuerySchema,
  AgentSubmissionsQuerySchema,
  OIDE_API_PREFIX,
  isProgramFile,
  type AgentAckResult,
  type AgentAcksRequest,
  type AgentAcksResponse,
  type AgentAssignmentContext,
  type AgentAssignmentListQuery,
  type AgentAssignmentListResponse,
  type AgentAssignmentSummary,
  type AgentLatestCheck,
  type AgentSubmission,
  type AgentSubmissionsQuery,
  type AgentSubmissionsResponse,
  type ModuleKind,
} from "@oide/contracts";
import { isUntouchedStruktogramm } from "@oide/edu-modules/struktogramm/doc";
import type { AgentKeyContext } from "../agent/agent-auth.js";
import {
  NameIndex,
  SubmissionPseudonymizer,
  readAssignmentPeople,
} from "../agent/pii-filter.js";
import {
  computeContentRevision,
  decodeSubmissionId,
  encodeSubmissionId,
} from "../agent/submission-token.js";
import { sha256Hex } from "../auth/session-service.js";
import type { BackendConfig } from "../config.js";
import {
  fileModeOf,
  initialWorkspaceFiles,
  readStarterFiles,
} from "../courses/assignment-files.js";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  readDetailsSize,
  readLatestVerificationRun,
  readWorkspaceState,
} from "../grader/verification-runs.js";
import {
  AI_OPT_OUT_MESSAGE,
  AI_OPT_OUT_SQL,
  ASSIGNMENT_ACCESS_SQL,
  LEARNER_SQL,
  SUBMISSIONS_NOTICE,
  assignmentAccessParams,
  checkAssignmentAccess,
  createSubmissionReader,
  resolveAccessibleAssignment,
  sendDenial,
  setAuditMeta,
  strictValidatorCompiler,
  type AssignmentAccessRow,
  type ResolvedAssignment,
} from "./agent.js";

/**
 * Agent routes to find assignments, read them together with the submissions, and go on after an
 * interruption: page by page, only what has changed, only what is not acknowledged yet.
 */

const DEFAULT_PAGE_SIZE = 50;
/** Replacing names blocks the server; a page ends once files and check results exceed this size. */
const MAX_PAGE_BYTES = 512 * 1024;

const READ_POLICY = {
  policy: { zones: ["ide"], auth: "agent-only", scopes: ["submissions:read"] },
} as const;

/** What can be said about a submission without reading the contents of its files. */
interface SubmissionHead {
  readonly id: number;
  readonly ownerId: number;
  readonly kind: ModuleKind;
  readonly showcaseOptOut: boolean;
  readonly aiOptOut: boolean;
  readonly updatedAt: string;
  /** Sorted by path, without hidden tests. */
  readonly files: {
    readonly path: string;
    readonly storedSha256: string;
    readonly sizeBytes: number;
    readonly readOnly: boolean;
  }[];
}

/** Submissions of learners, ordered by id. Strictly excludes those of unarchived exams. */
function readSubmissionHeads(db: DatabaseSync, assignmentId: number): readonly SubmissionHead[] {
  const rows = db
    .prepare(
      `SELECT w.id, w.owner_id, w.kind, w.showcase_opt_out, w.updated_at,
              ${AI_OPT_OUT_SQL} AS ai_opt_out,
              f.path, f.content_sha256, f.size_bytes, f.is_locked
         FROM workspaces w
         LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
         LEFT JOIN exams ex ON ex.id = ea.exam_id
         LEFT JOIN workspace_files f
                ON f.workspace_id = w.id AND f.is_folder = 0 AND f.is_hidden_test = 0
        WHERE w.assignment_id = ?
          AND w.is_folder = 0
          AND (w.exam_attempt_id IS NULL OR ex.state = 'archived')
          AND ${LEARNER_SQL}
        ORDER BY w.id, f.path`,
    )
    .all(assignmentId) as Array<{
    id: number;
    owner_id: number;
    kind: ModuleKind;
    showcase_opt_out: number;
    updated_at: string;
    ai_opt_out: number;
    path: string | null;
    content_sha256: string;
    size_bytes: number;
    is_locked: number;
  }>;
  const heads: SubmissionHead[] = [];
  for (const row of rows) {
    let head = heads.at(-1);
    if (head?.id !== row.id) {
      head = {
        id: row.id,
        ownerId: row.owner_id,
        kind: row.kind,
        showcaseOptOut: row.showcase_opt_out === 1,
        aiOptOut: row.ai_opt_out === 1,
        updatedAt: row.updated_at,
        files: [],
      };
      heads.push(head);
    }
    if (row.path !== null) {
      head.files.push({
        path: row.path,
        storedSha256: row.content_sha256,
        sizeBytes: row.size_bytes,
        readOnly: row.is_locked === 1,
      });
    }
  }
  return heads;
}

/** Today's files learners start with, without hidden tests. */
function visibleStarterFiles(assignment: ResolvedAssignment) {
  return initialWorkspaceFiles(
    assignment.kind,
    readStarterFiles({ config_json: assignment.configJson }),
  ).filter((file) => fileModeOf(file) !== "hidden");
}

/** Whether a submission only has the starter files. A starter file that was deleted is no work. */
function createStarterComparison(
  db: DatabaseSync,
  assignment: ResolvedAssignment,
): (submission: SubmissionHead) => boolean {
  const starters = new Map(
    visibleStarterFiles(assignment).map((file) => [
      file.path,
      { content: file.content, sha256: sha256Hex(file.content) },
    ]),
  );
  const readContent = db.prepare(
    "SELECT content_text FROM workspace_files WHERE workspace_id = ? AND path = ?",
  );
  return ({ id, kind, files }) =>
    files.every((file) => {
      const starter = starters.get(file.path);
      if (file.readOnly || starter?.sha256 === file.storedSha256) {
        return true;
      }
      if (starter === undefined || kind !== "struktogramm" || !isProgramFile(kind, file.path)) {
        return false;
      }
      const { content_text: content } = readContent.get(id, file.path) as { content_text: string };
      return isUntouchedStruktogramm(starter.content, content);
    });
}

/**
 * What the teacher wrote, with names replaced. The title may name a class of the starter files, so
 * they always belong to it. `Person1` stays free: in submissions that is the author.
 */
function readTeacherTexts(db: DatabaseSync, assignment: ResolvedAssignment) {
  const nobody = 0;
  const filter = new SubmissionPseudonymizer(
    new NameIndex(readAssignmentPeople(db, assignment)),
    nobody,
  );
  const files = visibleStarterFiles(assignment);
  const redactions = filter.redactFiles(files.map((file) => ({ ...file, keepPath: true })));
  return {
    title: filter.redactText(assignment.title),
    instructionsMarkdown: filter.redactText(assignment.instructionsMarkdown),
    starterFiles: files.map((file, index) => {
      const { content } = redactions[index]!;
      return {
        path: file.path,
        content,
        readOnly: fileModeOf(file) === "readonly",
        sha256: sha256Hex(content),
      };
    }),
  };
}

function summarizeAssignment(
  db: DatabaseSync,
  assignment: ResolvedAssignment,
): AgentAssignmentSummary {
  const isUnchanged = createStarterComparison(db, assignment);
  const heads = readSubmissionHeads(db, assignment.id).filter((head) => !head.aiOptOut);
  return {
    assignmentId: String(assignment.id),
    courseSlug: assignment.courseSlug,
    slug: assignment.slug,
    title: readTeacherTexts(db, assignment).title,
    moduleKind: assignment.kind,
    visibility: assignment.visibility,
    dueAt: assignment.dueAt,
    submissionCount: heads.length,
    changedSubmissionCount: heads.filter((head) => !isUnchanged(head)).length,
    lastChangedAt: heads.reduce<string | null>(
      (latest, head) => (latest === null || head.updatedAt > latest ? head.updatedAt : latest),
      null,
    ),
  };
}

function describeAssignment(
  db: DatabaseSync,
  assignment: ResolvedAssignment,
): AgentAssignmentContext {
  const { title, instructionsMarkdown, starterFiles } = readTeacherTexts(db, assignment);
  const context = {
    assignmentId: String(assignment.id),
    courseSlug: assignment.courseSlug,
    slug: assignment.slug,
    title,
    moduleKind: assignment.kind,
    visibility: assignment.visibility,
    dueAt: assignment.dueAt,
    instructionsMarkdown,
    starterFiles,
    hasHiddenTests: readStarterFiles({ config_json: assignment.configJson }).some(
      (file) => fileModeOf(file) === "hidden",
    ),
  };
  return { ...context, revision: sha256Hex(JSON.stringify(context)) };
}

function readLatestCheck(
  db: DatabaseSync,
  workspaceId: number,
  createReportFilter: SubmissionPseudonymizer["createReportFilter"],
): AgentLatestCheck | null {
  const run = readLatestVerificationRun(db, workspaceId, createReportFilter);
  if (run === null) {
    return null;
  }
  const { summary, tests, diagnostics } = run;
  return {
    checkedAt: run.checkedAt,
    isCurrent: run.state === readWorkspaceState(db, workspaceId),
    passed: run.passed,
    totalTests: run.totalTests,
    passedTests: run.passedTests,
    failedTests: run.failedTests,
    errorCode: run.errorCode,
    details: { untrusted: { summary, tests, diagnostics } },
  };
}

export interface RegisterAgentAssignmentRoutesOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
}

export function registerAgentAssignmentRoutes(
  app: FastifyInstance,
  options: RegisterAgentAssignmentRoutesOptions,
): void {
  const { config, dbManager } = options;

  const submissionIdOf = (ctx: AgentKeyContext, assignmentId: number, workspaceId: number) =>
    encodeSubmissionId(
      config.agentTokenMasterKey,
      ctx.keySaltHex,
      ctx.publicId,
      assignmentId,
      workspaceId,
    );
  const workspaceIdOf = (ctx: AgentKeyContext, assignmentId: number, submissionId: string) =>
    decodeSubmissionId(
      config.agentTokenMasterKey,
      ctx.keySaltHex,
      ctx.publicId,
      assignmentId,
      submissionId,
    );
  const revisionOf = (ctx: AgentKeyContext, head: SubmissionHead) =>
    computeContentRevision(config.agentTokenMasterKey, ctx.publicId, head.id, head.files);

  // GET /api/v2/agent/assignments
  app.get(
    `${OIDE_API_PREFIX}/agent/assignments`,
    {
      config: READ_POLICY,
      schema: { querystring: AgentAssignmentListQuerySchema },
      validatorCompiler: strictValidatorCompiler,
    },
    async (request, reply) => {
      const ctx = request.agentContext!;
      const query = request.query as AgentAssignmentListQuery;
      const pageSize = Number(query.limit ?? DEFAULT_PAGE_SIZE);

      const page = dbManager.read((db): AgentAssignmentListResponse => {
        const rows = db
          .prepare(
            `${ASSIGNMENT_ACCESS_SQL}
                AND a.id > ? AND (? IS NULL OR c.slug = ?)
              ORDER BY a.id`,
          )
          .all(
            ...assignmentAccessParams(ctx),
            Number(query.cursor ?? 0),
            query.courseSlug ?? null,
            query.courseSlug ?? null,
          ) as unknown as AssignmentAccessRow[];
        const readable = rows
          .map((row) => checkAssignmentAccess(ctx, row))
          .filter((result) => result.ok)
          .map((result) => result.assignment);
        const shown = readable.slice(0, pageSize);
        return {
          assignments: shown.map((assignment) => summarizeAssignment(db, assignment)),
          nextCursor: readable.length > shown.length ? String(shown.at(-1)!.id) : null,
        };
      });

      setAuditMeta(request, { itemCount: page.assignments.length });
      return reply.code(200).send(page);
    },
  );

  // GET /api/v2/agent/assignments/:assignmentId/context
  app.get(
    `${OIDE_API_PREFIX}/agent/assignments/:assignmentId/context`,
    {
      config: READ_POLICY,
      schema: { querystring: AgentAssignmentQuerySchema },
      validatorCompiler: strictValidatorCompiler,
    },
    async (request, reply) => {
      const resolved = resolveAccessibleAssignment(dbManager, request);
      if (!resolved.ok) {
        return sendDenial(request, reply, resolved);
      }
      setAuditMeta(request, { itemCount: 1 });
      return reply
        .code(200)
        .send(dbManager.read((db) => describeAssignment(db, resolved.assignment)));
    },
  );

  // GET /api/v2/agent/assignments/:assignmentId/submissions
  app.get(
    `${OIDE_API_PREFIX}/agent/assignments/:assignmentId/submissions`,
    {
      config: READ_POLICY,
      schema: { querystring: AgentSubmissionsQuerySchema },
      validatorCompiler: strictValidatorCompiler,
    },
    async (request, reply) => {
      const ctx = request.agentContext!;
      const query = request.query as AgentSubmissionsQuery;
      const purpose = query.purpose ?? "review";
      const pageSize = Number(query.limit ?? DEFAULT_PAGE_SIZE);

      const resolved = resolveAccessibleAssignment(dbManager, request);
      if (!resolved.ok) {
        return sendDenial(request, reply, resolved);
      }
      const { assignment } = resolved;

      const afterId =
        query.cursor === undefined ? 0 : workspaceIdOf(ctx, assignment.id, query.cursor);
      if (afterId === null) {
        setAuditMeta(request, { errorCode: "invalid_cursor" });
        return reply.code(400).send({
          code: "invalid_cursor",
          message: "cursor must be the nextCursor of a previous page",
        });
      }
      const since = query.updatedSince === undefined ? 0 : Date.parse(query.updatedSince);
      if (Number.isNaN(since)) {
        return reply.code(400).send({
          code: "validation_error",
          message: "querystring/updatedSince is not a valid point in time",
        });
      }

      const data = dbManager.read((db) => {
        const heads = readSubmissionHeads(db, assignment.id);
        const readable = heads.filter((head) => !head.aiOptOut);
        const allowed = readable.filter((head) => purpose !== "plenum" || !head.showcaseOptOut);
        const acknowledged = new Map(
          (
            db
              .prepare(
                `SELECT aa.workspace_id, aa.content_revision
                   FROM agent_acks aa
                   JOIN workspaces w ON w.id = aa.workspace_id
                  WHERE aa.key_id = ? AND w.assignment_id = ?`,
              )
              .all(ctx.id, assignment.id) as { workspace_id: number; content_revision: string }[]
          ).map((ack) => [ack.workspace_id, ack.content_revision]),
        );
        const matching = allowed
          .filter((head) => head.id > afterId && Date.parse(head.updatedAt) >= since)
          .map((head) => {
            const contentRevision = revisionOf(ctx, head);
            return {
              head,
              contentRevision,
              pending: acknowledged.get(head.id) !== contentRevision,
            };
          })
          .filter((entry) => query.pending === undefined || entry.pending);

        const page: typeof matching = [];
        let pageBytes = 0;
        for (const entry of matching.slice(0, pageSize)) {
          pageBytes += entry.head.files.reduce(
            (sum, file) => sum + file.sizeBytes,
            readDetailsSize(db, entry.head.id),
          );
          if (page.length > 0 && pageBytes > MAX_PAGE_BYTES) {
            break;
          }
          page.push(entry);
        }

        const isUnchanged = createStarterComparison(db, assignment);
        const readSubmission = createSubmissionReader(db, assignment);
        const submissions = page.map(({ head, contentRevision, pending }): AgentSubmission => {
          const { files, createReportFilter } = readSubmission(head.id, head.ownerId);
          return {
            submissionId: submissionIdOf(ctx, assignment.id, head.id),
            moduleKind: head.kind,
            contentRevision,
            updatedAt: head.updatedAt,
            showcaseOptOut: head.showcaseOptOut,
            unchangedFromStarter: isUnchanged(head),
            pending,
            latestCheck: readLatestCheck(db, head.id, createReportFilter),
            files: files.map(({ redaction, readOnly, sha256, updatedAt }) => ({
              path: { untrusted: redaction.path },
              content: { untrusted: redaction.content },
              readOnly,
              redacted: redaction.redacted,
              sha256,
              updatedAt,
            })),
          };
        });
        return {
          omittedByOptOut: readable.length - allowed.length,
          omittedByAiOptOut: heads.length - readable.length,
          submissions,
          nextCursor:
            matching.length > page.length ? submissions.at(-1)!.submissionId : null,
        };
      });

      setAuditMeta(request, { itemCount: data.submissions.length });
      return reply.code(200).send({
        assignmentId: String(assignment.id),
        assignmentSlug: assignment.slug,
        moduleKind: assignment.kind,
        purpose,
        notice: SUBMISSIONS_NOTICE,
        ...data,
      } satisfies AgentSubmissionsResponse);
    },
  );

  // POST /api/v2/agent/assignments/:assignmentId/acks
  app.post(
    `${OIDE_API_PREFIX}/agent/assignments/:assignmentId/acks`,
    {
      config: READ_POLICY,
      schema: { querystring: AgentAssignmentQuerySchema, body: AgentAcksRequestSchema },
      validatorCompiler: strictValidatorCompiler,
    },
    async (request, reply) => {
      const ctx = request.agentContext!;
      const { acks } = request.body as AgentAcksRequest;
      const resolved = resolveAccessibleAssignment(dbManager, request);
      if (!resolved.ok) {
        return sendDenial(request, reply, resolved);
      }
      const { assignment } = resolved;

      const results = dbManager.writeTx((db) => {
        const heads = new Map(
          readSubmissionHeads(db, assignment.id).map((head) => [head.id, head]),
        );
        // The last parameter is the current state: once acknowledged, a late answer for an older
        // one must not reopen it.
        const store = db.prepare(
          `INSERT INTO agent_acks (key_id, workspace_id, content_revision) VALUES (?, ?, ?)
           ON CONFLICT (key_id, workspace_id) DO UPDATE
              SET content_revision = excluded.content_revision, acked_at = excluded.acked_at
            WHERE agent_acks.content_revision != ?`,
        );
        return acks.map(({ submissionId, contentRevision }, index): AgentAckResult => {
          const reject = (
            code: Extract<AgentAckResult, { status: "rejected" }>["code"],
            message: string,
          ) => ({ index, submissionId, status: "rejected" as const, code, message });
          const workspaceId = workspaceIdOf(ctx, assignment.id, submissionId);
          if (workspaceId === null) {
            return reject("invalid_submission_id", "Invalid or mismatched submissionId");
          }
          const head = heads.get(workspaceId);
          if (head === undefined) {
            return reject("not_found", "Submission not found");
          }
          if (head.aiOptOut) {
            return reject("ai_opt_out_enforced", AI_OPT_OUT_MESSAGE);
          }
          const current = revisionOf(ctx, head);
          store.run(ctx.id, workspaceId, contentRevision, current);
          return {
            index,
            submissionId,
            status: "acknowledged",
            isCurrent: contentRevision === current,
          };
        });
      }, "agent:acknowledge");

      const stored = results.filter((result) => result.status === "acknowledged");
      setAuditMeta(request, {
        itemCount: stored.length,
        ...(stored.length === 0 ? { errorCode: "all_rejected" } : {}),
      });
      return reply
        .code(stored.length === 0 ? 422 : 200)
        .send({ results } satisfies AgentAcksResponse);
    },
  );
}
