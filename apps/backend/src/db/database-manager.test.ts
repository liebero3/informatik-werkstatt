import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseManager, type SlowTxInfo } from "./database-manager.js";

const SHA64_A = "a".repeat(64);
const SHA64_B = "b".repeat(64);

const EXPECTED_38_TABLES = [
  // A. Infrastructure (3)
  "server_secrets",
  "blobs",
  "attested_devices",
  // B. Identity, Courses & Docks (8)
  "schools",
  "users",
  "external_identities",
  "courses",
  "course_memberships",
  "student_allowances",
  "dock_platforms",
  "dock_bindings",
  // C. Sessions & Ephemera (2)
  "sessions",
  "ephemeral_tokens",
  // D. Catalog, Assignments, Workspaces, DBs & Feedback (12)
  "templates",
  "template_revisions",
  "assignments",
  "assignment_briefings",
  "workspaces",
  "workspace_files",
  "workspace_artifacts",
  "shared_databases",
  "database_statements",
  "workspace_issues",
  "workspace_issue_comments",
  "workspace_assessments",
  // E. Unified Exam Engine & Outbox (5)
  "exams",
  "exam_attempts",
  "exam_exports",
  "exam_events",
  "lms_grade_outbox",
  // F. Grader, Snapshots, Bug-Loop & Agent-API 2.0 (8)
  "grader_jobs",
  "verification_runs",
  "snapshots",
  "bug_clusters",
  "bug_reports",
  "agent_keys",
  "agent_acks",
  "agent_audit_log",
  // G. Realtime Pair-Programming Collab (2)
  "workspace_collaborators",
  "snapshot_contributors",
].sort();

const EXPECTED_8_TRIGGERS = [
  "trg_wf_after_insert",
  "trg_wf_after_update",
  "trg_wf_after_delete",
  "trg_ws_after_delete",
  "trg_exams_protect_klausur_delete",
  "trg_exam_attempts_protect_klausur_delete",
  "trg_workspaces_protect_klausur_delete",
  "trg_block_quarantine_agent_approval",
].sort();

describe("DatabaseManager & 001_init.sql", () => {
  const tempDirs: string[] = [];
  const managers: DatabaseManager[] = [];

  function createDb(
    extra?: Partial<{
      slowTxThresholdMs: number;
      onSlowTx: (info: SlowTxInfo) => void;
    }>,
  ): DatabaseManager {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-db-test-"));
    tempDirs.push(dir);
    const dbManager = new DatabaseManager({
      dbPath: path.join(dir, "onlineide.db"),
      ...extra,
    });
    managers.push(dbManager);
    return dbManager;
  }

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("applies all migrations idempotently with exactly 40 application tables, 8 triggers, and clean FK check", () => {
    const dbm = createDb();
    const first = dbm.migrate();
    expect(first.applied).toEqual(["001_init.sql", "002_collab.sql", "003_agent_hints.sql", "004_agent_resume.sql", "005_hint_release.sql"]);
    expect(first.alreadyApplied).toEqual([]);

    const second = dbm.migrate();
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(["001_init.sql", "002_collab.sql", "003_agent_hints.sql", "004_agent_resume.sql", "005_hint_release.sql"]);

    const tables = dbm.read((db) => {
      return db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name NOT LIKE 'sqlite_%'
            ORDER BY name ASC`,
        )
        .all() as Array<{ name: string }>;
    });

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toContain("schema_migrations");
    const appTables = tableNames.filter((n) => n !== "schema_migrations");
    expect(appTables).toHaveLength(40);
    expect(appTables).toEqual(EXPECTED_38_TABLES);

    const triggers = dbm.read((db) => {
      return db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'trigger'
            ORDER BY name ASC`,
        )
        .all() as Array<{ name: string }>;
    });
    expect(triggers.map((t) => t.name)).toEqual(EXPECTED_8_TRIGGERS);

    const fkViolations = dbm.read((db) =>
      db.prepare("PRAGMA foreign_key_check").all(),
    );
    expect(fkViolations).toEqual([]);
  });

  it("keeps the hints, plenum drafts and check results of an existing database", () => {
    const migrationsDir = mkdtempSync(path.join(os.tmpdir(), "oide-migrations-"));
    tempDirs.push(migrationsDir);
    const source = new URL("./migrations/", import.meta.url);
    for (const file of ["001_init.sql", "002_collab.sql"]) {
      copyFileSync(new URL(file, source), path.join(migrationsDir, file));
    }
    const dbPath = path.join(migrationsDir, "old.db");
    const before = new DatabaseManager({ dbPath, migrationsDir });
    managers.push(before);
    before.migrate();
    before.getWriteDb().exec(`
      INSERT INTO schools (id, slug, name) VALUES (1, 's', 'S');
      INSERT INTO users (id, school_id, username, display_name, first_name, last_name, school_role)
        VALUES (1, 1, 'u', 'U', 'U', 'U', 'student');
      INSERT INTO courses (id, school_id, slug, title, school_year, grade_band)
        VALUES (1, 1, 'c', 'C', '2026/27', 'sek2');
      INSERT INTO assignments (id, school_id, course_id, slug, title, kind)
        VALUES (1, 1, 1, 'a', 'A', 'java');
      INSERT INTO workspaces (id, owner_id, course_id, assignment_id, kind, name)
        VALUES (1, 1, 1, 1, 'java', 'W');
      INSERT INTO workspace_issues (workspace_id, number, target_ref_json, orig_target_ref_json,
                                    category, body, author_kind, author_name, author_key_id)
        VALUES (1, 1, '{}', '{}', 'hint', 'gleich', 'agent', 'KI', 1),
               (1, 2, '{}', '{}', 'hint', 'gleich', 'agent', 'KI', 1);
      INSERT INTO assignment_briefings (assignment_id, author_key_id, model_label, briefing_json)
        VALUES (1, 1, 'm', '{}'), (1, 1, 'm', '{}');
      INSERT INTO verification_runs (workspace_id, user_id, kind, source, overall, passed)
        VALUES (1, 1, 'java', 'server_grader', 2, 2);
    `);
    before.close();

    const after = new DatabaseManager({ dbPath });
    managers.push(after);
    expect(after.migrate().applied).toEqual([
      "003_agent_hints.sql",
      "004_agent_resume.sql",
      "005_hint_release.sql",
    ]);
    const read = (sql: string) => after.read((db) => db.prepare(sql).all());
    expect(
      read("SELECT number, body, idempotency_key, base_sha256 FROM workspace_issues"),
    ).toEqual(
      [1, 2].map((number) => ({ number, body: "gleich", idempotency_key: null, base_sha256: null })),
    );
    expect(read("SELECT id FROM assignment_briefings")).toHaveLength(2);
    expect(read("SELECT passed, state_sha256 FROM verification_runs")).toEqual([
      { passed: 2, state_sha256: null },
    ]);
  });

  it("waits while another process holds the database lock instead of failing to open", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-db-lock-"));
    const dbPath = path.join(dir, "locked.db");
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("CREATE TABLE t (x); BEGIN EXCLUSIVE");
         process.stdout.write("locked");
         setTimeout(() => db.exec("COMMIT"), 300);`,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const exited = once(holder, "exit");
      await once(holder.stdout, "data");
      const dbm = new DatabaseManager({ dbPath });
      dbm.close();
      await exited;
    } finally {
      holder.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces STRICT types, JSON CHECK constraints, and readDb query_only", () => {
    const dbm = createDb();
    dbm.migrate();

    // STRICT rejects non-integer value for INTEGER column.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare(
          `INSERT INTO attested_devices (key_id, school_id, public_key_pem, aaguid)
           VALUES ('key-1', 'not-an-int', 'pem', 'aaguid')`,
        ).run();
      }),
    ).toThrow();

    // CHECK(json_valid(...)) rejects invalid JSON.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare(
          `INSERT INTO schools (slug, name, settings_json)
           VALUES ('s1', 'School 1', '{invalid-json')`,
        ).run();
      }),
    ).toThrow();

    // readDb rejects writes because of readOnly + PRAGMA query_only = ON.
    expect(() =>
      dbm.read((db) => {
        db.prepare("INSERT INTO schools (slug, name) VALUES ('ro', 'RO')").run();
      }),
    ).toThrow();
  });

  it("supports writeTx rollback on throw, read-your-own-writes inside writeTx, and slowTx hook", () => {
    const slowEvents: SlowTxInfo[] = [];
    const dbm = createDb({
      slowTxThresholdMs: 0,
      onSlowTx: (info) => slowEvents.push(info),
    });
    dbm.migrate();

    // Read-your-own-writes inside writeTx.
    dbm.writeTx((db) => {
      db.prepare("INSERT INTO schools (slug, name) VALUES ('ryow', 'RYOW')").run();
      const row = dbm.read((rdb) =>
        rdb.prepare("SELECT slug FROM schools WHERE slug = 'ryow'").get(),
      ) as { slug: string } | undefined;
      expect(row?.slug).toBe("ryow");
    }, "test:ryow");

    expect(slowEvents.some((e) => e.label === "test:ryow")).toBe(true);

    // Rollback on throw.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare(
          "INSERT INTO schools (slug, name) VALUES ('rollback-me', 'RB')",
        ).run();
        throw new Error("boom");
      }, "test:rollback"),
    ).toThrow("boom");

    const afterRollback = dbm.read((db) =>
      db.prepare("SELECT slug FROM schools WHERE slug = 'rollback-me'").get(),
    );
    expect(afterRollback).toBeUndefined();
  });

  it("maintains workspace bytes_cached, dirty_seq, dirty_since and git_trash via triggers", () => {
    const dbm = createDb();
    dbm.migrate();

    const wsId = dbm.writeTx((db) => {
      const schoolId = Number(
        db
          .prepare("INSERT INTO schools (slug, name) VALUES ('s1', 'School')")
          .run().lastInsertRowid,
      );
      const userId = Number(
        db
          .prepare(
            "INSERT INTO users (school_id, username) VALUES (?, 'alice')",
          )
          .run(schoolId).lastInsertRowid,
      );
      return Number(
        db
          .prepare(
            "INSERT INTO workspaces (owner_id, kind, name) VALUES (?, 'java', 'WS')",
          )
          .run(userId).lastInsertRowid,
      );
    });

    const fileId = dbm.writeTx((db) => {
      return Number(
        db
          .prepare(
            `INSERT INTO workspace_files
               (workspace_id, path, name, content_text, content_sha256, size_bytes)
             VALUES (?, 'Main.java', 'Main.java', 'class Main {}', ?, 13)`,
          )
          .run(wsId, SHA64_A).lastInsertRowid,
      );
    });

    let ws = dbm.read((db) =>
      db
        .prepare(
          "SELECT bytes_cached, dirty_seq, dirty_since FROM workspaces WHERE id = ?",
        )
        .get(wsId),
    ) as { bytes_cached: number; dirty_seq: number; dirty_since: string | null };

    expect(ws.bytes_cached).toBe(13);
    expect(ws.dirty_seq).toBe(1);
    expect(ws.dirty_since).not.toBeNull();

    // Update file size and content_sha256.
    dbm.writeTx((db) => {
      db.prepare(
        `UPDATE workspace_files
            SET content_text = 'class Main { int x; }',
                content_sha256 = ?,
                size_bytes = 21
          WHERE id = ?`,
      ).run(SHA64_B, fileId);
    });

    ws = dbm.read((db) =>
      db
        .prepare("SELECT bytes_cached, dirty_seq FROM workspaces WHERE id = ?")
        .get(wsId),
    ) as { bytes_cached: number; dirty_seq: number; dirty_since: string | null };
    expect(ws.bytes_cached).toBe(21);
    expect(ws.dirty_seq).toBe(2);

    // Delete file -> bytes_cached returns to 0, dirty_seq increments.
    dbm.writeTx((db) => {
      db.prepare("DELETE FROM workspace_files WHERE id = ?").run(fileId);
    });

    ws = dbm.read((db) =>
      db
        .prepare("SELECT bytes_cached, dirty_seq FROM workspaces WHERE id = ?")
        .get(wsId),
    ) as { bytes_cached: number; dirty_seq: number; dirty_since: string | null };
    expect(ws.bytes_cached).toBe(0);
    expect(ws.dirty_seq).toBe(3);

    // Delete workspace -> creates git_trash token in ephemeral_tokens.
    dbm.writeTx((db) => {
      db.prepare("DELETE FROM workspaces WHERE id = ?").run(wsId);
    });

    const trashToken = dbm.read((db) =>
      db
        .prepare(
          "SELECT token_key, purpose, payload_json FROM ephemeral_tokens WHERE token_key = ?",
        )
        .get(`git_trash:${wsId}`),
    ) as { token_key: string; purpose: string; payload_json: string } | undefined;

    expect(trashToken).toBeDefined();
    expect(trashToken?.purpose).toBe("git_trash");
    expect(JSON.parse(trashToken?.payload_json ?? "{}")).toEqual({
      workspaceId: wsId,
    });
  });

  it("enforces all 3 hard Klausur delete guards until confirmed archive_zip export exists", () => {
    const dbm = createDb();
    dbm.migrate();

    const ids = dbm.writeTx((db) => {
      const schoolId = Number(
        db
          .prepare("INSERT INTO schools (slug, name) VALUES ('s-k', 'Gymnasium')")
          .run().lastInsertRowid,
      );
      const userId = Number(
        db
          .prepare("INSERT INTO users (school_id, username) VALUES (?, 's1')")
          .run(schoolId).lastInsertRowid,
      );
      const courseId = Number(
        db
          .prepare(
            "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, 'q1', 'Q1', '2026/27')",
          )
          .run(schoolId).lastInsertRowid,
      );
      const examId = Number(
        db
          .prepare(
            `INSERT INTO exams (school_id, course_id, title, kind, exam_mode, duration_minutes)
             VALUES (?, ?, 'Klausur 1', 'java', 'klausur', 90)`,
          )
          .run(schoolId, courseId).lastInsertRowid,
      );
      const attemptId = Number(
        db
          .prepare(
            `INSERT INTO exam_attempts (exam_id, user_id, state)
             VALUES (?, ?, 'writing')`,
          )
          .run(examId, userId).lastInsertRowid,
      );
      const wsId = Number(
        db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, exam_attempt_id, kind, name, origin_source)
             VALUES (?, ?, ?, 'java', 'Exam WS', 'exam')`,
          )
          .run(userId, courseId, attemptId).lastInsertRowid,
      );
      db.prepare("UPDATE exam_attempts SET workspace_id = ? WHERE id = ?").run(
        wsId,
        attemptId,
      );
      db.prepare(
        `INSERT INTO blobs (sha256, size_bytes, uncompressed_bytes, mime_type)
         VALUES (?, 100, 100, 'application/zip')`,
      ).run(SHA64_A);
      // Unconfirmed archive_zip MUST NOT unlock deletion!
      const exportId = Number(
        db
          .prepare(
            `INSERT INTO exam_exports
               (exam_id, export_kind, blob_sha256, manifest_sha256, signature_ed25519, attempt_count, confirmed_at)
             VALUES (?, 'archive_zip', ?, ?, 'sig', 1, NULL)`,
          )
          .run(examId, SHA64_A, SHA64_B).lastInsertRowid,
      );
      return { examId, attemptId, wsId, exportId };
    });

    // 1. Deleting Klausur exam is blocked.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare("DELETE FROM exams WHERE id = ?").run(ids.examId);
      }),
    ).toThrow("KLAUSUR_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT");

    // 2. Deleting non-waiting Klausur attempt is blocked.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare("DELETE FROM exam_attempts WHERE id = ?").run(ids.attemptId);
      }),
    ).toThrow("KLAUSUR_ATTEMPT_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT");

    // 3. Deleting Klausur workspace is blocked.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare("DELETE FROM workspaces WHERE id = ?").run(ids.wsId);
      }),
    ).toThrow("KLAUSUR_WORKSPACE_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT");

    // Confirm the archive_zip export -> all 3 deletions now succeed!
    dbm.writeTx((db) => {
      db.prepare(
        "UPDATE exam_exports SET confirmed_at = '2026-12-12T10:00:00.000Z' WHERE id = ?",
      ).run(ids.exportId);
    });

    dbm.writeTx((db) => {
      db.prepare("DELETE FROM workspaces WHERE id = ?").run(ids.wsId);
      db.prepare("DELETE FROM exam_attempts WHERE id = ?").run(ids.attemptId);
      db.prepare("DELETE FROM exams WHERE id = ?").run(ids.examId);
    });

    const remaining = dbm.read((db) =>
      db.prepare("SELECT id FROM exams WHERE id = ?").get(ids.examId),
    );
    expect(remaining).toBeUndefined();
  });

  it("enforces hard exam-quarantine guard on bug_clusters.agent_approved", () => {
    const dbm = createDb();
    dbm.migrate();

    const { clusterId, reportId } = dbm.writeTx((db) => {
      db.prepare(
        `INSERT INTO blobs (sha256, size_bytes, uncompressed_bytes, mime_type)
         VALUES (?, 42, 42, 'application/json')`,
      ).run(SHA64_A);
      const cid = Number(
        db
          .prepare(
            `INSERT INTO bug_clusters
               (fingerprint_hash, fingerprint_kind, module_kind, title, first_seen_build_sha, last_seen_build_sha)
             VALUES (?, 'ice', 'java', 'ICE in parser', 'deadbeef', 'deadbeef')`,
          )
          .run(SHA64_B).lastInsertRowid,
      );
      const rid = Number(
        db
          .prepare(
            `INSERT INTO bug_reports
               (public_id, cluster_id, category, module_kind, quarantine_state, app_build_sha,
                env_summary_json, bundle_blob_sha256, bundle_uncompressed_bytes, code_attached)
             VALUES ('BR-2026-0001', ?, 'auto_ice', 'java', 'exam_quarantine', 'deadbeef',
                     '{}', ?, 42, 1)`,
          )
          .run(cid, SHA64_A).lastInsertRowid,
      );
      return { clusterId: cid, reportId: rid };
    });

    // Approving cluster while any report is in exam_quarantine MUST abort.
    expect(() =>
      dbm.writeTx((db) => {
        db.prepare(
          "UPDATE bug_clusters SET agent_approved = 1 WHERE id = ?",
        ).run(clusterId);
      }),
    ).toThrow("CANNOT_APPROVE_CLUSTER_WITH_EXAM_QUARANTINE_REPORTS");

    // Release report from quarantine -> approval now succeeds.
    dbm.writeTx((db) => {
      db.prepare(
        "UPDATE bug_reports SET quarantine_state = 'released' WHERE id = ?",
      ).run(reportId);
      db.prepare(
        "UPDATE bug_clusters SET agent_approved = 1 WHERE id = ?",
      ).run(clusterId);
    });

    const approved = dbm.read((db) =>
      db
        .prepare("SELECT agent_approved FROM bug_clusters WHERE id = ?")
        .get(clusterId),
    ) as { agent_approved: number };
    expect(approved.agent_approved).toBe(1);
  });
});

/** Rebuilds `workspaces` the way SQLite requires for a changed CHECK constraint. */
const REBUILD_WORKSPACES = `
  DROP TRIGGER trg_wf_after_insert;
  DROP TRIGGER trg_wf_after_update;
  DROP TRIGGER trg_wf_after_delete;
  DROP TRIGGER trg_ws_after_delete;
  DROP TRIGGER trg_workspaces_protect_klausur_delete;
  CREATE TABLE workspaces_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('java', 'network')),
    name TEXT NOT NULL
  ) STRICT;
  INSERT INTO workspaces_new SELECT id, owner_id, kind, name FROM workspaces;
  DROP TABLE workspaces;
  ALTER TABLE workspaces_new RENAME TO workspaces;
`;

describe("updating a database that already holds student data", () => {
  let dir: string;
  let dbPath: string;
  let migrationsDir: string;
  let openManager: DatabaseManager | undefined;

  function open(): DatabaseManager {
    openManager?.close();
    openManager = new DatabaseManager({ dbPath, migrationsDir });
    return openManager;
  }

  function addMigration(name: string, sql: string): void {
    writeFileSync(path.join(migrationsDir, name), sql);
  }

  function count(db: DatabaseSync, table: string): unknown {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"];
  }

  function counts(manager: DatabaseManager): unknown[] {
    return manager.read((db) =>
      ["workspaces", "workspace_files", "snapshots"].map((table) => count(db, table)),
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-db-update-"));
    dbPath = path.join(dir, "onlineide.db");
    migrationsDir = path.join(dir, "migrations");
    mkdirSync(migrationsDir);
    const shipped = fileURLToPath(new URL("./migrations", import.meta.url));
    for (const file of ["001_init.sql", "002_collab.sql"]) {
      copyFileSync(path.join(shipped, file), path.join(migrationsDir, file));
    }
    const dbm = open();
    dbm.migrate();
    dbm.writeTx((db) => {
      db.exec(`
        INSERT INTO schools (id, slug, name) VALUES (1, 'gym', 'Gymnasium');
        INSERT INTO users (id, school_id, username) VALUES (1, 1, 'ada');
        INSERT INTO workspaces (id, owner_id, kind, name) VALUES (1, 1, 'java', 'A'), (2, 1, 'java', 'B');
        INSERT INTO workspace_files (workspace_id, path, name, content_sha256)
          VALUES (1, 'A.java', 'A.java', '${SHA64_A}'), (2, 'B.java', 'B.java', '${SHA64_B}');
        INSERT INTO snapshots (workspace_id, ref, oid, tree_oid, reason, created_at)
          VALUES (1, 'refs/oide/auto', '${"c".repeat(40)}', '${"d".repeat(40)}', 'auto', '2026-12-01T00:00:00.000Z');
      `);
    });
  });

  afterEach(() => {
    openManager?.close();
    openManager = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps files and history when a migration rebuilds the workspaces table", () => {
    addMigration("003_rebuild.sql", REBUILD_WORKSPACES);
    const dbm = open();
    expect(dbm.migrate().applied).toEqual(["003_rebuild.sql"]);
    expect(counts(dbm)).toEqual([2, 2, 1]);
    // Foreign keys apply again afterwards.
    dbm.writeTx((db) => db.exec("DELETE FROM workspaces WHERE id = 1"));
    expect(counts(dbm)).toEqual([1, 1, 0]);
  });

  it("applies nothing when a migration leaves data without its owner", () => {
    addMigration("003_first.sql", "CREATE TABLE extra (id INTEGER) STRICT;");
    addMigration("004_orphans.sql", "DROP TRIGGER trg_ws_after_delete; DELETE FROM workspaces WHERE id = 1;");
    const dbm = open();
    expect(() => dbm.migrate()).toThrow(/foreign_key_check/);
    expect(counts(dbm)).toEqual([2, 2, 1]);
    expect(
      dbm.read((db) => db.prepare("SELECT version FROM schema_migrations").all()),
    ).toHaveLength(2);
    expect(() =>
      dbm.writeTx((db) =>
        db.exec("INSERT INTO workspaces (owner_id, kind, name) VALUES (99, 'java', 'X')"),
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  it("applies a migration whose number is lower than the last applied one", () => {
    addMigration("006_later.sql", "CREATE TABLE later (id INTEGER) STRICT;");
    open().migrate();
    addMigration("003_earlier.sql", "CREATE TABLE earlier (id INTEGER) STRICT;");
    expect(open().migrate()).toEqual({
      applied: ["003_earlier.sql"],
      alreadyApplied: ["001_init.sql", "002_collab.sql", "006_later.sql"],
    });
  });

  it("saves a copy of the database before an update, and only then", () => {
    const copyPath = `${dbPath}.before-update`;
    open().migrate();
    expect(existsSync(copyPath)).toBe(false);

    addMigration("003_loss.sql", "DELETE FROM workspace_files;");
    addMigration("004_more.sql", "CREATE TABLE extra (id INTEGER) STRICT;");
    open().migrate();
    const copy = new DatabaseSync(copyPath, { readOnly: true });
    try {
      expect(count(copy, "workspace_files")).toBe(2);
      expect(count(copy, "schema_migrations")).toBe(2);
    } finally {
      copy.close();
    }
  });

  it("changes nothing when the copy cannot be written", () => {
    addMigration("003_loss.sql", "DELETE FROM workspace_files;");
    mkdirSync(`${dbPath}.before-update`);
    const dbm = open();
    expect(() => dbm.migrate()).toThrow(/before the update/);
    expect(counts(dbm)).toEqual([2, 2, 1]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("starts again from the old state after a crash in the middle of an update", async () => {
    openManager?.close();
    openManager = undefined;
    addMigration("003_first.sql", "CREATE TABLE extra (id INTEGER) STRICT;");
    addMigration("004_rebuild.sql", `${REBUILD_WORKSPACES} SELECT crash();`);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { DatabaseManager } = await import(process.argv[1]);
         const dbm = new DatabaseManager({ dbPath: process.argv[2], migrationsDir: process.argv[3] });
         dbm.getWriteDb().function("crash", () => process.kill(process.pid, "SIGKILL"));
         dbm.migrate();`,
        new URL("../../dist/db/database-manager.js", import.meta.url).href,
        dbPath,
        migrationsDir,
      ],
      { stdio: "inherit", timeout: 25_000 },
    );
    expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);

    const dbm = open();
    expect(counts(dbm)).toEqual([2, 2, 1]);
    expect(
      dbm.read((db) => db.prepare("SELECT version FROM schema_migrations").all()),
    ).toHaveLength(2);

    addMigration("004_rebuild.sql", REBUILD_WORKSPACES);
    expect(dbm.migrate().applied).toEqual(["003_first.sql", "004_rebuild.sql"]);
    expect(counts(dbm)).toEqual([2, 2, 1]);
  }, 30_000);
});
