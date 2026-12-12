import { describe, expect, it } from "vitest";
import { checkSqlProfile } from "./abitur-nrw.js";
import { splitSqlStatements } from "./sql-splitter.js";

describe("splitSqlStatements", () => {
  it("handles escaped single quotes, double-quoted identifiers, and comments containing semicolons", () => {
    const sql = [
      "-- Leading comment; with semicolon",
      `SELECT 'O''Brien; semi' AS "col;name", /* block; comment */ 42;`,
      "",
      "/* multi-line",
      "   comment; still inside */",
      "SELECT name FROM users WHERE bio = 'hello; world';",
      "-- trailing comment only",
    ].join("\n");

    const spans = splitSqlStatements(sql);
    expect(spans).toHaveLength(2);

    expect(spans[0]!.sql).toContain("'O''Brien; semi'");
    expect(spans[0]!.sql).toContain('"col;name"');
    expect(spans[0]!.startLine).toBe(1);
    expect(spans[0]!.endLine).toBe(2);
    expect(sql.slice(spans[0]!.startOffset, spans[0]!.endOffset)).toBe(spans[0]!.sql);

    expect(spans[1]!.sql).toContain("SELECT name FROM users");
    expect(spans[1]!.startLine).toBe(4);
    expect(spans[1]!.endLine).toBe(6);
    expect(sql.slice(spans[1]!.startOffset, spans[1]!.endOffset)).toBe(spans[1]!.sql);
  });

  it("handles statements without a trailing semicolon", () => {
    const sql = "SELECT 1\nFROM dual";
    const spans = splitSqlStatements(sql);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toEqual({
      sql: "SELECT 1\nFROM dual",
      startOffset: 0,
      endOffset: sql.length,
      startLine: 1,
      endLine: 2,
    });
  });

  it("returns an empty array for whitespace and comments only", () => {
    expect(splitSqlStatements("   -- only comment\n/* block */  ; ; ")).toEqual([]);
  });
});

describe("checkSqlProfile", () => {
  it("returns zero diagnostics for clean NRW Abitur SQL", () => {
    const sql = `
      SELECT u.username, COUNT(p.id) AS post_count
      FROM users u
      LEFT JOIN posts p ON p.user_id = u.id
      WHERE u.active = 1 AND u.deleted_at IS NULL
      GROUP BY u.username
      HAVING COUNT(p.id) >= 2
      ORDER BY post_count DESC;
    `;
    expect(checkSqlProfile(sql, "abitur-nrw")).toEqual([]);
  });

  it("flags dangerous and SQLite-specific syntax in abitur-nrw mode", () => {
    const sql = `
      ATTACH DATABASE 'evil.db' AS evil;
      DETACH DATABASE evil;
      PRAGMA table_info(users);
      VACUUM;
      SELECT load_extension('mod');
      REPLACE INTO users VALUES (1, 'a');
      SELECT * FROM users WHERE username GLOB 'a*';
      CREATE TABLE kv (k TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE s (id INT PRIMARY KEY) STRICT;
    `;
    const diags = checkSqlProfile(sql, "abitur-nrw");
    const codes = new Set(diags.map((d) => d.code));

    expect(codes.has("S005")).toBe(true); // ATTACH
    expect(codes.has("S006")).toBe(true); // DETACH
    expect(codes.has("S007")).toBe(true); // PRAGMA
    expect(codes.has("S008")).toBe(true); // VACUUM
    expect(codes.has("S009")).toBe(true); // load_extension
    expect(codes.has("S010")).toBe(true); // REPLACE INTO
    expect(codes.has("S011")).toBe(true); // GLOB
    expect(codes.has("S012")).toBe(true); // WITHOUT ROWID
    expect(codes.has("S013")).toBe(true); // STRICT
  });

  it("allows SQLite-specific syntax in sqlite-standard mode while still blocking ATTACH and load_extension", () => {
    const allowedSql = "PRAGMA table_info(users); REPLACE INTO users VALUES (1, 'a');";
    expect(checkSqlProfile(allowedSql, "sqlite-standard")).toEqual([]);

    const dangerousSql = "ATTACH DATABASE 'x.db' AS x; SELECT load_extension('y');";
    const codes = checkSqlProfile(dangerousSql, "sqlite-standard").map((d) => d.code);
    expect(codes).toContain("S005");
    expect(codes).toContain("S009");
  });

  it("detects unclosed quotes, block comments, and unbalanced parentheses", () => {
    expect(checkSqlProfile("SELECT 'unterminated", "abitur-nrw").map((d) => d.code)).toContain("S001");
    expect(checkSqlProfile('SELECT "unterminated', "abitur-nrw").map((d) => d.code)).toContain("S002");
    expect(checkSqlProfile("SELECT /* unclosed", "abitur-nrw").map((d) => d.code)).toContain("S003");
    expect(checkSqlProfile("SELECT (1 + 2", "abitur-nrw").map((d) => d.code)).toContain("S004");
    expect(checkSqlProfile("SELECT 1 + 2)", "abitur-nrw").map((d) => d.code)).toContain("S004");
  });

  it("emits didactic German hints for '= NULL' and aggregates in WHERE", () => {
    const nullDiags = checkSqlProfile("SELECT * FROM users WHERE bio = NULL;", "abitur-nrw");
    expect(nullDiags).toHaveLength(1);
    expect(nullDiags[0]!.code).toBe("S014");
    expect(nullDiags[0]!.hintDe).toContain("IS NULL");

    const aggDiags = checkSqlProfile(
      "SELECT user_id FROM posts WHERE COUNT(id) > 3 GROUP BY user_id;",
      "abitur-nrw",
    );
    expect(aggDiags).toHaveLength(1);
    expect(aggDiags[0]!.code).toBe("S015");
    expect(aggDiags[0]!.hintDe).toContain("HAVING");

    // Aggregate inside a subquery in WHERE is valid SQL and must NOT trigger S015
    const subquerySql =
      "SELECT * FROM posts WHERE likes > (SELECT AVG(likes) FROM posts);";
    expect(checkSqlProfile(subquerySql, "abitur-nrw")).toEqual([]);

    // Valid UPDATE ... SET col = NULL must NOT trigger S014, while WHERE col = NULL still does
    expect(checkSqlProfile("UPDATE users SET bio = NULL WHERE id = 1;", "abitur-nrw")).toEqual([]);
    const badUpdateWhere = checkSqlProfile("UPDATE users SET bio = NULL WHERE bio = NULL;", "abitur-nrw");
    expect(badUpdateWhere).toHaveLength(1);
    expect(badUpdateWhere[0]!.code).toBe("S014");
  });
});
