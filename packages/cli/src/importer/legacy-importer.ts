import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

export const EXIT_CODE_OK = 0;
export const EXIT_CODE_ERROR = 1;
export const EXIT_CODE_ACTIVE_EXAM = 2;

const MAX_DB_DUMP_BYTES = 64 * 1024 * 1024; // 64 MiB cap against zlib bombs & oversized dumps
const MAX_SPRITESHEET_BYTES = 32 * 1024 * 1024; // 32 MiB cap for spritesheet ZIPs
const SQLITE_MAGIC_HEADER = "SQLite format 3\0";

export interface ImportLegacyDbOptions {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly dataDir?: string;
  readonly targetDataDir?: string;
  readonly dryRun?: boolean;
  readonly schemaSqlPath?: string;
}

export interface ActiveExamViolation {
  readonly generation: "gen1" | "gen2";
  readonly table: string;
  readonly rowId: string;
  readonly reason: string;
}

export interface SuspectTaEscalation {
  readonly code: "SUSPECT_TA_ESCALATION";
  readonly legacyUserId: string;
  readonly username: string;
  readonly reason: string;
  readonly action: "demoted_to_student_and_tutor";
}

export interface CorruptDatabaseDump {
  readonly legacyTemplateId: string;
  readonly name: string;
  readonly reason: string;
}

export interface SpritesheetInventoryEntry {
  readonly legacyId: string;
  readonly relativePath: string;
  readonly status: "ready" | "missing" | "path_traversal_rejected";
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

export interface VerificationGatesResult {
  readonly integrityCheckOk: boolean;
  readonly foreignKeyViolations: number;
  readonly casBlobsVerified: number;
  readonly casBlobsFailed: number;
  readonly commitPseudonymExactMatch: boolean;
}

export interface ImportLegacyDbReport {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly dryRun: boolean;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly detectedLegacyTables: readonly string[];
  readonly sourceRowCounts: Readonly<Record<string, number>>;
  readonly importedRowCounts: Readonly<Record<string, number>>;
  readonly skippedTransientTables: Readonly<Record<string, number>>;
  readonly activeExamViolations: readonly ActiveExamViolation[];
  readonly suspectTaEscalations: readonly SuspectTaEscalation[];
  readonly danglingRefsNormalized: Readonly<Record<string, number>>;
  readonly corruptDatabaseDumps: readonly CorruptDatabaseDump[];
  readonly spritesheetInventory: readonly SpritesheetInventoryEntry[];
  readonly commitPseudonymPresent: boolean;
  readonly examOrphanWorkspaceCount: number;
  readonly snapshotDirtyCount: number;
  readonly agentKeysRemapped: number;
  readonly verification?: VerificationGatesResult;
}

type SqlRow = Record<string, unknown>;

const TRANSIENT_TABLES = new Set([
  "sessions",
  "single_use_tokens",
  "lti_nonces",
  "repository_locks",
  "snapshot_dirty",
  "snapshot_trash",
  "issues",
  "exam_orphan_workspaces",
  "pruefung_student_states",
]);

const VALID_MODULE_KINDS = new Set([
  "java",
  "sql",
  "struktogramm",
  "automata",
  "python",
  "web",
  "blocks",
]);

const ISSUE_CATEGORY_MAP: Readonly<Record<string, string>> = {
  fehler: "error",
  error: "error",
  vorgabe: "requirement",
  requirement: "requirement",
  tipp: "hint",
  hint: "hint",
  lob: "praise",
  praise: "praise",
  frage: "question",
  question: "question",
};

const VALID_EXAM_STATES = new Set([
  "preparing",
  "running",
  "collecting",
  "closed",
  "archived",
]);

const VALID_ATTEMPT_STATES = new Set([
  "waiting",
  "writing",
  "submitted",
  "frozen",
  "checking",
  "checked",
  "sent",
  "error",
  "archived",
]);

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function defaultSchemaSqlPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(
    here,
    "../../../../apps/backend/src/db/migrations/001_init.sql",
  );
}

function getTableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function getColumnNames(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db
    .prepare(`PRAGMA table_info(${quoteIdent(tableName)})`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function readAllRows(db: DatabaseSync, tableName: string): SqlRow[] {
  return db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all() as SqlRow[];
}

function asString(val: unknown, fallback = ""): string {
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number" || typeof val === "bigint") {
    return String(val);
  }
  return fallback;
}

function asNullableString(val: unknown): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return asString(val);
}

function asNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  if (typeof val === "string" && val.trim().length > 0) {
    const n = Number(val);
    if (Number.isFinite(n)) {
      return n;
    }
  }
  return fallback;
}

function asNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  if (typeof val === "string" && val.trim().length > 0) {
    const n = Number(val);
    if (Number.isFinite(n)) {
      return n;
    }
  }
  return null;
}

function asBoolInt(val: unknown): number {
  if (val === true || val === 1 || val === "1" || val === "true") {
    return 1;
  }
  return 0;
}

function normalizeIsoTimestamp(val: unknown, fallbackIso: string): string {
  const s = asNullableString(val);
  if (s === null || s.trim().length === 0) {
    return fallbackIso;
  }
  return s;
}

function normalizeModuleKind(raw: unknown): string {
  const v = asString(raw, "java").toLowerCase().trim();
  if (VALID_MODULE_KINDS.has(v)) {
    return v;
  }
  if (v === "sql-ide" || v === "sqlite") {
    return "sql";
  }
  if (v === "blockly" || v === "scratch") {
    return "blocks";
  }
  if (v === "html" || v === "js" || v === "javascript") {
    return "web";
  }
  return "java";
}

function slugify(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function hasZstdSupport(): boolean {
  return (
    typeof zlib.zstdCompressSync === "function" &&
    typeof zlib.zstdDecompressSync === "function"
  );
}

/**
 * Validates and resolves a spritesheet path strictly inside `<dataDir>/sprites/`.
 * Rejects any path traversal attempt (`..`, null bytes, absolute path escape).
 */
export function resolveSafeSpritesheetPath(
  dataDir: string,
  relativePath: string,
): { readonly ok: true; readonly absolutePath: string } | { readonly ok: false; readonly reason: string } {
  if (
    relativePath.includes("\0") ||
    path.isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\")
  ) {
    return { ok: false, reason: "Absolute path or null byte in spritesheet path" };
  }
  const normalizedRel = relativePath.replace(/\\/g, "/");
  const segments = normalizedRel.split("/");
  if (segments.some((s) => s === "." || s === ".." || s.length === 0)) {
    return { ok: false, reason: "Invalid or traversal segment ('.' or '..') in spritesheet path" };
  }

  const spritesRoot = path.resolve(dataDir, "sprites");
  const resolved = path.resolve(spritesRoot, normalizedRel);
  const rel = path.relative(spritesRoot, resolved);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "Resolved spritesheet path escapes sprites directory" };
  }

  return { ok: true, absolutePath: resolved };
}

function defaultSpritesheetRelativePath(id: number): string {
  const shard = (id % 256).toString(16).padStart(2, "0").toUpperCase();
  return `${shard}/${id}.zip`;
}

function checkDualActiveExamGate(
  sourceDb: DatabaseSync,
  tables: ReadonlySet<string>,
): ActiveExamViolation[] {
  const violations: ActiveExamViolation[] = [];

  // Generation 1: pruefungen / pruefung_attempts
  if (tables.has("pruefungen")) {
    const cols = getColumnNames(sourceDb, "pruefungen");
    const rows = readAllRows(sourceDb, "pruefungen");
    for (const row of rows) {
      const id = asString(row["id"], "unknown");
      const status = cols.has("status")
        ? asString(row["status"]).toLowerCase()
        : "";
      const state = cols.has("state")
        ? asString(row["state"]).toLowerCase()
        : "";
      const collectUntil = cols.has("collect_until")
        ? asNullableString(row["collect_until"])
        : null;

      if (
        status === "running" ||
        status === "active" ||
        status === "collecting"
      ) {
        violations.push({
          generation: "gen1",
          table: "pruefungen",
          rowId: id,
          reason: `pruefungen.status='${status}'`,
        });
      } else if (
        state === "running" ||
        state === "active" ||
        state === "collecting"
      ) {
        violations.push({
          generation: "gen1",
          table: "pruefungen",
          rowId: id,
          reason: `pruefungen.state='${state}'`,
        });
      } else if (collectUntil !== null && collectUntil.trim().length > 0) {
        violations.push({
          generation: "gen1",
          table: "pruefungen",
          rowId: id,
          reason: `pruefungen.collect_until IS NOT NULL (${collectUntil})`,
        });
      }
    }
  }

  if (tables.has("pruefung_attempts")) {
    const cols = getColumnNames(sourceDb, "pruefung_attempts");
    const rows = readAllRows(sourceDb, "pruefung_attempts");
    for (const row of rows) {
      const id = asString(row["id"], "unknown");
      const status = cols.has("status")
        ? asString(row["status"]).toLowerCase()
        : "";
      const state = cols.has("state")
        ? asString(row["state"]).toLowerCase()
        : "";
      const frozenAt = cols.has("frozen_at")
        ? asNullableString(row["frozen_at"])
        : "N/A";

      if (status === "writing" || status === "waiting" || status === "checking") {
        violations.push({
          generation: "gen1",
          table: "pruefung_attempts",
          rowId: id,
          reason: `pruefung_attempts.status='${status}'`,
        });
      } else if (
        state === "writing" ||
        state === "waiting" ||
        state === "checking" ||
        state === "submitted"
      ) {
        violations.push({
          generation: "gen1",
          table: "pruefung_attempts",
          rowId: id,
          reason: `pruefung_attempts.state='${state}'`,
        });
      } else if (cols.has("frozen_at") && frozenAt === null) {
        violations.push({
          generation: "gen1",
          table: "pruefung_attempts",
          rowId: id,
          reason: "pruefung_attempts.frozen_at IS NULL",
        });
      }
    }
  }

  // Generation 2: exams / exam_attempts
  if (tables.has("exams")) {
    const cols = getColumnNames(sourceDb, "exams");
    const rows = readAllRows(sourceDb, "exams");
    for (const row of rows) {
      const id = asString(row["id"], "unknown");
      const state = cols.has("state")
        ? asString(row["state"]).toLowerCase()
        : "";
      const status = cols.has("status")
        ? asString(row["status"]).toLowerCase()
        : "";
      if (
        state === "lobby" ||
        state === "active" ||
        state === "running" ||
        state === "collecting"
      ) {
        violations.push({
          generation: "gen2",
          table: "exams",
          rowId: id,
          reason: `exams.state='${state}'`,
        });
      } else if (
        status === "lobby" ||
        status === "active" ||
        status === "running" ||
        status === "collecting"
      ) {
        violations.push({
          generation: "gen2",
          table: "exams",
          rowId: id,
          reason: `exams.status='${status}'`,
        });
      }
    }
  }

  if (tables.has("exam_attempts")) {
    const cols = getColumnNames(sourceDb, "exam_attempts");
    const rows = readAllRows(sourceDb, "exam_attempts");
    for (const row of rows) {
      const id = asString(row["id"], "unknown");
      const status = cols.has("status")
        ? asString(row["status"]).toLowerCase()
        : "";
      const state = cols.has("state")
        ? asString(row["state"]).toLowerCase()
        : "";
      if (status === "lobby" || status === "writing") {
        violations.push({
          generation: "gen2",
          table: "exam_attempts",
          rowId: id,
          reason: `exam_attempts.status='${status}'`,
        });
      } else if (state === "lobby" || state === "writing") {
        violations.push({
          generation: "gen2",
          table: "exam_attempts",
          rowId: id,
          reason: `exam_attempts.state='${state}'`,
        });
      }
    }
  }

  return violations;
}

function isSuspectLtiTaRole(ltiRole: string): boolean {
  const tokens = ltiRole
    .toLowerCase()
    .split(/[/#,:\s;]+/)
    .filter((t) => t.length > 0);
  return tokens.some(
    (t) =>
      t === "teachingassistant" ||
      t === "contentdeveloper" ||
      t === "ta",
  );
}

function detectSuspectTaEscalations(
  sourceDb: DatabaseSync,
  tables: ReadonlySet<string>,
): {
  readonly escalations: SuspectTaEscalation[];
  readonly suspectUserIds: Set<string>;
} {
  const escalations: SuspectTaEscalation[] = [];
  const suspectUserIds = new Set<string>();

  if (!tables.has("users")) {
    return { escalations, suspectUserIds };
  }

  const ltiUserIds = new Set<string>();
  const ltiRolesByUserId = new Map<string, string>();
  if (tables.has("lti_users")) {
    const ltiRows = readAllRows(sourceDb, "lti_users");
    for (const r of ltiRows) {
      const uid = asString(r["user_id"]);
      if (uid.length > 0) {
        ltiUserIds.add(uid);
        const ltiRole = asString(r["roles"] ?? r["lti_role"] ?? "");
        if (ltiRole.length > 0) {
          ltiRolesByUserId.set(uid, ltiRole);
        }
      }
    }
  }

  const users = readAllRows(sourceDb, "users");
  for (const u of users) {
    const uid = asString(u["id"]);
    const username = asString(u["username"], `user_${uid}`);
    const isTeacher = asBoolInt(u["is_teacher"]) === 1;
    const isAdmin = asBoolInt(u["is_admin"]) === 1;
    const isLti = asBoolInt(u["is_lti"]) === 1 || ltiUserIds.has(uid);
    const ltiRole = (
      asString(u["lti_role"] ?? "") ||
      ltiRolesByUserId.get(uid) ||
      ""
    ).toLowerCase();
    const rawRole = asString(u["school_role"] ?? u["role"] ?? "").toLowerCase();

    let reason: string | null = null;
    if (isTeacher && isSuspectLtiTaRole(ltiRole)) {
      reason = `LTI TA/ContentDeveloper role ('${ltiRole}') has global is_teacher=1`;
    } else if (isTeacher && isLti && rawRole === "student") {
      reason = "Mismatched flags: is_teacher=1 with LTI student role";
    } else if (isAdmin && !isTeacher && rawRole === "student") {
      reason = "Mismatched flags: is_admin=1 without teacher role";
    }

    if (reason !== null) {
      suspectUserIds.add(uid);
      escalations.push({
        code: "SUSPECT_TA_ESCALATION",
        legacyUserId: uid,
        username,
        reason,
        action: "demoted_to_student_and_tutor",
      });
    }
  }

  return { escalations, suspectUserIds };
}

function hasSqliteMagicHeader(buf: Buffer): boolean {
  return (
    buf.byteLength >= SQLITE_MAGIC_HEADER.length &&
    buf.subarray(0, SQLITE_MAGIC_HEADER.length).toString("ascii") ===
      SQLITE_MAGIC_HEADER
  );
}

function decodeDatabaseDump(
  rawDump: Uint8Array,
): { readonly ok: true; readonly payload: Buffer } | { readonly ok: false; readonly reason: string } {
  const buf = Buffer.from(rawDump);
  if (buf.byteLength === 0) {
    return { ok: false, reason: "Empty database dump" };
  }
  // Check raw SQLite header "SQLite format 3\0"
  if (hasSqliteMagicHeader(buf)) {
    if (buf.byteLength > MAX_DB_DUMP_BYTES) {
      return {
        ok: false,
        reason: `Raw database dump exceeds ${MAX_DB_DUMP_BYTES} byte limit`,
      };
    }
    return { ok: true, payload: buf };
  }
  // Try zlib inflate / unzip with strict 64 MiB output cap against decompression bombs
  let decoded: Buffer;
  try {
    decoded = Buffer.from(
      zlib.inflateSync(buf, { maxOutputLength: MAX_DB_DUMP_BYTES }),
    );
  } catch (inflateErr: unknown) {
    try {
      decoded = Buffer.from(
        zlib.unzipSync(buf, { maxOutputLength: MAX_DB_DUMP_BYTES }),
      );
    } catch {
      return {
        ok: false,
        reason: `Failed to decompress database dump (or exceeded ${MAX_DB_DUMP_BYTES} byte limit): ${inflateErr instanceof Error ? inflateErr.message : String(inflateErr)}`,
      };
    }
  }
  if (!hasSqliteMagicHeader(decoded)) {
    return {
      ok: false,
      reason: "Decompressed database dump does not start with SQLite format 3 header",
    };
  }
  return { ok: true, payload: decoded };
}

interface PreparedCasBlob {
  readonly sha256: string;
  readonly uncompressedBytes: number;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly compression: "none" | "gzip" | "zstd";
  readonly diskPath: string;
}

function writeCasBlobSync(
  targetDataDir: string,
  payload: Buffer,
  mimeType: string,
  preferZstd: boolean,
): PreparedCasBlob {
  const sha256 = sha256Hex(payload);
  const uncompressedBytes = payload.byteLength;
  const blobsRoot = path.join(path.resolve(targetDataDir), "blobs", "sha256");
  const aa = sha256.slice(0, 2);
  const bb = sha256.slice(2, 4);
  const diskPath = path.join(blobsRoot, aa, bb, sha256);

  let compression: "none" | "gzip" | "zstd" = "none";
  let encoded: Buffer = payload;
  if (preferZstd) {
    if (hasZstdSupport()) {
      compression = "zstd";
      encoded = Buffer.from(zlib.zstdCompressSync(payload));
    } else {
      compression = "gzip";
      encoded = Buffer.from(zlib.gzipSync(payload));
    }
  }

  mkdirSync(path.dirname(diskPath), { recursive: true });
  const tmpPath = `${diskPath}.tmp.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, encoded, { mode: 0o600 });
    renameSync(tmpPath, diskPath);
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  return {
    sha256,
    uncompressedBytes,
    sizeBytes: encoded.byteLength,
    mimeType,
    compression,
    diskPath,
  };
}

function verifyCasBlobSync(blob: PreparedCasBlob): boolean {
  try {
    const diskBytes = readFileSync(blob.diskPath);
    let decoded: Buffer;
    if (blob.compression === "zstd") {
      decoded = Buffer.from(zlib.zstdDecompressSync(diskBytes));
    } else if (blob.compression === "gzip") {
      decoded = Buffer.from(zlib.gunzipSync(diskBytes));
    } else {
      decoded = diskBytes;
    }
    return sha256Hex(decoded) === blob.sha256;
  } catch {
    return false;
  }
}

class LegacyIdMapper {
  private readonly stateDbPath: string | null;
  private readonly memoryMap = new Map<string, number>();
  private readonly nextIdByTable = new Map<string, number>();
  private readonly pendingWrites: Array<{
    readonly legacyTable: string;
    readonly legacyId: string;
    readonly targetTable: string;
    readonly targetId: number;
  }> = [];

  constructor(stateDbPath: string | null) {
    this.stateDbPath = stateDbPath;
    if (stateDbPath !== null && existsSync(stateDbPath)) {
      const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        const hasTable = stateDb
          .prepare(
            "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='legacy_import_map'",
          )
          .get() as { ok: number } | undefined;
        if (hasTable !== undefined) {
          const rows = stateDb
            .prepare(
              "SELECT legacy_table, legacy_id, target_table, target_id FROM legacy_import_map",
            )
            .all() as Array<{
            legacy_table: string;
            legacy_id: string;
            target_table: string;
            target_id: number;
          }>;
          for (const r of rows) {
            this.memoryMap.set(`${r.legacy_table}:${r.legacy_id}`, r.target_id);
            const cur = this.nextIdByTable.get(r.target_table) ?? 1;
            if (r.target_id >= cur) {
              this.nextIdByTable.set(r.target_table, r.target_id + 1);
            }
          }
        }
      } finally {
        stateDb.close();
      }
    }
  }

  get(legacyTable: string, legacyId: string): number | undefined {
    return this.memoryMap.get(`${legacyTable}:${legacyId}`);
  }

  getOrAllocate(
    legacyTable: string,
    legacyId: string,
    targetTable: string,
  ): number {
    const key = `${legacyTable}:${legacyId}`;
    const existing = this.memoryMap.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const nextId = this.nextIdByTable.get(targetTable) ?? 1;
    this.nextIdByTable.set(targetTable, nextId + 1);
    this.memoryMap.set(key, nextId);
    this.pendingWrites.push({ legacyTable, legacyId, targetTable, targetId: nextId });
    return nextId;
  }

  /**
   * Persists newly allocated ID mappings ONLY after Phase 3 COMMIT succeeds.
   */
  commit(): void {
    if (this.stateDbPath === null || this.pendingWrites.length === 0) {
      return;
    }
    mkdirSync(path.dirname(this.stateDbPath), { recursive: true });
    const stateDb = new DatabaseSync(this.stateDbPath);
    try {
      stateDb.exec(`
        CREATE TABLE IF NOT EXISTS legacy_import_map (
          legacy_table TEXT NOT NULL,
          legacy_id    TEXT NOT NULL,
          target_table TEXT NOT NULL,
          target_id    INTEGER NOT NULL,
          PRIMARY KEY (legacy_table, legacy_id)
        ) WITHOUT ROWID, STRICT;
      `);
      stateDb.exec("BEGIN IMMEDIATE;");
      try {
        const stmt = stateDb.prepare(
          `INSERT OR IGNORE INTO legacy_import_map (legacy_table, legacy_id, target_table, target_id)
           VALUES (?, ?, ?, ?)`,
        );
        for (const w of this.pendingWrites) {
          stmt.run(w.legacyTable, w.legacyId, w.targetTable, w.targetId);
        }
        stateDb.exec("COMMIT;");
      } catch (err: unknown) {
        try {
          stateDb.exec("ROLLBACK;");
        } catch {
          // ignore rollback errors
        }
        throw err;
      }
      this.pendingWrites.length = 0;
    } finally {
      stateDb.close();
    }
  }

  close(): void {
    // No long-lived handle; state DB is opened only on read & post-commit flush.
  }
}

function remapAgentKeyRestrictions(
  rawJson: unknown,
  courseMapper: (legacyCourseId: string) => number | undefined,
  assignmentMapper: (legacyAssignmentId: string) => number | undefined,
  kind: "courses" | "tasks",
): string | null {
  if (rawJson === null || rawJson === undefined) {
    return null;
  }
  const str = asString(rawJson).trim();
  if (str.length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(str) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    const remapped: string[] = [];
    for (const item of parsed) {
      const raw = asString(item).trim();
      if (raw.length === 0) {
        continue;
      }
      // Handle formats like "12", "cls-12", "cls-12-foo", "lti-12", "task-7"
      const directMatch =
        kind === "courses" ? courseMapper(raw) : assignmentMapper(raw);
      if (directMatch !== undefined) {
        remapped.push(String(directMatch));
        continue;
      }
      const numMatch = /^(?:cls|class|course|lti|task|assign)-(\d+)/i.exec(raw);
      if (numMatch !== null) {
        const extractedId = numMatch[1]!;
        const mapped =
          kind === "courses"
            ? courseMapper(extractedId)
            : assignmentMapper(extractedId);
        if (mapped !== undefined) {
          remapped.push(String(mapped));
          continue;
        }
      }
      // Keep original canonical string if already a slug/namespace
      remapped.push(raw);
    }
    return JSON.stringify(remapped);
  } catch {
    return null;
  }
}

function sanitizeAgentScopesJson(raw: unknown): string {
  const fallback = '["submissions:read","hints:draft"]';
  const str = asNullableString(raw);
  if (str === null || str.trim().length === 0) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(str) as unknown;
    if (!Array.isArray(parsed)) {
      return fallback;
    }
    const valid = parsed.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    return JSON.stringify(valid);
  } catch {
    return fallback;
  }
}

function fileHasShowcaseOptOut(content: string): boolean {
  const firstLines = content.split(/\r?\n/, 3);
  for (const line of firstLines) {
    if (/(?:\/\/|\/\*|--|#)\s*nicht\s+zeigen/i.test(line)) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic 4-Phase 1-Shot Legacy DB Importer.
 * Strictly read-only on `--source`, idempotent across re-runs, and enforces
 * the Dual Active-Exam Hard Gate (exit code 2) and all 4 post-import gates.
 */
export function importLegacyDatabase(
  options: ImportLegacyDbOptions,
): ImportLegacyDbReport {
  const dryRun = options.dryRun === true;
  const sourcePath = path.resolve(options.sourcePath);
  const targetPath = path.resolve(options.targetPath);
  const dataDir =
    options.dataDir !== undefined ? path.resolve(options.dataDir) : undefined;
  const targetDataDir =
    options.targetDataDir !== undefined
      ? path.resolve(options.targetDataDir)
      : path.dirname(targetPath);

  if (!existsSync(sourcePath)) {
    return {
      ok: false,
      exitCode: EXIT_CODE_ERROR,
      errorCode: "source_not_found",
      errorMessage: `Legacy source database not found: ${sourcePath}`,
      dryRun,
      sourcePath,
      targetPath,
      detectedLegacyTables: [],
      sourceRowCounts: {},
      importedRowCounts: {},
      skippedTransientTables: {},
      activeExamViolations: [],
      suspectTaEscalations: [],
      danglingRefsNormalized: {},
      corruptDatabaseDumps: [],
      spritesheetInventory: [],
      commitPseudonymPresent: false,
      examOrphanWorkspaceCount: 0,
      snapshotDirtyCount: 0,
      agentKeysRemapped: 0,
    };
  }

  // Strictly read-only open of legacy source database!
  const sourceDb = new DatabaseSync(sourcePath, { readOnly: true });
  let mapper: LegacyIdMapper | null = null;
  let targetDb: DatabaseSync | null = null;

  try {
    // =========================================================================
    // PHASE 1: Preflight, Dynamic Table Discovery & Dual Active-Exam Hard Gate
    // =========================================================================
    const tables = getTableNames(sourceDb);
    const detectedLegacyTables = Array.from(tables).sort();

    const sourceRowCounts: Record<string, number> = {};
    const skippedTransientTables: Record<string, number> = {};

    for (const table of detectedLegacyTables) {
      const cntRow = sourceDb
        .prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)}`)
        .get() as { c: number };
      sourceRowCounts[table] = cntRow.c;
      if (TRANSIENT_TABLES.has(table)) {
        skippedTransientTables[table] = cntRow.c;
      }
    }

    const examOrphanWorkspaceCount = sourceRowCounts["exam_orphan_workspaces"] ?? 0;
    const snapshotDirtyCount = sourceRowCounts["snapshot_dirty"] ?? 0;

    // Dual Active-Exam Hard Gate (Exit Code 2)
    const activeExamViolations = checkDualActiveExamGate(sourceDb, tables);
    if (activeExamViolations.length > 0) {
      return {
        ok: false,
        exitCode: EXIT_CODE_ACTIVE_EXAM,
        errorCode: "active_exam_in_progress",
        errorMessage: `Active exam detected (${activeExamViolations.length} violation(s)). Wait until all exams are frozen/closed before cutover.`,
        dryRun,
        sourcePath,
        targetPath,
        detectedLegacyTables,
        sourceRowCounts,
        importedRowCounts: {},
        skippedTransientTables,
        activeExamViolations,
        suspectTaEscalations: [],
        danglingRefsNormalized: {},
        corruptDatabaseDumps: [],
        spritesheetInventory: [],
        commitPseudonymPresent: false,
        examOrphanWorkspaceCount,
        snapshotDirtyCount,
        agentKeysRemapped: 0,
      };
    }

    // TA Role Escalation Audit
    const { escalations: suspectTaEscalations, suspectUserIds } =
      detectSuspectTaEscalations(sourceDb, tables);

    // Check commit-pseudonym secret
    let sourceCommitPseudonym: string | null = null;
    const sourceSecrets: SqlRow[] = tables.has("server_secrets")
      ? readAllRows(sourceDb, "server_secrets")
      : [];
    for (const s of sourceSecrets) {
      if (asString(s["name"]) === "commit-pseudonym") {
        sourceCommitPseudonym = asString(
          s["value_enc"] ?? s["value"] ?? s["secret"] ?? "",
        );
      }
    }

    // Load source tables into memory for deterministic preflight & FK checking
    const srcSchools = tables.has("schools") ? readAllRows(sourceDb, "schools") : [];
    const srcUsers = tables.has("users") ? readAllRows(sourceDb, "users") : [];
    const srcCoursesTable = tables.has("courses")
      ? "courses"
      : tables.has("classes")
        ? "classes"
        : null;
    const srcCourses =
      srcCoursesTable !== null ? readAllRows(sourceDb, srcCoursesTable) : [];
    const srcMemberships = tables.has("course_memberships")
      ? readAllRows(sourceDb, "course_memberships")
      : [];
    const srcAssignments = tables.has("assignments")
      ? readAllRows(sourceDb, "assignments")
      : [];
    const srcWorkspaces = tables.has("workspaces")
      ? readAllRows(sourceDb, "workspaces")
      : [];
    const srcFilesTable = tables.has("workspace_files")
      ? "workspace_files"
      : tables.has("files")
        ? "files"
        : null;
    const srcFiles =
      srcFilesTable !== null ? readAllRows(sourceDb, srcFilesTable) : [];
    const srcDbTemplates = tables.has("database_templates")
      ? readAllRows(sourceDb, "database_templates")
      : [];
    const srcSpritesheets = tables.has("spritesheets")
      ? readAllRows(sourceDb, "spritesheets")
      : [];
    const srcIssues = tables.has("workspace_issues")
      ? readAllRows(sourceDb, "workspace_issues")
      : [];
    const srcIssueComments = tables.has("workspace_issue_comments")
      ? readAllRows(sourceDb, "workspace_issue_comments")
      : [];
    const srcExamsTable = tables.has("exams")
      ? "exams"
      : tables.has("pruefungen")
        ? "pruefungen"
        : null;
    const srcExams =
      srcExamsTable !== null ? readAllRows(sourceDb, srcExamsTable) : [];
    const srcExamAttemptsTable = tables.has("exam_attempts")
      ? "exam_attempts"
      : tables.has("pruefung_attempts")
        ? "pruefung_attempts"
        : null;
    const srcExamAttempts =
      srcExamAttemptsTable !== null
        ? readAllRows(sourceDb, srcExamAttemptsTable)
        : [];
    const srcAgentKeys = tables.has("agent_keys")
      ? readAllRows(sourceDb, "agent_keys")
      : [];

    // Collect valid source ID sets for dangling-ref normalization
    const validSchoolIds = new Set(srcSchools.map((r) => asString(r["id"])));
    const validUserIds = new Set(srcUsers.map((r) => asString(r["id"])));
    const validCourseIds = new Set(srcCourses.map((r) => asString(r["id"])));
    const validAssignmentIds = new Set(
      srcAssignments.map((r) => asString(r["id"])),
    );
    const validWorkspaceIds = new Set(
      srcWorkspaces.map((r) => asString(r["id"])),
    );
    const validFileIds = new Set(srcFiles.map((r) => asString(r["id"])));
    const validSpritesheetIds = new Set(
      srcSpritesheets.map((r) => asString(r["id"])),
    );

    const orphanWorkspaceIds = new Set<string>();
    if (tables.has("exam_orphan_workspaces")) {
      for (const r of readAllRows(sourceDb, "exam_orphan_workspaces")) {
        orphanWorkspaceIds.add(asString(r["workspace_id"] ?? r["id"]));
      }
    }

    const danglingRefsNormalized: Record<string, number> = {};
    const recordDangling = (col: string): void => {
      danglingRefsNormalized[col] = (danglingRefsNormalized[col] ?? 0) + 1;
    };

    // Preflight dangling-ref scan across legacy tables
    for (const u of srcUsers) {
      const schId = asNullableString(u["school_id"]);
      if (schId !== null && validSchoolIds.size > 0 && !validSchoolIds.has(schId)) {
        recordDangling("users.school_id");
      }
      const clsId = asNullableString(u["klasse_id"]);
      if (clsId !== null && !validCourseIds.has(clsId)) {
        recordDangling("users.klasse_id");
      }
      const curWs = asNullableString(u["current_workspace_id"]);
      if (curWs !== null && !validWorkspaceIds.has(curWs)) {
        recordDangling("users.current_workspace_id");
      }
    }

    for (const ws of srcWorkspaces) {
      const parentId = asNullableString(ws["parent_folder_id"]);
      if (parentId !== null && !validWorkspaceIds.has(parentId)) {
        recordDangling("workspaces.parent_folder_id");
      }
      const curFileId = asNullableString(ws["current_file_id"]);
      if (curFileId !== null && !validFileIds.has(curFileId)) {
        recordDangling("workspaces.current_file_id");
      }
      const courseId = asNullableString(ws["course_id"] ?? ws["klasse_id"]);
      if (courseId !== null && !validCourseIds.has(courseId)) {
        recordDangling("workspaces.course_id");
      }
      const assignId = asNullableString(ws["assignment_id"]);
      if (assignId !== null && !validAssignmentIds.has(assignId)) {
        recordDangling("workspaces.assignment_id");
      }
      const spriteId = asNullableString(ws["spritesheet_id"]);
      if (spriteId !== null && !validSpritesheetIds.has(spriteId)) {
        recordDangling("workspaces.spritesheet_id");
      }
    }

    for (const f of srcFiles) {
      const wsId = asString(f["workspace_id"]);
      if (!validWorkspaceIds.has(wsId)) {
        recordDangling("files.workspace_id");
      }
      const parentId = asNullableString(f["parent_folder_id"]);
      if (parentId !== null && !validFileIds.has(parentId)) {
        recordDangling("files.parent_folder_id");
      }
      const copyId = asNullableString(f["is_copy_of_id"]);
      if (copyId !== null && !validFileIds.has(copyId)) {
        recordDangling("files.is_copy_of_id");
      }
    }

    // =========================================================================
    // PHASE 2: External Artifacts & CAS BLOB Migration (outside SQLite tx!)
    // =========================================================================
    const corruptDatabaseDumps: CorruptDatabaseDump[] = [];
    const preparedDbTemplates: Array<{
      readonly row: SqlRow;
      readonly blob: PreparedCasBlob;
    }> = [];
    const writtenBlobs: PreparedCasBlob[] = [];
    const seenBlobSha = new Set<string>();

    for (const tpl of srcDbTemplates) {
      const legacyId = asString(tpl["id"]);
      const name = asString(tpl["name"] ?? tpl["title"], `db-${legacyId}`);
      const compacted = asNumber(tpl["compacted"], 0);
      if (compacted === -1) {
        corruptDatabaseDumps.push({
          legacyTemplateId: legacyId,
          name,
          reason: "Legacy database_templates.compacted = -1 (marked corrupt)",
        });
        continue;
      }
      const dump = tpl["dump"];
      if (!(dump instanceof Uint8Array)) {
        corruptDatabaseDumps.push({
          legacyTemplateId: legacyId,
          name,
          reason: "Missing or non-binary dump BLOB",
        });
        continue;
      }
      const decoded = decodeDatabaseDump(dump);
      if (!decoded.ok) {
        corruptDatabaseDumps.push({
          legacyTemplateId: legacyId,
          name,
          reason: decoded.reason,
        });
        continue;
      }

      if (!dryRun) {
        const blob = writeCasBlobSync(
          targetDataDir,
          decoded.payload,
          "application/x-sqlite3",
          true,
        );
        if (!seenBlobSha.has(blob.sha256)) {
          seenBlobSha.add(blob.sha256);
          writtenBlobs.push(blob);
        }
        preparedDbTemplates.push({ row: tpl, blob });
      }
    }

    // Spritesheets inventory & path traversal check
    const spritesheetInventory: SpritesheetInventoryEntry[] = [];
    const preparedSpritesheets = new Map<string, PreparedCasBlob>();

    for (const sp of srcSpritesheets) {
      const legacyId = asString(sp["id"]);
      const explicitRelPath = asNullableString(sp["path"] ?? sp["file_path"]);
      const relPath =
        explicitRelPath !== null && explicitRelPath.length > 0
          ? explicitRelPath
          : defaultSpritesheetRelativePath(asNumber(sp["id"], 0));

      if (dataDir === undefined) {
        // Still validate path traversal even if dataDir is not set
        const safeCheck = resolveSafeSpritesheetPath("/dummy", relPath);
        if (!safeCheck.ok) {
          spritesheetInventory.push({
            legacyId,
            relativePath: relPath,
            status: "path_traversal_rejected",
          });
          return {
            ok: false,
            exitCode: EXIT_CODE_ERROR,
            errorCode: "path_traversal_rejected",
            errorMessage: `Spritesheet #${legacyId} rejected: ${safeCheck.reason}`,
            dryRun,
            sourcePath,
            targetPath,
            detectedLegacyTables,
            sourceRowCounts,
            importedRowCounts: {},
            skippedTransientTables,
            activeExamViolations,
            suspectTaEscalations,
            danglingRefsNormalized,
            corruptDatabaseDumps,
            spritesheetInventory,
            commitPseudonymPresent: sourceCommitPseudonym !== null,
            examOrphanWorkspaceCount,
            snapshotDirtyCount,
            agentKeysRemapped: 0,
          };
        }
        spritesheetInventory.push({
          legacyId,
          relativePath: relPath,
          status: "missing",
        });
        continue;
      }

      const safe = resolveSafeSpritesheetPath(dataDir, relPath);
      if (!safe.ok) {
        spritesheetInventory.push({
          legacyId,
          relativePath: relPath,
          status: "path_traversal_rejected",
        });
        return {
          ok: false,
          exitCode: EXIT_CODE_ERROR,
          errorCode: "path_traversal_rejected",
          errorMessage: `Spritesheet #${legacyId} rejected: ${safe.reason}`,
          dryRun,
          sourcePath,
          targetPath,
          detectedLegacyTables,
          sourceRowCounts,
          importedRowCounts: {},
          skippedTransientTables,
          activeExamViolations,
          suspectTaEscalations,
          danglingRefsNormalized,
          corruptDatabaseDumps,
          spritesheetInventory,
          commitPseudonymPresent: sourceCommitPseudonym !== null,
          examOrphanWorkspaceCount,
          snapshotDirtyCount,
          agentKeysRemapped: 0,
        };
      }

      if (!existsSync(safe.absolutePath)) {
        spritesheetInventory.push({
          legacyId,
          relativePath: relPath,
          status: "missing",
        });
        continue;
      }

      // Symlink escape, regular-file & size cap validation BEFORE readFileSync!
      const spritesRoot = path.resolve(dataDir, "sprites");
      let realSpritesRoot: string;
      let realTarget: string;
      let fileSize: number;
      try {
        const lstat = lstatSync(safe.absolutePath);
        realSpritesRoot = realpathSync(spritesRoot);
        realTarget = realpathSync(safe.absolutePath);
        const relAfterRealpath = path.relative(realSpritesRoot, realTarget);
        if (
          relAfterRealpath.length === 0 ||
          relAfterRealpath.startsWith("..") ||
          path.isAbsolute(relAfterRealpath)
        ) {
          spritesheetInventory.push({
            legacyId,
            relativePath: relPath,
            status: "path_traversal_rejected",
          });
          return {
            ok: false,
            exitCode: EXIT_CODE_ERROR,
            errorCode: "path_traversal_rejected",
            errorMessage: `Spritesheet #${legacyId} rejected: symlink escapes sprites directory`,
            dryRun,
            sourcePath,
            targetPath,
            detectedLegacyTables,
            sourceRowCounts,
            importedRowCounts: {},
            skippedTransientTables,
            activeExamViolations,
            suspectTaEscalations,
            danglingRefsNormalized,
            corruptDatabaseDumps,
            spritesheetInventory,
            commitPseudonymPresent: sourceCommitPseudonym !== null,
            examOrphanWorkspaceCount,
            snapshotDirtyCount,
            agentKeysRemapped: 0,
          };
        }
        const st = lstat.isSymbolicLink() ? statSync(realTarget) : lstat;
        if (!st.isFile()) {
          spritesheetInventory.push({
            legacyId,
            relativePath: relPath,
            status: "path_traversal_rejected",
          });
          return {
            ok: false,
            exitCode: EXIT_CODE_ERROR,
            errorCode: "path_traversal_rejected",
            errorMessage: `Spritesheet #${legacyId} rejected: target is not a regular file`,
            dryRun,
            sourcePath,
            targetPath,
            detectedLegacyTables,
            sourceRowCounts,
            importedRowCounts: {},
            skippedTransientTables,
            activeExamViolations,
            suspectTaEscalations,
            danglingRefsNormalized,
            corruptDatabaseDumps,
            spritesheetInventory,
            commitPseudonymPresent: sourceCommitPseudonym !== null,
            examOrphanWorkspaceCount,
            snapshotDirtyCount,
            agentKeysRemapped: 0,
          };
        }
        fileSize = st.size;
      } catch {
        spritesheetInventory.push({
          legacyId,
          relativePath: relPath,
          status: "path_traversal_rejected",
        });
        return {
          ok: false,
          exitCode: EXIT_CODE_ERROR,
          errorCode: "path_traversal_rejected",
          errorMessage: `Spritesheet #${legacyId} rejected: broken symlink or inaccessible target`,
          dryRun,
          sourcePath,
          targetPath,
          detectedLegacyTables,
          sourceRowCounts,
          importedRowCounts: {},
          skippedTransientTables,
          activeExamViolations,
          suspectTaEscalations,
          danglingRefsNormalized,
          corruptDatabaseDumps,
          spritesheetInventory,
          commitPseudonymPresent: sourceCommitPseudonym !== null,
          examOrphanWorkspaceCount,
          snapshotDirtyCount,
          agentKeysRemapped: 0,
        };
      }

      if (fileSize > MAX_SPRITESHEET_BYTES) {
        spritesheetInventory.push({
          legacyId,
          relativePath: relPath,
          status: "path_traversal_rejected",
          sizeBytes: fileSize,
        });
        return {
          ok: false,
          exitCode: EXIT_CODE_ERROR,
          errorCode: "spritesheet_too_large",
          errorMessage: `Spritesheet #${legacyId} exceeds ${MAX_SPRITESHEET_BYTES} byte limit (${fileSize} bytes)`,
          dryRun,
          sourcePath,
          targetPath,
          detectedLegacyTables,
          sourceRowCounts,
          importedRowCounts: {},
          skippedTransientTables,
          activeExamViolations,
          suspectTaEscalations,
          danglingRefsNormalized,
          corruptDatabaseDumps,
          spritesheetInventory,
          commitPseudonymPresent: sourceCommitPseudonym !== null,
          examOrphanWorkspaceCount,
          snapshotDirtyCount,
          agentKeysRemapped: 0,
        };
      }

      const zipBytes = readFileSync(realTarget);
      const digest = sha256Hex(zipBytes);
      spritesheetInventory.push({
        legacyId,
        relativePath: relPath,
        status: "ready",
        sha256: digest,
        sizeBytes: zipBytes.byteLength,
      });

      if (!dryRun) {
        const blob = writeCasBlobSync(
          targetDataDir,
          zipBytes,
          "application/zip",
          false,
        );
        if (!seenBlobSha.has(blob.sha256)) {
          seenBlobSha.add(blob.sha256);
          writtenBlobs.push(blob);
        }
        preparedSpritesheets.set(legacyId, blob);
      }
    }

    // If --dry-run, stop here without creating or modifying target DB / CAS!
    if (dryRun) {
      return {
        ok: true,
        exitCode: EXIT_CODE_OK,
        dryRun: true,
        sourcePath,
        targetPath,
        detectedLegacyTables,
        sourceRowCounts,
        importedRowCounts: {},
        skippedTransientTables,
        activeExamViolations,
        suspectTaEscalations,
        danglingRefsNormalized,
        corruptDatabaseDumps,
        spritesheetInventory,
        commitPseudonymPresent: sourceCommitPseudonym !== null,
        examOrphanWorkspaceCount,
        snapshotDirtyCount,
        agentKeysRemapped: srcAgentKeys.length,
      };
    }

    // =========================================================================
    // PHASE 3: Single Atomic Target Transaction (BEGIN IMMEDIATE ... COMMIT)
    // =========================================================================
    mkdirSync(path.dirname(targetPath), { recursive: true });
    mapper = new LegacyIdMapper(`${targetPath}.import-state.db`);
    targetDb = new DatabaseSync(targetPath);
    targetDb.exec("PRAGMA journal_mode = WAL;");
    targetDb.exec("PRAGMA foreign_keys = ON;");

    const existingTargetTables = getTableNames(targetDb);
    if (!existingTargetTables.has("schools")) {
      const schemaPath = options.schemaSqlPath ?? defaultSchemaSqlPath();
      const schemaSql = readFileSync(schemaPath, "utf8");
      targetDb.exec(schemaSql);
    }

    const nowIso = new Date().toISOString();
    const importedRowCounts: Record<string, number> = {};
    const incImported = (table: string, delta = 1): void => {
      importedRowCounts[table] = (importedRowCounts[table] ?? 0) + delta;
    };

    let agentKeysRemapped = 0;
    let inTransaction = false;

    try {
      targetDb.exec("BEGIN IMMEDIATE;");
      inTransaction = true;
      targetDb.exec("PRAGMA defer_foreign_keys = ON;");

      // 1. server_secrets (bit-exact preservation!)
      const upsertSecret = targetDb.prepare(
        `INSERT INTO server_secrets (name, value_enc, created_at, rotated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc`,
      );
      for (const s of sourceSecrets) {
        const name = asString(s["name"]);
        const valueEnc = asString(
          s["value_enc"] ?? s["value"] ?? s["secret"] ?? "",
        );
        if (name.length === 0) {
          continue;
        }
        upsertSecret.run(
          name,
          valueEnc,
          normalizeIsoTimestamp(s["created_at"], nowIso),
          asNullableString(s["rotated_at"]),
        );
        incImported("server_secrets");
      }

      // 2. blobs (CAS metadata)
      const upsertBlob = targetDb.prepare(
        `INSERT INTO blobs (sha256, size_bytes, uncompressed_bytes, mime_type, compression, last_verified_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO UPDATE SET last_verified_at = excluded.last_verified_at`,
      );
      for (const b of writtenBlobs) {
        upsertBlob.run(
          b.sha256,
          b.sizeBytes,
          b.uncompressedBytes,
          b.mimeType,
          b.compression,
          nowIso,
        );
        incImported("blobs");
      }

      // 3. schools
      const upsertSchool = targetDb.prepare(
        `INSERT INTO schools (id, slug, name, short_code, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      );
      let defaultSchoolId: number;
      if (srcSchools.length === 0) {
        defaultSchoolId = mapper.getOrAllocate("schools", "default", "schools");
        upsertSchool.run(
          defaultSchoolId,
          "default-school",
          "Default School",
          "DEF",
          "{}",
          nowIso,
          nowIso,
        );
        incImported("schools");
      } else {
        defaultSchoolId = -1;
        for (const sch of srcSchools) {
          const legacyId = asString(sch["id"]);
          const targetId = mapper.getOrAllocate("schools", legacyId, "schools");
          if (defaultSchoolId === -1) {
            defaultSchoolId = targetId;
          }
          const name = asString(sch["name"], `School ${legacyId}`);
          const slug = slugify(
            asString(sch["slug"], `${name}-${legacyId}`),
            `school-${legacyId}`,
          );
          upsertSchool.run(
            targetId,
            slug,
            name,
            asString(sch["short_code"] ?? sch["kuerzel"] ?? ""),
            "{}",
            normalizeIsoTimestamp(sch["created_at"], nowIso),
            normalizeIsoTimestamp(sch["updated_at"], nowIso),
          );
          incImported("schools");
        }
      }

      // 4. users (Pass 1)
      const upsertUser = targetDb.prepare(
        `INSERT INTO users (
           id, school_id, username, display_name, first_name, last_name, email,
           school_role, password_hash, is_ephemeral, is_locked, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           school_role = excluded.school_role,
           updated_at = excluded.updated_at`,
      );
      const seenUsernamesBySchool = new Set<string>();
      for (const u of srcUsers) {
        const legacyId = asString(u["id"]);
        const targetId = mapper.getOrAllocate("users", legacyId, "users");
        const legacySchoolId = asNullableString(u["school_id"]);
        const schoolId =
          legacySchoolId !== null
            ? (mapper.get("schools", legacySchoolId) ?? defaultSchoolId)
            : defaultSchoolId;

        let username = asString(u["username"], `user_${legacyId}`).trim();
        const dedupKey = `${schoolId}:${username.toLowerCase()}`;
        if (seenUsernamesBySchool.has(dedupKey)) {
          username = `${username}_${legacyId}`;
        }
        seenUsernamesBySchool.add(`${schoolId}:${username.toLowerCase()}`);

        const firstName = asString(u["first_name"] ?? u["rufname"] ?? "");
        const lastName = asString(u["last_name"] ?? u["familienname"] ?? "");
        const displayName =
          asString(u["display_name"] ?? "") ||
          `${firstName} ${lastName}`.trim() ||
          username;

        let schoolRole = "student";
        if (suspectUserIds.has(legacyId)) {
          // Never auto-escalate suspect TA accounts!
          schoolRole = "student";
        } else {
          const explicitRole = asString(u["school_role"] ?? "").toLowerCase();
          if (
            explicitRole === "student" ||
            explicitRole === "teacher" ||
            explicitRole === "school_admin" ||
            explicitRole === "system_admin"
          ) {
            schoolRole = explicitRole;
          } else if (asBoolInt(u["is_admin"]) === 1) {
            schoolRole = "school_admin";
          } else if (asBoolInt(u["is_teacher"]) === 1) {
            schoolRole = "teacher";
          }
        }

        upsertUser.run(
          targetId,
          schoolId,
          username,
          displayName,
          firstName,
          lastName,
          asNullableString(u["email"] ?? u["mail"]),
          schoolRole,
          asNullableString(u["password_hash"] ?? u["password"]),
          asBoolInt(u["is_ephemeral"]),
          asBoolInt(u["is_locked"]),
          normalizeIsoTimestamp(u["created_at"], nowIso),
          normalizeIsoTimestamp(u["updated_at"], nowIso),
        );
        incImported("users");
      }

      // 5. courses (from courses or classes)
      const upsertCourse = targetDb.prepare(
        `INSERT INTO courses (
           id, school_id, slug, title, school_year, grade_band,
           standalone_mode, archived_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'full', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
      );
      const seenCourseSlugs = new Set<string>();
      for (const c of srcCourses) {
        const legacyId = asString(c["id"]);
        const targetId = mapper.getOrAllocate("courses", legacyId, "courses");
        const legacySchoolId = asNullableString(c["school_id"]);
        const schoolId =
          legacySchoolId !== null
            ? (mapper.get("schools", legacySchoolId) ?? defaultSchoolId)
            : defaultSchoolId;
        const title = asString(c["title"] ?? c["name"], `Course ${legacyId}`);
        const schoolYear = asString(c["school_year"] ?? "2026/27");
        let slug = slugify(
          asString(c["slug"], `${schoolYear.replace("/", "-")}/${title}`),
          `course-${legacyId}`,
        );
        if (seenCourseSlugs.has(`${schoolId}:${slug}`)) {
          slug = `${slug}-${legacyId}`;
        }
        seenCourseSlugs.add(`${schoolId}:${slug}`);

        const rawGradeBand = asString(c["grade_band"] ?? "sek2");
        const gradeBand =
          rawGradeBand === "sek1_56" ||
          rawGradeBand === "sek1_710" ||
          rawGradeBand === "sek2" ||
          rawGradeBand === "ag" ||
          rawGradeBand === "other"
            ? rawGradeBand
            : "sek2";

        upsertCourse.run(
          targetId,
          schoolId,
          slug,
          title,
          schoolYear,
          gradeBand,
          asNullableString(c["archived_at"]),
          normalizeIsoTimestamp(c["created_at"], nowIso),
          normalizeIsoTimestamp(c["updated_at"], nowIso),
        );
        incImported("courses");
      }

      // 6. course_memberships (explicit + derived from legacy classes.lehrkraft_id & users.klasse_id)
      const upsertMembership = targetDb.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source, created_at, updated_at)
         VALUES (?, ?, ?, 'manual', ?, ?)
         ON CONFLICT(course_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
      );
      for (const m of srcMemberships) {
        const courseId = mapper.get("courses", asString(m["course_id"]));
        const userId = mapper.get("users", asString(m["user_id"]));
        if (courseId === undefined || userId === undefined) {
          recordDangling("course_memberships.ref");
          continue;
        }
        const rawRole = asString(m["role"], "student");
        const role = suspectUserIds.has(asString(m["user_id"]))
          ? "tutor"
          : rawRole === "student" ||
              rawRole === "tutor" ||
              rawRole === "co_teacher" ||
              rawRole === "teacher" ||
              rawRole === "substitute"
            ? rawRole
            : "student";
        upsertMembership.run(courseId, userId, role, nowIso, nowIso);
        incImported("course_memberships");
      }
      for (const c of srcCourses) {
        const courseId = mapper.get("courses", asString(c["id"]));
        if (courseId === undefined) {
          continue;
        }
        const teacherId = asNullableString(c["lehrkraft_id"]);
        if (teacherId !== null) {
          const mapped = mapper.get("users", teacherId);
          if (mapped !== undefined) {
            upsertMembership.run(
              courseId,
              mapped,
              suspectUserIds.has(teacherId) ? "tutor" : "teacher",
              nowIso,
              nowIso,
            );
            incImported("course_memberships");
          }
        }
        const coTeacherId = asNullableString(c["zweitlehrkraft_id"]);
        if (coTeacherId !== null) {
          const mapped = mapper.get("users", coTeacherId);
          if (mapped !== undefined) {
            upsertMembership.run(
              courseId,
              mapped,
              suspectUserIds.has(coTeacherId) ? "tutor" : "co_teacher",
              nowIso,
              nowIso,
            );
            incImported("course_memberships");
          }
        }
      }
      for (const u of srcUsers) {
        const klasseId = asNullableString(u["klasse_id"]);
        if (klasseId !== null) {
          const courseId = mapper.get("courses", klasseId);
          const userId = mapper.get("users", asString(u["id"]));
          if (courseId !== undefined && userId !== undefined) {
            upsertMembership.run(
              courseId,
              userId,
              suspectUserIds.has(asString(u["id"])) ? "tutor" : "student",
              nowIso,
              nowIso,
            );
            incImported("course_memberships");
          }
        }
      }

      // 7. database_templates -> templates(kind='database') + template_revisions (preserving embed_token 1:1!)
      const upsertTemplate = targetDb.prepare(
        `INSERT INTO templates (
           id, school_id, owner_id, slug, title, description, kind,
           visibility, embed_token, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'database', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           embed_token = excluded.embed_token,
           updated_at = excluded.updated_at`,
      );
      const upsertTemplateRev = targetDb.prepare(
        `INSERT INTO template_revisions (
           template_id, revision_no, source, content_sha256, manifest_json,
           bundle_blob_sha256, qa_status, created_at
         ) VALUES (?, 1, 'import', ?, ?, ?, 'verified', ?)
         ON CONFLICT(template_id, revision_no) DO UPDATE SET
           content_sha256 = excluded.content_sha256,
           bundle_blob_sha256 = excluded.bundle_blob_sha256`,
      );
      for (const item of preparedDbTemplates) {
        const tpl = item.row;
        const legacyId = asString(tpl["id"]);
        const targetId = mapper.getOrAllocate(
          "database_templates",
          legacyId,
          "templates",
        );
        const ownerLegacyId = asNullableString(tpl["owner_id"]);
        const ownerId =
          ownerLegacyId !== null ? (mapper.get("users", ownerLegacyId) ?? null) : null;
        const title = asString(tpl["name"] ?? tpl["title"], `Database ${legacyId}`);
        const slug = slugify(
          asString(tpl["slug"], `legacy-db/${title}-${legacyId}`),
          `legacy-db/${legacyId}`,
        );
        const embedToken = asNullableString(tpl["embed_token"]);
        const embedPublic = asBoolInt(tpl["embed_public"]) === 1;
        const publishedTo = asNumber(tpl["published_to"], 0);
        // Keep private check databases strictly private!
        const visibility =
          embedPublic && embedToken !== null
            ? "embed_public"
            : publishedTo > 0
              ? "school"
              : "private";

        upsertTemplate.run(
          targetId,
          defaultSchoolId,
          ownerId,
          slug,
          title,
          asString(tpl["description"] ?? ""),
          visibility,
          embedToken,
          normalizeIsoTimestamp(tpl["created_at"], nowIso),
          normalizeIsoTimestamp(tpl["updated_at"], nowIso),
        );
        upsertTemplateRev.run(
          targetId,
          item.blob.sha256,
          JSON.stringify({ legacyDatabaseTemplateId: legacyId }),
          item.blob.sha256,
          nowIso,
        );
        incImported("templates");
        incImported("template_revisions");
      }

      // 8. assignments
      const upsertAssignment = targetDb.prepare(
        `INSERT INTO assignments (
           id, school_id, course_id, slug, title, kind, preset,
           due_at, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'practice', ?, '{}', ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
      );
      for (const a of srcAssignments) {
        const legacyId = asString(a["id"]);
        const courseId = mapper.get("courses", asString(a["course_id"]));
        if (courseId === undefined) {
          recordDangling("assignments.course_id");
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "assignments",
          legacyId,
          "assignments",
        );
        const title = asString(a["title"] ?? a["name"], `Assignment ${legacyId}`);
        const slug = slugify(
          asString(a["slug"], `${title}-${legacyId}`),
          `assignment-${legacyId}`,
        );
        upsertAssignment.run(
          targetId,
          defaultSchoolId,
          courseId,
          slug,
          title,
          normalizeModuleKind(a["kind"] ?? a["module_kind"]),
          asNullableString(a["due_at"]),
          normalizeIsoTimestamp(a["created_at"], nowIso),
          normalizeIsoTimestamp(a["updated_at"], nowIso),
        );
        incImported("assignments");
      }

      // Pre-compute showcase_opt_out by scanning files per workspace
      const optOutWorkspaces = new Set<string>();
      for (const f of srcFiles) {
        const wsId = asString(f["workspace_id"]);
        const content = asString(f["content_text"] ?? f["text"] ?? f["content"] ?? "");
        if (fileHasShowcaseOptOut(content)) {
          optOutWorkspaces.add(wsId);
        }
      }

      // 9. workspaces (2-Pass for parent_folder_id / continue_from_workspace_id self-FK cycles)
      const upsertWorkspace = targetDb.prepare(
        `INSERT INTO workspaces (
           id, owner_id, course_id, assignment_id, kind, name, is_folder,
           parent_folder_id, sorting_order, origin_source, is_readonly,
           showcase_opt_out, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'import', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           showcase_opt_out = excluded.showcase_opt_out,
           updated_at = excluded.updated_at`,
      );
      const pendingWsParentUpdates: Array<{
        readonly wsId: number;
        readonly parentLegacy: string | null;
        readonly continueLegacy: string | null;
      }> = [];
      const pendingSpritesheetLinks: Array<{
        readonly wsId: number;
        readonly spriteId: string;
      }> = [];

      for (const ws of srcWorkspaces) {
        const legacyId = asString(ws["id"]);
        if (orphanWorkspaceIds.has(legacyId)) {
          continue;
        }
        const ownerLegacyId = asString(ws["owner_id"] ?? ws["user_id"]);
        const ownerId = mapper.get("users", ownerLegacyId);
        if (ownerId === undefined) {
          recordDangling("workspaces.owner_id");
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "workspaces",
          legacyId,
          "workspaces",
        );
        const courseLegacyId = asNullableString(ws["course_id"] ?? ws["klasse_id"]);
        const courseId =
          courseLegacyId !== null ? (mapper.get("courses", courseLegacyId) ?? null) : null;
        const assignLegacyId = asNullableString(ws["assignment_id"]);
        const assignmentId =
          assignLegacyId !== null
            ? (mapper.get("assignments", assignLegacyId) ?? null)
            : null;
        const showcaseOptOut =
          asBoolInt(ws["showcase_opt_out"]) === 1 || optOutWorkspaces.has(legacyId)
            ? 1
            : 0;

        upsertWorkspace.run(
          targetId,
          ownerId,
          courseId,
          assignmentId,
          normalizeModuleKind(ws["kind"] ?? ws["type"]),
          asString(ws["name"], `Workspace ${legacyId}`),
          asBoolInt(ws["is_folder"]),
          asNumber(ws["sorting_order"], 0),
          asBoolInt(ws["is_readonly"] ?? ws["readonly"]),
          showcaseOptOut,
          normalizeIsoTimestamp(ws["created_at"], nowIso),
          normalizeIsoTimestamp(ws["updated_at"], nowIso),
        );
        incImported("workspaces");

        const parentLegacy = asNullableString(ws["parent_folder_id"]);
        const continueLegacy = asNullableString(
          ws["continue_from_workspace_id"] ?? ws["distributed_from"],
        );
        if (parentLegacy !== null || continueLegacy !== null) {
          pendingWsParentUpdates.push({
            wsId: targetId,
            parentLegacy,
            continueLegacy,
          });
        }

        const spriteId = asNullableString(ws["spritesheet_id"]);
        if (spriteId !== null && preparedSpritesheets.has(spriteId)) {
          pendingSpritesheetLinks.push({ wsId: targetId, spriteId });
        }
      }

      // Pass 2 for workspace self-FKs (resolved AFTER all workspaces have been mapped so forward refs work!)
      const updateWsSelfFks = targetDb.prepare(
        `UPDATE workspaces
            SET parent_folder_id = ?, continue_from_workspace_id = ?
          WHERE id = ?`,
      );
      for (const upd of pendingWsParentUpdates) {
        const resolvedParentId =
          upd.parentLegacy !== null
            ? (mapper.get("workspaces", upd.parentLegacy) ?? null)
            : null;
        const resolvedContinueId =
          upd.continueLegacy !== null
            ? (mapper.get("workspaces", upd.continueLegacy) ?? null)
            : null;
        const safeParentId =
          resolvedParentId !== upd.wsId ? resolvedParentId : null;
        const safeContinueId =
          resolvedContinueId !== upd.wsId ? resolvedContinueId : null;
        if (safeParentId !== null || safeContinueId !== null) {
          updateWsSelfFks.run(safeParentId, safeContinueId, upd.wsId);
        }
      }

      // 10. workspace_files (2-Pass for parent_folder_id self-FK)
      const upsertFile = targetDb.prepare(
        `INSERT INTO workspace_files (
           id, workspace_id, path, name, is_folder, parent_folder_id,
           sorting_order, content_text, content_sha256, size_bytes,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content_text = excluded.content_text,
           content_sha256 = excluded.content_sha256,
           size_bytes = excluded.size_bytes,
           updated_at = excluded.updated_at`,
      );
      const pendingFileParents: Array<{
        readonly fileId: number;
        readonly parentLegacy: string;
      }> = [];
      for (const f of srcFiles) {
        const legacyId = asString(f["id"]);
        const wsId = mapper.get("workspaces", asString(f["workspace_id"]));
        if (wsId === undefined) {
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "files",
          legacyId,
          "workspace_files",
        );
        const name = asString(f["name"], `file_${legacyId}.txt`);
        const filePath = asString(f["path"], name);
        const content = asString(f["content_text"] ?? f["text"] ?? f["content"] ?? "");
        const contentSha = sha256Hex(content);
        const sizeBytes = Buffer.byteLength(content, "utf8");

        upsertFile.run(
          targetId,
          wsId,
          filePath,
          name,
          asBoolInt(f["is_folder"]),
          asNumber(f["sorting_order"], 0),
          content,
          contentSha,
          sizeBytes,
          normalizeIsoTimestamp(f["created_at"], nowIso),
          normalizeIsoTimestamp(f["updated_at"], nowIso),
        );
        incImported("workspace_files");

        const parentLegacy = asNullableString(f["parent_folder_id"]);
        if (parentLegacy !== null) {
          pendingFileParents.push({ fileId: targetId, parentLegacy });
        }
      }
      const updateFileParent = targetDb.prepare(
        "UPDATE workspace_files SET parent_folder_id = ? WHERE id = ?",
      );
      for (const p of pendingFileParents) {
        const parentId = mapper.get("files", p.parentLegacy);
        if (parentId !== undefined && parentId !== p.fileId) {
          updateFileParent.run(parentId, p.fileId);
        }
      }

      // 11. workspace_artifacts for migrated spritesheets
      const upsertArtifact = targetDb.prepare(
        `INSERT INTO workspace_artifacts (
           workspace_id, role, path, blob_sha256, mime_type, size_bytes, meta_json, created_at
         ) VALUES (?, 'spritesheet', ?, ?, 'application/zip', ?, ?, ?)
         ON CONFLICT(workspace_id, role, path) DO UPDATE SET
           blob_sha256 = excluded.blob_sha256,
           size_bytes = excluded.size_bytes`,
      );
      for (const link of pendingSpritesheetLinks) {
        const blob = preparedSpritesheets.get(link.spriteId);
        if (blob === undefined) {
          continue;
        }
        upsertArtifact.run(
          link.wsId,
          `sprites/${link.spriteId}.zip`,
          blob.sha256,
          blob.uncompressedBytes,
          JSON.stringify({ legacySpritesheetId: link.spriteId }),
          nowIso,
        );
        incImported("workspace_artifacts");
      }

      // 12. workspace_issues & workspace_issue_comments
      const upsertIssue = targetDb.prepare(
        `INSERT INTO workspace_issues (
           id, workspace_id, number, target_ref_json, orig_target_ref_json,
           category, visibility, title, body, author_kind, author_user_id,
           author_name, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'student_visible', ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET body = excluded.body, status = excluded.status`,
      );
      for (const iss of srcIssues) {
        const legacyId = asString(iss["id"]);
        const wsId = mapper.get("workspaces", asString(iss["workspace_id"]));
        if (wsId === undefined) {
          recordDangling("workspace_issues.workspace_id");
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "workspace_issues",
          legacyId,
          "workspace_issues",
        );
        const rawCat = asString(iss["category"], "hint").toLowerCase();
        const category = ISSUE_CATEGORY_MAP[rawCat] ?? "hint";
        const targetRefJson = JSON.stringify({ v: 1, kind: "workspace" });
        const authorLegacy = asNullableString(iss["author_user_id"] ?? iss["author_id"]);
        const authorUserId =
          authorLegacy !== null ? (mapper.get("users", authorLegacy) ?? null) : null;
        const rawAuthorKind = asString(iss["author_kind"], "teacher");
        const authorKind =
          rawAuthorKind === "teacher" ||
          rawAuthorKind === "agent" ||
          rawAuthorKind === "student"
            ? rawAuthorKind
            : "teacher";
        const status =
          asString(iss["status"], "open") === "resolved" ? "resolved" : "open";

        upsertIssue.run(
          targetId,
          wsId,
          Math.max(1, asNumber(iss["number"], targetId)),
          targetRefJson,
          targetRefJson,
          category,
          asNullableString(iss["title"]),
          asString(iss["body"] ?? iss["text"] ?? ""),
          authorKind,
          authorUserId,
          asString(iss["author_name"], "Teacher"),
          status,
          normalizeIsoTimestamp(iss["created_at"], nowIso),
          normalizeIsoTimestamp(iss["updated_at"], nowIso),
        );
        incImported("workspace_issues");
      }

      // Sync workspaces.next_issue_number so post-migration SpeedGrader feedback inserts never hit UNIQUE(workspace_id, number)
      if (srcIssues.length > 0) {
        targetDb.exec(`
          UPDATE workspaces
             SET next_issue_number = MAX(
               next_issue_number,
               COALESCE((SELECT MAX(number) + 1 FROM workspace_issues WHERE workspace_id = workspaces.id), 1)
             );
        `);
      }

      const upsertIssueComment = targetDb.prepare(
        `INSERT INTO workspace_issue_comments (
           id, issue_id, author_kind, author_user_id, author_name, body, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
      );
      for (const cm of srcIssueComments) {
        const legacyId = asString(cm["id"]);
        const issueId = mapper.get("workspace_issues", asString(cm["issue_id"]));
        if (issueId === undefined) {
          recordDangling("workspace_issue_comments.issue_id");
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "workspace_issue_comments",
          legacyId,
          "workspace_issue_comments",
        );
        const rawAuthorKind = asString(cm["author_kind"], "teacher");
        const authorKind =
          rawAuthorKind === "teacher" ||
          rawAuthorKind === "agent" ||
          rawAuthorKind === "student" ||
          rawAuthorKind === "commit"
            ? rawAuthorKind
            : "teacher";
        const authorLegacy = asNullableString(cm["author_user_id"] ?? cm["author_id"]);
        const authorUserId =
          authorLegacy !== null ? (mapper.get("users", authorLegacy) ?? null) : null;

        upsertIssueComment.run(
          targetId,
          issueId,
          authorKind,
          authorUserId,
          asString(cm["author_name"], "Teacher"),
          asString(cm["body"] ?? cm["text"] ?? ""),
          normalizeIsoTimestamp(cm["created_at"], nowIso),
        );
        incImported("workspace_issue_comments");
      }

      // 13. exams & exam_attempts (already passed active-exam gate, so only closed/archived/preparing)
      const upsertExam = targetDb.prepare(
        `INSERT INTO exams (
           id, school_id, course_id, title, kind, exam_mode, state,
           duration_minutes, start_code, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      );
      const firstCourseId =
        srcCourses.length > 0
          ? mapper.get("courses", asString(srcCourses[0]!["id"]))
          : undefined;

      for (const ex of srcExams) {
        const legacyId = asString(ex["id"]);
        const courseLegacy = asNullableString(ex["course_id"] ?? ex["klasse_id"]);
        const courseId =
          courseLegacy !== null
            ? (mapper.get("courses", courseLegacy) ?? firstCourseId)
            : firstCourseId;
        if (courseId === undefined) {
          recordDangling("exams.course_id");
          continue;
        }
        const targetId = mapper.getOrAllocate("exams", legacyId, "exams");
        const rawState = asString(ex["state"] ?? ex["status"] ?? "closed").toLowerCase();
        const state = VALID_EXAM_STATES.has(rawState) ? rawState : "closed";
        const examMode =
          asString(ex["exam_mode"]) === "klausur" ? "klausur" : "test";
        const duration = Math.min(
          360,
          Math.max(1, asNumber(ex["duration_minutes"], 45)),
        );

        upsertExam.run(
          targetId,
          defaultSchoolId,
          courseId,
          asString(ex["title"] ?? ex["name"], `Exam ${legacyId}`),
          normalizeModuleKind(ex["kind"] ?? ex["module_kind"]),
          examMode,
          state,
          duration,
          asNullableString(ex["start_code"]),
          normalizeIsoTimestamp(ex["created_at"], nowIso),
          normalizeIsoTimestamp(ex["updated_at"], nowIso),
        );
        incImported("exams");
      }

      const upsertAttempt = targetDb.prepare(
        `INSERT INTO exam_attempts (
           id, exam_id, user_id, state, variant, workspace_id,
           frozen_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      );
      for (const att of srcExamAttempts) {
        const legacyId = asString(att["id"]);
        const examId = mapper.get(
          "exams",
          asString(att["exam_id"] ?? att["pruefung_id"]),
        );
        const userId = mapper.get("users", asString(att["user_id"]));
        if (examId === undefined || userId === undefined) {
          recordDangling("exam_attempts.ref");
          continue;
        }
        const targetId = mapper.getOrAllocate(
          "exam_attempts",
          legacyId,
          "exam_attempts",
        );
        const rawState = asString(att["state"] ?? att["status"] ?? "frozen").toLowerCase();
        const state = VALID_ATTEMPT_STATES.has(rawState) ? rawState : "frozen";
        const variant = asString(att["variant"]).toUpperCase() === "B" ? "B" : "A";
        const wsLegacy = asNullableString(att["workspace_id"]);
        const wsId =
          wsLegacy !== null ? (mapper.get("workspaces", wsLegacy) ?? null) : null;

        upsertAttempt.run(
          targetId,
          examId,
          userId,
          state,
          variant,
          wsId,
          asNullableString(att["frozen_at"]),
          normalizeIsoTimestamp(att["created_at"], nowIso),
          normalizeIsoTimestamp(att["updated_at"], nowIso),
        );
        incImported("exam_attempts");
      }

      // 14. agent_keys (with explicit remapping of restrict_classes & restrict_tasks!)
      const upsertAgentKey = targetDb.prepare(
        `INSERT INTO agent_keys (
           id, public_id, owner_user_id, school_id, name, profile,
           scopes_json, allowed_courses_json, allowed_namespaces_json,
           secret_hash, key_salt_hex, expires_at, revoked_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           allowed_courses_json = excluded.allowed_courses_json,
           allowed_namespaces_json = excluded.allowed_namespaces_json`,
      );
      const defaultExpires = new Date(
        Date.now() + 90 * 24 * 60 * 60 * 1000,
      ).toISOString();

      for (const ak of srcAgentKeys) {
        const legacyId = asString(ak["id"]);
        const ownerLegacy = asString(ak["owner_user_id"] ?? ak["user_id"]);
        const ownerUserId = mapper.get("users", ownerLegacy);
        if (ownerUserId === undefined) {
          recordDangling("agent_keys.owner_user_id");
          continue;
        }
        const targetId = mapper.getOrAllocate("agent_keys", legacyId, "agent_keys");
        const publicId = asString(ak["public_id"], `leg_${legacyId.padStart(8, "0")}`);
        const rawSecretHash = asString(ak["secret_hash"]);
        const secretHash =
          /^[0-9a-f]{64}$/i.test(rawSecretHash)
            ? rawSecretHash.toLowerCase()
            : sha256Hex(rawSecretHash || publicId);
        const rawSalt = asString(ak["key_salt_hex"] ?? ak["pseudonym_secret"] ?? "");
        const keySaltHex =
          /^[0-9a-f]{64}$/i.test(rawSalt)
            ? rawSalt.toLowerCase()
            : sha256Hex(rawSalt || `salt:${publicId}`);

        const remappedCourses = remapAgentKeyRestrictions(
          ak["allowed_courses_json"] ?? ak["restrict_classes"],
          (id) => mapper!.get("courses", id),
          (id) => mapper!.get("assignments", id),
          "courses",
        );
        const remappedTasks = remapAgentKeyRestrictions(
          ak["allowed_namespaces_json"] ?? ak["restrict_tasks"],
          (id) => mapper!.get("courses", id),
          (id) => mapper!.get("assignments", id),
          "tasks",
        );

        const rawProfile = asString(ak["profile"], "interactive-mcp");
        const profile =
          rawProfile === "interactive-mcp" ||
          rawProfile === "nightly-daemon" ||
          rawProfile === "gitops-ci" ||
          rawProfile === "bug-triage"
            ? rawProfile
            : "interactive-mcp";

        const scopesJson = sanitizeAgentScopesJson(ak["scopes_json"]);

        upsertAgentKey.run(
          targetId,
          publicId,
          ownerUserId,
          defaultSchoolId,
          asString(ak["name"], `Agent Key ${legacyId}`),
          profile,
          scopesJson,
          remappedCourses,
          remappedTasks,
          secretHash,
          keySaltHex,
          normalizeIsoTimestamp(ak["expires_at"], defaultExpires),
          asNullableString(ak["revoked_at"]),
          normalizeIsoTimestamp(ak["created_at"], nowIso),
        );
        incImported("agent_keys");
        agentKeysRemapped += 1;
      }

      targetDb.exec("COMMIT;");
      inTransaction = false;
      // Persist LegacyIdMapper sidecar ONLY after target DB transaction committed cleanly!
      mapper.commit();
    } catch (err: unknown) {
      if (inTransaction) {
        try {
          targetDb.exec("ROLLBACK;");
        } catch {
          // ignore rollback errors if SQLite already rolled back
        }
      }
      return {
        ok: false,
        exitCode: EXIT_CODE_ERROR,
        errorCode: "import_transaction_failed",
        errorMessage: `Atomic import transaction failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
        dryRun: false,
        sourcePath,
        targetPath,
        detectedLegacyTables,
        sourceRowCounts,
        importedRowCounts: {},
        skippedTransientTables,
        activeExamViolations,
        suspectTaEscalations,
        danglingRefsNormalized,
        corruptDatabaseDumps,
        spritesheetInventory,
        commitPseudonymPresent: sourceCommitPseudonym !== null,
        examOrphanWorkspaceCount,
        snapshotDirtyCount,
        agentKeysRemapped: 0,
      };
    }

    // =========================================================================
    // PHASE 4: 4 Post-Import Verification Gates
    // =========================================================================
    // Gate 1: PRAGMA integrity_check === "ok"
    const integrityRow = targetDb
      .prepare("PRAGMA integrity_check")
      .get() as { integrity_check?: string } | undefined;
    const integrityCheckOk = integrityRow?.integrity_check === "ok";

    // Gate 2: PRAGMA foreign_key_check === []
    const fkViolations = targetDb.prepare("PRAGMA foreign_key_check").all();
    const foreignKeyViolations = fkViolations.length;

    // Gate 3: 100% CAS blob SHA-256 integrity check
    let casBlobsVerified = 0;
    let casBlobsFailed = 0;
    for (const b of writtenBlobs) {
      if (verifyCasBlobSync(b)) {
        casBlobsVerified += 1;
      } else {
        casBlobsFailed += 1;
      }
    }

    // Gate 4: Bit-exact server_secrets['commit-pseudonym'] match
    let commitPseudonymExactMatch = true;
    if (sourceCommitPseudonym !== null) {
      const targetSecret = targetDb
        .prepare("SELECT value_enc FROM server_secrets WHERE name = 'commit-pseudonym'")
        .get() as { value_enc: string } | undefined;
      commitPseudonymExactMatch =
        targetSecret !== undefined &&
        targetSecret.value_enc === sourceCommitPseudonym;
    }

    const allGatesPassed =
      integrityCheckOk &&
      foreignKeyViolations === 0 &&
      casBlobsFailed === 0 &&
      commitPseudonymExactMatch;

    return {
      ok: allGatesPassed,
      exitCode: allGatesPassed ? EXIT_CODE_OK : EXIT_CODE_ERROR,
      ...(!allGatesPassed
        ? {
            errorCode: "verification_gate_failed",
            errorMessage: "One or more post-import verification gates failed",
          }
        : {}),
      dryRun: false,
      sourcePath,
      targetPath,
      detectedLegacyTables,
      sourceRowCounts,
      importedRowCounts,
      skippedTransientTables,
      activeExamViolations,
      suspectTaEscalations,
      danglingRefsNormalized,
      corruptDatabaseDumps,
      spritesheetInventory,
      commitPseudonymPresent: sourceCommitPseudonym !== null,
      examOrphanWorkspaceCount,
      snapshotDirtyCount,
      agentKeysRemapped,
      verification: {
        integrityCheckOk,
        foreignKeyViolations,
        casBlobsVerified,
        casBlobsFailed,
        commitPseudonymExactMatch,
      },
    };
  } finally {
    sourceDb.close();
    targetDb?.close();
    mapper?.close();
  }
}
