import { describe, expect, it } from "vitest";
import { createSealedQueryExecutor, openSealedMemoryDb } from "../lockdown/sealed-memory-db.js";
import { stepSelectQuery } from "./query-stepper.js";

const SEED_SQL = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, active INTEGER NOT NULL);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL);

  INSERT INTO users VALUES
    (1, 'ada', 1),
    (2, 'grace', 1),
    (3, 'alan', 1),
    (4, 'ghost', 0);

  INSERT INTO posts VALUES
    (10, 1, 'Notes on Babbage'),
    (11, 1, 'Analytical Engine'),
    (12, 1, 'Algorithms'),
    (20, 2, 'COBOL Design'),
    (21, 2, 'Compiler Bug'),
    (30, 3, 'Enigma'),
    (40, 4, 'Inactive Post');
`;

describe("stepSelectQuery", () => {
  it("produces accurate intermediate snapshots across JOIN, WHERE, GROUP BY, HAVING, SELECT, and ORDER BY/LIMIT", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const executor = createSealedQueryExecutor(db);

      const sql = `
        SELECT u.username, COUNT(p.id) AS post_count
        FROM users u
        JOIN posts p ON p.user_id = u.id
        WHERE u.active = 1
        GROUP BY u.username
        HAVING COUNT(p.id) >= 2
        ORDER BY post_count DESC
        LIMIT 1;
      `;

      const steps = stepSelectQuery(executor, sql);
      expect(steps.map((s) => s.stage)).toEqual([
        "from_join",
        "where",
        "group_by",
        "having",
        "select",
        "order_limit",
      ]);

      // 7 total joined posts (3 ada + 2 grace + 1 alan + 1 ghost)
      expect(steps[0]!.rowCount).toBe(7);
      // WHERE u.active = 1 removes ghost's 1 post -> 6 rows
      expect(steps[1]!.rowCount).toBe(6);
      // GROUP BY u.username -> 3 active users (ada, grace, alan)
      expect(steps[2]!.rowCount).toBe(3);
      // HAVING COUNT(p.id) >= 2 -> 2 users (ada=3, grace=2)
      expect(steps[3]!.rowCount).toBe(2);
      // SELECT projection -> 2 rows with columns username, post_count
      expect(steps[4]!.rowCount).toBe(2);
      expect(steps[4]!.columns).toEqual(["username", "post_count"]);
      // ORDER BY post_count DESC LIMIT 1 -> 1 row (ada, 3)
      expect(steps[5]!.rowCount).toBe(1);
      expect(steps[5]!.rows).toEqual([{ username: "ada", post_count: 3 }]);
      expect(steps[5]!.truncated).toBe(false);
    } finally {
      db.close();
    }
  });

  it("truncates rows when exceeding maxRowsPerStep while preserving exact rowCount", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const steps = stepSelectQuery(createSealedQueryExecutor(db), "SELECT * FROM posts", 3);
      expect(steps).toHaveLength(2); // from_join, select
      expect(steps[0]!.rowCount).toBe(7);
      expect(steps[0]!.rows).toHaveLength(3);
      expect(steps[0]!.truncated).toBe(true);
    } finally {
      db.close();
    }
  });

  it("falls back gracefully to a single step for CTEs and UNION queries", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const executor = createSealedQueryExecutor(db);

      const unionSteps = stepSelectQuery(
        executor,
        "SELECT username FROM users WHERE id = 1 UNION SELECT username FROM users WHERE id = 2",
      );
      expect(unionSteps).toHaveLength(1);
      expect(unionSteps[0]!.stage).toBe("select");
      expect(unionSteps[0]!.rowCount).toBe(2);

      const cteSteps = stepSelectQuery(
        executor,
        "WITH active_users AS (SELECT username FROM users WHERE active = 1) SELECT * FROM active_users",
      );
      expect(cteSteps).toHaveLength(1);
      expect(cteSteps[0]!.stage).toBe("select");
      expect(cteSteps[0]!.rowCount).toBe(3);
    } finally {
      db.close();
    }
  });

  it("strictly rejects mutating statements and multi-statement scripts without touching the DB", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const executor = createSealedQueryExecutor(db);

      expect(() => stepSelectQuery(executor, "DROP TABLE users;")).toThrow();
      expect(() =>
        stepSelectQuery(executor, "WITH c AS (SELECT 1) DELETE FROM users;"),
      ).toThrow();
      expect(() =>
        stepSelectQuery(executor, "SELECT * FROM users; DROP TABLE users;"),
      ).toThrow();

      // Verify users table and all 4 rows are completely untouched
      const remaining = executor.all("SELECT COUNT(*) AS cnt FROM users");
      expect(remaining).toEqual([{ cnt: 4 }]);
    } finally {
      db.close();
    }
  });

  it("handles line comments between and after all clauses", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const steps = stepSelectQuery(
        createSealedQueryExecutor(db),
        `SELECT u.username, COUNT(p.id) AS post_count -- Name und Anzahl
        FROM users u JOIN posts p ON p.user_id = u.id -- alle Beiträge
        WHERE u.active = 1 -- nur aktive
        GROUP BY u.username -- je Person
        HAVING COUNT(p.id) >= 2 -- mindestens zwei
        ORDER BY post_count DESC -- meiste zuerst
        LIMIT 1 -- nur die erste`,
      );
      expect(steps.map((s) => [s.stage, s.rowCount])).toEqual([
        ["from_join", 7],
        ["where", 6],
        ["group_by", 3],
        ["having", 2],
        ["select", 2],
        ["order_limit", 1],
      ]);
      expect(steps[2]!.columns).toEqual(["username", "_group_count"]);
    } finally {
      db.close();
    }
  });

  it("keeps the column names of steps without rows", () => {
    const db = openSealedMemoryDb();
    try {
      db.exec(SEED_SQL);
      const steps = stepSelectQuery(
        createSealedQueryExecutor(db),
        "SELECT username FROM users WHERE id = 99",
      );
      expect(steps.map((s) => s.columns)).toEqual([
        ["id", "username", "active"],
        ["id", "username", "active"],
        ["username"],
      ]);
    } finally {
      db.close();
    }
  });
});
