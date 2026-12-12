import { randomBytes } from "node:crypto";
import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorSchema,
  BugClusterSummarySchema,
  CreateBugReportRequestSchema,
  CreateBugReportResponseSchema,
  OIDE_API_PREFIX,
  ReproBundleV1Schema,
  TriageBugClusterRequestSchema,
  type BugCategory,
  type BugClusterStatus,
  type BugClusterSummary,
  type BugQuarantineState,
  type CreateBugReportRequest,
  type ModuleKind,
  type OracleVerdict,
  type ReproBundleV1,
  type TriageBugClusterRequest,
} from "@oide/contracts";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import type { RealtimeBroker } from "../realtime/broker.js";
import { sha256Hex } from "../auth/session-service.js";

const UNDO_TTL_MS = 5_000;

// Strictly linear-time regexes for defense-in-depth server-side PII scrubbing.
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const OIDE_TOKEN_RE = /\b(?:oides|oideb|oidea2)_[A-Za-z0-9_-]{8,}\b/g;
const BEARER_HEADER_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const HOME_PATH_RE = /(?:\/home\/|\/Users\/|C:\\Users\\)[A-Za-z0-9._-]+/g;

export function scrubPiiText(
  input: string,
  extraTokens: readonly string[] = [],
): string {
  let out = input
    .replace(OIDE_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(BEARER_HEADER_RE, "Bearer [REDACTED_TOKEN]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(IPV4_RE, "[REDACTED_IP]")
    .replace(HOME_PATH_RE, "[REDACTED_HOME]");

  for (const token of extraTokens) {
    const trimmed = token.trim();
    if (trimmed.length >= 3) {
      out = out.split(trimmed).join("[REDACTED_USER]");
    }
  }
  return out;
}

function scrubReproBundle(
  bundle: ReproBundleV1,
  extraTokens: readonly string[],
): ReproBundleV1 {
  return {
    ...bundle,
    files: bundle.files.map((f) => ({
      path: scrubPiiText(f.path, extraTokens),
      content: scrubPiiText(f.content, extraTokens),
    })),
    diagnostics: bundle.diagnostics.map((d) => ({
      ...d,
      messageDe: scrubPiiText(d.messageDe, extraTokens),
      ...(d.explanationDe !== undefined
        ? { explanationDe: scrubPiiText(d.explanationDe, extraTokens) }
        : {}),
      ...(d.hintDe !== undefined
        ? { hintDe: scrubPiiText(d.hintDe, extraTokens) }
        : {}),
    })),
    ...(bundle.stdinLog !== undefined
      ? { stdinLog: scrubPiiText(bundle.stdinLog, extraTokens) }
      : {}),
    ...(bundle.errorStack !== undefined
      ? { errorStack: scrubPiiText(bundle.errorStack, extraTokens) }
      : {}),
  };
}

function deriveFingerprintKind(
  category: BugCategory,
): "ice" | "diag" | "rt" | "ui" | "other" {
  switch (category) {
    case "auto_ice":
      return "ice";
    case "compiler_wrong":
      return "diag";
    case "runtime_bug":
      return "rt";
    case "editor_ui_ipad":
      return "ui";
    default:
      return "other";
  }
}

function computeStructuralFingerprint(
  req: CreateBugReportRequest,
  scrubbedBundle: ReproBundleV1,
  quarantinePrefix: string | null,
): string {
  let detail = "";
  if (req.fingerprintHint !== undefined && req.fingerprintHint.trim().length > 0) {
    detail = req.fingerprintHint.trim();
  } else if (
    scrubbedBundle.errorStack !== undefined &&
    scrubbedBundle.errorStack.trim().length > 0
  ) {
    const firstLine = scrubbedBundle.errorStack.split("\n")[0]?.trim() ?? "";
    // Normalize line/column numbers to keep structural clusters stable.
    detail = firstLine.replace(/:\d+:\d+/g, ":L:C");
  } else if (scrubbedBundle.diagnostics.length > 0) {
    const firstDiag = scrubbedBundle.diagnostics[0]!;
    detail = firstDiag.code || firstDiag.messageDe.slice(0, 80);
  } else {
    detail = req.summary?.slice(0, 80) ?? "generic";
  }

  const parts = [
    ...(quarantinePrefix !== null ? [quarantinePrefix] : []),
    scrubbedBundle.moduleKind,
    req.category,
    detail,
  ];
  return sha256Hex(parts.join("|"));
}

function countLoc(bundle: ReproBundleV1): number {
  let loc = 0;
  for (const f of bundle.files) {
    if (f.content.length === 0) {
      continue;
    }
    loc += f.content.split("\n").length;
  }
  return loc;
}

interface BugClusterRow {
  id: number;
  fingerprint_hash: string;
  module_kind: ModuleKind;
  status: BugClusterStatus;
  occurrence_count: number;
  last_oracle_verdict: OracleVerdict | null;
  agent_approved: number;
  linked_pr_url: string | null;
  created_at: string;
  updated_at: string;
  best_public_id: string | null;
  best_category: BugCategory | null;
  has_quarantine: number;
  has_released: number;
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export interface RegisterBugReportRoutesOptions {
  readonly config: BackendConfig;
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly broker: RealtimeBroker;
}

export function registerBugReportRoutes(
  app: FastifyInstance,
  options: RegisterBugReportRoutesOptions,
): void {
  const { config, dbManager, casStore, broker } = options;

  // POST /api/v2/bug-reports — 1-click zero-PII bug report submission
  app.post(
    `${OIDE_API_PREFIX}/bug-reports`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
      schema: {
        body: CreateBugReportRequestSchema,
        response: {
          201: CreateBugReportResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as CreateBugReportRequest;
      const principal = request.authContext!.principal;
      const userId = Number.parseInt(principal.userId, 10);

      // Defense-in-depth server-side PII scrubbing (never store principal info in bug_reports!).
      const extraRedactions = [principal.username, principal.displayName];
      const scrubbedBundle = scrubReproBundle(body.reproBundle, extraRedactions);
      const scrubbedSummary =
        body.summary !== undefined
          ? scrubPiiText(body.summary, extraRedactions)
          : undefined;

      // Determine exam quarantine status from session lock or active writing attempt.
      const activeExamInfo = dbManager.read((db) => {
        if (principal.examLockAttemptId !== undefined) {
          const attemptId = parsePositiveIntId(principal.examLockAttemptId);
          if (attemptId !== null) {
            const row = db
              .prepare(
                `SELECT ea.id AS attempt_id, ea.exam_id, e.course_id
                   FROM exam_attempts ea
                   JOIN exams e ON e.id = ea.exam_id
                  WHERE ea.id = ?`,
              )
              .get(attemptId) as
              | { attempt_id: number; exam_id: number; course_id: number }
              | undefined;
            if (row !== undefined) {
              return row;
            }
          }
        }
        return db
          .prepare(
            `SELECT ea.id AS attempt_id, ea.exam_id, e.course_id
               FROM exam_attempts ea
               JOIN exams e ON e.id = ea.exam_id
              WHERE ea.user_id = ? AND ea.state = 'writing'
              ORDER BY ea.id DESC
              LIMIT 1`,
          )
          .get(userId) as
          | { attempt_id: number; exam_id: number; course_id: number }
          | undefined;
      });

      const isQuarantined =
        activeExamInfo !== undefined || body.examMode === true;
      const quarantineState: BugQuarantineState = isQuarantined
        ? "exam_quarantine"
        : "none";
      const examId = activeExamInfo?.exam_id ?? null;

      // Exam-quarantined reports use an isolated fingerprint prefix so they NEVER
      // merge into an agent_approved = 1 cluster.
      const quarantinePrefix = isQuarantined
        ? `exam_quarantine:${examId ?? "unknown"}`
        : null;
      const fingerprintHash = computeStructuralFingerprint(
        body,
        scrubbedBundle,
        quarantinePrefix,
      );
      const fingerprintKind = deriveFingerprintKind(body.category);

      // Compress and store ReproBundleV1 in CAS OUTSIDE writeTx (0 BLOBs in SQLite!).
      const bundleJson = JSON.stringify(scrubbedBundle);
      const bundleBuffer = Buffer.from(bundleJson, "utf8");
      const casBlob = await casStore.put(bundleBuffer, {
        mimeType: "application/json",
        compression: "gzip",
      });

      const codeAttached = scrubbedBundle.files.length > 0 ? 1 : 0;
      const codeLoc = countLoc(scrubbedBundle);
      const appBuildSha =
        body.env.appBuildSha.trim().length > 0
          ? body.env.appBuildSha
          : config.appBuildSha;
      const clusterTitle =
        scrubbedSummary !== undefined && scrubbedSummary.trim().length > 0
          ? scrubbedSummary.trim().slice(0, 140)
          : `${scrubbedBundle.moduleKind}:${body.category}`;

      const rawUndoToken = randomBytes(24).toString("base64url");
      const undoTokenKey = sha256Hex(rawUndoToken);
      const undoExpiresAt = new Date(Date.now() + UNDO_TTL_MS).toISOString();
      const year = new Date().getUTCFullYear();

      const inserted = dbManager.writeTx((db) => {
        const existingCluster = db
          .prepare(
            "SELECT id, canonical_report_id FROM bug_clusters WHERE fingerprint_hash = ?",
          )
          .get(fingerprintHash) as
          | { id: number; canonical_report_id: number | null }
          | undefined;

        let clusterId: number;
        if (existingCluster !== undefined) {
          clusterId = existingCluster.id;
          db.prepare(
            `UPDATE bug_clusters
                SET occurrence_count = occurrence_count + 1,
                    last_seen_build_sha = ?,
                    agent_approved = CASE WHEN ? = 1 THEN 0 ELSE agent_approved END,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(appBuildSha, isQuarantined ? 1 : 0, clusterId);
        } else {
          const res = db
            .prepare(
              `INSERT INTO bug_clusters (
                 fingerprint_hash, fingerprint_kind, module_kind, title,
                 first_seen_build_sha, last_seen_build_sha, agent_approved
               ) VALUES (?, ?, ?, ?, ?, ?, 0)`,
            )
            .run(
              fingerprintHash,
              fingerprintKind,
              scrubbedBundle.moduleKind,
              clusterTitle,
              appBuildSha,
              appBuildSha,
            );
          clusterId = Number(res.lastInsertRowid);
        }

        const seqRow = db
          .prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next_seq FROM bug_reports")
          .get() as { next_seq: number };
        const publicId = `BR-${year}-${String(seqRow.next_seq).padStart(4, "0")}`;

        const reportRes = db
          .prepare(
            `INSERT INTO bug_reports (
               public_id, cluster_id, category, module_kind, quarantine_state,
               exam_id, app_build_sha, env_summary_json, bundle_blob_sha256,
               bundle_uncompressed_bytes, code_attached, code_loc
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            publicId,
            clusterId,
            body.category,
            scrubbedBundle.moduleKind,
            quarantineState,
            examId,
            appBuildSha,
            JSON.stringify(body.env),
            casBlob.sha256,
            casBlob.uncompressedBytes,
            codeAttached,
            codeLoc,
          );
        const reportId = Number(reportRes.lastInsertRowid);

        if (existingCluster === undefined || existingCluster.canonical_report_id === null) {
          db.prepare(
            "UPDATE bug_clusters SET canonical_report_id = ? WHERE id = ?",
          ).run(reportId, clusterId);
        }

        db.prepare(
          `INSERT INTO ephemeral_tokens (token_key, purpose, payload_json, expires_at)
           VALUES (?, 'bug_undo', ?, ?)`,
        ).run(
          undoTokenKey,
          JSON.stringify({ publicId, reportId, clusterId }),
          undoExpiresAt,
        );

        return { publicId, clusterId, reportId };
      }, "bug-reports:create");

      // Emit immediate proctor SSE alert for exam-quarantined bug reports.
      if (isQuarantined && activeExamInfo !== undefined) {
        const alertEvent = {
          type: "exam.quarantine_alert" as const,
          examId: String(activeExamInfo.exam_id),
          examAttemptId: String(activeExamInfo.attempt_id),
          bugPublicId: inserted.publicId,
          category: body.category,
        };
        broker.publish(`exam:${activeExamInfo.exam_id}`, alertEvent);
        broker.publish(`course:${activeExamInfo.course_id}`, alertEvent);
      }

      return reply.code(201).send({
        publicId: inserted.publicId,
        clusterId: String(inserted.clusterId),
        quarantineState,
        undoToken: rawUndoToken,
        undoExpiresAt,
      });
    },
  );

  // DELETE /api/v2/bug-reports/:publicId/undo — 5-second undo window
  app.delete(
    `${OIDE_API_PREFIX}/bug-reports/:publicId/undo`,
    {
      config: {
        policy: {
          zones: ["ide", "control"],
          auth: "user",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { publicId: string };
      const query = (request.query ?? {}) as { undoToken?: string };
      const body = (request.body ?? {}) as { undoToken?: string };
      const headerToken = request.headers["x-undo-token"];

      const rawUndoToken =
        (typeof body.undoToken === "string" && body.undoToken.length > 0
          ? body.undoToken
          : undefined) ??
        (typeof query.undoToken === "string" && query.undoToken.length > 0
          ? query.undoToken
          : undefined) ??
        (typeof headerToken === "string" && headerToken.length > 0
          ? headerToken
          : undefined);

      if (rawUndoToken === undefined) {
        return reply.code(400).send({
          code: "missing_undo_token",
          message: "Undo token is required",
        });
      }

      const tokenKey = sha256Hex(rawUndoToken);
      const nowIso = new Date().toISOString();

      const undone = dbManager.writeTx((db) => {
        const tokenRow = db
          .prepare(
            `SELECT payload_json, expires_at, consumed_at
               FROM ephemeral_tokens
              WHERE token_key = ? AND purpose = 'bug_undo'`,
          )
          .get(tokenKey) as
          | {
              payload_json: string;
              expires_at: string;
              consumed_at: string | null;
            }
          | undefined;

        if (
          tokenRow === undefined ||
          tokenRow.consumed_at !== null ||
          tokenRow.expires_at <= nowIso
        ) {
          return false;
        }

        const payload = JSON.parse(tokenRow.payload_json) as {
          publicId?: string;
          reportId?: number;
          clusterId?: number;
        };
        if (payload.publicId !== params.publicId || payload.reportId === undefined) {
          return false;
        }

        db.prepare(
          "UPDATE ephemeral_tokens SET consumed_at = ? WHERE token_key = ?",
        ).run(nowIso, tokenKey);

        db.prepare("DELETE FROM bug_reports WHERE id = ?").run(payload.reportId);

        if (payload.clusterId !== undefined) {
          const remaining = db
            .prepare(
              "SELECT id FROM bug_reports WHERE cluster_id = ? ORDER BY code_loc ASC, id ASC LIMIT 1",
            )
            .get(payload.clusterId) as { id: number } | undefined;

          if (remaining === undefined) {
            db.prepare("DELETE FROM bug_clusters WHERE id = ?").run(
              payload.clusterId,
            );
          } else {
            db.prepare(
              `UPDATE bug_clusters
                  SET occurrence_count = MAX(1, occurrence_count - 1),
                      canonical_report_id = ?,
                      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                WHERE id = ?`,
            ).run(remaining.id, payload.clusterId);
          }
        }

        return true;
      }, "bug-reports:undo");

      if (!undone) {
        return reply.code(410).send({
          code: "undo_expired_or_invalid",
          message: "Undo token is invalid, expired, or already used",
        });
      }

      return reply.code(204).send();
    },
  );

  // GET /api/v2/cockpit/bug-clusters — Teacher Cockpit Triage list
  app.get(
    `${OIDE_API_PREFIX}/cockpit/bug-clusters`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        response: {
          200: Type.Array(BugClusterSummarySchema),
        },
      },
    },
    async (_request, reply) => {
      const rows = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT c.id, c.fingerprint_hash, c.module_kind, c.status,
                    c.occurrence_count, c.last_oracle_verdict, c.agent_approved,
                    c.linked_pr_url, c.created_at, c.updated_at,
                    (SELECT r.public_id FROM bug_reports r
                      WHERE r.cluster_id = c.id
                      ORDER BY r.code_loc ASC, r.id ASC LIMIT 1) AS best_public_id,
                    (SELECT r.category FROM bug_reports r
                      WHERE r.cluster_id = c.id
                      ORDER BY r.code_loc ASC, r.id ASC LIMIT 1) AS best_category,
                    EXISTS(SELECT 1 FROM bug_reports r
                            WHERE r.cluster_id = c.id AND r.quarantine_state = 'exam_quarantine') AS has_quarantine,
                    EXISTS(SELECT 1 FROM bug_reports r
                            WHERE r.cluster_id = c.id AND r.quarantine_state = 'released') AS has_released
               FROM bug_clusters c
              ORDER BY c.updated_at DESC, c.id DESC`,
          )
          .all() as unknown as BugClusterRow[];
      });

      const summaries: BugClusterSummary[] = rows
        .filter((r) => r.best_public_id !== null && r.best_category !== null)
        .map((r) => {
          const quarantineState: BugQuarantineState =
            r.has_quarantine === 1
              ? "exam_quarantine"
              : r.has_released === 1
                ? "released"
                : "none";
          return {
            clusterId: String(r.id),
            fingerprint: r.fingerprint_hash,
            status: r.status,
            category: r.best_category!,
            moduleKind: r.module_kind,
            quarantineState,
            reportCount: r.occurrence_count,
            bestSamplePublicId: r.best_public_id!,
            ...(r.last_oracle_verdict !== null
              ? { oracleVerdict: r.last_oracle_verdict }
              : {}),
            agentApproved: r.agent_approved === 1,
            ...(r.linked_pr_url !== null ? { prUrl: r.linked_pr_url } : {}),
            firstSeenAt: r.created_at,
            lastSeenAt: r.updated_at,
          };
        });

      return reply.code(200).send(summaries);
    },
  );

  // GET /api/v2/cockpit/bug-reports/:publicId/bundle — 1-click Repro JSON download from CAS
  app.get(
    `${OIDE_API_PREFIX}/cockpit/bug-reports/:publicId/bundle`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        response: {
          200: ReproBundleV1Schema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { publicId: string };
      const row = dbManager.read((db) => {
        return db
          .prepare(
            "SELECT bundle_blob_sha256 FROM bug_reports WHERE public_id = ?",
          )
          .get(params.publicId) as { bundle_blob_sha256: string } | undefined;
      });

      if (row === undefined) {
        return reply.code(404).send({
          code: "bug_report_not_found",
          message: "Bug report not found",
        });
      }

      const blob = await casStore.get(row.bundle_blob_sha256);
      const parsed = JSON.parse(blob.data.toString("utf8")) as ReproBundleV1;
      return reply.code(200).send(parsed);
    },
  );

  // PATCH /api/v2/cockpit/bug-clusters/:clusterId/triage
  app.patch(
    `${OIDE_API_PREFIX}/cockpit/bug-clusters/:clusterId/triage`,
    {
      config: {
        policy: {
          zones: ["control"],
          auth: "user",
          roles: ["teacher", "school_admin", "system_admin"],
        },
      },
      schema: {
        body: TriageBugClusterRequestSchema,
      },
    },
    async (request, reply) => {
      const params = request.params as { clusterId: string };
      const clusterId = parsePositiveIntId(params.clusterId);
      if (clusterId === null) {
        return reply.code(400).send({
          code: "invalid_cluster_id",
          message: "Invalid bug cluster ID",
        });
      }

      const body = request.body as TriageBugClusterRequest;
      const duplicateOfId =
        body.duplicateOfClusterId !== undefined
          ? parsePositiveIntId(body.duplicateOfClusterId)
          : undefined;
      if (body.duplicateOfClusterId !== undefined && duplicateOfId === null) {
        return reply.code(400).send({
          code: "invalid_duplicate_cluster_id",
          message: "Invalid duplicateOfClusterId",
        });
      }

      try {
        const updated = dbManager.writeTx((db) => {
          const existing = db
            .prepare("SELECT id, status, agent_approved FROM bug_clusters WHERE id = ?")
            .get(clusterId) as
            | { id: number; status: BugClusterStatus; agent_approved: number }
            | undefined;
          if (existing === undefined) {
            return null;
          }

          db.prepare(
            `UPDATE bug_clusters
                SET status = COALESCE(?, status),
                    last_oracle_verdict = COALESCE(?, last_oracle_verdict),
                    agent_approved = COALESCE(?, agent_approved),
                    duplicate_of_id = COALESCE(?, duplicate_of_id),
                    agent_notes = COALESCE(?, agent_notes),
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(
            body.status ?? null,
            body.oracleVerdict ?? null,
            body.agentApproved !== undefined
              ? body.agentApproved
                ? 1
                : 0
              : null,
            duplicateOfId ?? null,
            body.note ?? null,
            clusterId,
          );

          return db
            .prepare(
              "SELECT id, status, agent_approved, last_oracle_verdict, updated_at FROM bug_clusters WHERE id = ?",
            )
            .get(clusterId) as {
            id: number;
            status: BugClusterStatus;
            agent_approved: number;
            last_oracle_verdict: OracleVerdict | null;
            updated_at: string;
          };
        }, "bug-clusters:triage");

        if (updated === null) {
          return reply.code(404).send({
            code: "cluster_not_found",
            message: "Bug cluster not found",
          });
        }

        return reply.code(200).send({
          clusterId: String(updated.id),
          status: updated.status,
          agentApproved: updated.agent_approved === 1,
          ...(updated.last_oracle_verdict !== null
            ? { oracleVerdict: updated.last_oracle_verdict }
            : {}),
          updatedAt: updated.updated_at,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("CANNOT_APPROVE_CLUSTER_WITH_EXAM_QUARANTINE_REPORTS")) {
          return reply.code(409).send({
            code: "exam_quarantine_blocked",
            message:
              "Cannot approve a bug cluster containing exam-quarantined reports",
          });
        }
        throw err;
      }
    },
  );
}
