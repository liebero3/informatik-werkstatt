import { describe, expect, it } from "vitest";
import type { SqlExecutePayload, SqlExecuteRequest } from "./execute-worker-entry.js";
import { executeSqlInLockdown } from "./runner.js";

const SEED_SQL = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, grade TEXT NOT NULL);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL);
  CREATE TABLE follows (follower_id INTEGER NOT NULL, followed_id INTEGER NOT NULL);
  INSERT INTO users VALUES (1, 'ada', 'Q1'), (2, 'grace', 'Q1'), (3, 'alan', 'Q2');
  INSERT INTO posts VALUES (101, 1), (102, 2);
  INSERT INTO follows VALUES (1, 2), (2, 1), (3, 1), (3, 2);
`;

async function execute(
  sql: string,
  options?: Partial<SqlExecuteRequest>,
): Promise<SqlExecutePayload> {
  const res = await executeSqlInLockdown(
    { sql, seedSql: SEED_SQL, profile: "sqlite-standard", ...options },
    { timeoutMs: 10_000 },
  );
  if (!res.ok) {
    throw new Error(`${res.errorCode}: ${res.message}`);
  }
  return res.payload;
}

async function changesOf(sql: string): Promise<unknown> {
  const { result } = await execute(sql);
  expect(result.error).toBeUndefined();
  return [result.changes, result.dml];
}

const DELETE_POST = "DELETE FROM posts WHERE id = 101;";

describe("SQL execute worker", () => {
  it("keeps both values when a JOIN returns columns of the same name", async () => {
    const { result, steps } = await execute(
      "SELECT u.id, p.id, u.username FROM users u JOIN posts p ON p.user_id = u.id ORDER BY u.id",
    );
    expect(result.columns).toEqual(["users.id", "posts.id", "username"]);
    expect(result.rows).toEqual([
      { "users.id": 1, "posts.id": 101, username: "ada" },
      { "users.id": 2, "posts.id": 102, username: "grace" },
    ]);
    expect(steps[0]!.columns).toEqual(["users.id", "username", "grade", "posts.id", "user_id"]);
    expect(steps[0]!.rows[0]).toEqual({
      "users.id": 1,
      username: "ada",
      grade: "Q1",
      "posts.id": 101,
      user_id: 1,
    });
  });

  it("numbers equal names that the table name cannot tell apart", async () => {
    const { result } = await execute(`
      SELECT a.username, b.username FROM follows f
      JOIN users a ON a.id = f.follower_id JOIN users b ON b.id = f.followed_id
      WHERE a.id = 3 ORDER BY b.id
    `);
    expect(result.columns).toEqual(["users.username (1)", "users.username (2)"]);
    expect(result.rows.map((row) => Object.values(row))).toEqual([
      ["alan", "ada"],
      ["alan", "grace"],
    ]);

    const taken = await execute(`SELECT 1 AS "n (1)", 2 AS n, 3 AS n`);
    expect(taken.result.rows).toEqual([{ "n (1)": 1, "n (2)": 2, "n (3)": 3 }]);
  });

  it("returns integers beyond 2^53 with all digits", async () => {
    const { result, steps } = await execute(
      "SELECT 9999888877776666 AS card, -9007199254740993 AS low, 9007199254740991 AS safe, 7 AS n",
    );
    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([
      { card: "9999888877776666", low: "-9007199254740993", safe: 9007199254740991, n: 7 },
    ]);
    expect(steps).toHaveLength(1);
  });

  it("returns the result of every query in a script with its line", async () => {
    const { result } = await execute(
      "-- Aufgabe a\nSELECT COUNT(*) AS nutzer FROM users;\n\nSELECT COUNT(*) AS beitraege FROM posts;",
    );
    expect(result.tables).toEqual([
      { line: 2, columns: ["nutzer"], rows: [{ nutzer: 3 }], rowCount: 1, truncated: false },
      { line: 4, columns: ["beitraege"], rowCount: 1, truncated: false },
    ]);
    // The rows of the last query are only sent here, where existing clients read them.
    expect(result.columns).toEqual(["beitraege"]);
    expect(result.rows).toEqual([{ beitraege: 2 }]);

    expect((await execute("SELECT 1")).result.tables).toBeUndefined();
  });

  it("keeps earlier results when a later statement fails and names its line", async () => {
    const { result } = await execute("SELECT 1 AS a;\nSELECT x\nFROM users;\nSELECT 3;");
    expect(result.error).toContain("no such column: x");
    expect(result.errorLine).toBe(2);
    expect(result.rows).toEqual([]);
    expect(result.tables?.map((t) => t.rows)).toEqual([[{ a: 1 }]]);
  });

  it("shares the row limit between all queries without cutting small results", async () => {
    const numbers = (count: number): string =>
      `WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < ${count}) SELECT n FROM r;`;
    const { result } = await execute(numbers(50) + numbers(2) + numbers(40), { maxRows: 20 });
    expect(result.tables?.map((t) => [t.rows?.length, t.rowCount, t.truncated])).toEqual([
      [9, 50, true],
      [2, 2, false],
      [undefined, 40, true],
    ]);
    expect(result.rows).toHaveLength(9);

    const fits = await execute(numbers(5) + numbers(15), { maxRows: 20 });
    expect(fits.result.tables?.map((t) => t.truncated)).toEqual([false, false]);
  });

  it("counts changed rows only for data changes that were not rolled back", async () => {
    expect(await changesOf("CREATE TABLE t (id INTEGER PRIMARY KEY)")).toEqual([0, false]);
    expect(await changesOf("DROP TABLE follows")).toEqual([0, false]);
    expect(await changesOf("DELETE FROM users WHERE id = 99")).toEqual([0, true]);
    expect(await changesOf("CREATE TABLE t (id); INSERT INTO t VALUES (1), (2)")).toEqual([2, true]);
    expect(
      await changesOf("WITH q AS (SELECT 1 AS id) DELETE FROM users WHERE id IN (SELECT id FROM q)"),
    ).toEqual([1, true]);
    expect(
      await changesOf(
        "DELETE FROM posts WHERE id = 101; BEGIN; DELETE FROM follows; ROLLBACK; SELECT 1",
      ),
    ).toEqual([1, true]);
    expect(await changesOf("BEGIN; DELETE FROM follows; COMMIT")).toEqual([4, true]);
  });

  // SAVEPOINT opens a transaction itself; ROLLBACK TO keeps the savepoint and what came before.
  it.each([
    [`${DELETE_POST} SAVEPOINT a; DELETE FROM follows; ROLLBACK`, 1],
    [`BEGIN; ${DELETE_POST} SAVEPOINT a; DELETE FROM follows; ROLLBACK TO a; COMMIT`, 1],
    [`SAVEPOINT a; ${DELETE_POST} SAVEPOINT b; DELETE FROM follows; ROLLBACK TRANSACTION TO SAVEPOINT "A"`, 0],
    [`SAVEPOINT a; ${DELETE_POST} SAVEPOINT a; DELETE FROM follows; ROLLBACK TO a; ROLLBACK TO a; RELEASE a`, 1],
    [`SAVEPOINT a; ${DELETE_POST} SAVEPOINT b; DELETE FROM follows; RELEASE 'b'; ROLLBACK TO 'a'`, 0],
    [`SAVEPOINT a; ${DELETE_POST} RELEASE SAVEPOINT a; BEGIN; DELETE FROM follows; ROLLBACK`, 1],
    // Names compare like in SQLite: without quotes, ignoring the case of ASCII letters only.
    [`BEGIN; ${DELETE_POST} SAVEPOINT "a""b"; DELETE FROM follows; ROLLBACK TO [A"b]; ROLLBACK`, 0],
    [`SAVEPOINT 'a''b'; ${DELETE_POST} ROLLBACK TO "a'b"`, 0],
    [`SAVEPOINT ä; ${DELETE_POST} SAVEPOINT Ä; DELETE FROM follows; ROLLBACK TO ä`, 0],
  ])("counts changed rows with savepoints: %s", async (sql, changes) => {
    expect(await changesOf(sql)).toEqual([changes, true]);
  });
});
