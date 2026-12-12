import { describe, expect, it } from "vitest";
import { createSqliteJavaDatabasePort } from "./index.js";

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

describe("createSqliteJavaDatabasePort (@oide/sql-engine/java-bridge)", () => {
  it("executes SELECT with JOIN, GROUP BY, and preserves NULL cells as null", () => {
    const port = createSqliteJavaDatabasePort({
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
      port.close();
    }
  });

  it("truncates result sets cleanly at maxRows", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: "CREATE TABLE nums (n INTEGER PRIMARY KEY);",
      seedSql: Array.from({ length: 25 }, (_, i) => `INSERT INTO nums (n) VALUES (${i + 1});`).join("\n"),
      maxRows: 5,
    });

    try {
      const res = port.executeStatement("SELECT n FROM nums ORDER BY n ASC");
      expect(res.ok).toBe(true);
      expect(res.data).toHaveLength(5);
      expect(res.data).toEqual([["1"], ["2"], ["3"], ["4"], ["5"]]);
    } finally {
      port.close();
    }
  });

  it("supports writable DML when readOnlyAfterSeed is false and returns clean German syntax errors", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const insertRes = port.executeStatement(
        "INSERT INTO users (id, username, nickname, grade) VALUES (4, 'konrad_z', NULL, 11)",
      );
      expect(insertRes.ok).toBe(true);
      expect(insertRes.data).toEqual([]);
      expect(insertRes.columnNames).toEqual([]);

      const checkRes = port.executeStatement(
        "SELECT username, nickname FROM users WHERE id = 4",
      );
      expect(checkRes.ok).toBe(true);
      expect(checkRes.data).toEqual([["konrad_z", null]]);

      const syntaxErr = port.executeStatement("SELEC * FORM users");
      expect(syntaxErr.ok).toBe(false);
      expect(syntaxErr.errorMessage).toMatch(/SQL-Syntaxfehler/i);

      const emptyErr = port.executeStatement("   ");
      expect(emptyErr.ok).toBe(false);
      expect(emptyErr.errorMessage).toMatch(/leer/i);
    } finally {
      port.close();
    }
  });

  it("blocks ATTACH, DETACH, PRAGMA, and load_extension via setAuthorizer", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const attachRes = port.executeStatement("ATTACH DATABASE ':memory:' AS extra");
      expect(attachRes.ok).toBe(false);
      expect(attachRes.errorMessage).toMatch(/Sicherheitsgründen|not authorized/i);

      const pragmaRes = port.executeStatement("PRAGMA table_info('users')");
      expect(pragmaRes.ok).toBe(false);
      expect(pragmaRes.errorMessage).toMatch(/Sicherheitsgründen|not authorized/i);

      const pragmaWriteRes = port.executeStatement("PRAGMA foreign_keys = OFF");
      expect(pragmaWriteRes.ok).toBe(false);
      expect(pragmaWriteRes.errorMessage).toMatch(/Sicherheitsgründen|not authorized/i);

      const extRes = port.executeStatement("SELECT load_extension('evil.so')");
      expect(extRes.ok).toBe(false);
      expect(extRes.errorMessage).toMatch(/Sicherheitsgründen|SQL-Fehler/i);

      const compileOptRes = port.executeStatement("SELECT sqlite_compileoption_get(0)");
      expect(compileOptRes.ok).toBe(false);
      expect(compileOptRes.errorMessage).toMatch(/Sicherheitsgründen/i);

      const compileUsedRes = port.executeStatement(
        "SELECT sqlite_compileoption_used('ENABLE_FTS5')",
      );
      expect(compileUsedRes.ok).toBe(false);
      expect(compileUsedRes.errorMessage).toMatch(/Sicherheitsgründen/i);

      const vacuumIntoRes = port.executeStatement("VACUUM INTO '/tmp/oide-escape.db'");
      expect(vacuumIntoRes.ok).toBe(false);
      expect(vacuumIntoRes.errorMessage).toMatch(/Sicherheitsgründen/i);
    } finally {
      port.close();
    }
  });

  it("blocks infinite WITH RECURSIVE CTEs immediately (< 50 ms) in both read-write and read-only modes", () => {
    const infiniteCte =
      "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt;";

    for (const readOnlyAfterSeed of [false, true]) {
      const port = createSqliteJavaDatabasePort({
        schemaSql: SCHOOL_SCHEMA_SQL,
        seedSql: SCHOOL_SEED_SQL,
        readOnlyAfterSeed,
      });

      try {
        const startMs = performance.now();
        const res = port.executeStatement(infiniteCte);
        const elapsedMs = performance.now() - startMs;

        expect(res.ok).toBe(false);
        expect(res.errorMessage).toMatch(/Sicherheitsgründen/i);
        expect(elapsedMs).toBeLessThan(50);
      } finally {
        port.close();
      }
    }
  });

  it("handles 64-bit SQLite integers cleanly via setReadBigInts(true) without ERR_OUT_OF_RANGE", () => {
    const port = createSqliteJavaDatabasePort();

    try {
      const res = port.executeStatement("SELECT 9223372036854775807 AS big_val");
      expect(res.ok).toBe(true);
      expect(res.columnNames).toEqual(["big_val"]);
      expect(res.columnTypes).toEqual(["INTEGER"]);
      expect(res.data).toEqual([["9223372036854775807"]]);
    } finally {
      port.close();
    }
  });

  it("rejects multi-statement SQL and comment-only SQL cleanly", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const multiRes = port.executeStatement("SELECT 1; DROP TABLE users;");
      expect(multiRes.ok).toBe(false);
      expect(multiRes.errorMessage).toBe(
        "Es ist nur genau eine SQL-Anweisung pro executeStatement()-Aufruf erlaubt.",
      );

      // Verify `users` table was NOT dropped
      const intactRes = port.executeStatement("SELECT COUNT(*) FROM users");
      expect(intactRes.ok).toBe(true);
      expect(intactRes.data).toEqual([["3"]]);

      const commentOnlyRes = port.executeStatement("-- just a comment\n");
      expect(commentOnlyRes.ok).toBe(false);
      expect(commentOnlyRes.errorMessage).toBe("Die SQL-Anweisung ist leer.");

      const semicolonOnlyRes = port.executeStatement("  ;  ");
      expect(semicolonOnlyRes.ok).toBe(false);
      expect(semicolonOnlyRes.errorMessage).toBe("Die SQL-Anweisung ist leer.");
    } finally {
      port.close();
    }
  });

  it("enforces readOnlyAfterSeed: true by blocking DROP TABLE and DML while allowing SELECT", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
      readOnlyAfterSeed: true,
    });

    try {
      const selectRes = port.executeStatement("SELECT username FROM users ORDER BY id ASC");
      expect(selectRes.ok).toBe(true);
      expect(selectRes.data).toEqual([["ada_l"], ["alan_t"], ["grace_h"]]);

      const dropRes = port.executeStatement("DROP TABLE users");
      expect(dropRes.ok).toBe(false);
      expect(dropRes.errorMessage).toMatch(/Sicherheitsgründen|not authorized/i);

      const insertRes = port.executeStatement(
        "INSERT INTO users (id, username, nickname, grade) VALUES (99, 'hacker', NULL, 10)",
      );
      expect(insertRes.ok).toBe(false);
      expect(insertRes.errorMessage).toMatch(/Sicherheitsgründen|not authorized/i);

      // Verify table is still completely intact
      const verifyRes = port.executeStatement("SELECT COUNT(*) FROM users");
      expect(verifyRes.ok).toBe(true);
      expect(verifyRes.data).toEqual([["3"]]);
    } finally {
      port.close();
    }
  });

  it("blocks subsequent executeStatement calls cleanly after close()", () => {
    const port = createSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    const beforeClose = port.executeStatement("SELECT COUNT(*) FROM users");
    expect(beforeClose.ok).toBe(true);

    port.close();
    // Second close is idempotent
    expect(() => port.close()).not.toThrow();

    const afterClose = port.executeStatement("SELECT COUNT(*) FROM users");
    expect(afterClose.ok).toBe(false);
    expect(afterClose.errorMessage).toBe("Datenbankverbindung ist bereits geschlossen.");
  });
});
