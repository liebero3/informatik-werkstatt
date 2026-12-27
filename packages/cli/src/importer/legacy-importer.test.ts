import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXIT_CODE_ACTIVE_EXAM,
  EXIT_CODE_ERROR,
  EXIT_CODE_OK,
  describeImportWarnings,
  importLegacyDatabase,
  resolveSafeSpritesheetPath,
} from "./legacy-importer.js";
import { runCli } from "../bin.js";

function createSyntheticLegacyFixture(options?: {
  readonly gen1ActiveExam?: boolean;
  readonly gen2ActiveExam?: boolean;
  readonly traversalSpritesheet?: boolean;
}): {
  readonly rootDir: string;
  readonly sourceDbPath: string;
  readonly legacyDataDir: string;
  readonly targetDbPath: string;
  readonly targetDataDir: string;
  readonly commitPseudonymSecret: string;
} {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "oide-legacy-imp-"));
  const sourceDbPath = path.join(rootDir, "legacy.db");
  const legacyDataDir = path.join(rootDir, "legacy-data");
  const targetDbPath = path.join(rootDir, "v2", "target.db");
  const targetDataDir = path.join(rootDir, "v2-data");
  const commitPseudonymSecret =
    "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

  // Create synthetic disk spritesheet ZIP at <legacy-data>/sprites/07/7.zip
  const spriteDir = path.join(legacyDataDir, "sprites", "07");
  mkdirSync(spriteDir, { recursive: true });
  writeFileSync(
    path.join(spriteDir, "7.zip"),
    Buffer.from("PK\x03\x04SYNTHETIC_SPRITESHEET_ZIP_CONTENT", "binary"),
  );

  // Create a minimal valid SQLite payload for database_templates.dump (zlib-compressed)
  const sampleSqliteDbPath = path.join(rootDir, "sample-tpl.sqlite");
  const sampleDb = new DatabaseSync(sampleSqliteDbPath);
  sampleDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
  sampleDb.exec("INSERT INTO items VALUES (1, 'Apfel');");
  sampleDb.close();
  const sampleSqliteBytes = readFileSync(sampleSqliteDbPath);
  const deflatedDump = zlib.deflateSync(sampleSqliteBytes);

  const db = new DatabaseSync(sourceDbPath);
  db.exec(`
    CREATE TABLE server_secrets (
      name TEXT PRIMARY KEY,
      value_enc TEXT NOT NULL,
      created_at TEXT
    );
    CREATE TABLE schools (
      id INTEGER PRIMARY KEY,
      slug TEXT,
      name TEXT,
      short_code TEXT
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      school_id INTEGER,
      username TEXT,
      display_name TEXT,
      is_teacher INTEGER DEFAULT 0,
      is_admin INTEGER DEFAULT 0,
      is_lti INTEGER DEFAULT 0,
      lti_role TEXT,
      klasse_id INTEGER,
      current_workspace_id INTEGER
    );
    CREATE TABLE classes (
      id INTEGER PRIMARY KEY,
      school_id INTEGER,
      name TEXT,
      slug TEXT,
      school_year TEXT,
      lehrkraft_id INTEGER
    );
    CREATE TABLE assignments (
      id INTEGER PRIMARY KEY,
      course_id INTEGER,
      slug TEXT,
      title TEXT,
      kind TEXT
    );
    CREATE TABLE workspaces (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER,
      course_id INTEGER,
      assignment_id INTEGER,
      kind TEXT,
      name TEXT,
      parent_folder_id INTEGER,
      current_file_id INTEGER,
      spritesheet_id INTEGER
    );
    CREATE TABLE files (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER,
      name TEXT,
      path TEXT,
      text TEXT,
      parent_folder_id INTEGER
    );
    CREATE TABLE database_templates (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER,
      name TEXT,
      embed_public INTEGER DEFAULT 0,
      embed_token TEXT,
      published_to INTEGER DEFAULT 0,
      compacted INTEGER DEFAULT 1,
      dump BLOB
    );
    CREATE TABLE spritesheets (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER,
      path TEXT,
      size_bytes INTEGER
    );
    CREATE TABLE pruefungen (
      id INTEGER PRIMARY KEY,
      course_id INTEGER,
      title TEXT,
      kind TEXT,
      status TEXT,
      collect_until TEXT,
      duration_minutes INTEGER
    );
    CREATE TABLE pruefung_attempts (
      id INTEGER PRIMARY KEY,
      pruefung_id INTEGER,
      user_id INTEGER,
      status TEXT,
      frozen_at TEXT
    );
    CREATE TABLE exams (
      id INTEGER PRIMARY KEY,
      course_id INTEGER,
      title TEXT,
      kind TEXT,
      state TEXT,
      duration_minutes INTEGER
    );
    CREATE TABLE exam_attempts (
      id INTEGER PRIMARY KEY,
      exam_id INTEGER,
      user_id INTEGER,
      status TEXT
    );
    CREATE TABLE agent_keys (
      id INTEGER PRIMARY KEY,
      public_id TEXT,
      owner_user_id INTEGER,
      name TEXT,
      secret_hash TEXT,
      pseudonym_secret TEXT,
      restrict_classes TEXT,
      restrict_tasks TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER
    );
  `);

  db.prepare(
    "INSERT INTO server_secrets (name, value_enc, created_at) VALUES (?, ?, ?)",
  ).run("commit-pseudonym", commitPseudonymSecret, "2026-01-01T00:00:00.000Z");

  db.prepare(
    "INSERT INTO schools (id, slug, name, short_code) VALUES (10, 'luisen-gym', 'Luisen-Gymnasium', 'LG')",
  ).run();

  // Regular teacher, regular student, and suspect TA escalation user
  db.prepare(
    "INSERT INTO users (id, school_id, username, display_name, is_teacher, is_lti, lti_role, klasse_id, current_workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(100, 10, "frau.hopper", "Grace Hopper", 1, 0, null, null, null);
  db.prepare(
    "INSERT INTO users (id, school_id, username, display_name, is_teacher, is_lti, lti_role, klasse_id, current_workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(101, 10, "leon.schueler", "Leon S.", 0, 0, null, 200, 99999); // dangling current_workspace_id!
  db.prepare(
    "INSERT INTO users (id, school_id, username, display_name, is_teacher, is_lti, lti_role, klasse_id, current_workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(102, 10, "ta.suspect", "TA Account", 1, 1, "TeachingAssistant", 200, null);

  db.prepare(
    "INSERT INTO classes (id, school_id, name, slug, school_year, lehrkraft_id) VALUES (200, 10, 'Q1 Informatik GK1', '2026-27/q1-gk1', '2026/27', 100)",
  ).run();

  db.prepare(
    "INSERT INTO assignments (id, course_id, slug, title, kind) VALUES (300, 200, 'q1/queue-1', 'Warteschlange 1', 'java')",
  ).run();

  // Workspaces (one with dangling parent_folder_id + spritesheet_id = 7, one with "// nicht zeigen")
  db.prepare(
    "INSERT INTO workspaces (id, owner_id, course_id, assignment_id, kind, name, parent_folder_id, current_file_id, spritesheet_id) VALUES (400, 101, 200, 300, 'java', 'Leon Queue', 88888, 77777, 7)",
  ).run();
  db.prepare(
    "INSERT INTO files (id, workspace_id, name, path, text, parent_folder_id) VALUES (500, 400, 'Main.java', 'Main.java', '// nicht zeigen\npublic class Main {}', 66666)",
  ).run();

  // Valid zlib database template with embed_token + corrupt compacted=-1 template
  db.prepare(
    "INSERT INTO database_templates (id, owner_id, name, embed_public, embed_token, published_to, compacted, dump) VALUES (600, 100, 'Arztpraxis DB', 1, 'tok_embed_arzt_123', 1, 1, ?)",
  ).run(deflatedDump);
  db.prepare(
    "INSERT INTO database_templates (id, owner_id, name, embed_public, embed_token, published_to, compacted, dump) VALUES (601, 100, 'Broken DB', 0, NULL, 0, -1, ?)",
  ).run(Buffer.from("not-valid-zlib"));

  // Spritesheet record
  db.prepare(
    "INSERT INTO spritesheets (id, owner_id, path, size_bytes) VALUES (7, 101, ?, 38)",
  ).run(options?.traversalSpritesheet === true ? "../../etc/passwd" : null);

  // Gen-1 exam (closed unless gen1ActiveExam is true)
  db.prepare(
    "INSERT INTO pruefungen (id, course_id, title, kind, status, collect_until, duration_minutes) VALUES (700, 200, 'Alte Klausur', 'java', ?, NULL, 45)",
  ).run(options?.gen1ActiveExam === true ? "running" : "closed");
  db.prepare(
    "INSERT INTO pruefung_attempts (id, pruefung_id, user_id, status, frozen_at) VALUES (701, 700, 101, ?, ?)",
  ).run(
    options?.gen1ActiveExam === true ? "writing" : "frozen",
    options?.gen1ActiveExam === true ? null : "2026-01-10T10:00:00.000Z",
  );

  // Gen-2 exam (only inserted if gen2ActiveExam is true)
  if (options?.gen2ActiveExam === true) {
    db.prepare(
      "INSERT INTO exams (id, course_id, title, kind, state, duration_minutes) VALUES (800, 200, 'Gen2 Live Exam', 'java', 'active', 45)",
    ).run();
    db.prepare(
      "INSERT INTO exam_attempts (id, exam_id, user_id, status) VALUES (801, 800, 101, 'writing')",
    ).run();
  }

  // Agent key with legacy restrict_classes referencing legacy class 200
  db.prepare(
    "INSERT INTO agent_keys (id, public_id, owner_user_id, name, secret_hash, pseudonym_secret, restrict_classes, restrict_tasks) VALUES (900, 'agentkey0001', 100, 'Nightly Bot', ?, ?, ?, ?)",
  ).run(
    "f".repeat(64),
    "e".repeat(64),
    JSON.stringify(["cls-200"]),
    JSON.stringify(["task-300"]),
  );

  // Transient session (must be skipped!)
  db.prepare("INSERT INTO sessions (id, user_id) VALUES ('sess-legacy-1', 101)").run();

  db.close();
  return {
    rootDir,
    sourceDbPath,
    legacyDataDir,
    targetDbPath,
    targetDataDir,
    commitPseudonymSecret,
  };
}

describe("Deterministic 1-Shot Legacy DB Importer", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces Dual Active-Exam Hard Gate (exit code 2) for Gen-1 pruefungen", async () => {
    const fx = createSyntheticLegacyFixture({ gen1ActiveExam: true });
    cleanupDirs.push(fx.rootDir);

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(EXIT_CODE_ACTIVE_EXAM);
    expect(report.errorCode).toBe("active_exam_in_progress");
    expect(report.activeExamViolations.some((v) => v.generation === "gen1")).toBe(true);
    expect(existsSync(fx.targetDbPath)).toBe(false);

    // Also verify CLI returns exit code 2
    const cliCode = await runCli([
      "import-legacy-db",
      "--source",
      fx.sourceDbPath,
      "--target",
      fx.targetDbPath,
      "--json",
    ]);
    expect(cliCode).toBe(2);
  });

  it("enforces Dual Active-Exam Hard Gate (exit code 2) for Gen-2 exams", () => {
    const fx = createSyntheticLegacyFixture({ gen2ActiveExam: true });
    cleanupDirs.push(fx.rootDir);

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(EXIT_CODE_ACTIVE_EXAM);
    expect(report.errorCode).toBe("active_exam_in_progress");
    expect(report.activeExamViolations.some((v) => v.generation === "gen2")).toBe(true);
    expect(existsSync(fx.targetDbPath)).toBe(false);
  });

  it("runs --dry-run audit report without creating target DB or mutating source DB", () => {
    const fx = createSyntheticLegacyFixture();
    cleanupDirs.push(fx.rootDir);

    const sourceHashBefore = createHash("sha256")
      .update(readFileSync(fx.sourceDbPath))
      .digest("hex");

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
      dryRun: true,
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(EXIT_CODE_OK);
    expect(report.dryRun).toBe(true);
    expect(existsSync(fx.targetDbPath)).toBe(false);
    expect(existsSync(fx.targetDataDir)).toBe(false);

    expect(report.suspectTaEscalations).toHaveLength(1);
    expect(report.suspectTaEscalations[0]!.code).toBe("SUSPECT_TA_ESCALATION");
    expect(report.corruptDatabaseDumps).toHaveLength(1);
    expect(report.spritesheetInventory).toHaveLength(1);
    expect(report.spritesheetInventory[0]!.status).toBe("ready");
    expect(report.commitPseudonymPresent).toBe(true);
    expect(report.danglingRefsNormalized["workspaces.parent_folder_id"]).toBe(1);
    expect(report.skippedTransientTables["sessions"]).toBe(1);

    const sourceHashAfter = createHash("sha256")
      .update(readFileSync(fx.sourceDbPath))
      .digest("hex");
    expect(sourceHashAfter).toBe(sourceHashBefore);
  });

  it("executes full 4-phase atomic import, passes all 4 verification gates, and is 100% idempotent when run twice", () => {
    const fx = createSyntheticLegacyFixture();
    cleanupDirs.push(fx.rootDir);

    const sourceHashBefore = createHash("sha256")
      .update(readFileSync(fx.sourceDbPath))
      .digest("hex");

    const run1 = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });

    expect(run1.ok).toBe(true);
    expect(run1.exitCode).toBe(EXIT_CODE_OK);
    expect(run1.verification).toBeDefined();
    expect(run1.verification!.integrityCheckOk).toBe(true);
    expect(run1.verification!.foreignKeyViolations).toBe(0);
    expect(run1.verification!.casBlobsVerified).toBe(2); // 1 db template + 1 spritesheet
    expect(run1.verification!.casBlobsFailed).toBe(0);
    expect(run1.verification!.commitPseudonymExactMatch).toBe(true);

    // Inspect target DB directly to verify all invariants
    const targetDb = new DatabaseSync(fx.targetDbPath, { readOnly: true });
    try {
      const secretRow = targetDb
        .prepare("SELECT value_enc FROM server_secrets WHERE name = 'commit-pseudonym'")
        .get() as { value_enc: string };
      expect(secretRow.value_enc).toBe(fx.commitPseudonymSecret);

      // Suspect TA demoted to school_role = 'student'
      const taUser = targetDb
        .prepare("SELECT school_role FROM users WHERE username = 'ta.suspect'")
        .get() as { school_role: string };
      expect(taUser.school_role).toBe("student");

      // embed_token preserved 1:1
      const tplRow = targetDb
        .prepare("SELECT embed_token, visibility FROM templates WHERE kind = 'database'")
        .get() as { embed_token: string; visibility: string };
      expect(tplRow.embed_token).toBe("tok_embed_arzt_123");
      expect(tplRow.visibility).toBe("embed_public");

      // "// nicht zeigen" -> showcase_opt_out = 1
      const wsRow = targetDb
        .prepare("SELECT showcase_opt_out FROM workspaces WHERE name = 'Leon Queue'")
        .get() as { showcase_opt_out: number };
      expect(wsRow.showcase_opt_out).toBe(1);

      // Spritesheet migrated to workspace_artifacts & blobs
      const artRow = targetDb
        .prepare("SELECT role, blob_sha256 FROM workspace_artifacts WHERE role = 'spritesheet'")
        .get() as { role: string; blob_sha256: string };
      expect(artRow.blob_sha256).toMatch(/^[0-9a-f]{64}$/);

      // agent_keys.restrict_classes remapped from "cls-200" to new course id "1"
      const akRow = targetDb
        .prepare("SELECT allowed_courses_json, allowed_namespaces_json FROM agent_keys WHERE public_id = 'agentkey0001'")
        .get() as { allowed_courses_json: string; allowed_namespaces_json: string };
      expect(JSON.parse(akRow.allowed_courses_json)).toEqual(["1"]);
      expect(JSON.parse(akRow.allowed_namespaces_json)).toEqual(["1"]);

      // Transient sessions skipped (0 rows)
      const sessCnt = targetDb
        .prepare("SELECT COUNT(*) AS c FROM sessions")
        .get() as { c: number };
      expect(sessCnt.c).toBe(0);
    } finally {
      targetDb.close();
    }

    // Run import a SECOND time -> 100% idempotent, zero duplicate rows!
    const run2 = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });
    expect(run2.ok).toBe(true);
    expect(run2.verification!.integrityCheckOk).toBe(true);
    expect(run2.verification!.foreignKeyViolations).toBe(0);

    const targetDb2 = new DatabaseSync(fx.targetDbPath, { readOnly: true });
    try {
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c).toBe(3);
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM courses").get() as { c: number }).c).toBe(1);
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM workspaces").get() as { c: number }).c).toBe(1);
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM workspace_files").get() as { c: number }).c).toBe(1);
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM templates").get() as { c: number }).c).toBe(1);
      expect((targetDb2.prepare("SELECT COUNT(*) AS c FROM agent_keys").get() as { c: number }).c).toBe(1);
    } finally {
      targetDb2.close();
    }

    // Verify source DB was never touched!
    const sourceHashAfter = createHash("sha256")
      .update(readFileSync(fx.sourceDbPath))
      .digest("hex");
    expect(sourceHashAfter).toBe(sourceHashBefore);
  });

  it("rejects path traversal attempts in spritesheet paths", () => {
    const check = resolveSafeSpritesheetPath("/tmp/data", "../../etc/passwd");
    expect(check.ok).toBe(false);

    const fx = createSyntheticLegacyFixture({ traversalSpritesheet: true });
    cleanupDirs.push(fx.rootDir);

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(EXIT_CODE_ERROR);
    expect(report.errorCode).toBe("path_traversal_rejected");
    expect(existsSync(fx.targetDbPath)).toBe(false);
  });

  it("rejects zlib decompression bombs (>64 MiB) and non-SQLite deflated payloads cleanly without OOM", () => {
    const fx = createSyntheticLegacyFixture();
    cleanupDirs.push(fx.rootDir);

    // 65 MiB of zeros compresses to ~65 KiB with zlib
    const bombDeflated = zlib.deflateSync(Buffer.alloc(65 * 1024 * 1024, 0));
    const nonSqliteDeflated = zlib.deflateSync(Buffer.from("NOT_A_SQLITE_FILE_HEADER"));

    const db = new DatabaseSync(fx.sourceDbPath);
    db.prepare(
      "INSERT INTO database_templates (id, owner_id, name, embed_public, embed_token, published_to, compacted, dump) VALUES (602, 100, 'Zlib Bomb DB', 0, NULL, 0, 1, ?)",
    ).run(bombDeflated);
    db.prepare(
      "INSERT INTO database_templates (id, owner_id, name, embed_public, embed_token, published_to, compacted, dump) VALUES (603, 100, 'Garbage DB', 0, NULL, 0, 1, ?)",
    ).run(nonSqliteDeflated);
    db.close();

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });

    expect(report.ok).toBe(true);
    // 3 corrupt dumps: Broken DB (compacted=-1), Zlib Bomb DB (>64 MiB), Garbage DB (no SQLite magic)
    expect(report.corruptDatabaseDumps.map((d) => d.name).sort()).toEqual([
      "Broken DB",
      "Garbage DB",
      "Zlib Bomb DB",
    ]);
  });

  it("rejects spritesheet symlink escapes outside --data-dir and '.' / directory paths", () => {
    // 1. '.' segment rejected by path validator
    expect(resolveSafeSpritesheetPath("/tmp/data", ".").ok).toBe(false);
    expect(resolveSafeSpritesheetPath("/tmp/data", "./07/7.zip").ok).toBe(false);

    // 2. Symlink pointing outside --data-dir rejected
    const fx = createSyntheticLegacyFixture();
    cleanupDirs.push(fx.rootDir);
    const outsideSecret = path.join(fx.rootDir, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_DATA_DIR");
    const spriteZip = path.join(fx.legacyDataDir, "sprites", "07", "7.zip");
    rmSync(spriteZip, { force: true });
    symlinkSync(outsideSecret, spriteZip);

    const symlinkReport = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });
    expect(symlinkReport.ok).toBe(false);
    expect(symlinkReport.errorCode).toBe("path_traversal_rejected");

    // 3. Directory at spritesheet target path rejected
    rmSync(spriteZip, { force: true });
    mkdirSync(spriteZip, { recursive: true });

    const dirReport = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });
    expect(dirReport.ok).toBe(false);
    expect(dirReport.errorCode).toBe("path_traversal_rejected");
  });

  it("preserves workspace forward refs, syncs next_issue_number, handles quoted table names, sanitizes scopes_json, and avoids TA false positives on staff", () => {
    const fx = createSyntheticLegacyFixture();
    cleanupDirs.push(fx.rootDir);

    const db = new DatabaseSync(fx.sourceDbPath);
    // Table name with embedded double quote (regression for identifier quoting)
    db.exec('CREATE TABLE "quoted""table" (id INTEGER PRIMARY KEY);');
    db.exec('INSERT INTO "quoted""table" VALUES (1);');

    // Add LTI staff user ("urn:lti:role:ims/lis/staff") -> MUST NOT trigger SUSPECT_TA_ESCALATION!
    db.prepare(
      "INSERT INTO users (id, school_id, username, display_name, is_teacher, is_lti, lti_role) VALUES (103, 10, 'staff.member', 'Staff Member', 1, 1, 'urn:lti:role:ims/lis/staff')",
    ).run();

    // Add forward-referenced workspaces (405 & 406 appear AFTER 400!)
    db.exec("ALTER TABLE workspaces ADD COLUMN continue_from_workspace_id INTEGER;");
    db.prepare(
      "UPDATE workspaces SET parent_folder_id = 405, continue_from_workspace_id = 406 WHERE id = 400",
    ).run();
    db.prepare(
      "INSERT INTO workspaces (id, owner_id, course_id, assignment_id, kind, name) VALUES (405, 101, 200, 300, 'java', 'Parent Folder')",
    ).run();
    db.prepare(
      "INSERT INTO workspaces (id, owner_id, course_id, assignment_id, kind, name) VALUES (406, 101, 200, 300, 'java', 'Predecessor WS')",
    ).run();

    // Add workspace_issues with numbers 1 and 5 -> next_issue_number must become 6!
    db.exec(`
      CREATE TABLE workspace_issues (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER,
        number INTEGER,
        category TEXT,
        body TEXT,
        author_kind TEXT,
        author_name TEXT,
        status TEXT
      );
    `);
    db.prepare(
      "INSERT INTO workspace_issues VALUES (1, 400, 1, 'fehler', 'First issue', 'teacher', 'Grace', 'open')",
    ).run();
    db.prepare(
      "INSERT INTO workspace_issues VALUES (2, 400, 5, 'tipp', 'Fifth issue', 'teacher', 'Grace', 'resolved')",
    ).run();

    // Add malformed scopes_json on agent_keys
    db.exec("ALTER TABLE agent_keys ADD COLUMN scopes_json TEXT;");
    db.prepare("UPDATE agent_keys SET scopes_json = '{not-valid-json' WHERE id = 900").run();
    db.close();

    const report = importLegacyDatabase({
      sourcePath: fx.sourceDbPath,
      targetPath: fx.targetDbPath,
      dataDir: fx.legacyDataDir,
      targetDataDir: fx.targetDataDir,
    });

    expect(report.ok).toBe(true);
    expect(report.sourceRowCounts['quoted"table']).toBe(1);

    // Only ta.suspect flagged; staff.member MUST NOT be flagged!
    expect(report.suspectTaEscalations.map((e) => e.username)).toEqual(["ta.suspect"]);

    const targetDb = new DatabaseSync(fx.targetDbPath, { readOnly: true });
    try {
      // staff.member retained teacher role
      const staffUser = targetDb
        .prepare("SELECT school_role FROM users WHERE username = 'staff.member'")
        .get() as { school_role: string };
      expect(staffUser.school_role).toBe("teacher");

      // Forward references resolved cleanly in Pass 2!
      const ws400 = targetDb
        .prepare("SELECT parent_folder_id, continue_from_workspace_id, next_issue_number FROM workspaces WHERE name = 'Leon Queue'")
        .get() as {
        parent_folder_id: number | null;
        continue_from_workspace_id: number | null;
        next_issue_number: number;
      };
      const ws405 = targetDb
        .prepare("SELECT id FROM workspaces WHERE name = 'Parent Folder'")
        .get() as { id: number };
      const ws406 = targetDb
        .prepare("SELECT id FROM workspaces WHERE name = 'Predecessor WS'")
        .get() as { id: number };

      expect(ws400.parent_folder_id).toBe(ws405.id);
      expect(ws400.continue_from_workspace_id).toBe(ws406.id);

      // next_issue_number synced to max(number) + 1 = 6!
      expect(ws400.next_issue_number).toBe(6);

      // Malformed scopes_json becomes a valid list that grants nothing
      const ak = targetDb
        .prepare("SELECT scopes_json FROM agent_keys WHERE public_id = 'agentkey0001'")
        .get() as { scopes_json: string };
      expect(JSON.parse(ak.scopes_json)).toEqual([]);
    } finally {
      targetDb.close();
    }
  });

  describe("used targets, re-runs and completeness", () => {
    type Row = Record<string, string | number | null>;

    function setup(schema: string, rows: Record<string, Row[]> = {}) {
      const rootDir = mkdtempSync(path.join(os.tmpdir(), "oide-legacy-imp-"));
      cleanupDirs.push(rootDir);
      const sourcePath = path.join(rootDir, "legacy.db");
      const targetPath = path.join(rootDir, "data", "onlineide.db");
      const db = new DatabaseSync(sourcePath);
      db.exec(schema);
      db.close();
      const change = (file: string, fn: (db: DatabaseSync) => void): void => {
        const handle = new DatabaseSync(file);
        try {
          fn(handle);
        } finally {
          handle.close();
        }
      };
      const insert = (table: string, row: Row): void =>
        change(sourcePath, (d) => {
          const cols = Object.keys(row);
          d.prepare(
            `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ).run(...Object.values(row));
        });
      for (const [table, list] of Object.entries(rows)) {
        for (const row of list) {
          insert(table, row);
        }
      }
      return {
        rootDir,
        sourcePath,
        targetPath,
        insert,
        editSource: (sql: string) => change(sourcePath, (d) => d.exec(sql)),
        editTarget: (sql: string) => change(targetPath, (d) => d.exec(sql)),
        // A fixture always repeats its own import; most of them have no commit-pseudonym.
        run: (dryRun = false, options: { fallbackSchool?: string } = {}) =>
          importLegacyDatabase({ sourcePath, targetPath, dryRun, sameSource: true, ...options }),
        query: (sql: string): Row[] => {
          const d = new DatabaseSync(targetPath, { readOnly: true });
          try {
            return (d.prepare(sql).all() as Row[]).map((r) => ({ ...r }));
          } finally {
            d.close();
          }
        },
      };
    }

    const SCHEMA = `
      CREATE TABLE server_secrets (name TEXT PRIMARY KEY, value_enc TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, is_teacher INTEGER, klasse_id INTEGER);
      CREATE TABLE classes (id INTEGER PRIMARY KEY, name TEXT, lehrkraft_id INTEGER);
      CREATE TABLE workspaces (id INTEGER PRIMARY KEY, owner_id INTEGER, name TEXT, kind TEXT);
      CREATE TABLE files (id INTEGER PRIMARY KEY, workspace_id INTEGER, name TEXT, text TEXT,
                          is_folder INTEGER, parent_folder_id INTEGER);
    `;
    const LEON: Record<string, Row[]> = {
      users: [{ id: 1, username: "leon", is_teacher: 0, klasse_id: null }],
      workspaces: [{ id: 1, owner_id: 1, name: "Leons Projekt", kind: "java" }],
      files: [{ id: 1, workspace_id: 1, name: "Main.java", text: "// alt von Leon" }],
    };

    async function openWithServer(targetPath: string) {
      // Computed specifier: the backend is no dependency of this package.
      const specifier = new URL(
        "../../../../apps/backend/src/db/database-manager.ts",
        import.meta.url,
      ).href;
      const { DatabaseManager } = (await import(specifier)) as {
        DatabaseManager: new (o: { dbPath: string }) => {
          migrate(): { applied: string[] };
          getWriteDb(): DatabaseSync;
          close(): void;
        };
      };
      return new DatabaseManager({ dbPath: targetPath });
    }

    it("refuses a target that already contains foreign accounts and leaves it untouched", async () => {
      const fx = setup(SCHEMA, LEON);
      const server = await openWithServer(fx.targetPath);
      server.migrate();
      server.getWriteDb().exec(`
        INSERT INTO schools (slug, name) VALUES ('default', 'Default School');
        INSERT INTO users (school_id, username) VALUES (1, 'mia');
        INSERT INTO workspaces (owner_id, kind, name) VALUES (1, 'java', 'Mias Projekt');
        INSERT INTO workspace_files (workspace_id, path, name, content_text, content_sha256)
        VALUES (1, 'Main.java', 'Main.java', '// Mias neue Arbeit', '${"0".repeat(64)}');
      `);
      server.close();

      for (const dryRun of [true, false]) {
        const report = importLegacyDatabase({
          sourcePath: fx.sourcePath,
          targetPath: fx.targetPath,
          dryRun,
        });
        expect(report.ok).toBe(false);
        expect(report.errorCode).toBe("target_not_empty");
      }
      expect(fx.query("SELECT username, school_role FROM users")).toEqual([
        { username: "mia", school_role: "student" },
      ]);
      expect(fx.query("SELECT name FROM workspaces")).toEqual([{ name: "Mias Projekt" }]);
      expect(fx.query("SELECT content_text FROM workspace_files")).toEqual([
        { content_text: "// Mias neue Arbeit" },
      ]);
    });

    it("refuses a target that is not a workshop database, including the source itself", () => {
      const fx = setup(SCHEMA, LEON);
      const before = readFileSync(fx.sourcePath);
      const report = importLegacyDatabase({
        sourcePath: fx.sourcePath,
        targetPath: fx.sourcePath,
      });
      expect(report.errorCode).toBe("target_not_workshop_db");
      expect(readFileSync(fx.sourcePath).equals(before)).toBe(true);
    });

    it("reports a target that cannot be opened instead of throwing", () => {
      const fx = setup(SCHEMA, LEON);
      mkdirSync(fx.targetPath, { recursive: true });
      for (const dryRun of [true, false]) {
        const report = fx.run(dryRun);
        expect(report.ok).toBe(false);
        expect(report.errorCode).toBe("target_unreadable");
      }
    });

    it("reports a target that cannot be written instead of throwing", () => {
      const fx = setup(SCHEMA, LEON);
      const readOnlyTarget = path.join(fx.rootDir, "readonly.db");
      writeFileSync(readOnlyTarget, "");
      chmodSync(readOnlyTarget, 0o444);
      const file = path.join(fx.rootDir, "file");
      writeFileSync(file, "x");
      for (const targetPath of [readOnlyTarget, path.join(file, "target.db")]) {
        const report = importLegacyDatabase({ sourcePath: fx.sourcePath, targetPath });
        expect(report.ok).toBe(false);
        expect(report.exitCode).toBe(EXIT_CODE_ERROR);
        expect(report.errorCode).toBe("import_transaction_failed");
      }
      expect(readFileSync(readOnlyTarget).byteLength).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("x");
    });

    it("reports a target that another process creates and locks in the meantime", () => {
      const fx = setup(SCHEMA, LEON);
      const realExec = DatabaseSync.prototype.exec;
      let other: DatabaseSync | undefined;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        if (other === undefined && sql.includes("journal_mode")) {
          other = new DatabaseSync(fx.targetPath);
          realExec.call(other, "CREATE TABLE foreign_data (id INTEGER); BEGIN EXCLUSIVE;");
        }
        realExec.call(this, sql);
      });
      try {
        const report = fx.run();
        expect(report.exitCode).toBe(EXIT_CODE_ERROR);
        expect(report.errorCode).toBe("import_transaction_failed");
      } finally {
        spy.mockRestore();
        other?.close();
      }
      expect(fx.query("SELECT name FROM sqlite_master")).toEqual([{ name: "foreign_data" }]);
    });

    it.each([
      ["pruefung_attempts", "pruefung_id", "exams"],
      ["exam_attempts", "exam_id", "pruefungen"],
    ])("never assigns %s to an exam of the other generation", (attempts, examId, exams) => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE ${exams} (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT);
         CREATE TABLE ${attempts} (id INTEGER PRIMARY KEY, ${examId} INTEGER, user_id INTEGER, state TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Fremder Kurs" }],
          [exams]: [{ id: 1, course_id: 1, title: "Andere Klausur", state: "closed" }],
          [attempts]: [{ id: 1, [examId]: 1, user_id: 1, state: "frozen" }],
        },
      );
      expect(fx.run().transfer?.skippedRows).toEqual([
        { table: attempts, legacyId: "1", reason: "dangling_reference" },
      ]);
      expect(fx.query("SELECT * FROM exam_attempts")).toEqual([]);
    });

    it("refuses a second import with another commit-pseudonym, even if confirmed", () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        server_secrets: [{ name: "commit-pseudonym", value_enc: "a" }],
      });
      const { sourcePath, targetPath } = fx;
      for (let n = 0; n < 2; n += 1) {
        expect(importLegacyDatabase({ sourcePath, targetPath }).errorMessage).toBeUndefined();
      }
      fx.editSource("UPDATE server_secrets SET value_enc = 'b'");
      expect(fx.run().errorCode).toBe("source_mismatch");
    });

    it("repeats an import without commit-pseudonym only if the source is confirmed", () => {
      const schema = `${SCHEMA} CREATE TABLE schools (id INTEGER PRIMARY KEY, name TEXT);`;
      const fx = setup(schema, {
        schools: [{ id: 1, name: "Gymnasium A" }],
        users: [{ id: 1, username: "admin" }],
        classes: [{ id: 1, name: "Q1" }],
        workspaces: LEON["workspaces"]!,
        files: [{ id: 1, workspace_id: 1, name: "Main.java", text: "// Schule A" }],
      });
      // A standard account in common and no contradiction, but still another database.
      const other = setup(schema, {
        schools: [{ id: 2, name: "Gymnasium B" }],
        users: [
          { id: 1, username: "admin" },
          { id: 50, username: "lehrerB" },
        ],
        classes: [{ id: 50, name: "7a" }],
        workspaces: LEON["workspaces"]!,
        files: [{ id: 1, workspace_id: 1, name: "Main.java", text: "// Schule B" }],
      });
      expect(
        importLegacyDatabase({ sourcePath: fx.sourcePath, targetPath: fx.targetPath }).ok,
      ).toBe(true);
      for (const sourcePath of [other.sourcePath, fx.sourcePath]) {
        for (const dryRun of [true, false]) {
          const report = importLegacyDatabase({ sourcePath, targetPath: fx.targetPath, dryRun });
          expect(report.errorCode).toBe("source_unproven");
          expect(report.errorMessage).toContain("--same-source");
        }
      }
      expect(fx.query("SELECT username FROM users")).toEqual([{ username: "admin" }]);
      expect(fx.query("SELECT content_text AS t FROM workspace_files")).toEqual([
        { t: "// Schule A" },
      ]);

      // A renamed account is no obstacle for somebody who knows the source.
      fx.editSource("UPDATE users SET username = 'chef'; UPDATE files SET text = '// neu'");
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT content_text AS t FROM workspace_files")).toEqual([{ t: "// neu" }]);
    });

    it("re-runs a legacy database that was empty at first", () => {
      const fx = setup(`${SCHEMA} CREATE TABLE schools (id INTEGER PRIMARY KEY, name TEXT);`);
      expect(fx.run().ok).toBe(true);
      fx.insert("schools", { id: 1, name: "Luisen-Gymnasium" });
      fx.insert("classes", { id: 1, name: "Q1" });
      for (const dryRun of [false, true, false]) {
        expect(fx.run(dryRun).errorMessage).toBeUndefined();
      }
      expect(fx.query("SELECT slug, name FROM schools")).toEqual([
        { slug: "default", name: "Luisen-Gymnasium" },
      ]);
    });

    it("refuses an unused target with another commit-pseudonym before writing anything", async () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        server_secrets: [{ name: "commit-pseudonym", value_enc: "legacy" }],
      });
      const server = await openWithServer(fx.targetPath);
      server.migrate();
      server
        .getWriteDb()
        .exec("INSERT INTO server_secrets (name, value_enc) VALUES ('commit-pseudonym', 'target')");
      server.close();
      for (const dryRun of [true, false]) {
        const report = fx.run(dryRun);
        expect(report.ok).toBe(false);
        expect(report.errorCode).toBe("commit_pseudonym_conflict");
      }
      expect(fx.query("SELECT * FROM users")).toEqual([]);

      // Without a legacy secret there is nothing to lose, on a re-run neither.
      fx.editSource("DELETE FROM server_secrets");
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT value_enc FROM server_secrets")).toEqual([{ value_enc: "target" }]);
    });

    it("leaves no half-prepared database behind if the import fails", () => {
      const fx = setup(
        `${SCHEMA} CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER, public_id TEXT);`,
        {
          ...LEON,
          agent_keys: [
            { id: 1, owner_user_id: 1, public_id: "gleich" },
            { id: 2, owner_user_id: 1, public_id: "gleich" },
          ],
        },
      );
      expect(fx.run().errorCode).toBe("import_transaction_failed");
      expect(readdirSync(path.dirname(fx.targetPath))).toEqual([]);

      // An existing file stays, but without any of the migrations.
      writeFileSync(fx.targetPath, "");
      expect(fx.run().errorCode).toBe("import_transaction_failed");
      expect(fx.query("SELECT name FROM sqlite_master")).toEqual([]);

      fx.editSource("DELETE FROM agent_keys WHERE id = 2");
      expect(fx.run().errorMessage).toBeUndefined();
    });

    it("keeps an attempt active if the newer one was removed in the target", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE pruefungen (id INTEGER PRIMARY KEY, klasse_id INTEGER, title TEXT, status TEXT);
         CREATE TABLE pruefung_attempts (id INTEGER PRIMARY KEY, pruefung_id INTEGER, user_id INTEGER,
                                         status TEXT, attempt_no INTEGER);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          pruefungen: [{ id: 1, klasse_id: 1, title: "Klausur", status: "closed" }],
          pruefung_attempts: [
            { id: 2, pruefung_id: 1, user_id: 1, status: "frozen", attempt_no: 2 },
          ],
        },
      );
      expect(fx.run().ok).toBe(true);
      fx.editTarget("DELETE FROM exam_attempts");
      fx.insert("pruefung_attempts", {
        id: 1,
        pruefung_id: 1,
        user_id: 1,
        status: "frozen",
        attempt_no: 1,
      });
      expect(fx.run().transfer?.adjustedRows).toEqual([]);
      expect(fx.query("SELECT state FROM exam_attempts")).toEqual([{ state: "frozen" }]);
    });

    it("treats empty legacy values as missing", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER, public_id TEXT);
         CREATE TABLE database_templates (id INTEGER PRIMARY KEY, name TEXT, embed_public INTEGER,
                                          embed_token TEXT, dump BLOB);
         CREATE TABLE exams (id INTEGER PRIMARY KEY, course_id INTEGER, state TEXT, start_code TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          agent_keys: [
            { id: 1, owner_user_id: 1, public_id: "" },
            { id: 2, owner_user_id: 1, public_id: " " },
          ],
          database_templates: [
            { id: 1, name: "A", embed_public: 1, embed_token: "" },
            { id: 2, name: "B", embed_public: 1, embed_token: "" },
          ],
          exams: [{ id: 1, course_id: 1, state: "closed", start_code: "" }],
        },
      );
      const dump = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(16)]);
      fx.editSource(`UPDATE database_templates SET dump = x'${dump.toString("hex")}'`);
      fx.insert("users", { id: 2, username: "" });
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT public_id FROM agent_keys ORDER BY id")).toEqual([
        { public_id: "leg_00000001" },
        { public_id: "leg_00000002" },
      ]);
      expect(fx.query("SELECT visibility, embed_token FROM templates")).toEqual(
        Array(2).fill({ visibility: "private", embed_token: null }),
      );
      expect(fx.query("SELECT start_code FROM exams")).toEqual([{ start_code: null }]);
      expect(fx.query("SELECT username FROM users ORDER BY id")).toEqual([
        { username: "leon" },
        { username: "user_2" },
      ]);
    });

    it("reports memberships and agent keys of a re-run as already imported", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE course_memberships (course_id INTEGER, user_id INTEGER, role TEXT);
         CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          course_memberships: [{ course_id: 1, user_id: 1, role: "student" }],
          agent_keys: [{ id: 1, owner_user_id: 1 }],
        },
      );
      expect(fx.run(true).agentKeysRemapped).toBe(1);
      expect(fx.run().agentKeysRemapped).toBe(1);
      for (const dryRun of [true, false]) {
        const again = fx.run(dryRun);
        expect(again.agentKeysRemapped).toBe(0);
        expect(again.transfer?.alreadyImportedRowCounts).toMatchObject({
          course_memberships: 1,
          agent_keys: 1,
        });
      }
      fx.editTarget("DELETE FROM course_memberships");
      expect(fx.run().transfer?.skippedRows).toEqual([
        { table: "course_memberships", legacyId: "1:1", reason: "removed_in_target" },
      ]);
    });

    it("keeps assignments, exams, templates and agent keys in the school they belong to", () => {
      const fx = setup(
        `CREATE TABLE schools (id INTEGER PRIMARY KEY, slug TEXT, name TEXT);
         CREATE TABLE users (id INTEGER PRIMARY KEY, school_id INTEGER, username TEXT);
         CREATE TABLE courses (id INTEGER PRIMARY KEY, school_id INTEGER, title TEXT);
         CREATE TABLE assignments (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT);
         CREATE TABLE exams (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT);
         CREATE TABLE pruefungen (id INTEGER PRIMARY KEY, klasse_id INTEGER, title TEXT, status TEXT);
         CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER, name TEXT);
         CREATE TABLE database_templates (id INTEGER PRIMARY KEY, owner_id INTEGER, school_id INTEGER,
                                          name TEXT, dump BLOB);`,
        {
          schools: [
            { id: 1, slug: "nord", name: "Nord" },
            { id: 2, slug: "sued", name: "Sued" },
          ],
          users: [
            { id: 1, school_id: 1, username: "anna" },
            { id: 2, school_id: 2, username: "bob" },
          ],
          courses: [
            { id: 1, school_id: 1, title: "Kurs Nord" },
            { id: 2, school_id: 2, title: "Kurs Sued" },
          ],
          assignments: [
            { id: 1, course_id: 1, title: "Nord" },
            { id: 2, course_id: 2, title: "Sued" },
          ],
          exams: [
            { id: 1, course_id: 1, title: "Nord", state: "closed" },
            { id: 2, course_id: 2, title: "Sued", state: "closed" },
          ],
          pruefungen: [{ id: 1, klasse_id: 2, title: "Sued alt", status: "closed" }],
          agent_keys: [
            { id: 1, owner_user_id: 1, name: "Nord" },
            { id: 2, owner_user_id: 2, name: "Sued" },
          ],
          database_templates: [
            { id: 1, owner_id: 1, school_id: null, name: "Nord" },
            { id: 2, owner_id: 2, school_id: null, name: "Sued Konto" },
            { id: 3, owner_id: null, school_id: 2, name: "Sued Schule" },
          ],
        },
      );
      const dump = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(16)]);
      fx.editSource(`UPDATE database_templates SET dump = x'${dump.toString("hex")}'`);
      expect(fx.run().errorMessage).toBeUndefined();
      const schoolsOf = (table: string, column: string): Row[] =>
        fx.query(
          `SELECT t.${column} AS name, s.name AS school FROM ${table} t
             JOIN schools s ON s.id = t.school_id ORDER BY t.id`,
        );
      const both = [
        { name: "Nord", school: "Nord" },
        { name: "Sued", school: "Sued" },
      ];
      expect(schoolsOf("assignments", "title")).toEqual(both);
      expect(schoolsOf("exams", "title")).toEqual([...both, { name: "Sued alt", school: "Sued" }]);
      expect(schoolsOf("agent_keys", "name")).toEqual(both);
      expect(schoolsOf("templates", "title")).toEqual([
        { name: "Nord", school: "Nord" },
        { name: "Sued Konto", school: "Sued" },
        { name: "Sued Schule", school: "Sued" },
      ]);
    });

    it("stops if a row names no school and there are several, unless one is chosen", () => {
      const fx = setup(
        `CREATE TABLE schools (id INTEGER PRIMARY KEY, slug TEXT, name TEXT);
         CREATE TABLE users (id INTEGER PRIMARY KEY, school_id INTEGER, username TEXT, klasse_id INTEGER);
         CREATE TABLE classes (id INTEGER PRIMARY KEY, school_id INTEGER, name TEXT, lehrkraft_id INTEGER);
         CREATE TABLE course_memberships (course_id INTEGER, user_id INTEGER, role TEXT);
         CREATE TABLE database_templates (id INTEGER PRIMARY KEY, owner_id INTEGER, name TEXT, dump BLOB);`,
        {
          schools: [
            { id: 1, slug: "nord", name: "Nord" },
            { id: 2, slug: "sued", name: "Sued" },
          ],
          users: [
            { id: 1, school_id: 1, username: "nora" },
            { id: 2, school_id: 2, username: "sven" },
            { id: 3, school_id: null, username: "ohne", klasse_id: 1 },
            { id: 4, school_id: 99, username: "fremd" },
          ],
          classes: [
            { id: 1, school_id: 1, name: "Q1" },
            { id: 2, school_id: null, name: "Beide" },
          ],
          // Teachers of both schools: nobody but a person can decide this.
          course_memberships: [
            { course_id: 2, user_id: 1, role: "teacher" },
            { course_id: 2, user_id: 2, role: "teacher" },
          ],
          database_templates: [
            { id: 1, owner_id: 2, name: "Konto" },
            { id: 2, owner_id: null, name: "Ohne Konto" },
          ],
        },
      );
      const dump = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(16)]);
      fx.editSource(`UPDATE database_templates SET dump = x'${dump.toString("hex")}'`);
      for (const dryRun of [true, false]) {
        const report = fx.run(dryRun);
        expect(report.errorCode).toBe("school_unknown");
        expect(report.errorMessage).toContain(
          "users #3, #4 (2 row(s)); classes #2 (1 row(s)); database_templates #2 (1 row(s))",
        );
        expect(report.errorMessage).toContain('Schools: default ("Nord"), sued ("Sued").');
      }
      expect(existsSync(fx.targetPath)).toBe(false);
      expect(fx.run(false, { fallbackSchool: "West" }).errorCode).toBe("fallback_school_unknown");

      const report = fx.run(false, { fallbackSchool: "Sued" });
      expect(report.errorMessage).toBeUndefined();
      const schoolsOf = (table: string): unknown[] =>
        fx
          .query(
            `SELECT s.name AS school FROM ${table} t JOIN schools s ON s.id = t.school_id ORDER BY t.id`,
          )
          .map((r) => r["school"]);
      expect(schoolsOf("users")).toEqual(["Nord", "Sued", "Sued", "Sued"]);
      expect(schoolsOf("courses")).toEqual(["Nord", "Sued"]);
      expect(schoolsOf("templates")).toEqual(["Sued", "Sued"]);
      expect(report.transfer?.adjustedRows).toEqual([
        { table: "users", legacyId: "4", change: "reference_dropped", detail: "school_id" },
      ]);

      // Only rows that still have to be added need a school.
      expect(fx.run().errorMessage).toBeUndefined();
      fx.insert("users", { id: 5, school_id: null, username: "neu" });
      expect(fx.run().errorMessage).toContain("users #5 (1 row(s)).");
      // The target still has two schools, even if the legacy database lost one.
      fx.editSource("DELETE FROM schools WHERE id = 2");
      expect(fx.run().errorCode).toBe("school_unknown");
    });

    it("does not move a template with an unknown school into the one of its owner", () => {
      const fx = setup(
        `CREATE TABLE schools (id INTEGER PRIMARY KEY, slug TEXT, name TEXT);
         CREATE TABLE users (id INTEGER PRIMARY KEY, school_id INTEGER, username TEXT);
         CREATE TABLE database_templates (id INTEGER PRIMARY KEY, owner_id INTEGER, school_id INTEGER,
                                          name TEXT, published_to INTEGER, dump BLOB);`,
        {
          schools: [
            { id: 1, slug: "nord", name: "Nord" },
            { id: 2, slug: "sued", name: "Sued" },
            { id: 3, slug: "west", name: "West" },
          ],
          users: [{ id: 1, school_id: 1, username: "nora" }],
        },
      );
      const dump = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(16)]);
      const addTemplate = (id: number, schoolId: number | null): void => {
        fx.insert("database_templates", { id, owner_id: 1, school_id: schoolId, name: `T${id}`, published_to: 1 });
        fx.editSource(`UPDATE database_templates SET dump = x'${dump.toString("hex")}'`);
      };
      addTemplate(1, null);
      expect(fx.run().errorMessage).toBeUndefined();
      // Never existed, and removed in the target.
      fx.editTarget("DELETE FROM schools WHERE name = 'West'");
      addTemplate(2, 99);
      addTemplate(3, 3);
      const stopped = fx.run();
      expect(stopped.errorCode).toBe("school_unknown");
      expect(stopped.errorMessage).toContain("database_templates #2, #3 (2 row(s))");

      const report = fx.run(false, { fallbackSchool: "sued" });
      expect(report.errorMessage).toBeUndefined();
      expect(
        fx.query(
          "SELECT t.title, s.name FROM templates t JOIN schools s ON s.id = t.school_id ORDER BY t.id",
        ),
      ).toEqual([
        { title: "T1", name: "Nord" },
        { title: "T2", name: "Sued" },
        { title: "T3", name: "Sued" },
      ]);
      expect(report.transfer?.adjustedRows).toEqual(
        ["2", "3"].map((legacyId) => ({
          table: "database_templates",
          legacyId,
          change: "reference_dropped",
          detail: "school_id",
        })),
      );
    });

    it("puts rows without a school into the only one there is", () => {
      const fx = setup(
        `${SCHEMA} CREATE TABLE schools (id INTEGER PRIMARY KEY, name TEXT);
         ALTER TABLE users ADD COLUMN school_id INTEGER;`,
        {
          schools: [{ id: 7, name: "Luisen" }],
          users: [
            { id: 1, username: "leon", school_id: 7 },
            { id: 2, username: "mia", school_id: null },
          ],
          classes: [{ id: 1, name: "Q1" }],
        },
      );
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT DISTINCT school_id FROM users")).toHaveLength(1);
      expect(
        fx.query("SELECT s.name FROM courses c JOIN schools s ON s.id = c.school_id"),
      ).toEqual([{ name: "Luisen" }]);
    });

    it("keeps feedback hidden that students could not see before", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE workspace_issues (id INTEGER PRIMARY KEY, workspace_id INTEGER, body TEXT,
                                        author_kind TEXT, visibility TEXT);
         CREATE TABLE workspace_issue_comments (id INTEGER PRIMARY KEY, issue_id INTEGER, body TEXT,
                                                author_kind TEXT, visibility TEXT);`,
        LEON,
      );
      const rows: Array<[string, string | null, string]> = [
        ["teacher", "teacher_only", "teacher_only"],
        ["agent", "draft", "draft"],
        ["agent", "student_visible", "student_visible"],
        ["teacher", "intern", "teacher_only"],
        ["teacher", null, "teacher_only"],
        ["agent", "", "draft"],
      ];
      rows.forEach(([author_kind, visibility], i) => {
        const row = { id: i + 1, body: `#${i + 1}`, author_kind, visibility };
        fx.insert("workspace_issues", { ...row, workspace_id: 1 });
        fx.insert("workspace_issue_comments", { ...row, issue_id: 1 });
      });
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      const expected = rows.map(([, , visibility]) => ({ visibility }));
      for (const table of ["workspace_issues", "workspace_issue_comments"]) {
        expect(fx.query(`SELECT visibility FROM ${table} ORDER BY id`)).toEqual(expected);
      }
      expect(describeImportWarnings(report)).toContain(
        "workspace_issues: visibility missing or unreadable, stored as teacher_only (2 row(s): #4, #5)",
      );

      // Without the column only drafts of an agent are held back.
      const old = setup(
        `${SCHEMA}
         CREATE TABLE workspace_issues (id INTEGER PRIMARY KEY, workspace_id INTEGER, author_kind TEXT);`,
        {
          ...LEON,
          workspace_issues: [
            { id: 1, workspace_id: 1, author_kind: "teacher" },
            { id: 2, workspace_id: 1, author_kind: "agent" },
          ],
        },
      );
      expect(old.run().errorMessage).toBeUndefined();
      expect(old.query("SELECT visibility FROM workspace_issues ORDER BY id")).toEqual([
        { visibility: "student_visible" },
        { visibility: "draft" },
      ]);
    });

    it("never starts a real import after a mistyped option", async () => {
      const fx = setup(SCHEMA, LEON);
      const written: string[] = [];
      const spies = (["stdout", "stderr"] as const).map((stream) =>
        vi.spyOn(process[stream], "write").mockImplementation((chunk) => {
          written.push(String(chunk));
          return true;
        }),
      );
      const cli = (...args: string[]): Promise<number> =>
        runCli(["import-legacy-db", "--source", fx.sourcePath, "--target", fx.targetPath, ...args]);
      try {
        for (const args of [["--dryrun"], ["--dry-run=true"], ["--target-dir", "x"], ["x"]]) {
          expect(await cli(...args)).toBe(EXIT_CODE_ERROR);
          expect(existsSync(fx.targetPath)).toBe(false);
        }
        expect(await cli("--dry-run")).toBe(EXIT_CODE_OK);
        expect(existsSync(fx.targetPath)).toBe(false);
        expect(await cli()).toBe(EXIT_CODE_OK);
        expect(await cli()).toBe(EXIT_CODE_ERROR);
        expect(written.join("")).toContain("source_unproven");
        expect(await cli("--same-source", "--fallback-school", "Default School")).toBe(EXIT_CODE_OK);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it.each([
      ["pruefungen", "pruefung_attempts", "pruefung_id"],
      ["exams", "exam_attempts", "exam_id"],
    ])("keeps workspaces of %s under exam protection", (exams, attempts, examId) => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE ${exams} (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT, exam_mode TEXT);
         CREATE TABLE ${attempts} (id INTEGER PRIMARY KEY, ${examId} INTEGER, user_id INTEGER,
                                   workspace_id INTEGER, state TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          workspaces: [
            { id: 1, owner_id: 1, name: "Klausur", kind: "java" },
            { id: 2, owner_id: 1, name: "Uebung", kind: "java" },
          ],
          [exams]: [{ id: 1, course_id: 1, title: "Klausur", state: "closed", exam_mode: "klausur" }],
          // Both attempts share one workspace: the one that counts has to win.
          [attempts]: [
            { id: 1, [examId]: 1, user_id: 1, workspace_id: 1, state: "frozen" },
            { id: 2, [examId]: 1, user_id: 1, workspace_id: 1, state: "archived" },
          ],
        },
      );
      expect(fx.run().errorMessage).toBeUndefined();
      expect(
        fx.query(
          `SELECT w.name, a.state FROM workspaces w
             LEFT JOIN exam_attempts a ON a.id = w.exam_attempt_id ORDER BY w.id`,
        ),
      ).toEqual([
        { name: "Klausur", state: "frozen" },
        { name: "Uebung", state: null },
      ]);
      expect(() => fx.editTarget("DELETE FROM workspaces WHERE id = 1")).toThrow(
        "KLAUSUR_WORKSPACE_DELETE_BLOCKED",
      );

      // The exam of a project that an earlier run imported can also come later.
      fx.insert(exams, { id: 2, course_id: 1, title: "Test", state: "closed" });
      fx.insert(attempts, { id: 3, [examId]: 2, user_id: 1, workspace_id: 2, state: "frozen" });
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT exam_attempt_id AS id FROM workspaces ORDER BY id")).toEqual([
        { id: 1 },
        { id: 3 },
      ]);
    });

    it("leaves the workspace of a waiting attempt alone, the server creates one at the start", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE exams (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT);
         CREATE TABLE exam_attempts (id INTEGER PRIMARY KEY, exam_id INTEGER, user_id INTEGER,
                                     workspace_id INTEGER, state TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          exams: [{ id: 1, course_id: 1, title: "Klausur", state: "preparing" }],
          exam_attempts: [{ id: 1, exam_id: 1, user_id: 1, workspace_id: 1, state: "waiting" }],
        },
      );
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT exam_attempt_id AS id FROM workspaces")).toEqual([{ id: null }]);
    });

    it("never widens the access of an agent key", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER,
                                  allowed_courses_json TEXT, restrict_classes, restrict_tasks);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          agent_keys: [
            { id: 1, owner_user_id: 1, restrict_classes: "1", restrict_tasks: "[broken" },
            { id: 2, owner_user_id: 1, restrict_classes: "{}", restrict_tasks: 7 },
            { id: 3, owner_user_id: 1, allowed_courses_json: "", restrict_classes: "[1]" },
            { id: 4, owner_user_id: 1, restrict_classes: "", restrict_tasks: null },
            { id: 5, owner_user_id: 1, allowed_courses_json: " \t", restrict_classes: "[1]" },
          ],
        },
      );
      fx.editSource("UPDATE agent_keys SET restrict_tasks = x'5b315d' WHERE id = 3");
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(
        fx.query(
          "SELECT allowed_courses_json AS c, allowed_namespaces_json AS n FROM agent_keys ORDER BY id",
        ),
      ).toEqual([
        { c: "[]", n: "[]" },
        { c: "[]", n: "[]" },
        { c: '["1"]', n: "[]" },
        { c: null, n: null },
        { c: '["1"]', n: null },
      ]);
      expect(describeImportWarnings(report)).toEqual([
        "agent_keys.allowed_courses: unreadable restriction, the key gets no access (2 row(s): #1, #2)",
        "agent_keys.allowed_namespaces: unreadable restriction, the key gets no access (3 row(s): #1, #2, #3)",
      ]);
    });

    it("does not take a blank commit-pseudonym as proof of the same source", () => {
      const secrets = { server_secrets: [{ name: "commit-pseudonym", value_enc: " " }] };
      const fx = setup(SCHEMA, { ...LEON, ...secrets });
      expect(fx.run().ok).toBe(true);
      const other = setup(SCHEMA, {
        ...secrets,
        users: [{ id: 1, username: "mia", is_teacher: 0, klasse_id: null }],
        workspaces: LEON["workspaces"]!,
        files: [{ id: 1, workspace_id: 1, name: "Main.java", text: "// fremd" }],
      });
      const report = importLegacyDatabase({
        sourcePath: other.sourcePath,
        targetPath: fx.targetPath,
      });
      expect(report.errorCode).toBe("source_unproven");
      expect(fx.query("SELECT content_text FROM workspace_files")).toEqual([
        { content_text: "// alt von Leon" },
      ]);

      // The real secret may follow later and then replaces the blank one.
      expect(fx.run().ok).toBe(true);
      fx.editSource("UPDATE server_secrets SET value_enc = 'echt'");
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT value_enc FROM server_secrets")).toEqual([{ value_enc: "echt" }]);
    });

    it("ignores blank paths and entries that are their own folder", () => {
      const fx = setup(`${SCHEMA} ALTER TABLE files ADD COLUMN path TEXT;`, {
        users: LEON["users"]!,
        workspaces: LEON["workspaces"]!,
        files: [
          { id: 1, workspace_id: 1, name: "Empty.java", text: "", parent_folder_id: 1 },
          { id: 2, workspace_id: 1, name: "Main.java", text: "class Main {}", path: "   " },
        ],
      });
      expect(fx.run().transfer?.skippedRows).toEqual([]);
      expect(fx.query("SELECT path FROM workspace_files ORDER BY id")).toEqual([
        { path: "Empty.java" },
        { path: "Main.java" },
      ]);
    });

    it("drops and reports agent key courses and exam workspaces that do not exist", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE agent_keys (id INTEGER PRIMARY KEY, owner_user_id INTEGER, restrict_classes TEXT);
         CREATE TABLE exams (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT);
         CREATE TABLE exam_attempts (id INTEGER PRIMARY KEY, exam_id INTEGER, user_id INTEGER,
                                     workspace_id INTEGER, state TEXT);`,
        {
          ...LEON,
          classes: [
            { id: 1, name: "Fuenf" },
            { id: 3, name: "Sechs" },
          ],
          agent_keys: [
            { id: 1, owner_user_id: 1, restrict_classes: "[2]" },
            { id: 2, owner_user_id: 1, restrict_classes: "[2, 3]" },
          ],
          exams: [{ id: 1, course_id: 1, title: "Klausur", state: "closed" }],
          exam_attempts: [
            { id: 1, exam_id: 1, user_id: 1, workspace_id: 99, state: "frozen" },
          ],
        },
      );
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      // Target id 2 belongs to "Sechs", which the first key must not reach.
      expect(fx.query("SELECT title FROM courses WHERE id = 2")).toEqual([{ title: "Sechs" }]);
      expect(fx.query("SELECT allowed_courses_json AS c FROM agent_keys ORDER BY id")).toEqual([
        { c: "[]" },
        { c: '["2"]' },
      ]);
      expect(describeImportWarnings(report)).toEqual([
        "exam_attempts.workspace_id: reference to a missing row dropped (1 row(s): #1)",
        "agent_keys.allowed_courses: reference to a missing row dropped (2 row(s): #1, #2)",
      ]);
    });

    it("re-run keeps work done in the target and only follows unchanged files", () => {
      const fx = setup(SCHEMA, LEON);
      fx.insert("files", { id: 2, workspace_id: 1, name: "B.java", text: "// b alt" });
      fx.insert("files", { id: 3, workspace_id: 1, name: "C.java", text: "// c alt" });
      fx.insert("files", { id: 4, workspace_id: 1, name: "D.java", text: "// d alt" });
      expect(fx.run().ok).toBe(true);

      // Work in the target: edit Main and C, delete D, rename the project, add an account.
      fx.editTarget(`
        UPDATE workspace_files SET content_text = '// neu', version = 2 WHERE path = 'Main.java';
        UPDATE workspace_files SET content_text = '// c neu', version = 2 WHERE path = 'C.java';
        DELETE FROM workspace_files WHERE path = 'D.java';
        UPDATE workspaces SET name = 'Umbenannt';
        UPDATE users SET school_role = 'teacher';
        INSERT INTO users (school_id, username) SELECT id, 'mia' FROM schools;
        INSERT INTO workspaces (owner_id, kind, name)
          SELECT id, 'java', 'Mias Projekt' FROM users WHERE username = 'mia';
        INSERT INTO workspace_files (workspace_id, path, name, content_text, content_sha256)
          VALUES (1, 'E.java', 'E.java', '// e im Ziel', '${"0".repeat(64)}');
      `);
      // Meanwhile in the legacy system: edit B and C, add E, an account and its project.
      fx.editSource(`
        UPDATE files SET text = '// b neu' WHERE id = 2;
        UPDATE files SET text = '// c alt 2' WHERE id = 3;
        INSERT INTO users (id, username) VALUES (2, 'nina');
        INSERT INTO workspaces (id, owner_id, name, kind) VALUES (2, 2, 'Ninas Projekt', 'java');
        INSERT INTO files (id, workspace_id, name, text) VALUES (5, 1, 'E.java', '// e alt');
      `);

      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(report.transfer?.updatedFileCount).toBe(1);
      expect(report.transfer?.keptChangedFiles.map((f) => f.path)).toEqual(["C.java"]);
      expect(report.transfer?.skippedRows).toEqual([
        { table: "files", legacyId: "4", reason: "removed_in_target" },
      ]);
      expect(
        fx.query("SELECT path, content_text, version FROM workspace_files ORDER BY path"),
      ).toEqual([
        { path: "B.java", content_text: "// b neu", version: 2 },
        { path: "C.java", content_text: "// c neu", version: 2 },
        { path: "E.java", content_text: "// e im Ziel", version: 1 },
        { path: "E_5.java", content_text: "// e alt", version: 1 },
        { path: "Main.java", content_text: "// neu", version: 2 },
      ]);
      expect(
        fx.query(
          "SELECT w.name, u.username, u.school_role FROM workspaces w JOIN users u ON u.id = w.owner_id ORDER BY w.name",
        ),
      ).toEqual([
        { name: "Mias Projekt", username: "mia", school_role: "student" },
        { name: "Ninas Projekt", username: "nina", school_role: "student" },
        { name: "Umbenannt", username: "leon", school_role: "teacher" },
      ]);

      // Nothing left to do: the next run changes nothing.
      const again = fx.run();
      expect(again.ok).toBe(true);
      expect(again.transfer?.updatedFileCount).toBe(0);
      expect(Object.values(again.importedRowCounts).every((n) => n === 0)).toBe(true);
    });

    it("does not bring back accounts, projects or memberships removed in the target", () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        classes: [{ id: 1, name: "Q1" }],
      });
      fx.insert("users", { id: 2, username: "nina", klasse_id: 1 });
      expect(fx.run().ok).toBe(true);
      fx.editTarget(
        "PRAGMA foreign_keys = ON; DELETE FROM users WHERE username = 'leon'; DELETE FROM course_memberships;",
      );
      fx.insert("files", { id: 9, workspace_id: 1, name: "Neu.java", text: "" });
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT username FROM users")).toEqual([{ username: "nina" }]);
      expect(fx.query("SELECT * FROM course_memberships")).toEqual([]);
      expect(report.transfer?.skippedRows.map((r) => r.reason)).toEqual(
        Array(4).fill("removed_in_target"),
      );
    });

    it("creates a database the server can open, with the accounts in its default school", async () => {
      const fx = setup(`${SCHEMA} CREATE TABLE schools (id INTEGER PRIMARY KEY, slug TEXT, name TEXT);`, {
        ...LEON,
        schools: [{ id: 7, slug: "luisen-gym", name: "Luisen-Gymnasium" }],
      });
      expect(fx.run().ok).toBe(true);

      const server = await openWithServer(fx.targetPath);
      try {
        expect(server.migrate().applied).toEqual([]);
      } finally {
        server.close();
      }
      expect(
        fx.query(
          "SELECT s.slug, s.name, u.username FROM users u JOIN schools s ON s.id = u.school_id",
        ),
      ).toEqual([{ slug: "default", name: "Luisen-Gymnasium", username: "leon" }]);
    });

    it("imports into an unused database of the server and keeps its secrets", async () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        server_secrets: [{ name: "lti13-key", value_enc: "alt" }],
      });
      const server = await openWithServer(fx.targetPath);
      server.migrate();
      server.getWriteDb().exec(`
        INSERT INTO schools (slug, name) VALUES ('default', 'Default School');
        INSERT INTO server_secrets (name, value_enc) VALUES ('lti13-key', 'neu');
      `);
      server.close();

      const report = fx.run();
      expect(report.ok).toBe(true);
      expect(report.transfer?.skippedRows).toEqual([
        { table: "server_secrets", legacyId: "lti13-key", reason: "target_value_kept" },
      ]);
      expect(fx.query("SELECT value_enc FROM server_secrets")).toEqual([{ value_enc: "neu" }]);
      expect(fx.query("SELECT slug FROM schools")).toEqual([{ slug: "default" }]);
    });

    it("imports both exam generations even if their ids overlap", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE pruefungen (id INTEGER PRIMARY KEY, klasse_id INTEGER, title TEXT, status TEXT);
         CREATE TABLE pruefung_attempts (id INTEGER PRIMARY KEY, pruefung_id INTEGER, user_id INTEGER, status TEXT);
         CREATE TABLE exams (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT, state TEXT);
         CREATE TABLE exam_attempts (id INTEGER PRIMARY KEY, exam_id INTEGER, user_id INTEGER, state TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Q1" }],
          pruefungen: [
            { id: 1, klasse_id: 1, title: "Alte Klausur 1", status: "closed" },
            { id: 2, klasse_id: 1, title: "Alte Klausur 2", status: "closed" },
          ],
          pruefung_attempts: [{ id: 1, pruefung_id: 2, user_id: 1, status: "frozen" }],
          exams: [{ id: 1, course_id: 1, title: "Neue Klausur", state: "closed" }],
          exam_attempts: [{ id: 1, exam_id: 1, user_id: 1, state: "frozen" }],
        },
      );
      for (let i = 0; i < 2; i += 1) {
        expect(fx.run().errorMessage).toBeUndefined();
        expect(fx.query("SELECT title FROM exams ORDER BY title")).toEqual([
          { title: "Alte Klausur 1" },
          { title: "Alte Klausur 2" },
          { title: "Neue Klausur" },
        ]);
        expect(
          fx.query(
            "SELECT e.title FROM exam_attempts a JOIN exams e ON e.id = a.exam_id ORDER BY e.title",
          ),
        ).toEqual([{ title: "Alte Klausur 2" }, { title: "Neue Klausur" }]);
      }
    });

    it("keeps the highest course role if a teacher is also listed as a class member", () => {
      const fx = setup(SCHEMA, {
        users: [
          { id: 1, username: "frau.hopper", is_teacher: 1, klasse_id: 1 },
          { id: 2, username: "leon", is_teacher: 0, klasse_id: 1 },
        ],
        classes: [{ id: 1, name: "Q1", lehrkraft_id: 1 }],
      });
      expect(fx.run().ok).toBe(true);
      expect(
        fx.query(
          "SELECT u.username, m.role FROM course_memberships m JOIN users u ON u.id = m.user_id ORDER BY u.id",
        ),
      ).toEqual([
        { username: "frau.hopper", role: "teacher" },
        { username: "leon", role: "student" },
      ]);
    });

    it("builds file paths from the folder chain and resolves remaining name clashes", () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        files: [
          // Children come before their folders, and folder 12/13 form a cycle.
          { id: 1, workspace_id: 1, name: "Knoten.java", text: "a", parent_folder_id: 11 },
          { id: 2, workspace_id: 1, name: "Knoten.java", text: "b", parent_folder_id: 10 },
          { id: 3, workspace_id: 1, name: "Knoten.java", text: "c", parent_folder_id: 10 },
          { id: 4, workspace_id: 1, name: "Kreis.java", text: "d", parent_folder_id: 12 },
          { id: 5, workspace_id: 1, name: "..", text: "e", parent_folder_id: null },
          { id: 10, workspace_id: 1, name: "liste", is_folder: 1, parent_folder_id: null },
          { id: 11, workspace_id: 1, name: "baum", is_folder: 1, parent_folder_id: 10 },
          { id: 12, workspace_id: 1, name: "x", is_folder: 1, parent_folder_id: 13 },
          { id: 13, workspace_id: 1, name: "y", is_folder: 1, parent_folder_id: 12 },
          { id: 14, workspace_id: 1, name: "leer", is_folder: 1, parent_folder_id: null },
          { id: 15, workspace_id: 1, name: "liste", text: "Datei", parent_folder_id: null },
          { id: 16, workspace_id: 1, name: "block", text: "Datei", parent_folder_id: null },
          { id: 17, workspace_id: 1, name: "block", is_folder: 1, parent_folder_id: null },
          { id: 18, workspace_id: 1, name: "F.java", text: "f", parent_folder_id: 17 },
        ],
      });
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT path, name, content_text FROM workspace_files ORDER BY id")).toEqual([
        { path: "liste/baum/Knoten.java", name: "Knoten.java", content_text: "a" },
        { path: "liste/Knoten.java", name: "Knoten.java", content_text: "b" },
        { path: "liste/Knoten_3.java", name: "Knoten_3.java", content_text: "c" },
        { path: "y/x/Kreis.java", name: "Kreis.java", content_text: "d" },
        { path: "_..", name: "_..", content_text: "e" },
        { path: "liste_15", name: "liste_15", content_text: "Datei" },
        { path: "block", name: "block", content_text: "Datei" },
        { path: "block_/F.java", name: "F.java", content_text: "f" },
      ]);
      expect(report.transfer?.renamedFiles.map((f) => f.legacyFileId)).toEqual([
        "3",
        "5",
        "15",
        "18",
      ]);
      expect(
        report.transfer?.skippedRows.filter((r) => r.reason === "empty_folder"),
      ).toEqual([{ table: "files", legacyId: "14", reason: "empty_folder" }]);
    });

    it("shortens paths until the workshop accepts them, even after a name clash", async () => {
      // Computed specifier: the backend is no dependency of this package.
      const specifier = new URL("../../../../apps/backend/src/routes/workspaces.ts", import.meta.url)
        .href;
      const { validateWorkspaceFilePath } = (await import(specifier)) as {
        validateWorkspaceFilePath(p: string): { ok: boolean };
      };
      const folder = (id: number, name: string, parent: number | null): Row => ({
        id,
        workspace_id: 1,
        name,
        is_folder: 1,
        parent_folder_id: parent,
      });
      const file = (id: number, name: string, parent: number | null): Row => ({
        id,
        workspace_id: 1,
        name,
        text: `// ${id}`,
        parent_folder_id: parent,
      });
      const long = "x".repeat(130);
      const fx = setup(SCHEMA, {
        ...LEON,
        files: [
          ...Array.from({ length: 8 }, (_, i) => folder(10 + i, `f${i}`, i === 0 ? null : 9 + i)),
          ...Array.from({ length: 8 }, (_, i) =>
            folder(20 + i, `${i}${"ordner".repeat(6)}`, i === 0 ? null : 19 + i),
          ),
          file(1, "Main.java", null),
          file(2, "T.java", 17),
          file(3, "T.java", 17),
          file(4, `${long}.java`, null),
          file(5, `${long}y.java`, null),
          file(6, "Tief.java", 27),
          file(7, "Tief.java", 27),
          file(8, "\u{1F600}".repeat(70), null),
          file(9, `.git${" ".repeat(130)}x`, null),
          file(30, `${"a/".repeat(9)}B.java`, null),
          // The path in this folder is exactly 120 long before the folder gives way.
          file(31, "z".repeat(112), null),
          folder(32, "z".repeat(112), null),
          file(33, "In.java", 32),
        ],
      });
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();

      const files = fx.query("SELECT path, name, content_text FROM workspace_files ORDER BY id");
      expect(files.map((f) => f["content_text"])).toEqual(
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 30, 31, 33].map((id) => `// ${id}`),
      );
      for (const f of files) {
        expect([f["path"], validateWorkspaceFilePath(String(f["path"])).ok]).toEqual([
          f["path"],
          true,
        ]);
        expect(String(f["path"]).endsWith(String(f["name"]))).toBe(true);
      }
      const paths = files.map((f) => String(f["path"]));
      expect(paths.slice(0, 5)).toEqual([
        "Main.java",
        "f0/f1/f2/f3/f4_f5_f6_f7/T.java",
        "f0/f1/f2/f3/f4_f5_f6_f7/T_3.java",
        `${"x".repeat(115)}.java`,
        `${"x".repeat(113)}_5.java`,
      ]);
      expect(paths[5]).toMatch(/\/Tief\.java$/);
      expect(paths[6]).toMatch(/\/Tief_7\.java$/);
      expect(paths[9]).toBe("a/a/a/a/a_a_a_a_a/B.java");
      expect(paths[11]).toMatch(/^z{111}_\/In\.java$/);
      expect(report.transfer?.renamedFiles.map((f) => f.legacyFileId)).toEqual(
        ["2", "3", "4", "5", "6", "7", "8", "9", "30", "33"],
      );
    });

    it("uses the legacy school with the slug 'default' as default school", () => {
      const fx = setup(
        `${SCHEMA} CREATE TABLE schools (id INTEGER PRIMARY KEY, slug TEXT, name TEXT);
         ALTER TABLE users ADD COLUMN school_id INTEGER;`,
        {
          users: [
            { id: 1, username: "leon", school_id: 1 },
            { id: 2, username: "nina", school_id: 2 },
            { id: 3, username: "ohne", school_id: null },
            { id: 4, username: "fremd", school_id: 99 },
          ],
          schools: [
            { id: 1, slug: "luisen", name: "Luisen" },
            { id: 2, slug: "default", name: "Haupt" },
            { id: 3, slug: "Default", name: "Dritte" },
          ],
        },
      );
      const report = fx.run(false, { fallbackSchool: "default" });
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT slug, name FROM schools ORDER BY id")).toEqual([
        { slug: "luisen", name: "Luisen" },
        { slug: "default", name: "Haupt" },
        { slug: "default-3", name: "Dritte" },
      ]);
      expect(
        fx.query(
          "SELECT u.username, s.slug FROM users u JOIN schools s ON s.id = u.school_id ORDER BY u.id",
        ),
      ).toEqual([
        { username: "leon", slug: "luisen" },
        { username: "nina", slug: "default" },
        { username: "ohne", slug: "default" },
        { username: "fremd", slug: "default" },
      ]);
      expect(report.transfer?.adjustedRows).toEqual([
        { table: "schools", legacyId: "3", change: "renamed", detail: "default -> default-3" },
        { table: "users", legacyId: "4", change: "reference_dropped", detail: "school_id" },
      ]);

      fx.insert("schools", { id: 4, slug: "default", name: "Vierte" });
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT name FROM schools WHERE slug = 'default-4'")).toEqual([
        { name: "Vierte" },
      ]);
    });

    it("names accounts that exist on both sides and gives taken course slugs a suffix", () => {
      const fx = setup(SCHEMA, LEON);
      expect(fx.run().ok).toBe(true);
      fx.editTarget(`
        INSERT INTO users (school_id, username) VALUES (1, 'Mia');
        INSERT INTO courses (school_id, slug, title, school_year) VALUES (1, '2026-27/q2', 'Q2', '2026/27');
        UPDATE users SET username = 'leon.neu' WHERE username = 'leon';
      `);
      fx.insert("users", { id: 2, username: "mia" });
      fx.insert("classes", { id: 2, name: "Q2" });
      for (const dryRun of [true, false]) {
        const report = fx.run(dryRun);
        expect(report.errorCode).toBe("username_taken");
        expect(report.errorMessage).toContain("mia (legacy user #2)");
      }
      expect(fx.query("SELECT username FROM users")).toHaveLength(2);

      fx.editTarget("UPDATE users SET username = 'mia.neu' WHERE username = 'Mia'");
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT username FROM users ORDER BY id")).toEqual([
        { username: "leon.neu" },
        { username: "mia.neu" },
        { username: "mia" },
      ]);
      expect(fx.query("SELECT slug FROM courses ORDER BY id")).toEqual([
        { slug: "2026-27/q2" },
        { slug: "2026-27/q2-2" },
      ]);
      expect(describeImportWarnings(report)).toEqual([
        "classes #2 renamed: 2026-27/q2 -> 2026-27/q2-2",
      ]);
    });

    it("finds a free username for duplicates without taking one from another account", () => {
      const fx = setup(SCHEMA, {
        users: [
          { id: 1, username: "leon" },
          { id: 2, username: "leon_3" },
          { id: 3, username: "Leon" },
          { id: 4, username: "LEON" },
          { id: 5, username: "leon_4" },
        ],
      });
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT username FROM users ORDER BY id").map((u) => u["username"])).toEqual([
        "leon",
        "leon_3",
        "Leon_3_2",
        "LEON_4_2",
        "leon_4",
      ]);
      expect(describeImportWarnings(report)).toContain("users #3 renamed: Leon -> Leon_3_2");
      expect(fx.run().errorMessage).toBeUndefined();
    });

    it("archives older attempts of the same person and leaves out exams without a course", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE pruefungen (id INTEGER PRIMARY KEY, klasse_id INTEGER, title TEXT, status TEXT);
         CREATE TABLE pruefung_attempts (id INTEGER PRIMARY KEY, pruefung_id INTEGER, user_id INTEGER, status TEXT);`,
        {
          ...LEON,
          classes: [{ id: 1, name: "Fremder Kurs" }],
          pruefungen: [
            { id: 1, klasse_id: 1, title: "Klausur", status: "closed" },
            { id: 2, klasse_id: 99, title: "Ohne Kurs", status: "closed" },
          ],
          pruefung_attempts: [
            { id: 1, pruefung_id: 1, user_id: 1, status: "frozen" },
            { id: 2, pruefung_id: 1, user_id: 1, status: "checked" },
            { id: 3, pruefung_id: 1, user_id: 1, status: "archived" },
            { id: 4, pruefung_id: 2, user_id: 1, status: "frozen" },
          ],
        },
      );
      const report = fx.run();
      expect(report.errorMessage).toBeUndefined();
      expect(fx.query("SELECT title FROM exams")).toEqual([{ title: "Klausur" }]);
      expect(fx.query("SELECT state FROM exam_attempts ORDER BY id")).toEqual([
        { state: "archived" },
        { state: "checked" },
        { state: "archived" },
      ]);
      expect(describeImportWarnings(report)).toEqual([
        "pruefungen: skipped, dangling_reference (1 row(s): #2)",
        "pruefung_attempts: skipped, dangling_reference (1 row(s): #4)",
        "pruefung_attempts: stored as archived, the same person has another attempt in this exam (1 row(s): #1)",
      ]);

      // A later run never touches the attempt that the target already works with.
      fx.insert("pruefung_attempts", { id: 5, pruefung_id: 1, user_id: 1, status: "frozen" });
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT state FROM exam_attempts WHERE state != 'archived'")).toEqual([
        { state: "checked" },
      ]);
    });

    it("stops if two tables of the same kind are filled and ignores an empty one", () => {
      const fx = setup(
        `${SCHEMA}
         CREATE TABLE courses (id INTEGER PRIMARY KEY, title TEXT);
         CREATE TABLE workspace_files (id INTEGER PRIMARY KEY, workspace_id INTEGER, path TEXT, content_text TEXT);`,
        { ...LEON, classes: [{ id: 1, name: "Q1", lehrkraft_id: 1 }] },
      );
      expect(fx.run(true).ok).toBe(true);
      fx.insert("courses", { id: 7, title: "Neu" });
      fx.insert("workspace_files", { id: 1, workspace_id: 1, path: "Neu.java", content_text: "" });
      const failed = fx.run();
      expect(failed.exitCode).toBe(EXIT_CODE_ERROR);
      expect(failed.errorCode).toBe("ambiguous_source_tables");
      expect(failed.errorMessage).toContain("courses and classes");
      expect(failed.errorMessage).toContain("workspace_files and files");
      expect(existsSync(fx.targetPath)).toBe(false);

      fx.editSource("DELETE FROM courses; DELETE FROM workspace_files;");
      expect(fx.run().ok).toBe(true);
      expect(fx.query("SELECT role FROM course_memberships")).toEqual([{ role: "teacher" }]);
      expect(fx.query("SELECT path FROM workspace_files")).toEqual([{ path: "Main.java" }]);
    });

    it("shows in a dry run what the import would skip or change, without touching the target", () => {
      const fx = setup(
        `${SCHEMA} ALTER TABLE workspaces ADD COLUMN course_id INTEGER;
         ALTER TABLE workspaces ADD COLUMN assignment_id INTEGER;`,
        {
          ...LEON,
          users: [{ id: 1, username: "leon", klasse_id: 98 }],
          classes: [{ id: 1, name: "Q1", lehrkraft_id: 97 }],
        },
      );
      fx.insert("workspaces", { id: 2, owner_id: 1, name: "P", course_id: 98, assignment_id: 96 });
      fx.insert("files", { id: 8, workspace_id: 77, name: "Waise.java", text: "x" });
      fx.insert("files", { id: 9, workspace_id: 1, name: "Main.java", text: "x" });

      const expected = [
        "classes.lehrkraft_id: reference to a missing row dropped (1 row(s): #1)",
        "file Main.java (legacy #9) stored as Main_9.java",
        "files: skipped, dangling_reference (1 row(s): #8)",
        "users.klasse_id: reference to a missing row dropped (1 row(s): #1)",
        "workspaces.assignment_id: reference to a missing row dropped (1 row(s): #2)",
        "workspaces.course_id: reference to a missing row dropped (1 row(s): #2)",
      ];
      const dry = fx.run(true);
      expect(dry.errorMessage).toBeUndefined();
      expect(describeImportWarnings(dry).sort()).toEqual(expected);
      expect(existsSync(path.dirname(fx.targetPath))).toBe(false);

      const real = fx.run();
      expect(describeImportWarnings(real).sort()).toEqual(expected);
      expect(real.transfer).toEqual(dry.transfer);

      // The rehearsal also works on top of an existing target, which stays as it is.
      fx.insert("files", { id: 10, workspace_id: 1, name: "Main.java", text: "y" });
      const before = fx.query("SELECT * FROM workspace_files");
      const again = fx.run(true);
      expect(again.transfer?.renamedFiles.map((f) => f.path)).toEqual(["Main_10.java"]);
      expect(fx.query("SELECT * FROM workspace_files")).toEqual(before);
    });

    it("never drops text stored in a folder entry or as a BLOB", () => {
      const fx = setup(SCHEMA, {
        ...LEON,
        files: [
          { id: 1, workspace_id: 1, name: "a", text: "Text", is_folder: 1, parent_folder_id: null },
        ],
      });
      fx.editSource(
        "INSERT INTO files (id, workspace_id, name, text) VALUES (2, 1, 'b', CAST('Grüße' AS BLOB))",
      );
      expect(fx.run().ok).toBe(true);
      expect(fx.query("SELECT path, content_text FROM workspace_files ORDER BY id")).toEqual([
        { path: "a", content_text: "Text" },
        { path: "b", content_text: "Grüße" },
      ]);
    });

    it("does not let an empty newer text column hide the older one", () => {
      const fx = setup(
        `${SCHEMA} ALTER TABLE files ADD COLUMN content_text TEXT;
         CREATE TABLE workspace_issues (id INTEGER PRIMARY KEY, workspace_id INTEGER, body TEXT, text TEXT);`,
        {
          ...LEON,
          files: [{ id: 1, workspace_id: 1, name: "A.java", content_text: "", text: "// Code" }],
          workspace_issues: [{ id: 1, workspace_id: 1, body: "", text: "Rückmeldung" }],
        },
      );
      expect(fx.run().errorMessage).toBeUndefined();
      expect(fx.query("SELECT content_text AS t FROM workspace_files")).toEqual([{ t: "// Code" }]);
      expect(fx.query("SELECT body FROM workspace_issues")).toEqual([{ body: "Rückmeldung" }]);
    });

    it("rolls back if target rows are missing at the end and reports what was left out", () => {
      const fx = setup(`${SCHEMA} CREATE TABLE noten (id INTEGER PRIMARY KEY); INSERT INTO noten VALUES (1);`, LEON);
      fx.insert("files", { id: 8, workspace_id: 77, name: "Waise.java", text: "x" });
      const report = fx.run();
      expect(report.ok).toBe(true);
      expect(report.notImportedTables).toEqual({ noten: 1 });
      expect(report.transfer?.skippedRows).toEqual([
        { table: "files", legacyId: "8", reason: "dangling_reference" },
      ]);

      // A trigger that swallows rows stands in for any silent loss.
      fx.editTarget(
        "CREATE TRIGGER lose AFTER INSERT ON workspaces BEGIN DELETE FROM workspaces WHERE id = NEW.id; END;",
      );
      fx.insert("workspaces", { id: 2, owner_id: 1, name: "Verschluckt", kind: "java" });
      const failed = fx.run();
      expect(failed.ok).toBe(false);
      expect(failed.exitCode).toBe(EXIT_CODE_ERROR);
      expect(failed.errorCode).toBe("row_count_mismatch");
      expect(fx.query("SELECT name FROM workspaces")).toEqual([{ name: "Leons Projekt" }]);
    });

    it("reuses a CAS blob that the target already stores with another compression", () => {
      const fx = createSyntheticLegacyFixture();
      cleanupDirs.push(fx.rootDir);
      const run = () =>
        importLegacyDatabase({
          sourcePath: fx.sourceDbPath,
          targetPath: fx.targetDbPath,
          dataDir: fx.legacyDataDir,
          targetDataDir: fx.targetDataDir,
        });
      expect(run().ok).toBe(true);

      const target = new DatabaseSync(fx.targetDbPath);
      const blob = target
        .prepare("SELECT sha256 FROM blobs WHERE mime_type = 'application/zip'")
        .get() as { sha256: string };
      const file = path.join(
        fx.targetDataDir,
        "blobs/sha256",
        blob.sha256.slice(0, 2),
        blob.sha256.slice(2, 4),
        blob.sha256,
      );
      const gzipped = zlib.gzipSync(readFileSync(file));
      writeFileSync(file, gzipped);
      target
        .prepare("UPDATE blobs SET compression = 'gzip', size_bytes = ? WHERE sha256 = ?")
        .run(gzipped.byteLength, blob.sha256);
      target.close();

      expect(run().ok).toBe(true);
      expect(readFileSync(file).equals(gzipped)).toBe(true);
    });
  });
});
