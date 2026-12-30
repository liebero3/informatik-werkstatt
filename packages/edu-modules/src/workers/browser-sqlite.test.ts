import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JAVA_STARTER_EXAMPLES,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "../java/examples.js";
import {
  continueJavaDebugSession,
  disposeJavaDebugSession,
  getJavaDebugStdout,
  startJavaDebugSession,
  stepJavaDebugBack,
} from "../java/java-debugger.js";
import { BrowserSqliteSession, type BrowserSqliteOptions } from "./browser-sqlite.js";
import {
  disposeWorkerDatabaseSession,
  executeJavaRequestAsync,
} from "./java-exec.worker.js";
import {
  WORKER_PROTOCOL_VERSION,
  type JavaDatabaseConfig,
  type JavaExecRequest,
  type JavaExecResponse,
  type WorkerLike,
} from "./protocol.js";
import { JavaExecWorkerClient } from "./worker-client.js";

async function openTestSession(options: BrowserSqliteOptions = {}) {
  const session = await BrowserSqliteSession.create(options);
  const port = session.createJavaDatabasePort({
    ...(options.readOnlyAfterSeed !== undefined
      ? { readOnlyAfterSeed: options.readOnlyAfterSeed }
      : {}),
    ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
  });
  return { session, port };
}

const SCHOOL_SCHEMA_SQL = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  nickname TEXT,
  grade INTEGER NOT NULL
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
`;

const SCHOOL_SEED_SQL = `
INSERT INTO users (id, username, nickname, grade) VALUES
  (1, 'ada_l', 'Ada', 11),
  (2, 'alan_t', NULL, 12),
  (3, 'grace_h', 'Grace', 12);

INSERT INTO posts (id, user_id, title) VALUES
  (10, 1, 'Queue in Java'),
  (11, 1, 'SQL Joins'),
  (12, 2, 'Turingmaschinen');
`;

afterEach(() => {
  disposeWorkerDatabaseSession();
});

describe("Browser SQLite JavaDatabasePort Adapter (MIT sql.js asm.js, #163)", () => {
  it("executes SELECT with JOIN, GROUP BY, preserves NULL cells, and infers column types", async () => {
    const { session, port } = await openTestSession({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const res = port.executeStatement(`
        SELECT u.username, u.nickname, COUNT(p.id) AS post_count
          FROM users u
          LEFT JOIN posts p ON p.user_id = u.id
         GROUP BY u.id, u.username, u.nickname
         ORDER BY u.id ASC
      `);

      expect(res.ok).toBe(true);
      expect(res.errorMessage).toBeUndefined();
      expect(res.columnNames).toEqual(["username", "nickname", "post_count"]);
      expect(res.columnTypes).toEqual(["TEXT", "TEXT", "INTEGER"]);
      expect(res.data).toEqual([
        ["ada_l", "Ada", "2"],
        ["alan_t", null, "1"],
        ["grace_h", "Grace", "0"],
      ]);
    } finally {
      session.dispose();
    }
  });

  it("supports INSERT/UPDATE/DELETE mutations, RETURNING clauses, live snapshots, and resets cleanly", async () => {
    const { session, port } = await openTestSession({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const initialSnap = session.captureSnapshot();
      expect(initialSnap.mutated).toBe(false);
      expect(initialSnap.schema.tables.map((t) => t.name)).toEqual(["posts", "users"]);
      expect(initialSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(3);

      const ins = port.executeStatement(
        "INSERT INTO users (id, username, nickname, grade) VALUES (4, 'konrad_z', NULL, 11)",
      );
      expect(ins.ok).toBe(true);
      expect(ins.data).toEqual([]);

      const afterInsertSnap = session.captureSnapshot();
      expect(afterInsertSnap.mutated).toBe(true);
      expect(afterInsertSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(4);

      const check = port.executeStatement("SELECT username, nickname FROM users WHERE id = 4");
      expect(check.ok).toBe(true);
      expect(check.data).toEqual([["konrad_z", null]]);

      session.reset();
      const resetSnap = session.captureSnapshot();
      expect(resetSnap.mutated).toBe(false);
      expect(resetSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(3);

      // Regression (#163): INSERT ... RETURNING * MUST set session.isMutated === true!
      const retPort = port.executeStatement(
        "INSERT INTO users (id, username, nickname, grade) VALUES (5, 'margaret_h', 'Margaret', 12) RETURNING id, username",
      );
      expect(retPort.ok).toBe(true);
      expect(retPort.columnNames).toEqual(["id", "username"]);
      expect(retPort.data).toEqual([["5", "margaret_h"]]);
      expect(session.isMutated).toBe(true);
      expect(session.captureSnapshot().mutated).toBe(true);

      session.reset();
      expect(session.isMutated).toBe(false);

      // Also verify RETURNING * via interactive SQL marks mutated + reports changes
      const retInteractive = session.executeInteractiveSql(
        "INSERT INTO users (id, username, nickname, grade) VALUES (6, 'barbara_l', 'Barbara', 12) RETURNING id, username;",
      );
      expect(retInteractive.ok).toBe(true);
      expect(retInteractive.columns).toEqual(["id", "username"]);
      expect(retInteractive.rows).toEqual([["6", "barbara_l"]]);
      expect(retInteractive.dml).toBe(true);
      expect(retInteractive.changes).toBeGreaterThanOrEqual(1);
      expect(retInteractive.snapshot.mutated).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it("clears prior SELECT table in interactive SQL when followed by a DML statement (#163)", async () => {
    const session = await BrowserSqliteSession.create({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });
    try {
      const res = session.executeInteractiveSql(`
        SELECT * FROM users;
        INSERT INTO users (id, username, nickname, grade) VALUES (7, 'niklaus_w', 'Niklaus', 12);
      `);
      expect(res.ok).toBe(true);
      expect(res.columns).toEqual([]);
      expect(res.rows).toEqual([]);
      expect(res.rowCount).toBe(0);
      expect(res.dml).toBe(true);
      expect(res.changes).toBe(1);
      expect(res.snapshot.mutated).toBe(true);
      expect(res.snapshot.tables.find((t) => t.name === "users")?.totalRowCount).toBe(4);
    } finally {
      session.dispose();
    }
  });

  it("blocks dangerous SQLite statements, functions, subquery WITH RECURSIVE, and multi-statements", async () => {
    const { session, port } = await openTestSession({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      for (const badSql of [
        "ATTACH DATABASE ':memory:' AS extra",
        "DETACH DATABASE main",
        "PRAGMA table_info('users')",
        "PRAGMA writable_schema = ON",
        "VACUUM INTO '/tmp/escape.db'",
        // Regression (#163): EXPLAIN / EXPLAIN QUERY PLAN must never bypass PRAGMA/ATTACH/VACUUM blocks!
        "EXPLAIN PRAGMA writable_schema = ON",
        "EXPLAIN PRAGMA compile_options",
        "EXPLAIN QUERY PLAN PRAGMA compile_options",
        "EXPLAIN ATTACH DATABASE ':memory:' AS extra",
        "EXPLAIN VACUUM INTO '/tmp/escape.db'",
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT * FROM c",
        // Regression (#163): WITH RECURSIVE nested in a subquery must also be blocked!
        "SELECT * FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT * FROM c)",
        "SELECT * FROM (WITH /* comment */ RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT * FROM c)",
        // Regression (#163): recursive CTEs WITHOUT SQLite's optional RECURSIVE keyword
        // (self-recursive, subquery, quoted, comma-join, parenthesized FROM/JOIN, and mutually recursive) must ALL be blocked!
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c",
        "SELECT * FROM (WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c)",
        'WITH "c"(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM "c" WHERE x < 5) SELECT x FROM "c"',
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM users, c WHERE x < 3) SELECT x FROM c",
        "WITH a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM b WHERE x < 3), b(x) AS (SELECT x FROM a) SELECT x FROM a",
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (c) WHERE x < 5) SELECT x FROM c",
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM ((c)) WHERE x < 5) SELECT x FROM c",
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (c AS alias) WHERE x < 5) SELECT x FROM c",
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (c JOIN users ON c.x = users.id) WHERE x < 5) SELECT x FROM c",
        "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (users, c) WHERE x < 5) SELECT x FROM c",
        "WITH a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (b) WHERE x < 3), b(x) AS (SELECT x FROM (a)) SELECT x FROM a",
        // Regression (#163): single-quoted SQLite CTE names and malformed WITH headers fail closed!
        "WITH 'c'(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM 'c' WHERE x < 5) SELECT x FROM 'c'",
        "WITH 'a' AS (SELECT 1), b(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM b WHERE x < 5) SELECT x FROM b",
        "WITH 'c'(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM ('c') WHERE x < 5) SELECT x FROM 'c'",
        // Regression (#163): SQLite pragma_* eponymous table-valued functions (unquoted, quoted & single-quoted)
        "SELECT * FROM pragma_compile_options LIMIT 3",
        "SELECT * FROM pragma_table_info('users')",
        "SELECT * FROM pragma_database_list",
        'SELECT * FROM "pragma_compile_options" LIMIT 3',
        "SELECT * FROM `pragma_table_info`('users')",
        "SELECT * FROM [pragma_database_list]",
        "SELECT * FROM 'pragma_compile_options' LIMIT 3",
        "SELECT * FROM 'pragma_table_info'('users')",
        "SELECT * FROM 'pragma_database_list'",
        "SELECT * FROM main.pragma_compile_options LIMIT 3",
        "SELECT * FROM main.'pragma_compile_options' LIMIT 3",
        "SELECT * FROM (users, 'pragma_database_list')",
        // Regression (#163): SQLite `expr IN [schema.]table_name` syntax for pragma_*
        "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN pragma_compile_options",
        "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN main.pragma_compile_options",
        'SELECT 1 WHERE \'ATOMIC_INTRINSICS=1\' IN "pragma_compile_options"',
        "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN 'pragma_compile_options'",
        "SELECT load_extension('evil.so')",
        "SELECT sqlite_compileoption_get(0)",
        "SELECT sqlite_compileoption_used('ENABLE_FTS5')",
        "SELECT sqlite_log(0, 'x')",
        "SELECT fts3_tokenizer('simple')",
        // Regression (#163): quoted identifier calls to blocked SQLite functions must also be blocked!
        'SELECT "sqlite_compileoption_get"(0)',
        "SELECT `sqlite_compileoption_get`(0)",
        "SELECT [sqlite_compileoption_get](0)",
        'SELECT "load_extension"(\'evil.so\')',
        'SELECT "SQLite_Log"(0, \'x\')',
      ]) {
        const res = port.executeStatement(badSql);
        expect(res.ok, `SQL must be blocked in executeStatement: ${badSql}`).toBe(false);
        expect(res.errorMessage).toMatch(/Sicherheitsgründen/i);

        const interactiveRes = session.executeInteractiveSql(badSql);
        expect(interactiveRes.ok, `SQL must be blocked in executeInteractiveSql: ${badSql}`).toBe(
          false,
        );
        expect(interactiveRes.error).toMatch(/Sicherheitsgründen/i);
      }

      const multi = port.executeStatement("SELECT 1; DROP TABLE users;");
      expect(multi.ok).toBe(false);
      expect(multi.errorMessage).toBe(
        "Es ist nur genau eine SQL-Anweisung pro executeStatement()-Aufruf erlaubt.",
      );

      const empty = port.executeStatement("  -- comment only\n ");
      expect(empty.ok).toBe(false);
      expect(empty.errorMessage).toBe("Die SQL-Anweisung ist leer.");

      const syntax = port.executeStatement("SELEC * FORM users");
      expect(syntax.ok).toBe(false);
      expect(syntax.errorMessage).toMatch(/SQL-Syntaxfehler/i);

      // Table remains untouched
      const count = port.executeStatement("SELECT COUNT(*) FROM users");
      expect(count.ok).toBe(true);
      expect(count.data).toEqual([["3"]]);

      // Valid non-recursive chained CTEs and column-name-matching CTEs remain allowed!
      const chainedCte = port.executeStatement(`
        WITH active_users AS (SELECT id, username FROM users WHERE grade >= 11),
             user_posts AS (SELECT u.username, p.title FROM active_users u JOIN posts p ON p.user_id = u.id)
        SELECT username, title FROM user_posts ORDER BY title ASC
      `);
      expect(chainedCte.ok).toBe(true);
      expect(chainedCte.data).toEqual([
        ["ada_l", "Queue in Java"],
        ["ada_l", "SQL Joins"],
        ["alan_t", "Turingmaschinen"],
      ]);

      const sameColCte = session.executeInteractiveSql(
        "WITH username AS (SELECT username FROM users WHERE id = 1) SELECT username FROM username;",
      );
      expect(sameColCte.ok).toBe(true);
      expect(sameColCte.rows).toEqual([["ada_l"]]);

      // Ordinary SQL string literals starting with 'pragma_' must NOT be false-positived (matches node:sqlite)!
      const pragmaLiteralPort = port.executeStatement(
        "SELECT username FROM users WHERE username LIKE 'pragma_%'",
      );
      expect(pragmaLiteralPort.ok).toBe(true);
      expect(pragmaLiteralPort.data).toEqual([]);

      const pragmaLiteralInteractive = session.executeInteractiveSql(
        "SELECT 'pragma_handbuch' AS titel FROM users WHERE username LIKE 'pragma_%' OR id = 1;",
      );
      expect(pragmaLiteralInteractive.ok).toBe(true);
      expect(pragmaLiteralInteractive.rows).toEqual([["pragma_handbuch"]]);

      // Parenthesized `IN (...)` value list with 'pragma_*' literals remains allowed!
      const pragmaInList = port.executeStatement(
        "SELECT username FROM users WHERE username IN ('pragma_a', 'ada_l')",
      );
      expect(pragmaInList.ok).toBe(true);
      expect(pragmaInList.data).toEqual([["ada_l"]]);
    } finally {
      session.dispose();
    }
  });

  it("enforces readOnlyAfterSeed (including WITH-CTE DML bypass prevention), maxRows truncation, and close() lifecycle", async () => {
    const { session, port } = await openTestSession({
      schemaSql: "CREATE TABLE nums (n INTEGER PRIMARY KEY);",
      seedSql: Array.from({ length: 20 }, (_, i) => `INSERT INTO nums VALUES (${i + 1});`).join("\n"),
      readOnlyAfterSeed: true,
      maxRows: 4,
    });

    const selectRes = port.executeStatement("SELECT n FROM nums ORDER BY n ASC");
    expect(selectRes.ok).toBe(true);
    expect(selectRes.data).toEqual([["1"], ["2"], ["3"], ["4"]]);

    // Valid non-recursive read-only CTE AND SQLite scalar REPLACE(...) function remain allowed
    const validCte = port.executeStatement(
      "WITH top2 AS (SELECT n FROM nums ORDER BY n ASC LIMIT 2) SELECT n FROM top2",
    );
    expect(validCte.ok).toBe(true);
    expect(validCte.data).toEqual([["1"], ["2"]]);

    // Regression (#163): SELECT REPLACE(...) must succeed under readOnly: true (matching node:sqlite)
    const replacePortRes = port.executeStatement(
      "SELECT REPLACE('abc', 'a', 'A') AS txt FROM nums WHERE n = 1",
    );
    expect(replacePortRes.ok).toBe(true);
    expect(replacePortRes.data).toEqual([["Abc"]]);

    const replaceInteractiveRes = session.executeInteractiveSql(
      "WITH c AS (SELECT 'abc' AS s) SELECT REPLACE(s, 'a', 'A') AS txt FROM c;",
    );
    expect(replaceInteractiveRes.ok).toBe(true);
    expect(replaceInteractiveRes.rows).toEqual([["Abc"]]);
    expect(replaceInteractiveRes.dml).toBeUndefined();
    expect(replaceInteractiveRes.changes).toBeUndefined();
    expect(replaceInteractiveRes.snapshot.mutated).toBe(false);

    // Direct writes AND WITH-CTE DML bypasses MUST all be blocked in both executeStatement & interactive SQL!
    for (const writeSql of [
      "INSERT INTO nums VALUES (99)",
      "DROP TABLE nums",
      "WITH cte AS (SELECT 1) DELETE FROM nums",
      "WITH cte AS (SELECT 99 AS n) INSERT INTO nums SELECT n FROM cte",
      "WITH cte AS (SELECT 1) UPDATE nums SET n = n + 100 WHERE n = 1",
      "WITH cte AS (SELECT 1) REPLACE INTO nums VALUES (1)",
    ]) {
      const portRes = port.executeStatement(writeSql);
      expect(portRes.ok, `readOnly must block executeStatement: ${writeSql}`).toBe(false);
      expect(portRes.errorMessage).toMatch(/schreibgeschützt/i);

      const interactiveRes = session.executeInteractiveSql(writeSql);
      expect(interactiveRes.ok, `readOnly must block executeInteractiveSql: ${writeSql}`).toBe(
        false,
      );
      expect(interactiveRes.error).toMatch(/schreibgeschützt/i);
    }

    // pragma_* table functions and parenthesized recursive CTEs must also remain blocked under readOnlyAfterSeed: true
    for (const blockedReadOnlySql of [
      "SELECT * FROM pragma_compile_options LIMIT 3",
      "SELECT * FROM pragma_table_info('nums')",
      'SELECT * FROM "pragma_database_list"',
      "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (c) WHERE x < 5) SELECT x FROM c",
      "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM ((c)) WHERE x < 5) SELECT x FROM c",
      "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (nums, c) WHERE x < 5) SELECT x FROM c",
      "WITH a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM (b) WHERE x < 3), b(x) AS (SELECT x FROM (a)) SELECT x FROM a",
      "WITH 'c'(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM 'c' WHERE x < 5) SELECT x FROM 'c'",
      "WITH 'a' AS (SELECT 1), b(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM b WHERE x < 5) SELECT x FROM b",
      "SELECT * FROM 'pragma_compile_options' LIMIT 3",
      "SELECT * FROM 'pragma_table_info'('nums')",
      "SELECT * FROM 'pragma_database_list'",
      "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN pragma_compile_options",
      "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN main.pragma_compile_options",
      'SELECT 1 WHERE \'ATOMIC_INTRINSICS=1\' IN "pragma_compile_options"',
      "SELECT 1 WHERE 'ATOMIC_INTRINSICS=1' IN 'pragma_compile_options'",
      "EXPLAIN PRAGMA compile_options",
      "EXPLAIN QUERY PLAN SELECT * FROM nums",
      "WITH 'cte' AS (SELECT 99 AS n) INSERT INTO nums SELECT n FROM 'cte'",
    ]) {
      const portRes = port.executeStatement(blockedReadOnlySql);
      expect(portRes.ok, `readOnly must block: ${blockedReadOnlySql}`).toBe(false);
      expect(portRes.errorMessage).toMatch(/Sicherheitsgründen/i);

      const interactiveRes = session.executeInteractiveSql(blockedReadOnlySql);
      expect(interactiveRes.ok, `readOnly must block in interactive SQL: ${blockedReadOnlySql}`).toBe(
        false,
      );
      expect(interactiveRes.error).toMatch(/Sicherheitsgründen/i);
    }

    // All 20 rows remain untouched
    const verifyCount = port.executeStatement("SELECT COUNT(*) FROM nums");
    expect(verifyCount.ok).toBe(true);
    expect(verifyCount.data).toEqual([["20"]]);

    // port.close() is a no-op (per-connector closing lives in DatabaseConnector.java);
    // session.dispose() deterministically closes the underlying DB!
    port.close?.();
    expect(port.executeStatement("SELECT COUNT(*) FROM nums").ok).toBe(true);

    session.dispose();
    const afterDispose = port.executeStatement("SELECT COUNT(*) FROM nums");
    expect(afterDispose.ok).toBe(false);
    expect(afterDispose.errorMessage).toBe("Datenbankverbindung ist bereits geschlossen.");
  });

  it("stops stepping executeInteractiveSql immediately at maxRows + 1 on large cross-joins (#163)", async () => {
    // 200 rows -> 4-way self cross-join would produce 1.6 billion rows if scanned to exhaustion!
    const seedRows = Array.from({ length: 200 }, (_, i) => `(${i + 1})`).join(",");
    const session = await BrowserSqliteSession.create({
      schemaSql: "CREATE TABLE n (v INTEGER PRIMARY KEY);",
      seedSql: `INSERT INTO n VALUES ${seedRows};`,
    });
    try {
      const startedAt = performance.now();
      const res = session.executeInteractiveSql(
        "SELECT a.v, b.v, c.v, d.v FROM n a CROSS JOIN n b CROSS JOIN n c CROSS JOIN n d;",
        { maxRows: 25 },
      );
      const elapsedMs = performance.now() - startedAt;

      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.rows).toHaveLength(25);
      expect(res.rowCount).toBe(25);
      // Bounded stepping finishes in milliseconds instead of hanging on 1.6B rows
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      session.dispose();
    }
  });

  it("classifies SELECT REPLACE(...) as read-only and CREATE TABLE ... ON DELETE CASCADE as DDL (#163)", async () => {
    const session = await BrowserSqliteSession.create({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });
    try {
      // 1. SELECT REPLACE(...) in read-write mode must NEVER mark mutated=true or dml=true
      const port = session.createJavaDatabasePort();
      const portReplace = port.executeStatement(
        "SELECT REPLACE(username, 'a', 'A') FROM users WHERE id = 1",
      );
      expect(portReplace.ok).toBe(true);
      expect(portReplace.data).toEqual([["AdA_l"]]);
      expect(session.isMutated).toBe(false);

      const interactiveReplace = session.executeInteractiveSql(
        "SELECT REPLACE(username, 'a', 'A') AS u FROM users WHERE id = 1;",
      );
      expect(interactiveReplace.ok).toBe(true);
      expect(interactiveReplace.rows).toEqual([["AdA_l"]]);
      expect(interactiveReplace.dml).toBeUndefined();
      expect(interactiveReplace.changes).toBeUndefined();
      expect(interactiveReplace.snapshot.mutated).toBe(false);
      expect(session.isMutated).toBe(false);

      // 2. CREATE TABLE ... REFERENCES ... ON DELETE CASCADE must be classified as DDL (dml=false, mutated=true)
      const ddlRes = session.executeInteractiveSql(
        "CREATE TABLE comments (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE);",
      );
      expect(ddlRes.ok).toBe(true);
      expect(ddlRes.dml).toBe(false);
      expect(ddlRes.changes).toBe(0);
      expect(ddlRes.snapshot.mutated).toBe(true);
      expect(session.isMutated).toBe(true);
      expect(ddlRes.snapshot.schema.tables.some((t) => t.name === "comments")).toBe(true);

      // 3. Single-quoted CTE name before DML (`WITH 'cte' AS (...) INSERT ...`) must set mutated=true and increment mutationCount!
      session.reset();
      expect(session.isMutated).toBe(false);
      const countBefore = session.mutationCount;
      const singleQuotedCteDml = session.executeInteractiveSql(
        "WITH 'cte' AS (SELECT 42 AS id) INSERT INTO users (id, username, nickname, grade) SELECT id, 'bob', NULL, 12 FROM 'cte';",
      );
      expect(singleQuotedCteDml.ok).toBe(true);
      expect(singleQuotedCteDml.dml).toBe(true);
      expect(singleQuotedCteDml.changes).toBe(1);
      expect(singleQuotedCteDml.snapshot.mutated).toBe(true);
      expect(session.isMutated).toBe(true);
      expect(session.mutationCount).toBeGreaterThan(countBefore);
    } finally {
      session.dispose();
    }
  });

  it("surfaces invalid seed SQL gracefully without throwing", async () => {
    const session = await BrowserSqliteSession.create({
      seedSql: "CREATE TABL broken (",
    });
    try {
      expect(session.seedError).toMatch(/Seed-SQL-Fehler/i);
      const snap = session.captureSnapshot();
      expect(snap.seedError).toMatch(/Seed-SQL-Fehler/i);
      expect(snap.tables).toEqual([]);
      const port = session.createJavaDatabasePort();
      const res = port.executeStatement("SELECT 1");
      expect(res.ok).toBe(false);
      expect(res.errorMessage).toMatch(/Seed-SQL-Fehler/i);
    } finally {
      session.dispose();
    }
  });
});

describe("Java Exec Worker Live SQLite Integration, JUnit Isolation & NRW-KLP Starter Example (#163)", () => {
  const dbConfig: JavaDatabaseConfig = {
    seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
  };

  it("runs the NRW-KLP Schulbibliothek starter example end-to-end and shares live DB state with interactive Test-SQL until Reset", async () => {
    const example = JAVA_STARTER_EXAMPLES.find((e) => e.id === "nrw-schulbibliothek-db");
    expect(example).toBeDefined();
    expect(example!.databaseSeedSql).toBe(NRW_SCHULBIBLIOTHEK_SEED_SQL);

    // 1. Run the NRW-KLP Java starter example
    const runRes = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 1,
      source: example!.source,
      database: dbConfig,
    });

    expect(runRes.kind).toBe("java:run:result");
    if (runRes.kind !== "java:run:result") return;

    expect(runRes.result.compiled).toBe(true);
    expect(runRes.result.exitStatus).toBe("ok");
    expect(runRes.result.stdout).toContain("Spalten: id | titel | autor | erscheinungsjahr");
    expect(runRes.result.stdout).toContain("Treffer: 4");
    expect(runRes.result.stdout).toContain("Analytische Algorithmen (Ada Lovelace, 1843)");
    expect(runRes.result.stdout).toContain("Ausleihen gesamt nach INSERT: 3");

    // Live snapshot immediately reflects the Java INSERT!
    const snap = runRes.result.databaseSnapshot;
    expect(snap).toBeDefined();
    expect(snap!.mutated).toBe(true);
    expect(snap!.schema.tables.map((t) => t.name)).toEqual(["ausleihen", "autoren", "buecher"]);
    const ausleihenTable = snap!.tables.find((t) => t.name === "ausleihen");
    expect(ausleihenTable?.totalRowCount).toBe(3);
    expect(ausleihenTable?.rows.some((r) => r.includes("Clara (Q1)"))).toBe(true);

    // Executed statements log captured all 3 statements from Java
    expect(runRes.result.databaseStatements).toHaveLength(3);
    expect(runRes.result.databaseStatements?.every((s) => s.ok)).toBe(true);

    // 2. Interactive Test-SQL sees the row inserted by Java
    const queryRes = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:query",
      requestId: 2,
      database: dbConfig,
      sql: "SELECT schueler FROM ausleihen WHERE schueler = 'Clara (Q1)';",
    });
    expect(queryRes.kind).toBe("java:db:query:result");
    if (queryRes.kind !== "java:db:query:result") return;
    expect(queryRes.result.ok).toBe(true);
    expect(queryRes.result.rows).toEqual([["Clara (Q1)"]]);

    // 3. Interactive Test-SQL INSERT is immediately visible to the next Java run
    const sqlInsertRes = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:query",
      requestId: 3,
      database: dbConfig,
      sql: "INSERT INTO ausleihen (buch_id, schueler, datum) VALUES (4, 'David (Q2)', '2026-09-21');",
    });
    expect(sqlInsertRes.kind).toBe("java:db:query:result");
    if (sqlInsertRes.kind === "java:db:query:result") {
      expect(sqlInsertRes.result.ok).toBe(true);
      expect(sqlInsertRes.result.changes).toBe(1);
      expect(sqlInsertRes.result.snapshot.tables.find((t) => t.name === "ausleihen")?.totalRowCount).toBe(4);
    }

    const verifyJavaRes = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 4,
      database: dbConfig,
      source: `
        public class Main {
          public static void main(String[] args) {
            DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
            db.executeStatement("SELECT COUNT(*) FROM ausleihen");
            System.out.println("COUNT=" + db.getCurrentQueryResult().getData()[0][0]);
            db.close();
          }
        }
      `,
    });
    expect(verifyJavaRes.kind).toBe("java:run:result");
    if (verifyJavaRes.kind === "java:run:result") {
      expect(verifyJavaRes.result.stdout.trim()).toBe("COUNT=4");
    }

    // 4. Reset restores initial seed state (2 initial ausleihen)
    const resetRes = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:reset",
      requestId: 5,
      database: dbConfig,
    });
    expect(resetRes.kind).toBe("java:db:snapshot");
    if (resetRes.kind === "java:db:snapshot") {
      expect(resetRes.snapshot.mutated).toBe(false);
      expect(resetRes.snapshot.tables.find((t) => t.name === "ausleihen")?.totalRowCount).toBe(2);
    }
  });

  it("isolates each browser JUnit 5 @Test method with a fresh database copy (PER_METHOD isolation)", async () => {
    const junitSource = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class BibliothekDbTest {
        @Test
        void fuegtAusleiheHinzuUndSchliesstVerbindung() {
          DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
          db.executeStatement("INSERT INTO ausleihen (buch_id, schueler, datum) VALUES (1, 'Test1', '2026-09-22')");
          assertNull(db.getErrorMessage());
          db.executeStatement("SELECT COUNT(*) FROM ausleihen");
          assertEquals("3", db.getCurrentQueryResult().getData()[0][0]);
          db.close();
          db.executeStatement("SELECT 1");
          assertNotNull(db.getErrorMessage());
        }

        @Test
        void zweiterTestStartetMitFrischerDatenbank() {
          DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
          db.executeStatement("SELECT COUNT(*) FROM ausleihen");
          assertNull(db.getErrorMessage());
          assertEquals("2", db.getCurrentQueryResult().getData()[0][0]);
          db.close();
        }
      }
    `;

    const res = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:junit",
      requestId: 10,
      source: junitSource,
      database: dbConfig,
    });

    expect(res.kind).toBe("java:junit:result");
    if (res.kind !== "java:junit:result") return;
    expect(res.report.compiled).toBe(true);
    expect(res.report.total).toBe(2);
    expect(res.report.passed).toBe(2);
    expect(res.report.failed).toBe(0);
  });

  it("forwards database inspect/query/reset messages over JavaExecWorkerClient", async () => {
    const posted: JavaExecRequest[] = [];
    const listeners = new Set<(event: MessageEvent<unknown>) => void>();
    const mockWorker: WorkerLike = {
      postMessage(msg) {
        const req = msg as JavaExecRequest;
        posted.push(req);
        void executeJavaRequestAsync(req).then((response: JavaExecResponse) => {
          for (const listener of listeners) {
            listener({ data: response } as MessageEvent<unknown>);
          }
        });
      },
      terminate() {},
      addEventListener(type, listener) {
        if (type === "message") {
          listeners.add(listener as (event: MessageEvent<unknown>) => void);
        }
      },
      removeEventListener(type, listener) {
        if (type === "message") {
          listeners.delete(listener as (event: MessageEvent<unknown>) => void);
        }
      },
    };

    const client = new JavaExecWorkerClient({ workerFactory: () => mockWorker });
    try {
      const inspectRes = await client.inspectDatabase(dbConfig);
      expect(inspectRes.status).toBe("ok");
      if (inspectRes.status === "ok") {
        expect(inspectRes.value.schema.tables).toHaveLength(3);
      }

      const queryRes = await client.queryDatabase({
        database: dbConfig,
        sql: "SELECT COUNT(*) AS n FROM buecher;",
      });
      expect(queryRes.status).toBe("ok");
      if (queryRes.status === "ok") {
        expect(queryRes.value.columns).toEqual(["n"]);
        expect(queryRes.value.rows).toEqual([["4"]]);
      }

      const resetRes = await client.resetDatabase(dbConfig);
      expect(resetRes.status).toBe("ok");
      if (resetRes.status === "ok") {
        expect(resetRes.value.mutated).toBe(false);
      }

      expect(posted.map((m) => m.kind)).toEqual([
        "java:db:inspect",
        "java:db:query",
        "java:db:reset",
      ]);
    } finally {
      client.dispose();
    }
  });

  it("restores pre-run DB checkpoint during interactive Scanner stdin replay so pre-nextLine() INSERTs never duplicate (#163)", async () => {
    const interactiveDbConfig: JavaDatabaseConfig = {
      schemaSql: `
        CREATE TABLE log_entries (
          id INTEGER PRIMARY KEY,
          label TEXT NOT NULL
        );
      `,
      seedSql: "INSERT INTO log_entries (id, label) VALUES (1, 'seed');",
    };

    // First, perform a completed run before the interactive run to confirm prior live DB
    // mutations are preserved (not reset back to seed!) across the checkpoint restore.
    const priorRun = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 20,
      database: interactiveDbConfig,
      source: `
        public class Main {
          public static void main(String[] args) {
            DatabaseConnector db = new DatabaseConnector("", 0, "log", "", "");
            db.executeStatement("INSERT INTO log_entries (id, label) VALUES (2, 'prior-run')");
            db.close();
          }
        }
      `,
    });
    expect(priorRun.kind).toBe("java:run:result");

    // Interactive program inserts a fixed PRIMARY KEY (id = 10) BEFORE Scanner.nextLine(),
    // then inserts id = 11 using the entered name AFTER Scanner.nextLine().
    // Without checkpoint restoration, replaying from main() would throw a UNIQUE/PK error
    // on id = 10 or duplicate rows!
    const scannerSource = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          DatabaseConnector db = new DatabaseConnector("", 0, "log", "", "");
          db.executeStatement("INSERT INTO log_entries (id, label) VALUES (10, 'before-input')");
          if (db.getErrorMessage() != null) {
            System.out.println("PRE-ERR=" + db.getErrorMessage());
          }
          Scanner sc = new Scanner(System.in);
          System.out.print("Name: ");
          String name = sc.nextLine();
          db.executeStatement("INSERT INTO log_entries (id, label) VALUES (11, '" + name + "')");
          if (db.getErrorMessage() != null) {
            System.out.println("POST-ERR=" + db.getErrorMessage());
          }
          db.executeStatement("SELECT COUNT(*) FROM log_entries");
          System.out.println("TOTAL=" + db.getCurrentQueryResult().getData()[0][0]);
          db.close();
        }
      }
    `;

    // Step 1: initial run pauses at Scanner.nextLine()
    const firstPass = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 21,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: [],
      interactiveInput: true,
    });
    expect(firstPass.kind).toBe("java:run:result");
    if (firstPass.kind !== "java:run:result") return;
    expect(firstPass.result.exitStatus).toBe("awaiting_input");
    expect(firstPass.result.stdout).not.toContain("PRE-ERR=");

    // Step 2: continuation replay with stdinReplay: true restores pre-run checkpoint cleanly
    const secondPass = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 22,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: ["Ada"],
      interactiveInput: true,
      stdinReplay: true,
    });
    expect(secondPass.kind).toBe("java:run:result");
    if (secondPass.kind !== "java:run:result") return;
    expect(secondPass.result.exitStatus).toBe("ok");
    expect(secondPass.result.stdout).not.toContain("PRE-ERR=");
    expect(secondPass.result.stdout).not.toContain("POST-ERR=");
    // 4 rows total: 1 ('seed') + 2 ('prior-run') + 10 ('before-input') + 11 ('Ada')
    expect(secondPass.result.stdout).toContain("TOTAL=4");
    const logTable = secondPass.result.databaseSnapshot?.tables.find(
      (t) => t.name === "log_entries",
    );
    expect(logTable?.rows).toEqual([
      ["1", "seed"],
      ["2", "prior-run"],
      ["10", "before-input"],
      ["11", "Ada"],
    ]);
  });

  it("runs the NRW-KLP Schulbibliothek starter example cleanly inside the Time-Travel Debugger with an isolated SQLite session (#163)", async () => {
    const example = JAVA_STARTER_EXAMPLES.find((e) => e.id === "nrw-schulbibliothek-db")!;
    const debugDbSession = await BrowserSqliteSession.create({
      seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
    });
    const disposeSpy = vi.fn(() => debugDbSession.dispose());

    const started = startJavaDebugSession({
      source: example.source,
      uri: "ws:///Main.java",
      databasePort: debugDbSession.createJavaDatabasePort(),
      onDispose: disposeSpy,
    });
    expect(started.ok).toBe(true);
    expect(started.session).not.toBeNull();

    const session = started.session!;
    const continued = continueJavaDebugSession(session);
    expect(continued.paused).toBe(false);
    expect(continued.step.halted).toBe(true);
    expect(continued.step.trap).toBeNull();

    const finalStdout = getJavaDebugStdout(session, continued.step);
    expect(finalStdout).not.toContain("Keine Datenbankverbindung konfiguriert.");
    expect(finalStdout).toContain("Treffer: 4");
    expect(finalStdout).toContain("Ausleihen gesamt nach INSERT: 3");

    // Time-travel stepping back works without re-executing SQL
    const prevStep = stepJavaDebugBack(session);
    expect(prevStep).not.toBeNull();

    // Disposing the debug session releases the isolated SQLite instance exactly once
    disposeJavaDebugSession(session);
    disposeJavaDebugSession(session);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates worker live DB sessions across distinct sessionIds even when seedSql is identical (#163)", async () => {
    const sessionAConfig: JavaDatabaseConfig = {
      seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      sessionId: "ws-A::0",
    };
    const sessionBConfig: JavaDatabaseConfig = {
      seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      sessionId: "ws-B::0",
    };

    // Mutate Session A via Java INSERT
    const runA = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 30,
      database: sessionAConfig,
      source: `
        public class Main {
          public static void main(String[] args) {
            DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
            db.executeStatement("INSERT INTO ausleihen (buch_id, schueler, datum) VALUES (1, 'LeakCheck', '2026-09-29')");
            db.close();
          }
        }
      `,
    });
    expect(runA.kind).toBe("java:run:result");
    if (runA.kind !== "java:run:result") return;
    expect(runA.result.databaseSnapshot?.mutated).toBe(true);
    expect(
      runA.result.databaseSnapshot?.tables.find((t) => t.name === "ausleihen")?.totalRowCount,
    ).toBe(3);

    // Switch to Session B with identical seedSql -> MUST start cleanly with mutated: false and 2 rows!
    const inspectB = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:inspect",
      requestId: 31,
      database: sessionBConfig,
    });
    expect(inspectB.kind).toBe("java:db:snapshot");
    if (inspectB.kind !== "java:db:snapshot") return;
    expect(inspectB.snapshot.mutated).toBe(false);
    expect(inspectB.snapshot.tables.find((t) => t.name === "ausleihen")?.totalRowCount).toBe(2);
  });

  it("preserves pre-run checkpoint across read-only Test-SQL during awaiting_input AND rolls back abandoned paused runs on fresh Run (#163)", async () => {
    const interactiveDbConfig: JavaDatabaseConfig = {
      schemaSql: `
        CREATE TABLE log_entries (
          id INTEGER PRIMARY KEY,
          label TEXT NOT NULL
        );
      `,
      seedSql: "INSERT INTO log_entries (id, label) VALUES (1, 'seed');",
      sessionId: "checkpoint-edge-cases",
    };

    const scannerSource = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          DatabaseConnector db = new DatabaseConnector("", 0, "log", "", "");
          db.executeStatement("INSERT INTO log_entries (id, label) VALUES (10, 'before-input')");
          if (db.getErrorMessage() != null) {
            System.out.println("PRE-ERR=" + db.getErrorMessage());
          }
          Scanner sc = new Scanner(System.in);
          String name = sc.nextLine();
          db.executeStatement("INSERT INTO log_entries (id, label) VALUES (11, '" + name + "')");
          if (db.getErrorMessage() != null) {
            System.out.println("POST-ERR=" + db.getErrorMessage());
          }
          db.executeStatement("SELECT COUNT(*) FROM log_entries");
          System.out.println("TOTAL=" + db.getCurrentQueryResult().getData()[0][0]);
          db.close();
        }
      }
    `;

    // Case 1: Read-only SELECT in Test-SQL during awaiting_input pause MUST NOT drop checkpoint
    const pause1 = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 40,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: [],
      interactiveInput: true,
    });
    expect(pause1.kind).toBe("java:run:result");
    if (pause1.kind !== "java:run:result") return;
    expect(pause1.result.exitStatus).toBe("awaiting_input");

    const midPauseSelect = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:query",
      requestId: 41,
      database: interactiveDbConfig,
      sql: "SELECT id, label FROM log_entries ORDER BY id ASC;",
    });
    expect(midPauseSelect.kind).toBe("java:db:query:result");
    if (midPauseSelect.kind !== "java:db:query:result") return;
    expect(midPauseSelect.result.ok).toBe(true);
    expect(midPauseSelect.result.rows).toEqual([
      ["1", "seed"],
      ["10", "before-input"],
    ]);

    const resume1 = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 42,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: ["Ada"],
      interactiveInput: true,
      stdinReplay: true,
    });
    expect(resume1.kind).toBe("java:run:result");
    if (resume1.kind !== "java:run:result") return;
    expect(resume1.result.exitStatus).toBe("ok");
    expect(resume1.result.stdout).not.toContain("PRE-ERR=");
    expect(resume1.result.stdout).not.toContain("POST-ERR=");
    expect(resume1.result.stdout).toContain("TOTAL=3");

    // Reset before Case 2
    await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:reset",
      requestId: 43,
      database: interactiveDbConfig,
    });

    // Case 2: Abandoned awaiting_input run followed by a fresh non-replay run MUST roll back
    // the abandoned run's pre-input INSERT instead of failing with UNIQUE constraint error!
    const pause2 = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 44,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: [],
      interactiveInput: true,
    });
    expect(pause2.kind).toBe("java:run:result");
    if (pause2.kind !== "java:run:result") return;
    expect(pause2.result.exitStatus).toBe("awaiting_input");

    const freshAfterAbandon = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 45,
      database: interactiveDbConfig,
      source: scannerSource,
      stdinLines: ["Bob"],
      interactiveInput: true,
      // No stdinReplay: fresh run after abandoning pause2!
    });
    expect(freshAfterAbandon.kind).toBe("java:run:result");
    if (freshAfterAbandon.kind !== "java:run:result") return;
    expect(freshAfterAbandon.result.exitStatus).toBe("ok");
    expect(freshAfterAbandon.result.stdout).not.toContain("PRE-ERR=");
    expect(freshAfterAbandon.result.stdout).not.toContain("POST-ERR=");
    expect(freshAfterAbandon.result.stdout).toContain("TOTAL=3");
    expect(
      freshAfterAbandon.result.databaseSnapshot?.tables.find((t) => t.name === "log_entries")?.rows,
    ).toEqual([
      ["1", "seed"],
      ["10", "before-input"],
      ["11", "Bob"],
    ]);
  });
});
