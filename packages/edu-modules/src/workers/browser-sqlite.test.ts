import { afterEach, describe, expect, it } from "vitest";
import {
  JAVA_STARTER_EXAMPLES,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "../java/examples.js";
import {
  BrowserSqliteSession,
  createBrowserSqliteJavaDatabasePort,
} from "./browser-sqlite.js";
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
    const port = await createBrowserSqliteJavaDatabasePort({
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
      port.close?.();
    }
  });

  it("supports INSERT/UPDATE/DELETE mutations, reflects them in live snapshot, and resets cleanly", async () => {
    const port = await createBrowserSqliteJavaDatabasePort({
      schemaSql: SCHOOL_SCHEMA_SQL,
      seedSql: SCHOOL_SEED_SQL,
    });

    try {
      const initialSnap = port.captureSnapshot();
      expect(initialSnap.mutated).toBe(false);
      expect(initialSnap.schema.tables.map((t) => t.name)).toEqual(["posts", "users"]);
      expect(initialSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(3);

      const ins = port.executeStatement(
        "INSERT INTO users (id, username, nickname, grade) VALUES (4, 'konrad_z', NULL, 11)",
      );
      expect(ins.ok).toBe(true);
      expect(ins.data).toEqual([]);

      const afterInsertSnap = port.captureSnapshot();
      expect(afterInsertSnap.mutated).toBe(true);
      expect(afterInsertSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(4);

      const check = port.executeStatement("SELECT username, nickname FROM users WHERE id = 4");
      expect(check.ok).toBe(true);
      expect(check.data).toEqual([["konrad_z", null]]);

      port.reset();
      const resetSnap = port.captureSnapshot();
      expect(resetSnap.mutated).toBe(false);
      expect(resetSnap.tables.find((t) => t.name === "users")?.totalRowCount).toBe(3);
    } finally {
      port.close?.();
    }
  });

  it("blocks dangerous SQLite statements, functions, recursive CTEs, and multi-statements", async () => {
    const port = await createBrowserSqliteJavaDatabasePort({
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
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT * FROM c",
        "SELECT load_extension('evil.so')",
        "SELECT sqlite_compileoption_get(0)",
        "SELECT sqlite_compileoption_used('ENABLE_FTS5')",
        "SELECT sqlite_log(0, 'x')",
        "SELECT fts3_tokenizer('simple')",
      ]) {
        const res = port.executeStatement(badSql);
        expect(res.ok, `SQL must be blocked: ${badSql}`).toBe(false);
        expect(res.errorMessage).toMatch(/Sicherheitsgründen/i);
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
    } finally {
      port.close?.();
    }
  });

  it("enforces readOnlyAfterSeed, maxRows truncation, and close() lifecycle cleanly", async () => {
    const port = await createBrowserSqliteJavaDatabasePort({
      schemaSql: "CREATE TABLE nums (n INTEGER PRIMARY KEY);",
      seedSql: Array.from({ length: 20 }, (_, i) => `INSERT INTO nums VALUES (${i + 1});`).join("\n"),
      readOnlyAfterSeed: true,
      maxRows: 4,
    });

    const selectRes = port.executeStatement("SELECT n FROM nums ORDER BY n ASC");
    expect(selectRes.ok).toBe(true);
    expect(selectRes.data).toEqual([["1"], ["2"], ["3"], ["4"]]);

    const insertBlocked = port.executeStatement("INSERT INTO nums VALUES (99)");
    expect(insertBlocked.ok).toBe(false);
    expect(insertBlocked.errorMessage).toMatch(/schreibgeschützt/i);

    const dropBlocked = port.executeStatement("DROP TABLE nums");
    expect(dropBlocked.ok).toBe(false);
    expect(dropBlocked.errorMessage).toMatch(/schreibgeschützt/i);

    port.close?.();
    const afterClose = port.executeStatement("SELECT COUNT(*) FROM nums");
    expect(afterClose.ok).toBe(false);
    expect(afterClose.errorMessage).toBe("Datenbankverbindung ist bereits geschlossen.");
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
});
