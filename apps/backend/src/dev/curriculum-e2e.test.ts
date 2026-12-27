import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteJavaDatabasePort } from "@oide/sql-engine/java-bridge";
import {
  verifyCourseDir,
  verifyTaskDir,
} from "../../../../packages/cli/dist/verify/task-verifier.js";
import {
  compileAndRunJava,
  getDatabaseStdlibSources,
  runJUnitTests,
} from "../../../../packages/java-engine/dist/index.js";
import { runPython } from "../../../../packages/edu-modules/dist/python/index.js";
import { StageMode } from "@oide/contracts/stage-protocol";
import { HeadlessStage } from "../../../../packages/stage/dist/headless/index.js";
import { createApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { verifyExamArchive } from "../exams/archive-builder.js";
import { seedDevPreviewDatabase } from "./seed-demo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const CURRICULUM_DIR = path.join(REPO_ROOT, "curriculum");

const CURRICULUM_TASK_DIRS = [
  "kl6-blocks/buntes-sechseck",
  "diff9-python/turtle-bluete",
  "q1-java/b2-queue-drucker",
  "q1-sql/instahub-top-user",
  "q2-automata/gerade-einsen",
] as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStaticWebDir(): string {
  const dir = makeTempDir("oide-e2e-web-");
  writeFileSync(path.join(dir, "ide.html"), "<!doctype html><title>IDE</title>", "utf8");
  writeFileSync(path.join(dir, "control.html"), "<!doctype html><title>Control</title>", "utf8");
  writeFileSync(path.join(dir, "embed.html"), "<!doctype html><title>Embed</title>", "utf8");
  writeFileSync(path.join(dir, "sandbox.html"), "<!doctype html><title>Sandbox</title>", "utf8");
  writeFileSync(path.join(dir, "loader.js"), "console.log('loader');", "utf8");
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(path.join(dir, "assets", "app.js"), "console.log('app');", "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PR #29 Full-Stack Curriculum & Cross-Engine E2E Suite", () => {
  it("verifies curriculum/oide-course.yaml DAG integrity and every sample task directory", () => {
    const courseResult = verifyCourseDir(CURRICULUM_DIR);
    // SQL results and the language of automata are not checked; nothing else is worth a complaint.
    expect(courseResult.diagnostics).toMatchObject([
      { severity: "warning", code: "SOLUTION_RESULT_NOT_CHECKED" },
      { severity: "warning", code: "SOLUTION_NOT_EXECUTED" },
    ]);
    const expectedWarnings: Readonly<Record<string, string>> = {
      sql: "SOLUTION_RESULT_NOT_CHECKED",
      automata: "SOLUTION_NOT_EXECUTED",
    };
    expect(courseResult.ok).toBe(true);
    expect(courseResult.kind).toBe("Course");
    expect(courseResult.taskResults).toHaveLength(CURRICULUM_TASK_DIRS.length);
    expect(courseResult.manifest?.slug).toBe("informatik-werkstatt/starter-pack");

    for (const relTaskDir of CURRICULUM_TASK_DIRS) {
      const taskAbsDir = path.join(CURRICULUM_DIR, relTaskDir);
      const taskRes = verifyTaskDir(taskAbsDir);
      expect(
        taskRes.diagnostics.map((d) => d.code),
        `Task ${relTaskDir} must have no unexpected diagnostics`,
      ).toEqual([expectedWarnings[taskRes.manifest?.module ?? ""] ?? []].flat());
      expect(taskRes.ok, `Task ${relTaskDir} must verify cleanly`).toBe(true);
      expect(taskRes.manifest?.slug).toMatch(/^[a-z0-9-]+(?:\/[a-z0-9-]+)+$/);
      expect(taskRes.manifest?.license).toBe("MIT");
    }
  }, 30_000);

  it("bridges NRW Q2 Java DatabaseConnector to @oide/sql-engine node:sqlite Authorizer live", () => {
    const sqlTaskDir = path.join(CURRICULUM_DIR, "q1-sql/instahub-top-user");
    const seedSql = readFileSync(path.join(sqlTaskDir, "seed.sql"), "utf8");
    const solutionSql = readFileSync(path.join(sqlTaskDir, "solution/query.sql"), "utf8")
      .trim()
      .replaceAll(/\s+/g, " ");

    const dbPort = createSqliteJavaDatabasePort({
      seedSql,
      readOnlyAfterSeed: true,
    });

    const javaSource = `public class InstaHubReport {
  public static void main(String[] args) {
    DatabaseConnector conn = new DatabaseConnector("localhost", 0, "instahub", "", "");
    conn.executeStatement(${JSON.stringify(solutionSql)});
    QueryResult qr = conn.getCurrentQueryResult();
    String[] cols = qr.getColumnNames();
    String[][] rows = qr.getData();
    System.out.println("COLS:" + cols[0] + "," + cols[1]);
    System.out.println("COUNT:" + qr.getRowCount());
    for (int i = 0; i < qr.getRowCount(); i++) {
      System.out.println(rows[i][0] + "=" + rows[i][1]);
    }

    conn.executeStatement("ATTACH DATABASE ':memory:' AS hacked");
    String err = conn.getErrorMessage();
    System.out.println("BLOCKED:" + (err != null && err.length() > 0));
    System.out.println("ERRMSG:" + err);
    conn.close();
    System.out.println("DONE");
  }
}
`;

    try {
      const userFiles = [{ uri: "ws:///InstaHubReport.java", source: javaSource }];
      const allFiles = [...getDatabaseStdlibSources(userFiles), ...userFiles];
      const execResult = compileAndRunJava(allFiles, { databasePort: dbPort });

      expect(execResult.compiled).toBe(true);
      expect(execResult.exitStatus).toBe("ok");

      const lines = execResult.stdout.trim().split("\n");
      expect(lines[0]).toBe("COLS:username,post_count");
      expect(lines[1]).toBe("COUNT:4");
      expect(lines[2]).toBe("grace_h=3");
      expect(lines[3]).toBe("ada_code=2");
      expect(lines[4]).toBe("linus_dev=2");
      expect(lines[5]).toBe("alan_t=0");
      expect(lines[6]).toBe("BLOCKED:true");
      expect(lines[7]).toMatch(/SQL-Anweisung aus Sicherheitsgründen nicht erlaubt/);
      expect(lines[8]).toBe("DONE");
    } finally {
      dbPort.close();
    }
  });

  it("executes curriculum/q1-java/b2-queue-drucker JUnit 5 tests (solution passes 100%, starter fails cleanly)", () => {
    const javaTaskDir = path.join(CURRICULUM_DIR, "q1-java/b2-queue-drucker");
    const solutionSource = readFileSync(
      path.join(javaTaskDir, "solution/DruckerWarteschlange.java"),
      "utf8",
    );
    const starterSource = readFileSync(
      path.join(javaTaskDir, "starter/DruckerWarteschlange.java"),
      "utf8",
    );
    const testSource = readFileSync(
      path.join(javaTaskDir, "tests/DruckerWarteschlangeTest.java"),
      "utf8",
    );

    const solutionReport = runJUnitTests([
      { uri: "ws:///DruckerWarteschlange.java", source: solutionSource },
      { uri: "ws:///DruckerWarteschlangeTest.java", source: testSource },
    ]);
    expect(solutionReport.compiled).toBe(true);
    expect(solutionReport.total).toBe(3);
    expect(solutionReport.passed).toBe(3);
    expect(solutionReport.failed).toBe(0);

    const starterReport = runJUnitTests([
      { uri: "ws:///DruckerWarteschlange.java", source: starterSource },
      { uri: "ws:///DruckerWarteschlangeTest.java", source: testSource },
    ]);
    expect(starterReport.compiled).toBe(true);
    expect(starterReport.total).toBe(3);
    expect(starterReport.failed).toBeGreaterThan(0);
    expect(starterReport.passed).toBeLessThan(starterReport.total);
  });

  it("executes curriculum/diff9-python/turtle-bluete via @oide/edu-modules/python (solution draws Turtle segments, starter runs cleanly)", () => {
    const pyTaskDir = path.join(CURRICULUM_DIR, "diff9-python/turtle-bluete");
    const solutionSource = readFileSync(path.join(pyTaskDir, "solution/main.py"), "utf8");
    const starterSource = readFileSync(path.join(pyTaskDir, "starter/main.py"), "utf8");

    const solutionRes = runPython(solutionSource, { fileName: "solution/main.py" });
    expect(solutionRes.exitStatus).toBe("ok");
    expect(solutionRes.diagnostics).toEqual([]);
    expect(solutionRes.stagePackets.length).toBeGreaterThan(0);

    const stage = new HeadlessStage();
    for (const pkt of solutionRes.stagePackets) {
      stage.applyBatch(pkt);
    }
    expect(stage.mode).toBe(StageMode.Turtle);
    // 12 petals * 4 square sides = 48 drawn Turtle line segments
    expect(stage.drawnSegments).toHaveLength(48);

    const starterRes = runPython(starterSource, { fileName: "starter/main.py" });
    expect(starterRes.exitStatus).toBe("ok");
    expect(starterRes.diagnostics).toEqual([]);
  });

  it("exercises full platform HTTP lifecycle: 4 zones, blind SpeedGrader + CSRF, Help-Queue Cluster Alert, and Exam 2.0 Ed25519 Archive", async () => {
    const dataDir = makeTempDir("oide-e2e-data-");
    const staticWebDir = makeStaticWebDir();

    const config = {
      ...loadConfigFromEnv({
        OIDE_DATA_DIR: dataDir,
        OIDE_STATIC_WEB_DIR: staticWebDir,
        OIDE_LOG_LEVEL: "silent",
        OIDE_IDE_HOST: "ide.localhost",
        OIDE_EMBED_HOST: "embed.localhost",
        OIDE_SANDBOX_HOST: "sandbox.localhost",
        OIDE_IDE_ORIGIN: "http://ide.localhost",
        OIDE_EMBED_ORIGIN: "http://embed.localhost",
      }),
      devAuthEnabled: true,
    };

    const backend = createApp(config);

    try {
      const seed = await seedDevPreviewDatabase(backend.dbManager, backend.casStore, {
        allowDevSeed: true,
      });
      const { app } = backend;
      const hostHeader = { host: "ide.localhost" };

      // 1. Health & all 4 security zones + strict security headers
      const zoneChecks: ReadonlyArray<{ readonly route: string; readonly host: string; readonly cookieless: boolean }> = [
        { route: "/health/live", host: "ide.localhost", cookieless: false },
        { route: "/health/ready", host: "ide.localhost", cookieless: false },
        { route: "/app", host: "ide.localhost", cookieless: false },
        { route: "/cockpit", host: "ide.localhost", cookieless: false },
        { route: "/beamer", host: "ide.localhost", cookieless: false },
        { route: "/e/sql", host: "embed.localhost", cookieless: true },
        { route: "/loader.js", host: "embed.localhost", cookieless: true },
        { route: "/", host: "sandbox.localhost", cookieless: true },
      ];
      for (const check of zoneChecks) {
        const res = await app.inject({
          method: "GET",
          url: check.route,
          headers: { host: check.host },
        });
        expect(res.statusCode, `GET ${check.route} (${check.host}) should return 200`).toBe(200);

        const csp = String(res.headers["content-security-policy"] ?? "");
        expect(csp).not.toContain("'unsafe-eval'");
        expect(res.headers["cross-origin-opener-policy"]).toBeUndefined();
        expect(res.headers["cross-origin-embedder-policy"]).toBeUndefined();

        if (check.cookieless) {
          expect(res.headers["set-cookie"]).toBeUndefined();
        }
      }

      // 2. Teacher dev-login (demo-teacher, cookie mode) -> 3 courses -> blind submissions (0 PII) -> SpeedGrader feedback with CSRF
      const teacherLogin = await app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeader,
        payload: { username: "demo-teacher", role: "teacher", mode: "cookie" },
      });
      expect(teacherLogin.statusCode).toBe(200);
      const teacherAuth = teacherLogin.json() as {
        accessToken: string;
        csrfToken: string;
      };
      const rawSetCookie = teacherLogin.headers["set-cookie"];
      const sessionCookie = (
        Array.isArray(rawSetCookie) ? rawSetCookie[0] : String(rawSetCookie ?? "")
      )!.split(";")[0]!;
      const teacherHeaders = {
        ...hostHeader,
        authorization: `Bearer ${teacherAuth.accessToken}`,
      };
      const teacherCookieHeaders = {
        ...hostHeader,
        cookie: sessionCookie,
      };

      const coursesRes = await app.inject({
        method: "GET",
        url: "/api/v2/courses",
        headers: teacherHeaders,
      });
      expect(coursesRes.statusCode).toBe(200);
      expect(coursesRes.json() as unknown[]).toHaveLength(3);

      const q1CourseId = seed.courses.q1Q2InformatikId;
      const blindSubRes = await app.inject({
        method: "GET",
        url: `/api/v2/courses/${q1CourseId}/submissions?blind=1`,
        headers: teacherHeaders,
      });
      expect(blindSubRes.statusCode).toBe(200);
      expect(blindSubRes.body).toContain("Abgabe #");
      expect(blindSubRes.body).not.toContain("Anna A.");
      expect(blindSubRes.body).not.toContain("anna@preview.local");

      // SpeedGrader feedback over cookie session without CSRF is rejected (403)
      const feedbackNoCsrf = await app.inject({
        method: "POST",
        url: `/api/v2/courses/${q1CourseId}/submissions/${seed.workspaces.annaQueueId}/feedback`,
        headers: teacherCookieHeaders,
        payload: { comment: "Saubere FIFO-Schleife!", score: 10, scoreMax: 10, status: "reviewed" },
      });
      expect(feedbackNoCsrf.statusCode).toBe(403);

      // SpeedGrader feedback over cookie session WITH CSRF succeeds (201)
      const feedbackOk = await app.inject({
        method: "POST",
        url: `/api/v2/courses/${q1CourseId}/submissions/${seed.workspaces.annaQueueId}/feedback`,
        headers: { ...teacherCookieHeaders, "x-csrf-token": teacherAuth.csrfToken },
        payload: {
          comment: "Saubere FIFO-Schleife mit isEmpty()-Prüfung!",
          score: 10,
          scoreMax: 10,
          status: "reviewed",
        },
      });
      expect(feedbackOk.statusCode).toBe(201);

      // 3. Quiet Live-Help Queue: 3 students raise hands on the same topic -> Sammel-Hinweis-Alarm
      for (const studentUsername of [
        "anna@preview.local",
        "ben@preview.local",
        "clara@preview.local",
      ]) {
        const sLogin = await app.inject({
          method: "POST",
          url: "/api/v2/auth/dev-login",
          headers: hostHeader,
          payload: { username: studentUsername, role: "student" },
        });
        expect(sLogin.statusCode).toBe(200);
        const sToken = (sLogin.json() as { accessToken: string }).accessToken;
        const raiseRes = await app.inject({
          method: "POST",
          url: `/api/v2/courses/${q1CourseId}/help-requests`,
          headers: { ...hostHeader, authorization: `Bearer ${sToken}` },
          payload: {
            topicTag: "pointers",
            note: "Unsicher bei front() vs. dequeue().",
          },
        });
        expect(raiseRes.statusCode).toBe(201);
      }

      const helpQueueRes = await app.inject({
        method: "GET",
        url: `/api/v2/courses/${q1CourseId}/help-requests`,
        headers: teacherHeaders,
      });
      expect(helpQueueRes.statusCode).toBe(200);
      const helpQueue = helpQueueRes.json() as {
        requests: unknown[];
        clusterAlerts: Array<{ topicTag: string; count: number; messageDe: string }>;
      };
      expect(helpQueue.requests).toHaveLength(3);
      expect(helpQueue.clusterAlerts).toHaveLength(1);
      expect(helpQueue.clusterAlerts[0]?.topicTag).toBe("pointers");
      expect(helpQueue.clusterAlerts[0]?.count).toBe(3);

      // 4. Full Exam 2.0 Lifecycle: preparing -> running -> enter ("DEMO26") -> OCC PUT -> submit -> collecting -> closed -> Ed25519 ZIP export + verifyExamArchive()
      const examId = seed.exam.id;
      const startExamRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: teacherHeaders,
        payload: { state: "running" },
      });
      expect(startExamRes.statusCode).toBe(200);
      expect((startExamRes.json() as { state: string }).state).toBe("running");

      const studentLogin = await app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeader,
        payload: { username: "demo-student", role: "student" },
      });
      expect(studentLogin.statusCode).toBe(200);
      const studentToken = (studentLogin.json() as { accessToken: string }).accessToken;
      const studentHeaders = {
        ...hostHeader,
        authorization: `Bearer ${studentToken}`,
      };

      const enterRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: studentHeaders,
        payload: { startCode: "DEMO26" },
      });
      expect(enterRes.statusCode).toBe(200);
      const entered = enterRes.json() as {
        attemptId: string;
        workspaceId: string;
        state: string;
      };
      expect(entered.state).toBe("writing");

      // Fetch exam workspace files to get fileId & initial version
      const wsDetailRes = await app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${entered.workspaceId}`,
        headers: studentHeaders,
      });
      expect(wsDetailRes.statusCode).toBe(200);
      const wsDetail = wsDetailRes.json() as {
        files: Array<{ id: string; path: string; version: number }>;
      };
      const examFile = wsDetail.files[0]!;
      expect(examFile).toBeDefined();

      // Edit exam workspace via Same-Session-OCC PUT
      const examSolutionCode = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<String>();
    q.enqueue("Klausur-Abgabe");
    System.out.println(q.front());
  }
}
`;
      const putRes = await app.inject({
        method: "PUT",
        url: `/api/v2/workspaces/${entered.workspaceId}/files/${examFile.id}`,
        headers: studentHeaders,
        payload: {
          content: examSolutionCode,
          expectedVersion: examFile.version,
          clientSessionId: "cs_e2e_exam_1",
          clientSeq: 1,
        },
      });
      expect(putRes.statusCode).toBe(200);
      expect((putRes.json() as { outcome: string }).outcome).toBe("saved");

      // Submit exam atomically -> frozen + Oide-Receipt-Sha256
      const submitRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: studentHeaders,
      });
      expect(submitRes.statusCode).toBe(200);
      const submitted = submitRes.json() as {
        attemptId: string;
        state: string;
        frozenCommitOid: string;
        receiptSha256: string;
      };
      expect(submitted.state).toBe("frozen");
      expect(submitted.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(submitted.frozenCommitOid).toMatch(/^[0-9a-f]{40}$/);

      // Teacher transitions exam running -> collecting -> closed
      const collectRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: teacherHeaders,
        payload: { state: "collecting" },
      });
      expect(collectRes.statusCode).toBe(200);

      const closeRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: teacherHeaders,
        payload: { state: "closed" },
      });
      expect(closeRes.statusCode).toBe(200);

      // Export Ed25519-signed Klausur-ZIP & download from CAS
      const exportRes = await app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/export`,
        headers: teacherHeaders,
      });
      expect(exportRes.statusCode).toBe(201);
      const exported = exportRes.json() as {
        exportId: string;
        blobSha256: string;
        manifestSha256: string;
        signatureEd25519: string;
        publicKeyPem: string;
        attemptCount: number;
      };
      expect(exported.attemptCount).toBe(1);

      const downloadRes = await app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}/exports/${exported.exportId}/download`,
        headers: teacherHeaders,
      });
      expect(downloadRes.statusCode).toBe(200);
      expect(downloadRes.headers["content-type"]).toBe("application/zip");

      // Cryptographically verify the downloaded ZIP archive
      const verification = verifyExamArchive(downloadRes.rawPayload, exported.publicKeyPem);
      expect(verification.valid).toBe(true);
      if (verification.valid && verification.manifest !== undefined) {
        expect(verification.manifestSha256).toBe(exported.manifestSha256);
        expect(verification.manifest.attempts).toHaveLength(1);
        expect(verification.manifest.attempts[0]?.receiptSha256).toBe(submitted.receiptSha256);
      }
    } finally {
      await backend.close();
    }
  });
});
