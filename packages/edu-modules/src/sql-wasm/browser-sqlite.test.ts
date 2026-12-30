import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "@oide/java-engine/stdlib";
import { executeJavaRequestAsync } from "../workers/java-exec.worker.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/protocol.js";
import {
  INSTAHUB_SEED_SQL,
  createBrowserJavaDatabasePort,
  executeBrowserSql,
} from "./browser-sqlite.js";

describe("browser-sqlite (MIT sql.js WASM adapter)", () => {
  it("executes Q1 Instahub JOIN/GROUP BY queries with live ER schema and QueryStepper", async () => {
    const sql = `SELECT u.username, COUNT(l.post_id) AS likes
FROM users u
JOIN posts p ON p.user_id = u.id
LEFT JOIN likes l ON l.post_id = p.id
WHERE u.grade_level = 'Q1'
GROUP BY u.username
ORDER BY likes DESC;`;

    const res = await executeBrowserSql({
      sql,
      profile: "abitur-nrw",
      dataset: "instahub",
    });

    expect(res.ok).toBe(true);
    expect(res.result.error).toBeUndefined();
    expect(res.result.columns).toEqual(["username", "likes"]);
    expect(res.result.rowCount).toBe(4);
    expect(res.result.rows[0]).toEqual({ username: "ada_l", likes: 4 });
    expect(res.result.rows[3]).toEqual({ username: "katherine_j", likes: 0 });

    // Full Instahub ER schema introspected cleanly (4 tables + 5 FKs)
    expect(res.schema.tables.map((t) => t.name)).toEqual([
      "follows",
      "likes",
      "posts",
      "users",
    ]);
    const totalFks = res.schema.tables.reduce((sum, t) => sum + t.foreignKeys.length, 0);
    expect(totalFks).toBe(5);

    // QueryStepper emits clause-by-clause snapshots (FROM/JOIN -> WHERE -> GROUP BY -> SELECT -> ORDER BY)
    expect(res.steps.map((s) => s.stage)).toEqual([
      "from_join",
      "where",
      "group_by",
      "select",
      "order_limit",
    ]);
    expect(res.steps[0]!.rowCount).toBeGreaterThan(res.steps[1]!.rowCount);
    expect(typeof res.durationMs).toBe("number");
  });

  it("supports custom seedSql, DDL schema refresh, DML change counts, and multi-query scripts", async () => {
    const seedSql = `
      CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL, pages INTEGER NOT NULL);
      INSERT INTO books VALUES (1, 'Algorithmen', 320), (2, 'Datenbanken', 240);
    `;

    const res = await executeBrowserSql({
      sql: `
        CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        INSERT INTO authors VALUES (1, 'Ada'), (2, 'Alan');
        SELECT title FROM books ORDER BY id;
        SELECT name FROM authors ORDER BY id;
      `,
      seedSql,
      profile: "sqlite-standard",
    });

    expect(res.ok).toBe(true);
    expect(res.result.error).toBeUndefined();
    expect(res.result.dml).toBe(true);
    expect(res.result.changes).toBe(2);
    expect(res.result.columns).toEqual(["name"]);
    expect(res.result.rows).toEqual([{ name: "Ada" }, { name: "Alan" }]);
    expect(res.result.tables).toHaveLength(2);
    expect(res.result.tables![0]!.rows).toEqual([
      { title: "Algorithmen" },
      { title: "Datenbanken" },
    ]);
    // Newly created table is reflected in refreshed ER schema
    expect(res.schema.tables.map((t) => t.name)).toEqual(["authors", "books"]);
  });

  it("disambiguates duplicate column names cleanly across JOINs", async () => {
    const res = await executeBrowserSql({
      sql: "SELECT u.id, p.id FROM users u JOIN posts p ON p.user_id = u.id ORDER BY p.id LIMIT 2;",
      dataset: "instahub",
      profile: "sqlite-standard",
    });

    expect(res.ok).toBe(true);
    expect(res.result.error).toBeUndefined();
    expect(res.result.columns).toEqual(["id (1)", "id (2)"]);
    expect(res.result.rows[0]).toEqual({ "id (1)": 1, "id (2)": 101 });
  });

  it("blocks unsafe statements (ATTACH, DETACH, VACUUM, REINDEX, mutating PRAGMA, load_extension, explicit & implicit recursive CTEs)", async () => {
    for (const dangerousSql of [
      "ATTACH DATABASE ':memory:' AS other;",
      "DETACH DATABASE main;",
      "VACUUM;",
      "REINDEX;",
      "PRAGMA journal_mode = WAL;",
      "SELECT load_extension('evil');",
      "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT x FROM cnt;",
      // SQLite allows recursion WITHOUT the RECURSIVE keyword — must also be blocked!
      "WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c;",
      "WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM (c)) SELECT n FROM c;",
      "WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ((c))) SELECT n FROM c;",
      "WITH c(n) AS (SELECT 1 UNION ALL SELECT c.n + 1 FROM (users, c)) SELECT n FROM c;",
      "WITH c(n) AS (SELECT 1 UNION ALL SELECT c.n + 1 FROM (c JOIN users ON users.id = c.n)) SELECT n FROM c;",
      "WITH a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM b), b(x) AS (SELECT x FROM a) SELECT x FROM a;",
      "SELECT * FROM (WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c);",
    ]) {
      const res = await executeBrowserSql({
        sql: dangerousSql,
        dataset: "instahub",
        profile: "sqlite-standard",
      });
      expect(res.ok).toBe(true);
      expect(res.result.error, `expected block for: ${dangerousSql}`).toMatch(/nicht erlaubt/i);
    }

    // Non-recursive chained CTEs MUST continue to work normally!
    const validCteRes = await executeBrowserSql({
      sql: `
        WITH q1_users AS (SELECT id, username FROM users WHERE grade_level = 'Q1'),
             user_posts AS (SELECT u.username, COUNT(p.id) AS cnt FROM q1_users u LEFT JOIN posts p ON p.user_id = u.id GROUP BY u.username)
        SELECT username, cnt FROM user_posts ORDER BY cnt DESC LIMIT 1;
      `,
      dataset: "instahub",
      profile: "sqlite-standard",
    });
    expect(validCteRes.result.error).toBeUndefined();
    expect(validCteRes.result.rowCount).toBe(1);

    const dbPort = await createBrowserJavaDatabasePort({ seedSql: INSTAHUB_SEED_SQL });
    try {
      for (const recursiveJavaSql of [
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT x FROM cnt",
        "WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c",
        "WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ((c))) SELECT n FROM c",
        "WITH c(n) AS (SELECT 1 UNION ALL SELECT c.n + 1 FROM (c JOIN users ON users.id = c.n)) SELECT n FROM c",
        "WITH a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM b), b(x) AS (SELECT x FROM a) SELECT x FROM a",
      ]) {
        const recRes = dbPort.executeStatement(recursiveJavaSql);
        expect(recRes.ok, `expected Java DB block for: ${recursiveJavaSql}`).toBe(false);
        expect(recRes.errorMessage).toMatch(/WITH RECURSIVE|nicht erlaubt/i);
      }
    } finally {
      dbPort.close?.();
    }
  });

  it("validates untrusted seedSql and schemaSql against unsafe statements in both SQL and Java+SQL", async () => {
    for (const maliciousSeed of [
      "ATTACH DATABASE ':memory:' AS evil;",
      "PRAGMA foreign_keys = OFF;",
      "VACUUM;",
      "CREATE TABLE t(x INT); INSERT INTO t WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c;",
    ]) {
      const sqlRes = await executeBrowserSql({
        sql: "SELECT 1;",
        seedSql: maliciousSeed,
        profile: "sqlite-standard",
      });
      expect(sqlRes.ok).toBe(true);
      expect(sqlRes.result.error, `expected seedSql block for: ${maliciousSeed}`).toMatch(
        /Seed-SQL-Fehler.*nicht erlaubt/i,
      );

      await expect(
        createBrowserJavaDatabasePort({ seedSql: maliciousSeed }),
      ).rejects.toThrow(/nicht erlaubt/i);

      await expect(
        createBrowserJavaDatabasePort({ schemaSql: maliciousSeed }),
      ).rejects.toThrow(/nicht erlaubt/i);
    }
  });

  it("aborts runaway cross-joins beyond MAX_BROWSER_SQL_STEPS instead of freezing the main thread", async () => {
    // 10 rows ^ 5 = 100,000 rows > 50,000 step ceiling
    const seedSql = `
      CREATE TABLE digits (d INTEGER PRIMARY KEY);
      INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
    `;
    const res = await executeBrowserSql({
      sql: "SELECT a.d FROM digits a, digits b, digits c, digits d, digits e;",
      seedSql,
      profile: "sqlite-standard",
      includeSteps: false,
    });
    expect(res.ok).toBe(true);
    expect(res.result.error).toMatch(/abgebrochen/i);
  });

  it("reports accurate errorLine for multi-statement SQL scripts", async () => {
    const res = await executeBrowserSql({
      sql: "SELECT 1;\n\nSELECT * FROM nonexistent_table;",
      dataset: "instahub",
      profile: "sqlite-standard",
    });
    expect(res.result.error).toMatch(/no such table/i);
    expect(res.result.errorLine).toBe(3);
  });

  it("exposes a synchronous JavaDatabasePort for NRW Q2 DatabaseConnector + QueryResult", async () => {
    const dbPort = await createBrowserJavaDatabasePort({
      seedSql: INSTAHUB_SEED_SQL,
      readOnlyAfterSeed: true,
    });
    try {
      const javaSource = `
public class Main {
  public static void main(String[] args) {
    DatabaseConnector db = new DatabaseConnector("local", 0, "instahub", "", "");
    db.executeStatement("SELECT username, grade_level FROM users WHERE grade_level = 'Q2' ORDER BY id");
    QueryResult qr = db.getCurrentQueryResult();
    System.out.println("rows=" + qr.getRowCount() + ",cols=" + qr.getColumnCount());
    System.out.println(qr.getColumnNames()[0] + ":" + qr.getData()[0][0] + "/" + qr.getData()[0][1]);
    db.executeStatement("DELETE FROM users");
    System.out.println("ro_err=" + (db.getErrorMessage() != null));
    db.close();
  }
}
`;
      const run = compileAndRunJavaWithStdlib(javaSource, {
        databasePort: dbPort,
      });
      expect(run.compiled).toBe(true);
      expect(run.exitStatus).toBe("ok");
      expect(run.stdout.trim().split("\n")).toEqual([
        "rows=1,cols=2",
        "username:grace_h/Q2",
        "ro_err=true",
      ]);
    } finally {
      dbPort.close?.();
    }
  });

  it("executes Java DatabaseConnector through executeJavaRequestAsync only when enableClientSqlWasm is true", async () => {
    const javaSource = `
public class Main {
  public static void main(String[] args) {
    DatabaseConnector conn = new DatabaseConnector("localhost", 0, "instahub", "", "");
    conn.executeStatement("SELECT COUNT(*) AS n FROM users");
    QueryResult res = conn.getCurrentQueryResult();
    if (res != null) {
      System.out.println("users=" + res.getData()[0][0]);
    } else {
      System.out.println("err=" + conn.getErrorMessage());
    }
    conn.close();
  }
}
`;
    // Default server mode (enableClientSqlWasm omitted): does NOT invoke WASM
    const serverModeResponse = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 1,
      source: javaSource,
    });
    expect(serverModeResponse.kind).toBe("java:run:result");
    if (serverModeResponse.kind === "java:run:result") {
      expect(serverModeResponse.result.compiled).toBe(true);
      expect(serverModeResponse.result.stdout.trim()).toMatch(/^err=/);
    }

    // Static mode (enableClientSqlWasm: true): executes against client SQLite-WASM
    const staticModeResponse = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId: 2,
      source: javaSource,
      enableClientSqlWasm: true,
    });

    expect(staticModeResponse.kind).toBe("java:run:result");
    if (staticModeResponse.kind === "java:run:result") {
      expect(staticModeResponse.result.compiled).toBe(true);
      expect(staticModeResponse.result.exitStatus).toBe("ok");
      expect(staticModeResponse.result.stdout.trim()).toBe("users=7");
    }
  });

  it("isolates every @Test method in multi-test java:junit suites with DatabaseConnector (fresh DB per test)", async () => {
    const junitSource = `
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

public class DbTests {
  @Test
  public void firstTestMutatesAndClosesDb() {
    DatabaseConnector conn = new DatabaseConnector("local", 0, "demo", "", "");
    conn.executeStatement("DELETE FROM items");
    conn.executeStatement("SELECT COUNT(*) AS cnt FROM items");
    QueryResult res = conn.getCurrentQueryResult();
    assertNotNull(res);
    assertEquals("0", res.getData()[0][0]);
    conn.close();
  }

  @Test
  public void secondTestGetsFreshUnmutatedSeed() {
    DatabaseConnector conn = new DatabaseConnector("local", 0, "demo", "", "");
    conn.executeStatement("SELECT COUNT(*) AS cnt FROM items");
    QueryResult res = conn.getCurrentQueryResult();
    assertNotNull(res);
    assertEquals("2", res.getData()[0][0]);
    conn.close();
  }
}
`;
    const response = await executeJavaRequestAsync({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:junit",
      requestId: 3,
      source: junitSource,
      enableClientSqlWasm: true,
      databaseSeedSql:
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'A'), (2, 'B');",
    });

    expect(response.kind).toBe("java:junit:result");
    if (response.kind === "java:junit:result") {
      expect(response.report.compiled).toBe(true);
      expect(response.report.total).toBe(2);
      expect(response.report.passed).toBe(2);
      expect(response.report.failed).toBe(0);
    }
  });
});
