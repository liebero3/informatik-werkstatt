import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

export const EXIT_CODE_OK = 0;
export const EXIT_CODE_ERROR = 1;
export const EXIT_CODE_ACTIVE_EXAM = 2;

const MAX_DB_DUMP_BYTES = 64 * 1024 * 1024; // 64 MiB cap against zlib bombs & oversized dumps
const MAX_SPRITESHEET_BYTES = 32 * 1024 * 1024; // 32 MiB cap for spritesheet ZIPs
const SQLITE_MAGIC_HEADER = "SQLite format 3\0";
// Same limits as validateWorkspaceFilePath in apps/backend/src/routes/workspaces.ts
const MAX_FILE_PATH_LENGTH = 120;
const MAX_FILE_PATH_DEPTH = 6;

export interface ImportLegacyDbOptions {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly dataDir?: string;
  readonly targetDataDir?: string;
  readonly dryRun?: boolean;
  readonly migrationsDir?: string;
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

export interface SkippedLegacyRow {
  readonly table: string;
  readonly legacyId: string;
  readonly reason:
    | "dangling_reference"
    | "removed_in_target"
    | "corrupt_dump"
    | "exam_orphan_workspace"
    | "target_value_kept"
    | "folder_in_path"
    | "empty_folder";
}

/** An imported row that differs from its source in more than its id. */
export interface AdjustedLegacyRow {
  readonly table: string;
  readonly legacyId: string;
  readonly change:
    | "renamed"
    | "attempt_archived"
    | "reference_dropped"
    | "restriction_unreadable";
  /** "old -> new" for renamed rows, the column name for references and restrictions. */
  readonly detail: string;
}

/** Accounts for every source row: imported, already there, or skipped with a reason. */
export interface ImportTransferReport {
  readonly alreadyImportedRowCounts: Readonly<Record<string, number>>;
  readonly updatedFileCount: number;
  readonly skippedRows: readonly SkippedLegacyRow[];
  readonly adjustedRows: readonly AdjustedLegacyRow[];
  /** Files changed on both sides since the last import; the target version was kept. */
  readonly keptChangedFiles: ReadonlyArray<{
    readonly legacyFileId: string;
    readonly workspaceId: number;
    readonly path: string;
  }>;
  readonly renamedFiles: ReadonlyArray<{
    readonly legacyFileId: string;
    readonly legacyPath: string;
    readonly path: string;
  }>;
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
  /** Non-empty source tables the importer has no target for. */
  readonly notImportedTables?: Readonly<Record<string, number>>;
  readonly transfer?: ImportTransferReport;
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

/** Tables of different legacy versions with the same content; preferred one first. */
const COURSE_TABLES = ["courses", "classes"] as const;
const FILE_TABLES = ["workspace_files", "files"] as const;
const SOURCE_TABLE_ALTERNATIVES = [COURSE_TABLES, FILE_TABLES];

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

function defaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../../apps/backend/src/db/migrations");
}

/**
 * Applies pending backend migrations and records them exactly like the server
 * does, so that the server neither repeats nor misses one on its next start.
 * Runs inside the caller's transaction: a failed import leaves no schema behind.
 */
function applyMigrations(db: DatabaseSync, migrationsDir: string): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ) WITHOUT ROWID, STRICT;
  `);
  const isApplied = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?");
  const markApplied = db.prepare("INSERT INTO schema_migrations (version) VALUES (?)");
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  for (const file of files) {
    if (isApplied.get(file) !== undefined) {
      continue;
    }
    db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
    markApplied.run(file);
  }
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

/** Blank text counts as missing, like NULL. */
function asNullableString(val: unknown): string | null {
  const text = asString(val);
  return text.trim().length > 0 ? text : null;
}

/** First value with content: an empty newer column must not hide an older one. */
function firstFilled(...values: readonly unknown[]): unknown {
  return values.find((v) => v !== null && v !== undefined && v !== "") ?? "";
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

type CasCompression = "none" | "gzip" | "zstd";

interface RegisteredBlob {
  readonly compression: CasCompression;
  readonly sizeBytes: number;
}

interface PreparedCasBlob {
  readonly sha256: string;
  readonly uncompressedBytes: number;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly compression: CasCompression;
  readonly diskPath: string;
}

function writeCasBlobSync(
  targetDataDir: string,
  payload: Buffer,
  mimeType: string,
  preferZstd: boolean,
  registered: ReadonlyMap<string, RegisteredBlob>,
  dryRun: boolean,
): PreparedCasBlob {
  const sha256 = sha256Hex(payload);
  const uncompressedBytes = payload.byteLength;
  const blobsRoot = path.join(path.resolve(targetDataDir), "blobs", "sha256");
  const aa = sha256.slice(0, 2);
  const bb = sha256.slice(2, 4);
  const diskPath = path.join(blobsRoot, aa, bb, sha256);

  // The target may already store these bytes with another compression.
  const known = registered.get(sha256);
  if (known !== undefined) {
    const stored: PreparedCasBlob = { sha256, uncompressedBytes, mimeType, diskPath, ...known };
    if (verifyCasBlobSync(stored)) {
      return stored;
    }
  }

  let compression: CasCompression = "none";
  let encoded: Buffer = payload;
  const wanted =
    known?.compression ?? (!preferZstd ? "none" : hasZstdSupport() ? "zstd" : "gzip");
  if (wanted === "zstd") {
    compression = "zstd";
    encoded = Buffer.from(zlib.zstdCompressSync(payload));
  } else if (wanted === "gzip") {
    compression = "gzip";
    encoded = Buffer.from(zlib.gzipSync(payload));
  }

  if (!dryRun) {
    mkdirSync(path.dirname(diskPath), { recursive: true });
    const tmpPath = `${diskPath}.tmp.${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmpPath, encoded, { mode: 0o600 });
      renameSync(tmpPath, diskPath);
    } catch (err: unknown) {
      rmSync(tmpPath, { force: true });
      throw err;
    }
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

const COURSE_ROLES_ASCENDING = [
  "student",
  "tutor",
  "substitute",
  "co_teacher",
  "teacher",
] as const;
type CourseRole = (typeof COURSE_ROLES_ASCENDING)[number];

/** Aborts the import with a dedicated error code; the transaction is rolled back. */
type SchoolTable = "users" | "courses";

/**
 * Schools of legacy accounts and courses. A row without a known school takes the one
 * of the people in its course (or of the courses of the account). Links are followed
 * outwards from the known schools, always the highest course role first.
 */
function resolveLegacySchools(
  srcUsers: readonly SqlRow[],
  srcCourses: readonly SqlRow[],
  srcMemberships: readonly SqlRow[],
  knownSchoolIdOf: (table: SchoolTable, row: SqlRow) => number | undefined,
): ReadonlyMap<string, number> {
  const courseIds = new Set(srcCourses.map((c) => asString(c["id"])));
  const userIds = new Set(srcUsers.map((u) => asString(u["id"])));
  const linksOf = new Map<string, Array<{ readonly to: string; readonly rank: number }>>();
  const link = (courseId: unknown, userId: unknown, role: unknown): void => {
    const course = asString(courseId);
    const user = asString(userId);
    // Placeholders like 0 must not connect the rows that share them.
    if (!courseIds.has(course) || !userIds.has(user)) {
      return;
    }
    const rank = Math.max(0, COURSE_ROLES_ASCENDING.findIndex((r) => r === role));
    for (const [from, to] of [
      [`courses:${course}`, `users:${user}`],
      [`users:${user}`, `courses:${course}`],
    ] as const) {
      const links = linksOf.get(from);
      if (links === undefined) {
        linksOf.set(from, [{ to, rank }]);
      } else {
        links.push({ to, rank });
      }
    }
  };
  for (const c of srcCourses) {
    link(c["id"], c["lehrkraft_id"], "teacher");
    link(c["id"], c["zweitlehrkraft_id"], "co_teacher");
  }
  for (const m of srcMemberships) {
    link(m["course_id"], m["user_id"], m["role"]);
  }
  for (const u of srcUsers) {
    link(u["klasse_id"], u["id"], "student");
  }

  const schoolIds = new Map<string, number>();
  // First in, first out: direct links to a known school come before detours.
  const openByRank = COURSE_ROLES_ASCENDING.map(() => ({
    links: [] as Array<{ readonly to: string; readonly schoolId: number }>,
    next: 0,
  }));
  const settle = (key: string, schoolId: number): void => {
    schoolIds.set(key, schoolId);
    for (const { to, rank } of linksOf.get(key) ?? []) {
      openByRank[rank]!.links.push({ to, schoolId });
    }
  };
  for (const [table, rows] of [
    ["courses", srcCourses],
    ["users", srcUsers],
  ] as const) {
    for (const row of rows) {
      const schoolId = knownSchoolIdOf(table, row);
      if (schoolId !== undefined) {
        settle(`${table}:${asString(row["id"])}`, schoolId);
      }
    }
  }
  for (;;) {
    const open = openByRank.findLast((o) => o.next < o.links.length);
    if (open === undefined) {
      return schoolIds;
    }
    const { to, schoolId } = open.links[open.next++]!;
    if (!schoolIds.has(to)) {
      settle(to, schoolId);
    }
  }
}

class ImportAbortError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const IMPORT_MAP_TABLE = "legacy_import_map";

const IMPORT_TARGET_TABLES = [
  "server_secrets",
  "blobs",
  "schools",
  "users",
  "courses",
  "course_memberships",
  "templates",
  "template_revisions",
  "assignments",
  "workspaces",
  "workspace_files",
  "workspace_artifacts",
  "workspace_issues",
  "workspace_issue_comments",
  "exams",
  "exam_attempts",
  "agent_keys",
];

/** Import log tables that can identify a legacy database; the most reliable one first. */
const IDENTITY_TABLES = ["users", "courses", "database_templates", "schools"] as const;
type IdentityTable = (typeof IDENTITY_TABLES)[number];

/** Any row in these tables means that the target is already in use. */
const TARGET_CONTENT_TABLES = [
  "users",
  "courses",
  "assignments",
  "templates",
  "workspaces",
  "exams",
  "agent_keys",
];

/**
 * Throws unless the target is unused or was filled by an earlier import of the
 * same legacy database. Read-only, so it can run before anything is written.
 */
function assertTargetAcceptsImport(
  targetDb: DatabaseSync,
  sourceIdentityRows: Readonly<Record<IdentityTable, readonly SqlRow[]>>,
  sourceCommitPseudonym: string | null,
): void {
  const tables = getTableNames(targetDb);
  if (tables.size === 0) {
    return;
  }
  if (!tables.has("schema_migrations")) {
    throw new ImportAbortError(
      "target_not_workshop_db",
      "Target database was not created by the server or by this importer. Import into a new file instead.",
    );
  }

  // A blank secret proves nothing and counts as missing on both sides.
  const targetCommitPseudonym = tables.has("server_secrets")
    ? asNullableString(
        targetDb
          .prepare("SELECT value_enc FROM server_secrets WHERE name = 'commit-pseudonym'")
          .get()?.["value_enc"],
      )
    : null;
  const bothHaveSecret = targetCommitPseudonym !== null && sourceCommitPseudonym !== null;
  const secretsDiffer = bothHaveSecret && targetCommitPseudonym !== sourceCommitPseudonym;

  const hasImport =
    tables.has(IMPORT_MAP_TABLE) &&
    targetDb.prepare(`SELECT 1 FROM ${IMPORT_MAP_TABLE} LIMIT 1`).get() !== undefined;
  if (!hasImport) {
    const used = TARGET_CONTENT_TABLES.filter(
      (t) =>
        tables.has(t) && targetDb.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get() !== undefined,
    );
    if (used.length > 0) {
      throw new ImportAbortError(
        "target_not_empty",
        `Target database already contains data that no import created (${used.join(", ")}). Import into a new or unused database instead.`,
      );
    }
    if (secretsDiffer) {
      throw new ImportAbortError(
        "commit_pseudonym_conflict",
        "Target database already has another commit-pseudonym than the legacy database. Import into a new database instead.",
      );
    }
    return;
  }

  const sourceMismatch = (detail: string): ImportAbortError =>
    new ImportAbortError(
      "source_mismatch",
      `Target database was filled from a different legacy database (${detail}).`,
    );
  if (secretsDiffer) {
    throw sourceMismatch("commit-pseudonym differs");
  }
  if (bothHaveSecret) {
    return;
  }
  // Without the secret, the imported rows have to prove that both belong together:
  // accounts if there are any, otherwise the next best kind of row.
  const table = IDENTITY_TABLES.find(
    (t) =>
      targetDb
        .prepare(`SELECT 1 FROM ${IMPORT_MAP_TABLE} WHERE legacy_table = ? LIMIT 1`)
        .get(t) !== undefined,
  );
  if (table === undefined) {
    throw sourceMismatch("nothing in the import log identifies the first one");
  }
  const importedRow = targetDb.prepare(
    `SELECT content_sha256 FROM ${IMPORT_MAP_TABLE} WHERE legacy_table = ? AND legacy_id = ?`,
  );
  const renameHint =
    "if it was only renamed, restore its old name in a copy of the legacy database";
  for (const t of IDENTITY_TABLES) {
    let same = 0;
    const renamed: string[] = [];
    for (const row of sourceIdentityRows[t]) {
      const legacyId = asString(row["id"]);
      const known = importedRow.get(t, legacyId) as
        | { content_sha256: string | null }
        | undefined;
      if (known === undefined) {
        continue;
      }
      if (known.content_sha256 === legacyIdentitySha(t, row)) {
        same += 1;
      } else {
        renamed.push(legacyId);
      }
    }
    if (t === table && renamed.length > 0) {
      throw sourceMismatch(
        `${t}: legacy row #${renamed[0]} has another name than in the first import; ${renameHint}`,
      );
    }
    if (t === table && same === 0) {
      throw sourceMismatch(`no row of ${t} in common with the first import`);
    }
    // A standard account like "admin" exists in many databases, so the other kinds
    // of rows must not contradict it completely.
    if (same === 0 && renamed.length > 0) {
      throw sourceMismatch(
        `${t}: every known legacy row has another name than in the first import, e.g. #${renamed[0]}; ${renameHint}`,
      );
    }
  }
}

function legacySecretValue(secret: SqlRow): string | null {
  return (
    asNullableString(secret["value_enc"]) ??
    asNullableString(secret["value"]) ??
    asNullableString(secret["secret"])
  );
}

function legacyUsername(user: SqlRow): string {
  return (asNullableString(user["username"]) ?? `user_${asString(user["id"])}`).trim();
}

/** Identifies a legacy row in the import log, whatever it is called in the target. */
function legacyIdentitySha(table: IdentityTable, row: SqlRow): string {
  return sha256Hex(
    table === "users"
      ? legacyUsername(row).toLowerCase()
      : JSON.stringify([asString(row["title"] ?? row["name"]), asString(row["created_at"])]),
  );
}

/** The name itself, or the first free variant with the legacy id as suffix. */
function findFreeName(
  wanted: string,
  legacyId: string,
  separator: string,
  isTaken: (name: string) => boolean,
): string {
  let candidate = wanted;
  for (let n = 1; isTaken(candidate); n += 1) {
    candidate = [wanted, legacyId, ...(n > 1 ? [n] : [])].join(separator);
  }
  return candidate;
}

/** In-memory copy of the target, so that a dry run can perform the whole import. */
function openDryRunTarget(targetPath: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  if (!existsSync(targetPath)) {
    return db;
  }
  const target = new DatabaseSync(targetPath, { readOnly: true });
  try {
    const image = target.serialize();
    if (image.byteLength > 0) {
      // Header bytes 18/19 demand WAL, which an in-memory database cannot use.
      image[18] = 1;
      image[19] = 1;
      db.deserialize(image);
    }
  } finally {
    target.close();
  }
  return db;
}

/**
 * Import log: which legacy row became which target row. It lives in the target
 * database, so it commits atomically with the data and can never describe a
 * different database than the one it is stored in.
 */
class LegacyIdMapper {
  private readonly targetIds = new Map<string, number>();
  private readonly contentShas = new Map<string, string>();
  private readonly removed = new Set<string>();
  private readonly addedInThisRun = new Set<string>();
  private readonly insert: StatementSync;
  private readonly updateSha: StatementSync;

  constructor(targetDb: DatabaseSync) {
    targetDb.exec(`
      CREATE TABLE IF NOT EXISTS ${IMPORT_MAP_TABLE} (
        legacy_table   TEXT NOT NULL,
        legacy_id      TEXT NOT NULL,
        target_table   TEXT NOT NULL,
        target_id      INTEGER NOT NULL,
        content_sha256 TEXT,
        PRIMARY KEY (legacy_table, legacy_id)
      ) WITHOUT ROWID, STRICT;
    `);
    this.insert = targetDb.prepare(
      `INSERT INTO ${IMPORT_MAP_TABLE} (legacy_table, legacy_id, target_table, target_id, content_sha256)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.updateSha = targetDb.prepare(
      `UPDATE ${IMPORT_MAP_TABLE} SET content_sha256 = ? WHERE legacy_table = ? AND legacy_id = ?`,
    );

    const targetTables = targetDb
      .prepare(`SELECT DISTINCT target_table AS name FROM ${IMPORT_MAP_TABLE}`)
      .all() as Array<{ name: string }>;
    for (const { name } of targetTables) {
      // Memberships have no id of their own; their target_id is the user.
      const existsIn = name === "course_memberships" ? "users" : name;
      const rows = targetDb
        .prepare(
          `SELECT m.legacy_table, m.legacy_id, m.target_id, m.content_sha256,
                  t.id IS NOT NULL AS present
             FROM ${IMPORT_MAP_TABLE} m
             LEFT JOIN ${quoteIdent(existsIn)} t ON t.id = m.target_id
            WHERE m.target_table = ?`,
        )
        .all(name) as Array<{
        legacy_table: string;
        legacy_id: string;
        target_id: number;
        content_sha256: string | null;
        present: number;
      }>;
      for (const r of rows) {
        const key = `${r.legacy_table}:${r.legacy_id}`;
        if (r.present === 0) {
          this.removed.add(key);
          continue;
        }
        this.targetIds.set(key, r.target_id);
        if (r.content_sha256 !== null) {
          this.contentShas.set(key, r.content_sha256);
        }
      }
    }
  }

  isEmpty(): boolean {
    return this.targetIds.size === 0 && this.removed.size === 0;
  }

  /** Target id, or undefined if the row was never imported or is gone by now. */
  get(legacyTable: string, legacyId: string): number | undefined {
    return this.targetIds.get(`${legacyTable}:${legacyId}`);
  }

  contentSha(legacyTable: string, legacyId: string): string | undefined {
    return this.contentShas.get(`${legacyTable}:${legacyId}`);
  }

  stateOf(legacyTable: string, legacyId: string): "new" | "imported" | "removed" {
    const key = `${legacyTable}:${legacyId}`;
    if (this.addedInThisRun.has(key)) {
      throw new Error(`Duplicate id '${legacyId}' in legacy table ${legacyTable}`);
    }
    return this.targetIds.has(key) ? "imported" : this.removed.has(key) ? "removed" : "new";
  }

  /** Why a row that points to this legacy id cannot be imported. */
  missingReason(
    legacyTable: string,
    legacyId: string,
  ): "removed_in_target" | "dangling_reference" {
    return this.removed.has(`${legacyTable}:${legacyId}`)
      ? "removed_in_target"
      : "dangling_reference";
  }

  add(
    legacyTable: string,
    legacyId: string,
    targetTable: string,
    targetId: number | bigint,
    contentSha256: string | null = null,
  ): number {
    const id = Number(targetId);
    const key = `${legacyTable}:${legacyId}`;
    this.insert.run(legacyTable, legacyId, targetTable, id, contentSha256);
    this.targetIds.set(key, id);
    this.addedInThisRun.add(key);
    return id;
  }

  setContentSha(legacyTable: string, legacyId: string, sha: string): void {
    this.updateSha.run(sha, legacyTable, legacyId);
  }
}

interface LegacyFileLayout {
  /** Path segments per file id; folders only exist as part of these paths. */
  readonly segmentsByFileId: ReadonlyMap<string, readonly string[]>;
  readonly folderIds: ReadonlySet<string>;
  readonly usedFolderIds: ReadonlySet<string>;
}

function legacyFileContent(row: SqlRow): string {
  const raw = firstFilled(row["content_text"], row["text"], row["content"]);
  // SQLite is loosely typed: the text may have been stored as a BLOB.
  return raw instanceof Uint8Array ? Buffer.from(raw).toString("utf8") : asString(raw);
}

/**
 * Resolves the parent_folder_id chain into file paths. The workshop has no
 * folder entries of its own: a folder is the common prefix of its files.
 */
function resolveLegacyFileLayout(files: readonly SqlRow[]): LegacyFileLayout {
  const byId = new Map(files.map((f) => [asString(f["id"]), f]));
  const parentOf = (row: SqlRow): SqlRow | undefined => {
    const parent = byId.get(asString(row["parent_folder_id"]));
    return parent !== undefined &&
      parent !== row &&
      asString(parent["workspace_id"]) === asString(row["workspace_id"])
      ? parent
      : undefined;
  };
  // An entry with text always stays a file, whatever its folder flag says.
  const parents = new Set(files.map(parentOf));
  const folderIds = new Set<string>();
  for (const f of files) {
    if ((asBoolInt(f["is_folder"]) === 1 || parents.has(f)) && legacyFileContent(f) === "") {
      folderIds.add(asString(f["id"]));
    }
  }

  const segmentsByFileId = new Map<string, readonly string[]>();
  const usedFolderIds = new Set<string>();
  const split = (raw: string): string[] => raw.split(/[\\/]/).filter((s) => s.trim().length > 0);
  for (const f of files) {
    const legacyId = asString(f["id"]);
    if (folderIds.has(legacyId)) {
      continue;
    }
    const chain: SqlRow[] = [f];
    const seen = new Set<SqlRow>(chain);
    for (let p = parentOf(f); p !== undefined && !seen.has(p); p = parentOf(p)) {
      seen.add(p);
      chain.unshift(p);
      usedFolderIds.add(asString(p["id"]));
    }
    let segments: string[] = [];
    for (const row of chain) {
      const explicit = split(asString(row["path"]));
      // A stored path with several segments is already complete.
      segments =
        explicit.length > 1
          ? explicit
          : [...segments, ...(explicit.length === 1 ? explicit : split(asString(row["name"])))];
    }
    segmentsByFileId.set(legacyId, segments.length > 0 ? segments : [`file_${legacyId}.txt`]);
  }
  return { segmentsByFileId, folderIds, usedFolderIds };
}

/** Maps a legacy name to a path segment the workshop accepts when saving. */
function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "_").trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." || cleaned.toLowerCase() === ".git"
    ? `_${cleaned}`
    : cleaned;
}

/** Cuts a name without splitting a surrogate pair. */
function truncateName(name: string, maxLength: number): string {
  return name.length <= maxLength
    ? name
    : name.slice(0, maxLength).replace(/[\ud800-\udbff]$/, "").trimEnd();
}

/**
 * Turns legacy segments into a path that the workshop accepts and that no other
 * file or folder blocks. Folders below the depth limit are merged into one
 * segment; names are only cut as far as the length limit demands.
 */
function findFreeFilePath(
  legacySegments: readonly string[],
  legacyId: string,
  taken: ReadonlySet<string>,
): string {
  const segments = legacySegments.map(sanitizePathSegment);
  const file = path.posix.parse(segments.pop()!);
  const extension = file.ext.length <= 12 ? file.ext : "";
  const stem = extension === "" ? file.base : file.name;
  if (segments.length > MAX_FILE_PATH_DEPTH - 1) {
    segments.push(segments.splice(MAX_FILE_PATH_DEPTH - 2).join("_"));
  }
  const fileTag = /^\w{1,12}$/.test(legacyId) ? legacyId : sha256Hex(legacyId).slice(0, 12);
  // How often each segment had to give way; the resulting suffix is never cut.
  const folderClashes = segments.map(() => 0);
  let fileClashes = 0;
  const suffix = (tag: string, clashes: number): string =>
    clashes === 0 ? "" : `_${tag}${clashes > 1 ? `_${clashes}` : ""}`;

  const buildPath = (): string => {
    for (let maxLength = MAX_FILE_PATH_LENGTH; ; maxLength -= 1) {
      const candidate = [
        ...segments.map((s, i) => truncateName(s, maxLength) + suffix("", folderClashes[i]!)),
        truncateName(stem, maxLength) + suffix(fileTag, fileClashes) + extension,
      ]
        .map(sanitizePathSegment)
        .join("/");
      if (candidate.length <= MAX_FILE_PATH_LENGTH) {
        return candidate;
      }
    }
  };

  for (;;) {
    const candidate = buildPath();
    let blocker: string | undefined;
    for (const other of taken) {
      if (
        other === candidate ||
        other.startsWith(`${candidate}/`) ||
        candidate.startsWith(`${other}/`)
      ) {
        blocker = other;
        break;
      }
    }
    if (blocker === undefined) {
      return candidate;
    }
    if (candidate.startsWith(`${blocker}/`)) {
      // A file stands where this path needs a folder: rename the folder.
      const depth = blocker.split("/").length - 1;
      folderClashes[depth] = folderClashes[depth]! + 1;
    } else {
      fileClashes += 1;
    }
  }
}

/** `null` means "no restriction" to the server, so an unreadable value becomes an empty list. */
function remapAgentKeyRestrictions(
  /** Newer column first; a blank one must not hide the older one. */
  rawValues: readonly unknown[],
  courseMapper: (legacyCourseId: string) => number | undefined,
  assignmentMapper: (legacyAssignmentId: string) => number | undefined,
  kind: "courses" | "tasks",
  onDropped: () => void,
  onUnreadable: () => void,
): string | null {
  const rawJson = rawValues.find(
    (v) => v !== null && v !== undefined && !(typeof v === "string" && v.trim() === ""),
  );
  if (rawJson === undefined) {
    return null;
  }
  const str = asString(rawJson);
  try {
    const parsed = JSON.parse(str) as unknown;
    if (!Array.isArray(parsed)) {
      onUnreadable();
      return "[]";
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
      if (/^\d+$/.test(raw)) {
        // An unresolved legacy id could be the id of an unrelated target row.
        onDropped();
        continue;
      }
      // Keep original canonical string if already a slug/namespace
      remapped.push(raw);
    }
    return JSON.stringify(remapped);
  } catch {
    onUnreadable();
    return "[]";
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

/** One line per kind of row that did not arrive unchanged in the target. */
export function describeImportWarnings(report: ImportLegacyDbReport): string[] {
  const warnings: string[] = [];
  for (const [table, count] of Object.entries(report.notImportedTables ?? {})) {
    warnings.push(`table ${table} is not imported (${count} row(s))`);
  }
  const idsByMessage = new Map<string, string[]>();
  const group = (message: string, legacyId: string): void => {
    idsByMessage.set(message, [...(idsByMessage.get(message) ?? []), `#${legacyId}`]);
  };
  for (const row of report.transfer?.skippedRows ?? []) {
    if (row.reason !== "folder_in_path") {
      group(`${row.table}: skipped, ${row.reason}`, row.legacyId);
    }
  }
  for (const row of report.transfer?.adjustedRows ?? []) {
    if (row.change === "reference_dropped") {
      group(`${row.table}.${row.detail}: reference to a missing row dropped`, row.legacyId);
    } else if (row.change === "restriction_unreadable") {
      group(
        `${row.table}.${row.detail}: unreadable restriction, the key gets no access`,
        row.legacyId,
      );
    } else if (row.change === "attempt_archived") {
      group(
        `${row.table}: stored as archived, the same person has another attempt in this exam`,
        row.legacyId,
      );
    } else {
      warnings.push(`${row.table} #${row.legacyId} renamed: ${row.detail}`);
    }
  }
  for (const [message, ids] of idsByMessage) {
    const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? ", ..." : "");
    warnings.push(`${message} (${ids.length} row(s): ${shown})`);
  }
  const missingSheets = report.spritesheetInventory.filter((s) => s.status === "missing");
  if (missingSheets.length > 0) {
    warnings.push(`spritesheets: file missing (${missingSheets.length} row(s))`);
  }
  for (const f of report.transfer?.keptChangedFiles ?? []) {
    warnings.push(
      `file ${f.path} in workspace ${f.workspaceId} changed on both sides, target version kept`,
    );
  }
  for (const f of report.transfer?.renamedFiles ?? []) {
    warnings.push(`file ${f.legacyPath} (legacy #${f.legacyFileId}) stored as ${f.path}`);
  }
  return warnings;
}

/**
 * Deterministic 4-Phase 1-Shot Legacy DB Importer.
 * Strictly read-only on `--source`, idempotent across re-runs (which add new
 * rows and only touch files that nobody changed since the last run), and enforces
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

    // Two filled tables of the same kind: importing only one would lose the other.
    const ambiguousTables = SOURCE_TABLE_ALTERNATIVES.filter((alternatives) =>
      alternatives.every((table) => (sourceRowCounts[table] ?? 0) > 0),
    );
    if (ambiguousTables.length > 0) {
      return {
        ok: false,
        exitCode: EXIT_CODE_ERROR,
        errorCode: "ambiguous_source_tables",
        errorMessage: `Legacy database has rows in both ${ambiguousTables.map((t) => t.join(" and ")).join(", and in both ")}, but only one of them can be imported. Empty the outdated table in a copy of the legacy database and import that copy.`,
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
    const chooseTable = (alternatives: readonly string[]): string | null =>
      alternatives.find((table) => (sourceRowCounts[table] ?? 0) > 0) ??
      alternatives.find((table) => tables.has(table)) ??
      null;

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
        sourceCommitPseudonym = legacySecretValue(s);
      }
    }

    // Load source tables into memory for deterministic preflight & FK checking
    const srcSchools = tables.has("schools") ? readAllRows(sourceDb, "schools") : [];
    const srcUsers = tables.has("users") ? readAllRows(sourceDb, "users") : [];
    const srcCoursesTable = chooseTable(COURSE_TABLES);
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
    const srcFilesTable = chooseTable(FILE_TABLES);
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
    // Both exam generations can coexist in one legacy database.
    const examGenerations = (["exams", "pruefungen"] as const)
      .filter((table) => tables.has(table))
      .map((table) => ({ table, rows: readAllRows(sourceDb, table) }));
    const examAttemptGenerations = (
      [
        ["exam_attempts", "exam_id", "exams"],
        ["pruefung_attempts", "pruefung_id", "pruefungen"],
      ] as const
    )
      .filter(([table]) => tables.has(table))
      .map(([table, examIdColumn, examTable]) => ({
        table,
        rows: readAllRows(sourceDb, table),
        examIdColumn,
        // Ids of the two generations overlap: never look an exam up in the other one.
        examTable,
      }));
    const srcAgentKeys = tables.has("agent_keys")
      ? readAllRows(sourceDb, "agent_keys")
      : [];

    const importedSourceTables = [
      "server_secrets",
      "schools",
      "users",
      "course_memberships",
      "assignments",
      "workspaces",
      "database_templates",
      "workspace_issues",
      "workspace_issue_comments",
      "agent_keys",
      ...[srcCoursesTable, srcFilesTable].filter((t) => t !== null),
      ...examGenerations.map((g) => g.table),
      ...examAttemptGenerations.map((g) => g.table),
    ];
    const notImportedTables: Record<string, number> = {};
    for (const [table, count] of Object.entries(sourceRowCounts)) {
      if (
        count > 0 &&
        table !== "spritesheets" && // reported in spritesheetInventory
        !TRANSIENT_TABLES.has(table) &&
        !importedSourceTables.includes(table)
      ) {
        notImportedTables[table] = count;
      }
    }

    const sourceIdentityRows = {
      users: srcUsers,
      courses: srcCourses,
      database_templates: srcDbTemplates,
      schools: srcSchools,
    };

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
    const skippedRows: SkippedLegacyRow[] = [];
    const adjustedRows: AdjustedLegacyRow[] = [];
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

    // Refuse a target with foreign data before anything (even a CAS blob) is written.
    const registeredBlobs = new Map<string, RegisteredBlob>();
    if (existsSync(targetPath)) {
      let existingTarget: DatabaseSync | null = null;
      try {
        existingTarget = new DatabaseSync(targetPath, { readOnly: true });
        assertTargetAcceptsImport(existingTarget, sourceIdentityRows, sourceCommitPseudonym);
        if (getTableNames(existingTarget).has("blobs")) {
          const rows = existingTarget
            .prepare("SELECT sha256, compression, size_bytes FROM blobs")
            .all() as Array<{ sha256: string; compression: CasCompression; size_bytes: number }>;
          for (const b of rows) {
            registeredBlobs.set(b.sha256, {
              compression: b.compression,
              sizeBytes: b.size_bytes,
            });
          }
        }
      } catch (err: unknown) {
        return {
          ok: false,
          exitCode: EXIT_CODE_ERROR,
          errorCode: err instanceof ImportAbortError ? err.code : "target_unreadable",
          errorMessage: err instanceof Error ? err.message : String(err),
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
          corruptDatabaseDumps: [],
          spritesheetInventory: [],
          commitPseudonymPresent: sourceCommitPseudonym !== null,
          examOrphanWorkspaceCount,
          snapshotDirtyCount,
          agentKeysRemapped: 0,
        };
      } finally {
        existingTarget?.close();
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

      const blob = writeCasBlobSync(
        targetDataDir,
        decoded.payload,
        "application/x-sqlite3",
        true,
        registeredBlobs,
        dryRun,
      );
      if (!seenBlobSha.has(blob.sha256)) {
        seenBlobSha.add(blob.sha256);
        writtenBlobs.push(blob);
      }
      preparedDbTemplates.push({ row: tpl, blob });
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

      const blob = writeCasBlobSync(
        targetDataDir,
        zipBytes,
        "application/zip",
        false,
        registeredBlobs,
        dryRun,
      );
      if (!seenBlobSha.has(blob.sha256)) {
        seenBlobSha.add(blob.sha256);
        writtenBlobs.push(blob);
      }
      preparedSpritesheets.set(legacyId, blob);
    }

    // =========================================================================
    // PHASE 3: Single Atomic Target Transaction (BEGIN IMMEDIATE ... COMMIT)
    // =========================================================================
    const targetIsNewFile = !dryRun && !existsSync(targetPath);
    const nowIso = new Date().toISOString();
    const importedRowCounts: Record<string, number> = {};
    const incImported = (table: string, delta = 1): void => {
      importedRowCounts[table] = (importedRowCounts[table] ?? 0) + delta;
    };

    // Every source row ends up in exactly one of: added, already imported, skipped.
    const addedRowCounts: Record<string, number> = {};
    const alreadyImportedRowCounts: Record<string, number> = {};
    const markAdded = (table: string): void => {
      addedRowCounts[table] = (addedRowCounts[table] ?? 0) + 1;
    };
    const markAlreadyImported = (table: string): void => {
      alreadyImportedRowCounts[table] = (alreadyImportedRowCounts[table] ?? 0) + 1;
    };
    const skipRow = (
      table: string,
      row: SqlRow,
      reason: SkippedLegacyRow["reason"],
    ): void => {
      skippedRows.push({ table, legacyId: asString(row["id"] ?? row["name"]), reason });
    };
    const adjustRow = (
      table: string,
      row: SqlRow,
      change: AdjustedLegacyRow["change"],
      detail = "",
    ): void => {
      adjustedRows.push({ table, legacyId: asString(row["id"]), change, detail });
    };
    const keptChangedFiles: Array<ImportTransferReport["keptChangedFiles"][number]> = [];
    const renamedFiles: Array<ImportTransferReport["renamedFiles"][number]> = [];
    let updatedFileCount = 0;

    let agentKeysRemapped = 0;
    let inTransaction = false;

    try {
      // A dry run does the same work on a copy in memory and leaves the target alone.
      if (dryRun) {
        targetDb = openDryRunTarget(targetPath);
      } else {
        mkdirSync(path.dirname(targetPath), { recursive: true });
        targetDb = new DatabaseSync(targetPath);
        targetDb.exec("PRAGMA journal_mode = WAL;");
      }
      targetDb.exec("PRAGMA foreign_keys = ON;");

      targetDb.exec("BEGIN IMMEDIATE;");
      inTransaction = true;
      targetDb.exec("PRAGMA defer_foreign_keys = ON;");
      // Checked again under the write lock in case a server wrote in the meantime.
      assertTargetAcceptsImport(targetDb, sourceIdentityRows, sourceCommitPseudonym);
      applyMigrations(targetDb, options.migrationsDir ?? defaultMigrationsDir());

      const mapper = new LegacyIdMapper(targetDb);
      const targetIsUnused = mapper.isEmpty();
      const countTargetRows = (table: string): number =>
        (
          targetDb!.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)}`).get() as {
            c: number;
          }
        ).c;
      const targetRowsBefore = new Map(
        IMPORT_TARGET_TABLES.map((table) => [table, countTargetRows(table)]),
      );
      /** True if the row still has to be added; otherwise it is accounted for here. */
      const needsImport = (table: string, row: SqlRow, legacyKey = table): boolean => {
        const state = mapper.stateOf(legacyKey, asString(row["id"]));
        if (state === "imported") {
          markAlreadyImported(table);
        } else if (state === "removed") {
          skipRow(table, row, "removed_in_target");
        }
        return state === "new";
      };

      // 1. server_secrets (bit-exact preservation!)
      const insertSecret = targetDb.prepare(
        `INSERT INTO server_secrets (name, value_enc, created_at, rotated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           value_enc = excluded.value_enc,
           created_at = excluded.created_at,
           rotated_at = excluded.rotated_at`,
      );
      const selectSecret = targetDb.prepare(
        "SELECT value_enc FROM server_secrets WHERE name = ?",
      );
      for (const s of sourceSecrets) {
        const name = asString(s["name"]);
        const valueEnc = legacySecretValue(s) ?? "";
        // Never replace a secret the server already works with (e.g. its LTI key);
        // only a blank one gives way.
        const current = selectSecret.get(name) as { value_enc: string } | undefined;
        if (
          current !== undefined &&
          (current.value_enc === valueEnc || asNullableString(current.value_enc) !== null)
        ) {
          if (current.value_enc === valueEnc) {
            markAlreadyImported("server_secrets");
          } else {
            skipRow("server_secrets", s, "target_value_kept");
          }
          continue;
        }
        insertSecret.run(
          name,
          valueEnc,
          normalizeIsoTimestamp(s["created_at"], nowIso),
          asNullableString(s["rotated_at"]),
        );
        if (current === undefined) {
          incImported("server_secrets");
        }
        markAdded("server_secrets");
      }

      // 2. blobs (CAS metadata)
      const insertBlob = targetDb.prepare(
        `INSERT OR IGNORE INTO blobs (sha256, size_bytes, uncompressed_bytes, mime_type, compression, last_verified_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const refreshBlob = targetDb.prepare(
        "UPDATE blobs SET size_bytes = ?, last_verified_at = ?, gc_eligible_at = NULL WHERE sha256 = ?",
      );
      for (const b of writtenBlobs) {
        const res = insertBlob.run(
          b.sha256,
          b.sizeBytes,
          b.uncompressedBytes,
          b.mimeType,
          b.compression,
          nowIso,
        );
        if (Number(res.changes) > 0) {
          incImported("blobs");
        } else {
          refreshBlob.run(b.sizeBytes, nowIso, b.sha256);
        }
      }

      // 3. schools
      const insertSchool = targetDb.prepare(
        `INSERT INTO schools (slug, name, short_code, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, '{}', ?, ?)`,
      );
      const isSchoolSlugTaken = targetDb.prepare("SELECT 1 FROM schools WHERE slug = ?");
      const schoolSlug = (sch: SqlRow): string => {
        const legacyId = asString(sch["id"]);
        return slugify(
          asString(sch["slug"], `${asString(sch["name"], `School ${legacyId}`)}-${legacyId}`),
          `school-${legacyId}`,
        );
      };
      // One legacy school becomes the server's default school (slug 'default'): the
      // one that already has this slug, otherwise the first. Logins look for accounts
      // there; in any other school they would not be found.
      const legacyDefaultSchool =
        srcSchools.find((sch) => schoolSlug(sch) === "default") ?? srcSchools[0];
      const adoptDefaultSchool = (
        name: string,
        shortCode: string,
        createdAt: string,
        updatedAt: string,
      ): number | bigint => {
        const existing = targetDb!
          .prepare("SELECT id FROM schools WHERE slug = 'default'")
          .get() as { id: number } | undefined;
        if (existing === undefined) {
          const res = insertSchool.run("default", name, shortCode, createdAt, updatedAt);
          incImported("schools");
          return res.lastInsertRowid;
        }
        targetDb!
          .prepare(
            "UPDATE schools SET name = ?, short_code = ?, updated_at = ? WHERE id = ? AND name = 'Default School'",
          )
          .run(name, shortCode, nowIso, existing.id);
        return existing.id;
      };

      if (srcSchools.length === 0 && targetIsUnused) {
        adoptDefaultSchool("Default School", "DEF", nowIso, nowIso);
      }
      for (const sch of srcSchools) {
        const legacyId = asString(sch["id"]);
        if (needsImport("schools", sch)) {
          const name = asString(sch["name"], `School ${legacyId}`);
          const shortCode = asString(sch["short_code"] ?? sch["kuerzel"] ?? "");
          const createdAt = normalizeIsoTimestamp(sch["created_at"], nowIso);
          const updatedAt = normalizeIsoTimestamp(sch["updated_at"], nowIso);
          let schoolId: number | bigint;
          if (sch === legacyDefaultSchool && targetIsUnused) {
            schoolId = adoptDefaultSchool(name, shortCode, createdAt, updatedAt);
          } else {
            const wantedSlug = schoolSlug(sch);
            const slug = findFreeName(
              wantedSlug,
              legacyId,
              "-",
              (s) => s === "default" || isSchoolSlugTaken.get(s) !== undefined,
            );
            if (slug !== wantedSlug) {
              adjustRow("schools", sch, "renamed", `${wantedSlug} -> ${slug}`);
            }
            schoolId = insertSchool.run(slug, name, shortCode, createdAt, updatedAt)
              .lastInsertRowid;
            incImported("schools");
          }
          mapper.add(
            "schools",
            legacyId,
            "schools",
            schoolId,
            legacyIdentitySha("schools", sch),
          );
          markAdded("schools");
        }
      }
      const defaultSchool = targetDb
        .prepare("SELECT id FROM schools WHERE slug = 'default'")
        .get() as { id: number } | undefined;
      if (defaultSchool === undefined) {
        throw new Error("The default school no longer exists in the target database");
      }
      const defaultSchoolId = defaultSchool.id;
      // Whatever hangs on a course or an account belongs to the same school: the
      // server denies access across schools.
      const selectSchoolId = {
        courses: targetDb.prepare("SELECT school_id FROM courses WHERE id = ?"),
        users: targetDb.prepare("SELECT school_id FROM users WHERE id = ?"),
      };
      const schoolIdOfTarget = (table: SchoolTable, id: number): number =>
        (selectSchoolId[table].get(id) as { school_id: number }).school_id;
      const legacySchoolIds = resolveLegacySchools(
        srcUsers,
        srcCourses,
        srcMemberships,
        (table, row) => {
          // Rows of an earlier run stay where the target has them.
          const targetId = mapper.get(table, asString(row["id"]));
          return targetId !== undefined
            ? schoolIdOfTarget(table, targetId)
            : mapper.get("schools", asString(row["school_id"]));
        },
      );
      const schoolIdOf = (table: SchoolTable, row: SqlRow): number =>
        legacySchoolIds.get(`${table}:${asString(row["id"])}`) ?? defaultSchoolId;
      const hasUnknownSchool = (row: SqlRow): boolean =>
        srcSchools.length > 0 &&
        asNullableString(row["school_id"]) !== null &&
        mapper.get("schools", asString(row["school_id"])) === undefined;

      // 4. users (Pass 1)
      const insertUser = targetDb.prepare(
        `INSERT INTO users (
           school_id, username, display_name, first_name, last_name, email,
           school_role, password_hash, is_ephemeral, is_locked, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const usernameKey = (schoolId: number, username: string): string =>
        `${schoolId}:${username.toLowerCase()}`;
      // Generated names must not take away a name that another legacy account has.
      const legacyUsernames = new Set(
        srcUsers.map((u) => usernameKey(schoolIdOf("users", u), legacyUsername(u))),
      );
      const importedUserIds = new Set(
        srcUsers.map((u) => mapper.get("users", asString(u["id"]))),
      );
      const targetUsernames = new Map(
        (
          targetDb.prepare("SELECT id, school_id, username FROM users").all() as Array<{
            id: number;
            school_id: number;
            username: string;
          }>
        ).map((r) => [usernameKey(r.school_id, r.username), r.id]),
      );
      const foreignUsernames: string[] = [];
      for (const u of srcUsers) {
        const legacyId = asString(u["id"]);
        if (!needsImport("users", u)) {
          continue;
        }
        const schoolId = schoolIdOf("users", u);
        const wantedUsername = legacyUsername(u);
        let username = wantedUsername;
        const holder = targetUsernames.get(usernameKey(schoolId, username));
        if (holder !== undefined) {
          if (!importedUserIds.has(holder)) {
            // Same person or not? Neither merging nor renaming would be safe.
            foreignUsernames.push(`${username} (legacy user #${legacyId})`);
            continue;
          }
          username = findFreeName(wantedUsername, legacyId, "_", (name) => {
            const key = usernameKey(schoolId, name);
            return legacyUsernames.has(key) || targetUsernames.has(key);
          });
          adjustRow("users", u, "renamed", `${wantedUsername} -> ${username}`);
        }
        if (hasUnknownSchool(u)) {
          adjustRow("users", u, "reference_dropped", "school_id");
        }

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

        const res = insertUser.run(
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
        const userId = mapper.add(
          "users",
          legacyId,
          "users",
          res.lastInsertRowid,
          legacyIdentitySha("users", u),
        );
        importedUserIds.add(userId);
        targetUsernames.set(usernameKey(schoolId, username), userId);
        incImported("users");
        markAdded("users");
      }
      if (foreignUsernames.length > 0) {
        throw new ImportAbortError(
          "username_taken",
          `The target already has accounts that no import created with these usernames: ${foreignUsernames.join(", ")}. Rename one account of each pair, then run the import again.`,
        );
      }

      // 5. courses (from courses or classes)
      const insertCourse = targetDb.prepare(
        `INSERT INTO courses (
           school_id, slug, title, school_year, grade_band,
           standalone_mode, archived_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'full', ?, ?, ?)`,
      );
      const isCourseSlugTaken = targetDb.prepare(
        "SELECT 1 FROM courses WHERE school_id = ? AND slug = ?",
      );
      for (const c of srcCourses) {
        const legacyId = asString(c["id"]);
        if (!needsImport(srcCoursesTable!, c, "courses")) {
          continue;
        }
        const schoolId = schoolIdOf("courses", c);
        if (hasUnknownSchool(c)) {
          adjustRow(srcCoursesTable!, c, "reference_dropped", "school_id");
        }
        const title = asString(c["title"] ?? c["name"], `Course ${legacyId}`);
        const schoolYear = asString(c["school_year"] ?? "2026/27");
        const wantedSlug = slugify(
          asString(c["slug"], `${schoolYear.replace("/", "-")}/${title}`),
          `course-${legacyId}`,
        );
        const slug = findFreeName(
          wantedSlug,
          legacyId,
          "-",
          (s) => isCourseSlugTaken.get(schoolId, s) !== undefined,
        );
        if (slug !== wantedSlug) {
          adjustRow(srcCoursesTable!, c, "renamed", `${wantedSlug} -> ${slug}`);
        }

        const rawGradeBand = asString(c["grade_band"] ?? "sek2");
        const gradeBand =
          rawGradeBand === "sek1_56" ||
          rawGradeBand === "sek1_710" ||
          rawGradeBand === "sek2" ||
          rawGradeBand === "ag" ||
          rawGradeBand === "other"
            ? rawGradeBand
            : "sek2";

        const res = insertCourse.run(
          schoolId,
          slug,
          title,
          schoolYear,
          gradeBand,
          asNullableString(c["archived_at"]),
          normalizeIsoTimestamp(c["created_at"], nowIso),
          normalizeIsoTimestamp(c["updated_at"], nowIso),
        );
        mapper.add(
          "courses",
          legacyId,
          "courses",
          res.lastInsertRowid,
          legacyIdentitySha("courses", c),
        );
        incImported("courses");
        markAdded(srcCoursesTable!);
      }

      // 6. course_memberships (explicit + derived from legacy classes.lehrkraft_id & users.klasse_id)
      // The same person can be listed several times; the highest course role wins.
      const memberships = new Map<
        string,
        { readonly courseId: number; readonly userId: number; readonly role: CourseRole }
      >();
      const addMembership = (
        courseLegacyId: string,
        userLegacyId: string,
        wantedRole: CourseRole,
      ): boolean => {
        const courseId = mapper.get("courses", courseLegacyId);
        const userId = mapper.get("users", userLegacyId);
        if (courseId === undefined || userId === undefined) {
          return false;
        }
        const role = suspectUserIds.has(userLegacyId) ? "tutor" : wantedRole;
        const key = `${courseLegacyId}:${userLegacyId}`;
        const known = memberships.get(key);
        if (
          known === undefined ||
          COURSE_ROLES_ASCENDING.indexOf(role) > COURSE_ROLES_ASCENDING.indexOf(known.role)
        ) {
          memberships.set(key, { courseId, userId, role });
        }
        return true;
      };
      const hasMembership = targetDb.prepare(
        "SELECT 1 FROM course_memberships WHERE course_id = ? AND user_id = ?",
      );
      for (const m of srcMemberships) {
        const courseLegacyId = asString(m["course_id"]);
        const userLegacyId = asString(m["user_id"]);
        const rawRole = asString(m["role"], "student");
        const role = COURSE_ROLES_ASCENDING.find((r) => r === rawRole) ?? "student";
        if (addMembership(courseLegacyId, userLegacyId, role)) {
          const key = `${courseLegacyId}:${userLegacyId}`;
          const { courseId, userId } = memberships.get(key)!;
          if (mapper.stateOf("course_memberships", key) === "new") {
            markAdded("course_memberships");
          } else if (hasMembership.get(courseId, userId) !== undefined) {
            markAlreadyImported("course_memberships");
          } else {
            skippedRows.push({
              table: "course_memberships",
              legacyId: key,
              reason: "removed_in_target",
            });
          }
        } else {
          recordDangling("course_memberships.ref");
          skippedRows.push({
            table: "course_memberships",
            legacyId: `${courseLegacyId}:${userLegacyId}`,
            reason:
              mapper.get("courses", courseLegacyId) === undefined
                ? mapper.missingReason("courses", courseLegacyId)
                : mapper.missingReason("users", userLegacyId),
          });
        }
      }
      // Rows removed in the target on purpose are not worth a warning on every run.
      const reportLostMembership = (
        row: SqlRow,
        column: string,
        refTable: "users" | "courses",
        refId: string,
      ): void => {
        if (
          mapper.get(refTable, refId) === undefined &&
          mapper.missingReason(refTable, refId) === "dangling_reference"
        ) {
          adjustRow(refTable === "users" ? srcCoursesTable! : "users", row, "reference_dropped", column);
        }
      };
      for (const c of srcCourses) {
        const courseLegacyId = asString(c["id"]);
        const teacherId = asNullableString(c["lehrkraft_id"]);
        if (teacherId !== null && !addMembership(courseLegacyId, teacherId, "teacher")) {
          reportLostMembership(c, "lehrkraft_id", "users", teacherId);
        }
        const coTeacherId = asNullableString(c["zweitlehrkraft_id"]);
        if (coTeacherId !== null && !addMembership(courseLegacyId, coTeacherId, "co_teacher")) {
          reportLostMembership(c, "zweitlehrkraft_id", "users", coTeacherId);
        }
      }
      for (const u of srcUsers) {
        const klasseId = asNullableString(u["klasse_id"]);
        if (klasseId !== null && !addMembership(klasseId, asString(u["id"]), "student")) {
          reportLostMembership(u, "klasse_id", "courses", klasseId);
        }
      }
      const insertMembership = targetDb.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source, created_at, updated_at)
         VALUES (?, ?, ?, 'manual', ?, ?)
         ON CONFLICT(course_id, user_id) DO NOTHING`,
      );
      for (const [key, m] of memberships) {
        // Imported once already: a later change or removal in the target stands.
        if (mapper.stateOf("course_memberships", key) !== "new") {
          continue;
        }
        const res = insertMembership.run(m.courseId, m.userId, m.role, nowIso, nowIso);
        mapper.add("course_memberships", key, "course_memberships", m.userId);
        incImported("course_memberships", Number(res.changes));
      }

      // 7. database_templates -> templates(kind='database') + template_revisions (preserving embed_token 1:1!)
      const insertTemplate = targetDb.prepare(
        `INSERT INTO templates (
           school_id, owner_id, slug, title, description, kind,
           visibility, embed_token, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'database', ?, ?, ?, ?)`,
      );
      const insertTemplateRev = targetDb.prepare(
        `INSERT INTO template_revisions (
           template_id, revision_no, source, content_sha256, manifest_json,
           bundle_blob_sha256, qa_status, created_at
         ) VALUES (?, 1, 'import', ?, ?, ?, 'verified', ?)`,
      );
      const isTemplateSlugTaken = targetDb.prepare(
        "SELECT 1 FROM templates WHERE school_id = ? AND kind = 'database' AND slug = ?",
      );
      for (const item of preparedDbTemplates) {
        const tpl = item.row;
        const legacyId = asString(tpl["id"]);
        if (!needsImport("database_templates", tpl)) {
          continue;
        }
        const ownerLegacyId = asNullableString(tpl["owner_id"]);
        const ownerId =
          ownerLegacyId !== null ? (mapper.get("users", ownerLegacyId) ?? null) : null;
        const schoolId =
          mapper.get("schools", asString(tpl["school_id"])) ??
          (ownerId !== null ? schoolIdOfTarget("users", ownerId) : defaultSchoolId);
        const title = asString(tpl["name"] ?? tpl["title"], `Database ${legacyId}`);
        const wantedSlug = slugify(
          asString(tpl["slug"], `legacy-db/${title}-${legacyId}`),
          `legacy-db/${legacyId}`,
        );
        const slug = findFreeName(
          wantedSlug,
          legacyId,
          "-",
          (s) => isTemplateSlugTaken.get(schoolId, s) !== undefined,
        );
        if (slug !== wantedSlug) {
          adjustRow("database_templates", tpl, "renamed", `${wantedSlug} -> ${slug}`);
        }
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

        const res = insertTemplate.run(
          schoolId,
          ownerId,
          slug,
          title,
          asString(tpl["description"] ?? ""),
          visibility,
          embedToken,
          normalizeIsoTimestamp(tpl["created_at"], nowIso),
          normalizeIsoTimestamp(tpl["updated_at"], nowIso),
        );
        const targetId = mapper.add(
          "database_templates",
          legacyId,
          "templates",
          res.lastInsertRowid,
          legacyIdentitySha("database_templates", tpl),
        );
        insertTemplateRev.run(
          targetId,
          item.blob.sha256,
          JSON.stringify({ legacyDatabaseTemplateId: legacyId }),
          item.blob.sha256,
          nowIso,
        );
        incImported("templates");
        incImported("template_revisions");
        markAdded("database_templates");
      }
      for (const dump of corruptDatabaseDumps) {
        skippedRows.push({
          table: "database_templates",
          legacyId: dump.legacyTemplateId,
          reason: "corrupt_dump",
        });
      }

      // 8. assignments
      const insertAssignment = targetDb.prepare(
        `INSERT INTO assignments (
           school_id, course_id, slug, title, kind, preset,
           due_at, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'practice', ?, '{}', ?, ?)`,
      );
      const isAssignmentSlugTaken = targetDb.prepare(
        "SELECT 1 FROM assignments WHERE course_id = ? AND slug = ?",
      );
      for (const a of srcAssignments) {
        const legacyId = asString(a["id"]);
        if (!needsImport("assignments", a)) {
          continue;
        }
        const courseLegacyId = asString(a["course_id"]);
        const courseId = mapper.get("courses", courseLegacyId);
        if (courseId === undefined) {
          recordDangling("assignments.course_id");
          skipRow("assignments", a, mapper.missingReason("courses", courseLegacyId));
          continue;
        }
        const title = asString(a["title"] ?? a["name"], `Assignment ${legacyId}`);
        const wantedSlug = slugify(
          asString(a["slug"], `${title}-${legacyId}`),
          `assignment-${legacyId}`,
        );
        const slug = findFreeName(
          wantedSlug,
          legacyId,
          "-",
          (s) => isAssignmentSlugTaken.get(courseId, s) !== undefined,
        );
        if (slug !== wantedSlug) {
          adjustRow("assignments", a, "renamed", `${wantedSlug} -> ${slug}`);
        }
        const res = insertAssignment.run(
          schoolIdOfTarget("courses", courseId),
          courseId,
          slug,
          title,
          normalizeModuleKind(a["kind"] ?? a["module_kind"]),
          asNullableString(a["due_at"]),
          normalizeIsoTimestamp(a["created_at"], nowIso),
          normalizeIsoTimestamp(a["updated_at"], nowIso),
        );
        mapper.add("assignments", legacyId, "assignments", res.lastInsertRowid);
        incImported("assignments");
        markAdded("assignments");
      }

      // Pre-compute showcase_opt_out by scanning files per workspace
      const optOutWorkspaces = new Set<string>();
      for (const f of srcFiles) {
        const wsId = asString(f["workspace_id"]);
        if (fileHasShowcaseOptOut(legacyFileContent(f))) {
          optOutWorkspaces.add(wsId);
        }
      }

      // 9. workspaces (2-Pass for parent_folder_id / continue_from_workspace_id self-FK cycles)
      const insertWorkspace = targetDb.prepare(
        `INSERT INTO workspaces (
           owner_id, course_id, assignment_id, kind, name, is_folder,
           parent_folder_id, sorting_order, origin_source, is_readonly,
           showcase_opt_out, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'import', ?, ?, ?, ?)`,
      );
      const pendingWsParentUpdates: Array<{
        readonly wsId: number;
        readonly parentLegacy: string | null;
        readonly continueLegacy: string | null;
      }> = [];
      const pendingSpritesheetLinks: Array<{
        readonly wsId: number;
        readonly wsLegacyId: string;
        readonly spriteId: string;
      }> = [];

      for (const ws of srcWorkspaces) {
        const legacyId = asString(ws["id"]);
        const spriteId = asNullableString(ws["spritesheet_id"]);
        const linkSpritesheet = (wsId: number): void => {
          if (spriteId !== null && preparedSpritesheets.has(spriteId)) {
            pendingSpritesheetLinks.push({ wsId, wsLegacyId: legacyId, spriteId });
          }
        };
        if (!needsImport("workspaces", ws)) {
          // An earlier run may have missed the file, e.g. for lack of --data-dir.
          const knownId = mapper.get("workspaces", legacyId);
          if (knownId !== undefined) {
            linkSpritesheet(knownId);
          }
          continue;
        }
        if (orphanWorkspaceIds.has(legacyId)) {
          skipRow("workspaces", ws, "exam_orphan_workspace");
          continue;
        }
        const ownerLegacyId = asString(ws["owner_id"] ?? ws["user_id"]);
        const ownerId = mapper.get("users", ownerLegacyId);
        if (ownerId === undefined) {
          recordDangling("workspaces.owner_id");
          skipRow("workspaces", ws, mapper.missingReason("users", ownerLegacyId));
          continue;
        }
        const courseLegacyId = asNullableString(ws["course_id"] ?? ws["klasse_id"]);
        const courseId =
          courseLegacyId !== null ? (mapper.get("courses", courseLegacyId) ?? null) : null;
        const assignLegacyId = asNullableString(ws["assignment_id"]);
        const assignmentId =
          assignLegacyId !== null
            ? (mapper.get("assignments", assignLegacyId) ?? null)
            : null;
        if (courseLegacyId !== null && courseId === null) {
          adjustRow("workspaces", ws, "reference_dropped", "course_id");
        }
        if (assignLegacyId !== null && assignmentId === null) {
          adjustRow("workspaces", ws, "reference_dropped", "assignment_id");
        }
        const showcaseOptOut =
          asBoolInt(ws["showcase_opt_out"]) === 1 || optOutWorkspaces.has(legacyId)
            ? 1
            : 0;

        const res = insertWorkspace.run(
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
        const targetId = mapper.add(
          "workspaces",
          legacyId,
          "workspaces",
          res.lastInsertRowid,
        );
        incImported("workspaces");
        markAdded("workspaces");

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

        linkSpritesheet(targetId);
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

      // 10. workspace_files (legacy folders become part of the file paths)
      const insertFile = targetDb.prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, sorting_order, content_text,
           content_sha256, size_bytes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const selectFileText = targetDb.prepare(
        "SELECT workspace_id, path, content_text FROM workspace_files WHERE id = ?",
      );
      const updateFile = targetDb.prepare(
        `UPDATE workspace_files
            SET content_text = ?, content_sha256 = ?, size_bytes = ?,
                version = version + 1, last_save_session_id = NULL,
                last_save_client_seq = 0, last_save_hash = ?, updated_at = ?
          WHERE id = ?`,
      );
      const setShowcaseOptOut = targetDb.prepare(
        "UPDATE workspaces SET showcase_opt_out = 1 WHERE id = ? AND showcase_opt_out = 0",
      );
      const selectPaths = targetDb.prepare(
        "SELECT path FROM workspace_files WHERE workspace_id = ?",
      );
      const pathsByWorkspace = new Map<number, Set<string>>();
      const layout = resolveLegacyFileLayout(srcFiles);
      for (const f of srcFiles) {
        const legacyId = asString(f["id"]);
        if (layout.folderIds.has(legacyId)) {
          skipRow(
            srcFilesTable!,
            f,
            layout.usedFolderIds.has(legacyId) ? "folder_in_path" : "empty_folder",
          );
          continue;
        }
        const content = legacyFileContent(f);
        const contentSha = sha256Hex(content);
        const sizeBytes = Buffer.byteLength(content, "utf8");

        if (!needsImport(srcFilesTable!, f, "files")) {
          const targetId = mapper.get("files", legacyId);
          const importedSha = mapper.contentSha("files", legacyId);
          if (targetId === undefined || contentSha === importedSha) {
            continue;
          }
          // The legacy text changed since the last run: only follow if nobody
          // has worked on the file in the target in the meantime.
          const current = selectFileText.get(targetId) as {
            workspace_id: number;
            path: string;
            content_text: string;
          };
          const currentSha = sha256Hex(current.content_text);
          if (currentSha === importedSha) {
            updateFile.run(
              content,
              contentSha,
              sizeBytes,
              contentSha,
              normalizeIsoTimestamp(f["updated_at"], nowIso),
              targetId,
            );
            mapper.setContentSha("files", legacyId, contentSha);
            updatedFileCount += 1;
            if (fileHasShowcaseOptOut(content)) {
              setShowcaseOptOut.run(current.workspace_id);
            }
          } else if (currentSha !== contentSha) {
            keptChangedFiles.push({
              legacyFileId: legacyId,
              workspaceId: current.workspace_id,
              path: current.path,
            });
          }
          continue;
        }

        const wsLegacyId = asString(f["workspace_id"]);
        const wsId = mapper.get("workspaces", wsLegacyId);
        if (wsId === undefined) {
          skipRow(
            srcFilesTable!,
            f,
            orphanWorkspaceIds.has(wsLegacyId)
              ? "exam_orphan_workspace"
              : mapper.missingReason("workspaces", wsLegacyId),
          );
          continue;
        }

        let takenPaths = pathsByWorkspace.get(wsId);
        if (takenPaths === undefined) {
          takenPaths = new Set(
            (selectPaths.all(wsId) as Array<{ path: string }>).map((r) => r.path),
          );
          pathsByWorkspace.set(wsId, takenPaths);
        }
        const segments = layout.segmentsByFileId.get(legacyId)!;
        const legacyPath = segments.join("/");
        const filePath = findFreeFilePath(segments, legacyId, takenPaths);
        takenPaths.add(filePath);
        if (filePath !== legacyPath) {
          renamedFiles.push({ legacyFileId: legacyId, legacyPath, path: filePath });
        }

        const res = insertFile.run(
          wsId,
          filePath,
          path.posix.basename(filePath),
          asNumber(f["sorting_order"], 0),
          content,
          contentSha,
          sizeBytes,
          normalizeIsoTimestamp(f["created_at"], nowIso),
          normalizeIsoTimestamp(f["updated_at"], nowIso),
        );
        mapper.add("files", legacyId, "workspace_files", res.lastInsertRowid, contentSha);
        incImported("workspace_files");
        markAdded(srcFilesTable!);
        if (fileHasShowcaseOptOut(content)) {
          setShowcaseOptOut.run(wsId);
        }
      }

      // 11. workspace_artifacts for migrated spritesheets
      const insertArtifact = targetDb.prepare(
        `INSERT INTO workspace_artifacts (
           workspace_id, role, path, blob_sha256, mime_type, size_bytes, meta_json, created_at
         ) VALUES (?, 'spritesheet', ?, ?, 'application/zip', ?, ?, ?)
         ON CONFLICT(workspace_id, role, path) DO NOTHING`,
      );
      for (const link of pendingSpritesheetLinks) {
        const blob = preparedSpritesheets.get(link.spriteId);
        // Linked once already: a sheet removed or replaced in the target stays that way.
        if (
          blob === undefined ||
          mapper.stateOf("workspace_spritesheets", link.wsLegacyId) !== "new"
        ) {
          continue;
        }
        const res = insertArtifact.run(
          link.wsId,
          `sprites/${link.spriteId}.zip`,
          blob.sha256,
          blob.uncompressedBytes,
          JSON.stringify({ legacySpritesheetId: link.spriteId }),
          nowIso,
        );
        mapper.add("workspace_spritesheets", link.wsLegacyId, "workspaces", link.wsId);
        incImported("workspace_artifacts", Number(res.changes));
      }

      // 12. workspace_issues & workspace_issue_comments
      const isIssueNumberTaken = targetDb.prepare(
        "SELECT 1 FROM workspace_issues WHERE workspace_id = ? AND number = ?",
      );
      const selectNextIssueNumber = targetDb.prepare(
        "SELECT COALESCE(MAX(number), 0) + 1 AS n FROM workspace_issues WHERE workspace_id = ?",
      );
      const insertIssue = targetDb.prepare(
        `INSERT INTO workspace_issues (
           workspace_id, number, target_ref_json, orig_target_ref_json,
           category, visibility, title, body, author_kind, author_user_id,
           author_name, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'student_visible', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const iss of srcIssues) {
        const legacyId = asString(iss["id"]);
        if (!needsImport("workspace_issues", iss)) {
          continue;
        }
        const wsLegacyId = asString(iss["workspace_id"]);
        const wsId = mapper.get("workspaces", wsLegacyId);
        if (wsId === undefined) {
          recordDangling("workspace_issues.workspace_id");
          skipRow("workspace_issues", iss, mapper.missingReason("workspaces", wsLegacyId));
          continue;
        }
        // The number may be missing or taken by feedback written since the last run.
        let issueNumber = asNumber(iss["number"], 0);
        if (issueNumber < 1 || isIssueNumberTaken.get(wsId, issueNumber) !== undefined) {
          issueNumber = (selectNextIssueNumber.get(wsId) as { n: number }).n;
        }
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

        const res = insertIssue.run(
          wsId,
          issueNumber,
          targetRefJson,
          targetRefJson,
          category,
          asNullableString(iss["title"]),
          asString(firstFilled(iss["body"], iss["text"])),
          authorKind,
          authorUserId,
          asString(iss["author_name"], "Teacher"),
          status,
          normalizeIsoTimestamp(iss["created_at"], nowIso),
          normalizeIsoTimestamp(iss["updated_at"], nowIso),
        );
        mapper.add("workspace_issues", legacyId, "workspace_issues", res.lastInsertRowid);
        incImported("workspace_issues");
        markAdded("workspace_issues");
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

      const insertIssueComment = targetDb.prepare(
        `INSERT INTO workspace_issue_comments (
           issue_id, author_kind, author_user_id, author_name, body, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const cm of srcIssueComments) {
        const legacyId = asString(cm["id"]);
        if (!needsImport("workspace_issue_comments", cm)) {
          continue;
        }
        const issueLegacyId = asString(cm["issue_id"]);
        const issueId = mapper.get("workspace_issues", issueLegacyId);
        if (issueId === undefined) {
          recordDangling("workspace_issue_comments.issue_id");
          skipRow(
            "workspace_issue_comments",
            cm,
            mapper.missingReason("workspace_issues", issueLegacyId),
          );
          continue;
        }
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

        const res = insertIssueComment.run(
          issueId,
          authorKind,
          authorUserId,
          asString(cm["author_name"], "Teacher"),
          asString(firstFilled(cm["body"], cm["text"])),
          normalizeIsoTimestamp(cm["created_at"], nowIso),
        );
        mapper.add(
          "workspace_issue_comments",
          legacyId,
          "workspace_issue_comments",
          res.lastInsertRowid,
        );
        incImported("workspace_issue_comments");
        markAdded("workspace_issue_comments");
      }

      // 13. exams & exam_attempts (already passed active-exam gate, so only closed/archived/preparing)
      const insertExam = targetDb.prepare(
        `INSERT INTO exams (
           school_id, course_id, title, kind, exam_mode, state,
           duration_minutes, start_code, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { table, rows } of examGenerations) {
        for (const ex of rows) {
          const legacyId = asString(ex["id"]);
          if (!needsImport(table, ex)) {
            continue;
          }
          const courseLegacy = asNullableString(ex["course_id"] ?? ex["klasse_id"]);
          const courseId =
            courseLegacy !== null ? mapper.get("courses", courseLegacy) : undefined;
          // Never fall back to another course: its teachers would see the results.
          if (courseId === undefined) {
            recordDangling(`${table}.course_id`);
            skipRow(table, ex, mapper.missingReason("courses", courseLegacy ?? ""));
            continue;
          }
          const rawState = asString(ex["state"] ?? ex["status"] ?? "closed").toLowerCase();
          const state = VALID_EXAM_STATES.has(rawState) ? rawState : "closed";
          const examMode =
            asString(ex["exam_mode"]) === "klausur" ? "klausur" : "test";
          const duration = Math.min(
            360,
            Math.max(1, asNumber(ex["duration_minutes"], 45)),
          );

          const res = insertExam.run(
            schoolIdOfTarget("courses", courseId),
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
          mapper.add(table, legacyId, "exams", res.lastInsertRowid);
          incImported("exams");
          markAdded(table);
        }
      }

      const insertAttempt = targetDb.prepare(
        `INSERT INTO exam_attempts (
           exam_id, user_id, state, variant, workspace_id,
           frozen_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // The server recognizes exam workspaces by this back reference. Without it students
      // could edit a frozen submission. Several attempts may share one workspace. A
      // waiting attempt gets a new workspace from the server when the exam starts.
      const linkExamWorkspace = targetDb.prepare(
        `UPDATE workspaces
            SET exam_attempt_id = (
                  SELECT id FROM exam_attempts
                   WHERE workspace_id = workspaces.id AND state != 'waiting'
                   ORDER BY state = 'archived', id DESC
                   LIMIT 1)
          WHERE id = ? AND exam_attempt_id IS NULL`,
      );
      const examWorkspaceIds = new Set<number>();
      const hasActiveAttempt = targetDb.prepare(
        "SELECT 1 FROM exam_attempts WHERE exam_id = ? AND user_id = ? AND state != 'archived'",
      );
      for (const { table, rows, examIdColumn, examTable } of examAttemptGenerations) {
        const examLegacyIdOf = (att: SqlRow): string =>
          asString(att[examIdColumn] ?? att["exam_id"] ?? att["pruefung_id"]);
        const stateOf = (att: SqlRow): string => {
          const raw = asString(att["state"] ?? att["status"] ?? "frozen").toLowerCase();
          return VALID_ATTEMPT_STATES.has(raw) ? raw : "frozen";
        };
        // The workshop keeps one attempt per person and exam; older ones are archived.
        const latestAttempts = new Map<string, SqlRow>();
        for (const att of rows) {
          const key = JSON.stringify([examLegacyIdOf(att), asString(att["user_id"])]);
          const known = latestAttempts.get(key);
          if (
            stateOf(att) !== "archived" &&
            mapper.stateOf(table, asString(att["id"])) !== "removed" &&
            (known === undefined ||
              asNumber(att["attempt_no"]) >= asNumber(known["attempt_no"]))
          ) {
            latestAttempts.set(key, att);
          }
        }
        for (const att of rows) {
          const legacyId = asString(att["id"]);
          if (!needsImport(table, att)) {
            continue;
          }
          const examLegacyId = examLegacyIdOf(att);
          const examId = mapper.get(examTable, examLegacyId);
          const userLegacyId = asString(att["user_id"]);
          const userId = mapper.get("users", userLegacyId);
          if (examId === undefined || userId === undefined) {
            recordDangling(`${table}.ref`);
            skipRow(
              table,
              att,
              examId === undefined
                ? mapper.missingReason(examTable, examLegacyId)
                : mapper.missingReason("users", userLegacyId),
            );
            continue;
          }
          let state = stateOf(att);
          if (
            state !== "archived" &&
            (latestAttempts.get(JSON.stringify([examLegacyId, userLegacyId])) !== att ||
              hasActiveAttempt.get(examId, userId) !== undefined)
          ) {
            state = "archived";
            adjustRow(table, att, "attempt_archived");
          }
          const variant = asString(att["variant"]).toUpperCase() === "B" ? "B" : "A";
          const wsLegacy = asNullableString(att["workspace_id"]);
          const wsId =
            wsLegacy !== null ? (mapper.get("workspaces", wsLegacy) ?? null) : null;
          if (wsLegacy !== null && wsId === null) {
            adjustRow(table, att, "reference_dropped", "workspace_id");
          }
          if (wsId !== null) {
            examWorkspaceIds.add(wsId);
          }

          const res = insertAttempt.run(
            examId,
            userId,
            state,
            variant,
            wsId,
            asNullableString(att["frozen_at"]),
            normalizeIsoTimestamp(att["created_at"], nowIso),
            normalizeIsoTimestamp(att["updated_at"], nowIso),
          );
          mapper.add(table, legacyId, "exam_attempts", res.lastInsertRowid);
          incImported("exam_attempts");
          markAdded(table);
        }
      }

      for (const wsId of examWorkspaceIds) {
        linkExamWorkspace.run(wsId);
      }

      // 14. agent_keys (with explicit remapping of restrict_classes & restrict_tasks!)
      const insertAgentKey = targetDb.prepare(
        `INSERT INTO agent_keys (
           public_id, owner_user_id, school_id, name, profile,
           scopes_json, allowed_courses_json, allowed_namespaces_json,
           secret_hash, key_salt_hex, expires_at, revoked_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const defaultExpires = new Date(
        Date.now() + 90 * 24 * 60 * 60 * 1000,
      ).toISOString();

      for (const ak of srcAgentKeys) {
        const legacyId = asString(ak["id"]);
        if (!needsImport("agent_keys", ak)) {
          continue;
        }
        const ownerLegacy = asString(ak["owner_user_id"] ?? ak["user_id"]);
        const ownerUserId = mapper.get("users", ownerLegacy);
        if (ownerUserId === undefined) {
          recordDangling("agent_keys.owner_user_id");
          skipRow("agent_keys", ak, mapper.missingReason("users", ownerLegacy));
          continue;
        }
        const publicId = asNullableString(ak["public_id"]) ?? `leg_${legacyId.padStart(8, "0")}`;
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
          [ak["allowed_courses_json"], ak["restrict_classes"]],
          (id) => mapper.get("courses", id),
          (id) => mapper.get("assignments", id),
          "courses",
          () => adjustRow("agent_keys", ak, "reference_dropped", "allowed_courses"),
          () => adjustRow("agent_keys", ak, "restriction_unreadable", "allowed_courses"),
        );
        const remappedTasks = remapAgentKeyRestrictions(
          [ak["allowed_namespaces_json"], ak["restrict_tasks"]],
          (id) => mapper.get("courses", id),
          (id) => mapper.get("assignments", id),
          "tasks",
          () => adjustRow("agent_keys", ak, "reference_dropped", "allowed_namespaces"),
          () => adjustRow("agent_keys", ak, "restriction_unreadable", "allowed_namespaces"),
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

        const res = insertAgentKey.run(
          publicId,
          ownerUserId,
          schoolIdOfTarget("users", ownerUserId),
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
        mapper.add("agent_keys", legacyId, "agent_keys", res.lastInsertRowid);
        incImported("agent_keys");
        markAdded("agent_keys");
        agentKeysRemapped += 1;
      }

      // 15. Every source row and every new target row must be accounted for.
      const mismatches: string[] = [];
      for (const table of importedSourceTables) {
        const added = addedRowCounts[table] ?? 0;
        const known = alreadyImportedRowCounts[table] ?? 0;
        const skipped = skippedRows.filter((r) => r.table === table).length;
        const inSource = sourceRowCounts[table] ?? 0;
        if (added + known + skipped !== inSource) {
          mismatches.push(
            `${table}: ${inSource} in source, ${added} added, ${known} already imported, ${skipped} skipped`,
          );
        }
      }
      for (const [table, before] of targetRowsBefore) {
        const grownBy = countTargetRows(table) - before;
        const expected = importedRowCounts[table] ?? 0;
        if (grownBy !== expected) {
          mismatches.push(`${table}: ${expected} rows expected in target, found ${grownBy}`);
        }
      }
      if (mismatches.length > 0) {
        throw new ImportAbortError(
          "row_count_mismatch",
          `Row counts do not match: ${mismatches.join("; ")}`,
        );
      }

      targetDb.exec("COMMIT;");
      inTransaction = false;
    } catch (err: unknown) {
      if (inTransaction) {
        try {
          targetDb?.exec("ROLLBACK;");
        } catch {
          // ignore rollback errors if SQLite already rolled back
        }
      }
      // Remove the file this run created, unless someone else filled it meanwhile.
      try {
        if (targetDb !== null && targetIsNewFile && getTableNames(targetDb).size === 0) {
          targetDb.close();
          targetDb = null;
          for (const suffix of ["", "-wal", "-shm"]) {
            rmSync(`${targetPath}${suffix}`, { force: true });
          }
        }
      } catch {
        // e.g. locked by another process: keep the file and report the original error
      }
      return {
        ok: false,
        exitCode: EXIT_CODE_ERROR,
        errorCode: err instanceof ImportAbortError ? err.code : "import_transaction_failed",
        errorMessage: `${dryRun ? "The import would fail" : "Atomic import transaction failed and was rolled back"}: ${err instanceof Error ? err.message : String(err)}`,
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

    const transfer: ImportTransferReport = {
      alreadyImportedRowCounts,
      updatedFileCount,
      skippedRows,
      adjustedRows,
      keptChangedFiles,
      renamedFiles,
    };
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
        agentKeysRemapped,
        notImportedTables,
        transfer,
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
      notImportedTables,
      transfer,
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
  }
}
