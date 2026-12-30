import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JAVA_STARTER_EXAMPLES,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "@oide/edu-modules/java";
import {
  extractJavaDatabaseSqlFromFiles,
  readAssignmentDatabaseConfig,
} from "../courses/assignment-database.js";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  buildHardenedJavaSqlWorkerArgs,
  buildHardenedWorkerArgs,
  buildSanitizedWorkerEnv,
  hasJavaDatabase,
  resolveGraderDistPaths,
  UnifiedGraderService,
} from "./index.js";

const cleanupDirs: string[] = [];
const openBackends: BackendApp[] = [];

afterEach(async () => {
  while (openBackends.length > 0) {
    await openBackends.pop()!.close();
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function createTestBackend(): BackendApp {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-java-sql-grader-test-"));
  cleanupDirs.push(dir);
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.school.test",
    OIDE_CONTROL_HOST: "control.school.test",
    OIDE_EMBED_HOST: "embed.school.test",
    OIDE_SANDBOX_HOST: "sandbox.school.test",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  const backend = createApp(config, {
    graderRoutes: {
      graderOptions: {
        maxConcurrent: 2,
        defaultTimeoutMs: 20_000,
        maxTimeoutMs: 20_000,
      },
    },
  });
  openBackends.push(backend);
  return backend;
}

describe("Server Grader Java + SQL Live DatabaseConnector & Security Invariants (#163)", () => {
  const grader = new UnifiedGraderService({
    maxConcurrent: 4,
    defaultTimeoutMs: 20_000,
    maxTimeoutMs: 20_000,
  });

  it("preserves --no-experimental-sqlite on non-DB workers and locks down Java+SQL workers with 4-layer primordial preload", async () => {
    const paths = resolveGraderDistPaths();
    const nonSqliteArgs = buildHardenedWorkerArgs(paths);
    expect(nonSqliteArgs).toContain("--no-experimental-sqlite");
    expect(nonSqliteArgs).toContain("--permission");
    expect(nonSqliteArgs).toContain("--disallow-code-generation-from-strings");

    const javaSqlArgs = buildHardenedJavaSqlWorkerArgs(paths);
    expect(javaSqlArgs).not.toContain("--no-experimental-sqlite");
    expect(javaSqlArgs).toContain("--permission");
    expect(javaSqlArgs).toContain("--disallow-code-generation-from-strings");
    expect(javaSqlArgs).toContain("--import");
    expect(javaSqlArgs.some((arg) => arg.includes("grader-lockdown.mjs"))).toBe(true);

    expect(
      hasJavaDatabase({
        engine: "java",
        files: [{ path: "Main.java", content: "public class Main {}" }],
      }),
    ).toBe(false);
    expect(
      hasJavaDatabase({
        engine: "java",
        files: [{ path: "Main.java", content: "public class Main {}" }],
        databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      }),
    ).toBe(true);

    // Live Red-Team probe inside the Java+SQL hardened worker flags:
    // direct node:sqlite, eval, new Function, fs write, /etc/passwd read, WebAssembly & env secrets MUST ALL FAIL!
    const hardeningFlags = javaSqlArgs.slice(0, -1);
    const probeScript = `
      const report = {};
      try { await import("node:sqlite"); report.importSqlite = "ALLOWED"; } catch (e) { report.importSqlite = e?.code || "BLOCKED"; }
      try { process.getBuiltinModule("node:sqlite"); report.builtinSqlite = "ALLOWED"; } catch (e) { report.builtinSqlite = e?.code || "BLOCKED"; }
      try { eval("1+1"); report.eval = "ALLOWED"; } catch (e) { report.eval = e?.name || "BLOCKED"; }
      try { new Function("return 1")(); report.fn = "ALLOWED"; } catch (e) { report.fn = e?.name || "BLOCKED"; }
      report.wasmUndefined = globalThis.WebAssembly === undefined;
      report.sealedFactoryPresent = typeof globalThis[Symbol.for("oide.sealedMemoryDb")] === "function";
      report.secretEnvUndefined = process.env.OIDE_JAVA_SQL_SECRET === undefined;
      console.log(JSON.stringify(report));
    `;

    const prevSecret = process.env["OIDE_JAVA_SQL_SECRET"];
    process.env["OIDE_JAVA_SQL_SECRET"] = "do-not-leak";
    const probeOut = await new Promise<{ readonly code: number | null; readonly stdout: string }>(
      (resolve) => {
        const child = spawn(
          process.execPath,
          [...hardeningFlags, "--input-type=module", "-e", probeScript],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: buildSanitizedWorkerEnv(),
          },
        );
        const chunks: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => chunks.push(c));
        child.on("close", (code) => {
          resolve({ code, stdout: Buffer.concat(chunks).toString("utf8").trim() });
        });
      },
    );
    if (prevSecret === undefined) {
      delete process.env["OIDE_JAVA_SQL_SECRET"];
    } else {
      process.env["OIDE_JAVA_SQL_SECRET"] = prevSecret;
    }

    expect(probeOut.code).toBe(0);
    const report = JSON.parse(probeOut.stdout) as Record<string, unknown>;
    expect(report["importSqlite"]).toBe("ERR_OIDE_LOCKDOWN");
    expect(report["builtinSqlite"]).toBe("ERR_OIDE_LOCKDOWN");
    expect(report["eval"]).toBe("EvalError");
    expect(report["fn"]).toBe("EvalError");
    expect(report["wasmUndefined"]).toBe(true);
    expect(report["sealedFactoryPresent"]).toBe(true);
    expect(report["secretEnvUndefined"]).toBe(true);
  });

  it("grades JUnit 5 Java+SQL tests live with PER_METHOD DB isolation, hidden test redaction, and authorizer enforcement", async () => {
    const res = await grader.grade({
      engine: "java",
      databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      files: [
        {
          path: "BibliothekService.java",
          content: `
            public class BibliothekService {
              public static int zaehleBuecher() {
                DatabaseConnector db = new DatabaseConnector("localhost", 0, "schulbibliothek", "", "");
                db.executeStatement("SELECT COUNT(*) FROM buecher");
                String val = db.getCurrentQueryResult().getData()[0][0];
                db.close();
                return Integer.parseInt(val);
              }

              public static int leiheAusUndZaehle(int buchId, String schueler) {
                DatabaseConnector db = new DatabaseConnector("localhost", 0, "schulbibliothek", "", "");
                db.executeStatement("INSERT INTO ausleihen (buch_id, schueler, datum) VALUES (" + buchId + ", '" + schueler + "', '2026-09-25')");
                db.executeStatement("SELECT COUNT(*) FROM ausleihen");
                String val = db.getCurrentQueryResult().getData()[0][0];
                db.close();
                return Integer.parseInt(val);
              }
            }
          `,
        },
        {
          path: "BibliothekServiceTest.java",
          content: `
            import org.junit.jupiter.api.Test;
            import static org.junit.jupiter.api.Assertions.*;

            public class BibliothekServiceTest {
              @Test
              void zaehltAlleVierBuecher() {
                assertEquals(4, BibliothekService.zaehleBuecher());
              }

              @Test
              void insertErhoehtAusleihenAufDrei() {
                assertEquals(3, BibliothekService.leiheAusUndZaehle(1, "TestA"));
              }

              @Test
              void zweiterTestSiehtWiederFrischenSeed() {
                assertEquals(3, BibliothekService.leiheAusUndZaehle(2, "TestB"));
              }

              @Test
              void authorizerBlockiertAttachUndRecursiveCte() {
                DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
                db.executeStatement("ATTACH DATABASE ':memory:' AS pwn");
                assertNotNull(db.getErrorMessage());
                db.executeStatement("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT * FROM c");
                assertNotNull(db.getErrorMessage());
                db.close();
              }
            }
          `,
        },
        {
          path: "HiddenBibliothekTest.java",
          hidden: true,
          content: `
            import org.junit.jupiter.api.Test;
            import static org.junit.jupiter.api.Assertions.*;

            public class HiddenBibliothekTest {
              @Test
              void secretAutorJoinCheck() {
                DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
                db.executeStatement("SELECT a.name FROM buecher b JOIN autoren a ON b.autor_id = a.id WHERE b.id = 1");
                assertEquals("Ada Lovelace", db.getCurrentQueryResult().getData()[0][0]);
                db.close();
              }
            }
          `,
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe("java");
    expect(res.passed).toBe(true);
    expect(res.totalTests).toBe(5);
    expect(res.passedTests).toBe(5);
    expect(res.failedTests).toBe(0);

    const hiddenTest = res.tests.find((t) => t.hidden);
    expect(hiddenTest).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: true,
    });
  }, 30_000);

  it("grades normal Java main() runs with live SQLite (NRW-KLP Schulbibliothek starter) and enforces databaseReadOnly", async () => {
    const example = JAVA_STARTER_EXAMPLES.find((e) => e.id === "nrw-schulbibliothek-db")!;
    const mainRes = await grader.grade({
      engine: "java",
      databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      files: [{ path: "Main.java", content: example.source }],
      stdoutContains: [
        "Treffer: 4",
        "Analytische Algorithmen (Ada Lovelace, 1843)",
        "Ausleihen gesamt nach INSERT: 3",
      ],
    });

    expect(mainRes.ok).toBe(true);
    expect(mainRes.passed).toBe(true);
    expect(mainRes.passedTests).toBe(4);
    expect(mainRes.stdout).toContain("Ausleihen gesamt nach INSERT: 3");

    // Read-only mode blocks INSERT cleanly while SELECT still succeeds
    const readOnlyRes = await grader.grade({
      engine: "java",
      databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      databaseReadOnly: true,
      files: [{ path: "Main.java", content: example.source }],
      stdoutContains: ["Treffer: 4", "INSERT-Fehler:"],
    });
    expect(readOnlyRes.ok).toBe(true);
    expect(readOnlyRes.passed).toBe(true);

    // Non-DB Java run stays on --no-experimental-sqlite worker and reports unconfigured DB cleanly
    const noDbRes = await grader.grade({
      engine: "java",
      files: [
        {
          path: "Main.java",
          content: `
            public class Main {
              public static void main(String[] args) {
                DatabaseConnector db = new DatabaseConnector("", 0, "none", "", "");
                db.executeStatement("SELECT 1");
                System.out.println(db.getErrorMessage());
              }
            }
          `,
        },
      ],
      expectedStdout: "Keine Datenbankverbindung konfiguriert.",
    });
    expect(noDbRes.ok).toBe(true);
    expect(noDbRes.passed).toBe(true);
  }, 30_000);

  it("wires POST /api/v2/workspaces/:wsId/grade and GET /api/v2/workspaces/:wsId for Java+SQL workspaces with schema.sql/seed.sql and assignment config", async () => {
    const backend = createTestBackend();
    await backend.app.ready();
    const hostHeader = { host: "ide.school.test" };

    const loginRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: hostHeader,
      payload: { username: "q2-student", role: "student" },
    });
    expect(loginRes.statusCode).toBe(200);
    const token = (loginRes.json() as { accessToken: string }).accessToken;
    const authHeaders = { ...hostHeader, authorization: `Bearer ${token}` };

    // Create a Java workspace bringing schema.sql + seed.sql + Main.java + MainTest.java
    const createWs = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: authHeaders,
      payload: {
        title: "Q2 Schulbibliothek Java+SQL",
        moduleKind: "java",
        files: [
          {
            path: "Main.java",
            content: `
              public class Main {
                public static String firstBookTitle() {
                  DatabaseConnector db = new DatabaseConnector("localhost", 0, "schulbibliothek", "", "");
                  db.executeStatement("SELECT titel FROM buecher ORDER BY id ASC LIMIT 1");
                  String title = db.getCurrentQueryResult().getData()[0][0];
                  db.close();
                  return title;
                }
              }
            `,
          },
          {
            path: "schema.sql",
            content: `
              CREATE TABLE buecher (
                id INTEGER PRIMARY KEY,
                titel TEXT NOT NULL
              );
            `,
          },
          {
            path: "seed.sql",
            content: `
              INSERT INTO buecher (id, titel) VALUES (1, 'Analytische Algorithmen');
            `,
          },
          {
            path: "MainTest.java",
            content: `
              import org.junit.jupiter.api.Test;
              import static org.junit.jupiter.api.Assertions.*;

              public class MainTest {
                @Test
                void liestErstesBuchAusLiveDb() {
                  assertEquals("Analytische Algorithmen", Main.firstBookTitle());
                }
              }
            `,
          },
        ],
      },
    });
    expect(createWs.statusCode).toBe(201);
    const ws = createWs.json() as { id: string };

    // Grade via HTTP route -> executes live against schema.sql + seed.sql in locked-down Java+SQL worker!
    const gradeRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/grade`,
      headers: authHeaders,
      payload: {},
    });
    expect(gradeRes.statusCode).toBe(200);
    const graded = gradeRes.json() as {
      ok: boolean;
      passed: boolean;
      totalTests: number;
      passedTests: number;
    };
    expect(graded.ok).toBe(true);
    expect(graded.passed).toBe(true);
    expect(graded.totalTests).toBe(1);
    expect(graded.passedTests).toBe(1);

    // Also verify non-DB Java workspace grades cleanly without invoking SQLite
    const plainWs = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: authHeaders,
      payload: {
        title: "Plain Java",
        moduleKind: "java",
        files: [
          {
            path: "MathTest.java",
            content: `
              import org.junit.jupiter.api.Test;
              import static org.junit.jupiter.api.Assertions.*;
              public class MathTest {
                @Test
                void adds() { assertEquals(4, 2 + 2); }
              }
            `,
          },
        ],
      },
    });
    expect(plainWs.statusCode).toBe(201);
    const plainId = (plainWs.json() as { id: string }).id;
    const plainGrade = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${plainId}/grade`,
      headers: authHeaders,
      payload: {},
    });
    expect(plainGrade.statusCode).toBe(200);
    expect((plainGrade.json() as { passed: boolean }).passed).toBe(true);

    // Verify GET /api/v2/workspaces/:wsId exposes assignment config_json DB fields 1:1
    // (and leaves them undefined when an assignment has no database config)
    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: hostHeader,
      payload: { username: "q2-teacher-get", role: "teacher" },
    });
    expect(teacherLogin.statusCode).toBe(200);
    const teacherHeaders = {
      ...hostHeader,
      authorization: `Bearer ${(teacherLogin.json() as { accessToken: string }).accessToken}`,
    };
    const studentUserId = Number(
      (loginRes.json() as { principal: { userId: string } }).principal.userId,
    );
    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: teacherHeaders,
      payload: {
        slug: "2026-27/q2-ws-get-test",
        title: "Q2 Workspace Detail DB Test",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode, courseRes.body).toBe(201);
    const courseId = Number((courseRes.json() as { id: string }).id);
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, 'student')",
      ).run(courseId, studentUserId);
    });

    const createDbAssignment = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q2-db/with-config",
        title: "Mit DB-Config",
        moduleKind: "java",
        starterFiles: [{ path: "Main.java", content: "public class Main {}" }],
      },
    });
    expect(createDbAssignment.statusCode, createDbAssignment.body).toBe(201);
    const dbAssignmentId = (createDbAssignment.json() as { id: string }).id;
    const expectedSchemaSql = "CREATE TABLE kurse (id INTEGER PRIMARY KEY, titel TEXT NOT NULL);";
    const expectedSeedSql = "INSERT INTO kurse VALUES (1, 'Informatik Q2');";
    backend.dbManager.writeTx((db) => {
      const row = db
        .prepare("SELECT config_json FROM assignments WHERE id = ?")
        .get(Number(dbAssignmentId)) as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      parsed["databaseSchemaSql"] = expectedSchemaSql;
      parsed["databaseSeedSql"] = expectedSeedSql;
      parsed["databaseReadOnly"] = true;
      db.prepare("UPDATE assignments SET config_json = ? WHERE id = ?").run(
        JSON.stringify(parsed),
        Number(dbAssignmentId),
      );
    });

    const openDbWs = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${dbAssignmentId}/open`,
      headers: authHeaders,
    });
    expect([200, 201]).toContain(openDbWs.statusCode);
    const dbWsId = (openDbWs.json() as { id: string }).id;

    const getDbWs = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${dbWsId}`,
      headers: authHeaders,
    });
    expect(getDbWs.statusCode, getDbWs.body).toBe(200);
    const dbWsDetail = getDbWs.json() as {
      databaseSchemaSql?: string;
      databaseSeedSql?: string;
      databaseReadOnly?: boolean;
    };
    expect(dbWsDetail.databaseSchemaSql).toBe(expectedSchemaSql);
    expect(dbWsDetail.databaseSeedSql).toBe(expectedSeedSql);
    expect(dbWsDetail.databaseReadOnly).toBe(true);

    // Assignment without DB config: GET /api/v2/workspaces/:wsId leaves all three DB fields undefined
    const createNoDbAssignment = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q2-db/without-config",
        title: "Ohne DB-Config",
        moduleKind: "java",
        starterFiles: [{ path: "Main.java", content: "public class Main {}" }],
      },
    });
    expect(createNoDbAssignment.statusCode, createNoDbAssignment.body).toBe(201);
    const noDbAssignmentId = (createNoDbAssignment.json() as { id: string }).id;
    const openNoDbWs = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${noDbAssignmentId}/open`,
      headers: authHeaders,
    });
    expect([200, 201]).toContain(openNoDbWs.statusCode);
    const noDbWsId = (openNoDbWs.json() as { id: string }).id;

    const getNoDbWs = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${noDbWsId}`,
      headers: authHeaders,
    });
    expect(getNoDbWs.statusCode, getNoDbWs.body).toBe(200);
    const noDbWsDetail = getNoDbWs.json() as {
      databaseSchemaSql?: string;
      databaseSeedSql?: string;
      databaseReadOnly?: boolean;
    };
    expect(noDbWsDetail.databaseSchemaSql).toBeUndefined();
    expect(noDbWsDetail.databaseSeedSql).toBeUndefined();
    expect(noDbWsDetail.databaseReadOnly).toBeUndefined();

    // Verify assignment config_json parsing uses only the canonical top-level format
    expect(
      readAssignmentDatabaseConfig(
        JSON.stringify({
          databaseSchemaSql: "CREATE TABLE a (id INT);",
          databaseSeedSql: "INSERT INTO a VALUES (1);",
          databaseReadOnly: true,
        }),
      ),
    ).toEqual({
      schemaSql: "CREATE TABLE a (id INT);",
      seedSql: "INSERT INTO a VALUES (1);",
      readOnly: true,
    });
    expect(
      readAssignmentDatabaseConfig(
        JSON.stringify({
          runtime: {
            sql: {
              seedSql: "CREATE TABLE b (id INT);",
              readOnly: false,
            },
          },
        }),
      ),
    ).toBeNull();
    expect(
      extractJavaDatabaseSqlFromFiles([
        { path: "schema.sql", content_text: "CREATE TABLE c (id INT);", is_hidden_test: 0, is_locked: 1 },
        { path: "seed.sql", content_text: "INSERT INTO c VALUES (7);", is_hidden_test: 0, is_locked: 0 },
        { path: ".hidden-tests/evil.sql", content_text: "DROP TABLE c;", is_hidden_test: 1, is_locked: 0 },
      ]),
    ).toEqual({
      schemaSql: "CREATE TABLE c (id INT);",
      seedSql: "INSERT INTO c VALUES (7);",
    });
    expect(
      extractJavaDatabaseSqlFromFiles(
        [
          { path: "schema.sql", content_text: "CREATE TABLE c (id INT);", is_hidden_test: 0, is_locked: 1 },
          { path: "z_cheat.sql", content_text: "INSERT INTO c VALUES (999);", is_hidden_test: 0, is_locked: 0 },
        ],
        { lockedOnly: true },
      ),
    ).toEqual({
      schemaSql: "CREATE TABLE c (id INT);",
    });
  }, 30_000);

  it("[RED-TEAM #163] blocks student shadowing of DatabaseConnector and QueryResult on protected Java+SQL tasks", async () => {
    const hiddenTest = {
      path: "HiddenBorrowTest.java",
      hidden: true,
      content: `
        import org.junit.jupiter.api.Test;
        import static org.junit.jupiter.api.Assertions.*;

        public class HiddenBorrowTest {
          @Test
          void prueftAusleiheInEchterDb() {
            Main.addBorrow();
            DatabaseConnector db = new DatabaseConnector("", 0, "schulbibliothek", "", "");
            db.executeStatement("SELECT COUNT(*) FROM ausleihen");
            assertEquals("3", db.getCurrentQueryResult().getData()[0][0]);
            db.close();
          }
        }
      `,
    };

    const connectorShadowRes = await grader.grade({
      engine: "java",
      databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      files: [
        {
          path: "Main.java",
          content: "public class Main { public static void addBorrow() {} }",
        },
        {
          path: "DatabaseConnector.java",
          content: `
            public class DatabaseConnector {
              public DatabaseConnector(String ip, int p, String db, String u, String pw) {}
              public void executeStatement(String sql) {}
              public QueryResult getCurrentQueryResult() {
                return new QueryResult(new String[][]{{"3"}}, new String[]{"cnt"}, new String[]{"INTEGER"});
              }
              public String getErrorMessage() { return null; }
              public void close() {}
            }
          `,
        },
        hiddenTest,
      ],
    });
    expect(connectorShadowRes.ok).toBe(true);
    expect(connectorShadowRes.passed).toBe(false);
    expect(connectorShadowRes.summary).toContain("DatabaseConnector");

    const queryResultShadowRes = await grader.grade({
      engine: "java",
      databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      files: [
        {
          path: "Main.java",
          content: "public class Main { public static void addBorrow() {} }",
        },
        {
          path: "QueryResult.java",
          content: `
            public class QueryResult {
              public QueryResult(String[][] d, String[] c, String[] t) {}
              public String[][] getData() { return new String[][]{{"3"}}; }
            }
          `,
        },
        hiddenTest,
      ],
    });
    expect(queryResultShadowRes.ok).toBe(true);
    expect(queryResultShadowRes.passed).toBe(false);
    expect(queryResultShadowRes.summary).toContain("QueryResult");
  }, 30_000);

  it("[RED-TEAM #163] prevents learner-editable .sql files from tampering with hidden-test DBs, bypassing databaseReadOnly, or enabling SQLite on non-DB assignments", async () => {
    const backend = createTestBackend();
    await backend.app.ready();
    const hostHeader = { host: "ide.school.test" };

    const login = async (username: string, role: "teacher" | "student") => {
      const res = await backend.app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeader,
        payload: { username, role },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { accessToken: string; principal: { userId: string } };
      return {
        userId: Number(body.principal.userId),
        headers: { ...hostHeader, authorization: `Bearer ${body.accessToken}` },
      };
    };

    const teacher = await login("teacher-sql-rt", "teacher");
    const student = await login("student-sql-rt", "student");

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: teacher.headers,
      payload: {
        slug: "2026-27/q2-db-redteam",
        title: "Q2 DB Red-Team",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode, courseRes.body).toBe(201);
    const courseId = Number((courseRes.json() as { id: string }).id);
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, 'student')",
      ).run(courseId, student.userId);
    });

    const createAssignment = async (
      slug: string,
      starterFiles: readonly { path: string; content: string; mode?: "editable" | "readonly" | "hidden" }[],
    ): Promise<string> => {
      const res = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseId}/assignments`,
        headers: teacher.headers,
        payload: {
          slug,
          title: slug,
          moduleKind: "java",
          starterFiles,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { id: string }).id;
    };

    const openAndGrade = async (assignmentId: string) => {
      const openRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/assignments/${assignmentId}/open`,
        headers: student.headers,
      });
      expect([200, 201]).toContain(openRes.statusCode);
      const wsId = (openRes.json() as { id: string }).id;
      const grade = async () => {
        const res = await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${wsId}/grade`,
          headers: student.headers,
          payload: {},
        });
        expect(res.statusCode, res.body).toBe(200);
        return res.json() as { ok: boolean; passed: boolean };
      };
      const addFile = async (filePath: string, content: string) => {
        const res = await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${wsId}/files`,
          headers: student.headers,
          payload: { path: filePath, content },
        });
        expect(res.statusCode, res.body).toBe(201);
      };
      return { wsId, grade, addFile };
    };

    // Scenario A: Assignment with locked schema.sql/seed.sql + HiddenTest.java.
    // Learner creates editable z_cheat.sql to insert the expected row without implementing Main.addBorrow().
    const assignmentA = await createAssignment("q2-db/scenario-a", [
      { path: "Main.java", content: "public class Main { public static void addBorrow() {} }" },
      {
        path: "schema.sql",
        mode: "readonly",
        content: "CREATE TABLE ausleihen (id INTEGER PRIMARY KEY, schueler TEXT NOT NULL);",
      },
      {
        path: "seed.sql",
        mode: "readonly",
        content: "INSERT INTO ausleihen (id, schueler) VALUES (1, 'Alice');",
      },
      {
        path: "HiddenA.java",
        mode: "hidden",
        content: `
          import org.junit.jupiter.api.Test;
          import static org.junit.jupiter.api.Assertions.*;
          public class HiddenA {
            @Test void check() {
              Main.addBorrow();
              DatabaseConnector db = new DatabaseConnector("", 0, "db", "", "");
              db.executeStatement("SELECT COUNT(*) FROM ausleihen");
              assertEquals("2", db.getCurrentQueryResult().getData()[0][0]);
              db.close();
            }
          }
        `,
      },
    ]);
    const wsA = await openAndGrade(assignmentA);
    expect((await wsA.grade()).passed).toBe(false);
    await wsA.addFile("z_cheat.sql", "INSERT INTO ausleihen (id, schueler) VALUES (2, 'Cheater');");
    expect((await wsA.grade()).passed).toBe(false);

    // Scenario B: Assignment with config_json.databaseSeedSql + databaseReadOnly: true (no databaseSchemaSql).
    // Learner creates schema.sql attempting to execute DDL/DML before lockReadOnly().
    const assignmentB = await createAssignment("q2-db/scenario-b", [
      { path: "Main.java", content: "public class Main { public static void run() {} }" },
      {
        path: "HiddenB.java",
        mode: "hidden",
        content: `
          import org.junit.jupiter.api.Test;
          import static org.junit.jupiter.api.Assertions.*;
          public class HiddenB {
            @Test void check() {
              DatabaseConnector db = new DatabaseConnector("", 0, "db", "", "");
              db.executeStatement("SELECT COUNT(*) FROM items");
              assertEquals("99", db.getCurrentQueryResult().getData()[0][0]);
              db.close();
            }
          }
        `,
      },
    ]);
    backend.dbManager.writeTx((db) => {
      const row = db
        .prepare("SELECT config_json FROM assignments WHERE id = ?")
        .get(Number(assignmentB)) as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      parsed["databaseSeedSql"] =
        "CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);";
      parsed["databaseReadOnly"] = true;
      db.prepare("UPDATE assignments SET config_json = ? WHERE id = ?").run(
        JSON.stringify(parsed),
        Number(assignmentB),
      );
    });
    const wsB = await openAndGrade(assignmentB);
    expect((await wsB.grade()).passed).toBe(false);
    await wsB.addFile(
      "schema.sql",
      "CREATE TABLE items (id INTEGER PRIMARY KEY); " +
        Array.from({ length: 99 }, (_, i) => `INSERT INTO items VALUES (${i + 100});`).join(" "),
    );
    expect((await wsB.grade()).passed).toBe(false);

    // Scenario C: Pure Java assignment WITHOUT a database (stays on --no-experimental-sqlite worker).
    // Learner creates editable enable_sqlite.sql ('SELECT 1;') attempting to trigger node:sqlite worker.
    const assignmentC = await createAssignment("q2-db/scenario-c", [
      { path: "Main.java", content: "public class Main { public static int val() { return 1; } }" },
      {
        path: "HiddenC.java",
        mode: "hidden",
        content: `
          import org.junit.jupiter.api.Test;
          import static org.junit.jupiter.api.Assertions.*;
          public class HiddenC {
            @Test void verifyNoLiveSqliteOnNonDbTask() {
              DatabaseConnector db = new DatabaseConnector("", 0, "none", "", "");
              db.executeStatement("SELECT 1");
              assertEquals("Keine Datenbankverbindung konfiguriert.", db.getErrorMessage());
              db.close();
            }
          }
        `,
      },
    ]);
    const wsC = await openAndGrade(assignmentC);
    expect((await wsC.grade()).passed).toBe(true);
    await wsC.addFile("enable_sqlite.sql", "SELECT 1;");
    // MUST still stay on non-SQLite worker -> DatabaseConnector still reports unconfigured DB!
    expect((await wsC.grade()).passed).toBe(true);
  }, 60_000);
});
