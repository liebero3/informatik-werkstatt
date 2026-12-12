import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXIT_CODE_ACTIVE_EXAM,
  EXIT_CODE_ERROR,
  EXIT_CODE_OK,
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

      // Malformed scopes_json sanitized to valid JSON array
      const ak = targetDb
        .prepare("SELECT scopes_json FROM agent_keys WHERE public_id = 'agentkey0001'")
        .get() as { scopes_json: string };
      expect(JSON.parse(ak.scopes_json)).toEqual(["submissions:read", "hints:draft"]);
    } finally {
      targetDb.close();
    }
  });
});
