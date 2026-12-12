import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getAutomataPreset } from "@oide/edu-modules/automata";
import { getBlocksPreset } from "@oide/edu-modules/blocks";
import { createApp, type BackendApp, type CreateAppOverrides } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  buildHardenedWorkerArgs,
  buildSanitizedWorkerEnv,
  resolveGraderDistPaths,
  UnifiedGraderService,
} from "./index.js";

function createTestBackend(
  overrides?: CreateAppOverrides,
): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-grader-route-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.school.test",
    OIDE_CONTROL_HOST: "control.school.test",
    OIDE_EMBED_HOST: "embed.school.test",
    OIDE_SANDBOX_HOST: "sandbox.school.test",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config, overrides), dir };
}

interface ProbeOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Spawns a real Node 26 child process using the EXACT `buildHardenedWorkerArgs()` flags
 * (replacing only the final worker entry path with `--input-type=module -e <script>`)
 * and `buildSanitizedWorkerEnv()`.
 */
function runHardenedNodeProbe(
  script: string,
  extraParentEnv?: Record<string, string>,
): Promise<ProbeOutcome> {
  const paths = resolveGraderDistPaths();
  const fullArgs = buildHardenedWorkerArgs(paths);
  // Strip only the trailing workerEntryPath so EVERY hardening flag is 100% identical
  const hardeningFlags = fullArgs.slice(0, -1);

  const prevValues = new Map<string, string | undefined>();
  if (extraParentEnv !== undefined) {
    for (const [k, v] of Object.entries(extraParentEnv)) {
      prevValues.set(k, process.env[k]);
      process.env[k] = v;
    }
  }

  const sanitizedEnv = buildSanitizedWorkerEnv();

  return new Promise<ProbeOutcome>((resolve) => {
    const child = spawn(
      process.execPath,
      [...hardeningFlags, "--input-type=module", "-e", script],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: sanitizedEnv,
      },
    );

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("close", (code) => {
      for (const [k, prev] of prevValues.entries()) {
        if (prev === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev;
        }
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8").trim(),
        stderr: Buffer.concat(err).toString("utf8").trim(),
      });
    });
  });
}

describe("1. Live Node-26 3-Ring Red-Team Security Probes", () => {
  it("blocks node:sqlite dynamic import, process.getBuiltinModule, eval, new Function, fs write, /etc/passwd read, and parent env secrets", async () => {
    const probeScript = `
      import fs from "node:fs";

      const report = {};

      // 1. Dynamic import("node:sqlite") must fail (--no-experimental-sqlite)
      try {
        await import("node:sqlite");
        report.sqliteImport = "ALLOWED";
      } catch (e) {
        report.sqliteImport = e?.code || e?.message || "BLOCKED";
      }

      // 2. process.getBuiltinModule("node:sqlite") must return undefined (--no-experimental-sqlite)
      report.sqliteBuiltin = typeof process.getBuiltinModule === "function"
        ? String(process.getBuiltinModule("node:sqlite"))
        : "NO_FN";

      // 3. eval("1+1") must fail (--disallow-code-generation-from-strings)
      try {
        eval("1+1");
        report.evalResult = "ALLOWED";
      } catch (e) {
        report.evalResult = e?.name || "BLOCKED";
      }

      // 4. new Function("return 1") must fail (--disallow-code-generation-from-strings)
      try {
        new Function("return 1")();
        report.newFunctionResult = "ALLOWED";
      } catch (e) {
        report.newFunctionResult = e?.name || "BLOCKED";
      }

      // 5. fs.writeFileSync("/tmp/pwned", "x") must fail (--permission, 0 --allow-fs-write)
      try {
        fs.writeFileSync("/tmp/pwned", "x");
        report.fsWrite = "ALLOWED";
      } catch (e) {
        report.fsWrite = e?.code || "BLOCKED";
      }

      // 6. fs.readFileSync("/etc/passwd") must fail (--permission, outside --allow-fs-read)
      try {
        fs.readFileSync("/etc/passwd", "utf8");
        report.fsReadEtcPasswd = "ALLOWED";
      } catch (e) {
        report.fsReadEtcPasswd = e?.code || "BLOCKED";
      }

      // 7. Parent secret env var must NOT be inherited
      report.secretEnv = process.env.OIDE_SECRET_TEST === undefined ? "UNDEFINED" : "LEAKED";

      console.log(JSON.stringify(report));
    `;

    const res = await runHardenedNodeProbe(probeScript, {
      OIDE_SECRET_TEST: "super-secret-master-key-do-not-leak",
    });

    expect(res.exitCode).toBe(0);
    const report = JSON.parse(res.stdout) as Record<string, string>;

    expect(report["sqliteImport"]).not.toBe("ALLOWED");
    expect(report["sqliteBuiltin"]).toBe("undefined");
    expect(report["evalResult"]).toBe("EvalError");
    expect(report["newFunctionResult"]).toBe("EvalError");
    expect(report["fsWrite"]).toBe("ERR_ACCESS_DENIED");
    expect(report["fsReadEtcPasswd"]).toBe("ERR_ACCESS_DENIED");
    expect(report["secretEnv"]).toBe("UNDEFINED");
  });
});

describe("2. UnifiedGraderService End-to-End Across All 5 Engines", () => {
  const grader = new UnifiedGraderService({ maxConcurrent: 4, defaultTimeoutMs: 4000 });

  it("Java + JUnit 5: passes NRW Queue solution 100% and terminates infinite loop cleanly", async () => {
    const passRes = await grader.grade({
      engine: "java",
      files: [
        {
          path: "QueueHelper.java",
          content: `
            public class QueueHelper {
              public static int countQueue(Queue<String> q) {
                Queue<String> tmp = new Queue<String>();
                int count = 0;
                while (!q.isEmpty()) {
                  tmp.enqueue(q.front());
                  q.dequeue();
                  count++;
                }
                while (!tmp.isEmpty()) {
                  q.enqueue(tmp.front());
                  tmp.dequeue();
                }
                return count;
              }
            }
          `,
        },
        {
          path: "QueueHelperTest.java",
          content: `
            public class QueueHelperTest {
              @Test
              public void countsAndPreservesQueue() {
                Queue<String> q = new Queue<String>();
                q.enqueue("Ada");
                q.enqueue("Alan");
                q.enqueue("Grace");
                Assertions.assertEquals(3, QueueHelper.countQueue(q));
                Assertions.assertEquals("Ada", q.front());
              }
            }
          `,
        },
      ],
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("java");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(1);
    expect(passRes.passedTests).toBe(1);
    expect(passRes.failedTests).toBe(0);

    // Infinite loop must terminate cleanly without hanging
    const loopRes = await grader.grade({
      engine: "java",
      maxSteps: 50_000,
      timeoutMs: 2500,
      files: [
        {
          path: "InfiniteTest.java",
          content: `
            public class InfiniteTest {
              @Test
              public void infiniteLoop() {
                while (true) {}
              }
            }
          `,
        },
      ],
    });

    expect(loopRes.engine).toBe("java");
    expect(loopRes.passed).toBe(false);
    // Either VM step limit fails the test or parent SIGKILL returns errorCode: "timeout"
    expect(loopRes.failedTests === 1 || loopRes.errorCode === "timeout").toBe(true);
  });

  it("Python werkstatt: verifies hexagon Turtle script as closed polygon via HeadlessStage", async () => {
    const res = await grader.grade({
      engine: "python",
      source: `
from werkstatt import Turtle

t = Turtle()
for _ in range(6):
    t.forward(80)
    t.left(60)
print("HEXAGON_OK")
`,
      expectedStdout: "HEXAGON_OK",
      turtleAssertions: {
        exactSegments: 6,
        closedPolygon: true,
        minVertices: 6,
      },
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe("python");
    expect(res.passed).toBe(true);
    expect(res.failedTests).toBe(0);
    expect(res.totalTests).toBeGreaterThanOrEqual(4);
  });

  it("Blocks AST-VM: verifies buntes-sechseck JSON draws 6 segments & closed polygon via HeadlessStage", async () => {
    const hexagonPreset = getBlocksPreset("hexagon");
    const res = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(hexagonPreset.document),
      turtleAssertions: {
        exactSegments: 6,
        closedPolygon: true,
      },
      expectedStdout: "Sechseck fertig!",
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe("blocks");
    expect(res.passed).toBe(true);
    expect(res.failedTests).toBe(0);
  });

  it("Automata: passes equivalent DFA, returns shortest counterexample for wrong DFA, and redacts hidden word tests", async () => {
    const preset = getAutomataPreset("even-ones-dfa");

    const passRes = await grader.grade({
      engine: "automata",
      studentDoc: preset.document,
      referenceDoc: preset.referenceDocument,
      wordTests: [
        { word: "11", expected: true, hidden: false },
        { word: "10101", expected: false, hidden: true },
      ],
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("automata");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(3);

    // Wrong DFA: flip q0 accepting flag so empty word "" is rejected instead of accepted
    const wrongDoc = {
      ...preset.document,
      states: preset.document.states.map((s) =>
        s.id === "q0" ? { ...s, isAccepting: false } : { ...s, isAccepting: true },
      ),
    };

    const failRes = await grader.grade({
      engine: "automata",
      studentDoc: wrongDoc,
      referenceDoc: preset.referenceDocument,
      wordTests: [
        { word: "11", expected: true, hidden: false },
        { word: "SECRET_HIDDEN_WORD_101", expected: false, hidden: true },
      ],
    });

    expect(failRes.ok).toBe(true);
    expect(failRes.passed).toBe(false);
    expect(failRes.counterexample).toBe("");
    const hiddenTest = failRes.tests.find((t) => t.hidden);
    expect(hiddenTest).toBeDefined();
    expect(hiddenTest?.name).toBe("Versteckter Test #1");
    expect(hiddenTest?.message).toBeUndefined();
    expect(JSON.stringify(failRes)).not.toContain("SECRET_HIDDEN_WORD_101");
  });

  it("SQL: grades equivalence via @oide/sql-engine/grader-node and redacts hidden datasets", async () => {
    const visibleSeed = `
      CREATE TABLE scores (id INTEGER PRIMARY KEY, name TEXT, pts INTEGER);
      INSERT INTO scores VALUES (1, 'Ada', 90), (2, 'Alan', 75);
    `;
    const hiddenSeed = `
      CREATE TABLE scores (id INTEGER PRIMARY KEY, name TEXT, pts INTEGER);
      INSERT INTO scores VALUES (1, 'SECRET_STUDENT_XYZ', 100), (2, 'Other', 10);
    `;

    const passRes = await grader.grade({
      engine: "sql",
      studentSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      referenceSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      datasets: [
        { name: "Sichtbarer Datensatz", hidden: false, seedSql: visibleSeed },
        { name: "Geheimer Prüfdatensatz", hidden: true, seedSql: hiddenSeed },
      ],
      orderSensitive: true,
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("sql");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(2);

    // Wrong SQL fails hidden dataset, but MUST NOT leak hidden dataset name or rows
    const failRes = await grader.grade({
      engine: "sql",
      studentSql: "SELECT name FROM scores WHERE pts = 90;",
      referenceSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      datasets: [
        { name: "Sichtbarer Datensatz", hidden: false, seedSql: visibleSeed },
        { name: "Geheimer Prüfdatensatz", hidden: true, seedSql: hiddenSeed },
      ],
    });

    expect(failRes.ok).toBe(true);
    expect(failRes.passed).toBe(false);
    const hiddenTest = failRes.tests.find((t) => t.hidden);
    expect(hiddenTest).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });
    expect(JSON.stringify(failRes)).not.toContain("SECRET_STUDENT_XYZ");
    expect(JSON.stringify(failRes)).not.toContain("Geheimer Prüfdatensatz");
  });
});

describe("3. HTTP Grading Route (POST /api/v2/workspaces/:wsId/grade)", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function devLogin(
    backend: BackendApp,
    username: string,
    role: "student" | "teacher",
    mode: "bearer" | "cookie" = "bearer",
  ): Promise<{
    readonly accessToken: string;
    readonly cookieHeader: string;
    readonly csrfToken: string;
  }> {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "ide.school.test" },
      payload: { username, role, mode },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json() as { accessToken: string; csrfToken?: string };
    const setCookie = res.headers["set-cookie"];
    const rawCookie = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie ?? "");
    const cookiePair = rawCookie.split(";")[0] ?? "";
    return {
      accessToken: json.accessToken,
      cookieHeader: cookiePair,
      csrfToken: json.csrfToken ?? "",
    };
  }

  async function createJavaWorkspaceWithHiddenTest(
    backend: BackendApp,
    token: string,
  ): Promise<string> {
    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${token}`,
      },
      payload: {
        title: "Calculator Task",
        moduleKind: "java",
        files: [
          {
            path: "Calc.java",
            content: `
              public class Calc {
                public static int add(int a, int b) {
                  return a + b;
                }
                public static int secretOp(int x) {
                  return x; // intentionally wrong for hidden test
                }
              }
            `,
          },
          {
            path: "PublicTest.java",
            content: `
              public class PublicTest {
                @Test
                public void testAdd() {
                  Assertions.assertEquals(5, Calc.add(2, 3));
                }
              }
            `,
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const wsId = (createRes.json() as { id: string }).id;

    // Insert a server-side hidden test file (`is_hidden_test = 1`) directly into SQLite
    const hiddenSource = `
      public class SecretHiddenGraderTest {
        @Test
        public void mustMatchSecretFormula424242() {
          Assertions.assertEquals(424242, Calc.secretOp(10), "TOP_SECRET_ASSERTION_HINT");
        }
      }
    `;
    backend.dbManager
      .getWriteDb()
      .prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, content_text, content_sha256,
           size_bytes, is_locked, is_hidden_test, version, sorting_order
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 99)`,
      )
      .run(
        Number(wsId),
        "SecretHiddenGraderTest.java",
        "SecretHiddenGraderTest.java",
        hiddenSource,
        "0".repeat(64),
        Buffer.byteLength(hiddenSource, "utf8"),
      );

    return wsId;
  }

  it("grades own workspace including is_hidden_test=1 server-side while strictly redacting hidden test details", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "ada-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      engine: string;
      passed: boolean;
      totalTests: number;
      passedTests: number;
      failedTests: number;
      tests: Array<{ name: string; hidden: boolean; passed: boolean; message?: string }>;
    };

    expect(body.ok).toBe(true);
    expect(body.engine).toBe("java");
    expect(body.passed).toBe(false);
    expect(body.totalTests).toBe(2);
    expect(body.passedTests).toBe(1);
    expect(body.failedTests).toBe(1);

    const visible = body.tests.find((t) => !t.hidden);
    const hidden = body.tests.find((t) => t.hidden);
    expect(visible?.name).toBe("PublicTest.testAdd");
    expect(visible?.passed).toBe(true);
    expect(hidden).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("SecretHiddenGraderTest");
    expect(serialized).not.toContain("mustMatchSecretFormula424242");
    expect(serialized).not.toContain("TOP_SECRET_ASSERTION_HINT");
    expect(serialized).not.toContain("424242");
  });

  it("returns 403 when another student tries to grade someone else's workspace", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await devLogin(backend, "owner-student", "student");
    const intruder = await devLogin(backend, "other-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, owner.accessToken);

    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${intruder.accessToken}`,
      },
      payload: {},
    });

    expect(res.statusCode).toBe(403);
  });

  it("returns 403 when cookie-authenticated grading request omits X-CSRF-Token", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "cookie-student", "student", "cookie");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    // Without X-CSRF-Token -> 403
    const missingCsrf = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        cookie: student.cookieHeader,
      },
      payload: {},
    });
    expect(missingCsrf.statusCode).toBe(403);

    // With valid X-CSRF-Token -> 200
    const validCsrf = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        cookie: student.cookieHeader,
        "x-csrf-token": student.csrfToken,
      },
      payload: {},
    });
    expect(validCsrf.statusCode).toBe(200);
  });

  it("returns 503 with Retry-After: 1 when concurrency semaphore is saturated", async () => {
    const { backend, dir } = createTestBackend({
      graderRoutes: {
        graderOptions: {
          maxConcurrent: 1,
          defaultTimeoutMs: 3000,
        },
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "burst-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    // Fire 4 simultaneous grade requests against maxConcurrent: 1
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${wsId}/grade`,
          headers: {
            host: "ide.school.test",
            authorization: `Bearer ${student.accessToken}`,
          },
          payload: {},
        }),
      ),
    );

    const busyResponses = responses.filter((r) => r.statusCode === 503);
    const okResponses = responses.filter((r) => r.statusCode === 200);

    expect(okResponses.length).toBeGreaterThanOrEqual(1);
    expect(busyResponses.length).toBeGreaterThanOrEqual(1);
    for (const busy of busyResponses) {
      expect(busy.headers["retry-after"]).toBe("1");
      expect((busy.json() as { code: string }).code).toBe("grader_busy");
    }
  });
});
