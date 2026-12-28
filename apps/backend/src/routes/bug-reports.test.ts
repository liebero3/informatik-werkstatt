import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReproBundleV1 } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-bug-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
    OIDE_APP_BUILD_SHA: "server42",
  });
  return { backend: createApp(config), dir };
}

function makeSampleBugPayload(overrides: Record<string, unknown> = {}) {
  return {
    category: "compiler_wrong",
    summary:
      "Crash for max.mustermann@school.de with token oides_secret1234567890 at /home/max/Main.java",
    env: {
      zone: "ide",
      moduleKind: "java",
      uiProfile: "sek2",
      deviceKind: "web",
      osFamily: "macOS",
      browserFamily: "Safari",
      viewportWidth: 1280,
      viewportHeight: 800,
      appBuildSha: "abc1234",
    },
    reproBundle: {
      schemaVersion: 1,
      moduleKind: "java",
      files: [
        {
          path: "Main.java",
          content:
            "// Author: max.mustermann@school.de from 192.168.1.42\npublic class Main {}",
        },
      ],
      diagnostics: [
        {
          id: "d1",
          severity: "error",
          code: "JAVA_ICE_001",
          messageDe: "Interner Fehler bei /home/max/Main.java",
          targetRef: {
            kind: "text_range",
            filePath: "Main.java",
            startLine: 1,
            startCol: 1,
            endLine: 1,
            endCol: 10,
          },
        },
      ],
      errorStack: "Error: Boom\n  at compile (/home/max/engine.js:42:10)",
    },
    ...overrides,
  };
}

describe("1-Click Bug Report MVP, PII Scrubbing, 5-s Undo & Exam Quarantine", () => {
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

  it("records the server version when the client does not know its own", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    const login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "version-student", role: "student" },
    });
    const { accessToken } = login.json() as { accessToken: string };

    const { env } = makeSampleBugPayload();
    for (const [sent, stored] of [
      ["dev", "server42"],
      ["abc1234", "abc1234"],
    ]) {
      const res = await backend.app.inject({
        method: "POST",
        url: "/api/v2/bug-reports",
        headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
        payload: makeSampleBugPayload({ env: { ...env, appBuildSha: sent } }),
      });
      expect(res.statusCode).toBe(201);
      const row = backend.dbManager.read((db) =>
        db
          .prepare(
            `SELECT r.app_build_sha, c.first_seen_build_sha, c.last_seen_build_sha
               FROM bug_reports r JOIN bug_clusters c ON c.id = r.cluster_id
              ORDER BY r.id DESC LIMIT 1`,
          )
          .get(),
      );
      expect(row).toEqual({
        app_build_sha: stored,
        first_seen_build_sha: "server42",
        last_seen_build_sha: stored,
      });
    }
  });

  it("scrubs PII, stores bundle in CAS with 0 PII in SQLite, supports Cockpit bundle download & 5-s undo", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const studentLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "max.mustermann",
        displayName: "Max Mustermann",
        role: "student",
      },
    });
    const studentToken = (studentLogin.json() as { accessToken: string })
      .accessToken;

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "triage-teacher", role: "teacher" },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string })
      .accessToken;

    // Submit bug report as student.
    const submitRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentToken}`,
      },
      payload: makeSampleBugPayload(),
    });
    expect(submitRes.statusCode).toBe(201);
    const created = submitRes.json() as {
      publicId: string;
      clusterId: string;
      quarantineState: string;
      undoToken: string;
    };
    expect(created.publicId).toMatch(/^BR-\d{4}-\d{4,}$/);
    expect(created.quarantineState).toBe("none");

    // Student cannot access Cockpit triage endpoints (403).
    const studentCockpit = await backend.app.inject({
      method: "GET",
      url: "/api/v2/cockpit/bug-clusters",
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentToken}`,
      },
    });
    expect(studentCockpit.statusCode).toBe(403);

    // Teacher lists clusters and downloads 1-click ReproBundleV1 JSON from CAS.
    const clustersRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/cockpit/bug-clusters",
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
    });
    expect(clustersRes.statusCode).toBe(200);
    const clusters = clustersRes.json() as Array<{
      clusterId: string;
      bestSamplePublicId: string;
      reportCount: number;
    }>;
    expect(clusters.length).toBe(1);
    expect(clusters[0]!.bestSamplePublicId).toBe(created.publicId);

    const bundleRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/cockpit/bug-reports/${created.publicId}/bundle`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
    });
    expect(bundleRes.statusCode).toBe(200);
    const bundleJson = JSON.stringify(bundleRes.json());
    expect(bundleJson).not.toContain("max.mustermann@school.de");
    expect(bundleJson).not.toContain("192.168.1.42");
    expect(bundleJson).not.toContain("/home/max");
    expect(bundleJson).toContain("[REDACTED_EMAIL]");
    expect(bundleJson).toContain("[REDACTED_IP]");

    // 5-second undo deletes report and empty cluster.
    const undoRes = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/bug-reports/${created.publicId}/undo?undoToken=${encodeURIComponent(created.undoToken)}`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentToken}`,
      },
    });
    expect(undoRes.statusCode).toBe(204);

    // Reusing undo token fails with 410.
    const undoAgain = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/bug-reports/${created.publicId}/undo?undoToken=${encodeURIComponent(created.undoToken)}`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentToken}`,
      },
    });
    expect(undoAgain.statusCode).toBe(410);

    const remainingClusters = backend.dbManager.read((db) => {
      return db.prepare("SELECT COUNT(*) AS cnt FROM bug_clusters").get() as {
        cnt: number;
      };
    });
    expect(remainingClusters.cnt).toBe(0);
  });

  it("replaces the names of coursemates in code, file names and messages", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "anna.a", displayName: "Anna A.", role: "student" },
    });
    const { accessToken } = login.json() as { accessToken: string };
    const benId = backend.sessionService.ensureDemoUser({
      username: "ben.b",
      displayName: "Ben Beispiel",
      schoolRole: "student",
    });
    backend.dbManager.writeTx((db) => {
      db.exec(`UPDATE users SET first_name = 'Ben', last_name = 'Beispiel' WHERE id = ${benId};
               INSERT INTO courses (school_id, slug, title, school_year)
               SELECT school_id, 'if', 'IF', '2026/27' FROM users WHERE id = ${benId};
               INSERT INTO course_memberships (course_id, user_id, role)
               SELECT c.id, u.id, 'student' FROM courses c, users u WHERE u.username IN ('anna.a', 'ben.b')`);
    });

    const base = makeSampleBugPayload();
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
      payload: {
        ...base,
        summary: "Fehler bei Ben Beispiel",
        reproBundle: {
          ...base.reproBundle,
          files: [
            { path: "Ben.java", content: "// Anna A. und Ben\nclass Ben { int m = Math.max(1, 2); }" },
          ],
          diagnostics: [
            {
              ...base.reproBundle.diagnostics[0],
              targetRef: { ...base.reproBundle.diagnostics[0]!.targetRef, filePath: "Ben.java" },
            },
          ],
        },
      },
    });
    expect(res.statusCode).toBe(201);

    const stored = backend.dbManager.read((db) =>
      db
        .prepare(
          "SELECT r.bundle_blob_sha256 AS sha, c.title FROM bug_reports r JOIN bug_clusters c ON c.id = r.cluster_id",
        )
        .get(),
    ) as { sha: string; title: string };
    expect(stored.title).toBe("Fehler bei Person2 Nachname2");
    const bundle = JSON.parse(
      (await backend.casStore.get(stored.sha)).data.toString("utf8"),
    ) as ReproBundleV1;
    expect(bundle.files).toEqual([
      {
        path: "Person2.java",
        content: "// Person1. und Person2\nclass Person2 { int m = Math.max(1, 2); }",
      },
    ]);
    expect(bundle.diagnostics[0]!.targetRef).toMatchObject({ filePath: "Person2.java" });
    expect(bundle.schemaVersion).toBe(1);

    // Names of people outside the course stay, those of the course next to them do not.
    const labelled = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
      payload: {
        ...base,
        category: "other",
        summary: "Autor: Zoe Fremd, Fehler in Zeile 1",
        reproBundle: {
          ...base.reproBundle,
          files: [
            {
              path: "Main.java",
              content:
                "/** @author Anna A. (anna@preview.local), Zoe Fremd */\n// Autor: Anna A. und Kim Quast\nclass Main {}",
            },
          ],
          errorStack: "// Autorin: Zoe Fremd\nError",
        },
      },
    });
    expect(labelled.statusCode).toBe(201);
    const report = backend.dbManager.read((db) =>
      db
        .prepare(
          "SELECT r.bundle_blob_sha256 AS sha, c.title FROM bug_reports r JOIN bug_clusters c ON c.id = r.cluster_id ORDER BY r.id DESC LIMIT 1",
        )
        .get(),
    ) as { sha: string; title: string };
    expect(report.title).toBe("Autor: Zoe Fremd, Fehler in Zeile 1");
    const labelledBundle = (await backend.casStore.get(report.sha)).data.toString("utf8");
    expect(labelledBundle).toContain("@author Person1. ([REDACTED_EMAIL]), Zoe Fremd");
    expect(labelledBundle).toContain("Autor: Person1. und Kim Quast");

    // Names that are too short on their own, next to those of the reporter.
    backend.dbManager.writeTx((db) => {
      db.exec(`UPDATE users SET display_name = 'Anna Li', first_name = 'Anna', last_name = 'Li' WHERE username = 'anna.a';
               UPDATE users SET display_name = 'Bo Li', first_name = 'Bo', last_name = 'Li' WHERE username = 'ben.b'`);
    });
    const short = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
      payload: {
        ...base,
        reproBundle: {
          ...base.reproBundle,
          files: [{ path: "Bo Li.java", content: "// Li, Anna\n// Li Anna\n// Bo Li\nclass Main {}" }],
        },
      },
    });
    expect(short.statusCode).toBe(201);
    const { sha } = backend.dbManager.read((db) =>
      db.prepare("SELECT bundle_blob_sha256 AS sha FROM bug_reports ORDER BY id DESC LIMIT 1").get(),
    ) as { sha: string };
    const { files } = JSON.parse(
      (await backend.casStore.get(sha)).data.toString("utf8"),
    ) as ReproBundleV1;
    expect(files).toEqual([
      {
        path: "Person2 Nachname2.java",
        content: "// Nachname1, Person1\n// Nachname1 Person1\n// Person2 Nachname2\nclass Main {}",
      },
    ]);
    backend.dbManager.writeTx((db) => {
      db.exec(`UPDATE users SET display_name = 'Anna A.', first_name = 'Anna', last_name = 'A.' WHERE username = 'anna.a';
               UPDATE users SET display_name = 'Ben Beispiel', first_name = 'Ben', last_name = 'Beispiel' WHERE username = 'ben.b'`);
    });

    // Reports may refer to files that are not attached.
    const withoutFiles = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
      payload: {
        ...base,
        reproBundle: {
          ...base.reproBundle,
          files: [],
          diagnostics: [
            {
              ...base.reproBundle.diagnostics[0],
              messageDe: "Fehler in LoesungBen.java",
              targetRef: {
                ...base.reproBundle.diagnostics[0]!.targetRef,
                filePath: "AnnaTeil/LoesungBen",
              },
            },
          ],
        },
      },
    });
    expect(withoutFiles.statusCode).toBe(201);
    const latest = backend.dbManager.read((db) =>
      db.prepare("SELECT bundle_blob_sha256 AS sha FROM bug_reports ORDER BY id DESC LIMIT 1").get(),
    ) as { sha: string };
    const { diagnostics } = JSON.parse(
      (await backend.casStore.get(latest.sha)).data.toString("utf8"),
    ) as ReproBundleV1;
    expect(diagnostics[0]).toMatchObject({
      messageDe: "Fehler in LoesungPerson2.java",
      targetRef: { filePath: "Person1Teil/LoesungPerson2" },
    });
  });

  it("stores a valid bundle even if people are called like words of the schema", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const login = async (username: string, displayName: string, role: string) => {
      const res = await backend.app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: { host: "localhost" },
        payload: { username, displayName, role },
      });
      return (res.json() as { accessToken: string }).accessToken;
    };
    // The reporter herself is called like a severity as well.
    const studentToken = await login("hint", "Ben Beispiel", "student");
    const teacherToken = await login("triage-teacher", "T", "teacher");
    backend.sessionService.ensureDemoUser({
      username: "info@schule.example",
      displayName: "Sekretariat",
      schoolRole: "student",
    });
    backend.dbManager.writeTx((db) => {
      db.exec(`INSERT INTO courses (school_id, slug, title, school_year)
               SELECT school_id, 'if', 'IF', '2026/27' FROM users WHERE username = 'hint';
               INSERT INTO course_memberships (course_id, user_id, role)
               SELECT c.id, u.id, 'student' FROM courses c, users u
                WHERE u.username IN ('hint', 'info@schule.example')`);
    });

    const base = makeSampleBugPayload();
    const diagnostic = base.reproBundle.diagnostics[0]!;
    const submitted = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${studentToken}` },
      payload: {
        ...base,
        reproBundle: {
          ...base.reproBundle,
          diagnostics: ["info", "hint"].map((severity) => ({
            ...diagnostic,
            severity,
            messageDe: "Sekretariat fragen",
          })),
          // Placeholders are longer than names, the limits of the schema stay the same.
          stdinLog: "Ben ".repeat(1024),
          errorStack: "Ben ".repeat(4096),
        },
      },
    });
    expect(submitted.statusCode).toBe(201);
    const { publicId } = submitted.json() as { publicId: string };
    const bundle = await backend.app.inject({
      method: "GET",
      url: `/api/v2/cockpit/bug-reports/${publicId}/bundle`,
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
    });
    expect(bundle.statusCode).toBe(200);
    const { diagnostics } = bundle.json() as ReproBundleV1;
    expect(diagnostics.map((item) => item.severity)).toEqual(["info", "hint"]);
    expect(diagnostics[0]!.messageDe).toMatch(/^Person\d fragen$/);
    expect(bundle.body).not.toContain("Ben ");
  });

  it("quarantines exam bug reports, emits proctor SSE alert, and DB trigger blocks agentApproved=true (409)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const studentLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "exam-student", role: "student" },
    });
    const studentBody = studentLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "exam-proctor", role: "teacher" },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string })
      .accessToken;

    // Seed an active writing exam attempt for the student.
    const { examId, courseId } = backend.dbManager.writeTx((db) => {
      const schoolId = backend.sessionService.ensureDefaultSchool();
      const cid = Number(
        db
          .prepare(
            "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, '2026-27/q2-exam', 'Q2 Exam', '2026/27')",
          )
          .run(schoolId).lastInsertRowid,
      );
      const eid = Number(
        db
          .prepare(
            "INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes) VALUES (?, ?, 'Klausur Q2', 'java', 'running', 90)",
          )
          .run(schoolId, cid).lastInsertRowid,
      );
      db.prepare(
        "INSERT INTO exam_attempts (exam_id, user_id, state) VALUES (?, ?, 'writing')",
      ).run(eid, Number(studentBody.principal.userId));
      return { examId: eid, courseId: cid };
    });

    const publishedAlerts: Array<{ topic: string; type: string }> = [];
    const origPublish = backend.broker.publish.bind(backend.broker);
    backend.broker.publish = (topic, event) => {
      publishedAlerts.push({ topic, type: event.type });
      return origPublish(topic, event);
    };

    // Submit bug report while writing exam -> exam_quarantine + proctor SSE alert!
    const submitRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentBody.accessToken}`,
      },
      payload: makeSampleBugPayload({ category: "auto_ice" }),
    });
    expect(submitRes.statusCode).toBe(201);
    const created = submitRes.json() as {
      publicId: string;
      clusterId: string;
      quarantineState: string;
    };
    expect(created.quarantineState).toBe("exam_quarantine");

    expect(
      publishedAlerts.some(
        (a) =>
          a.topic === `exam:${examId}` && a.type === "exam.quarantine_alert",
      ),
    ).toBe(true);
    // Finding #4: exam.quarantine_alert must NEVER be published to student-accessible course:<id>!
    expect(
      publishedAlerts.some(
        (a) =>
          a.topic === `course:${courseId}` &&
          a.type === "exam.quarantine_alert",
      ),
    ).toBe(false);

    // Multi-tenant check: a teacher from School B cannot see, download, or triage School A's quarantined exam report!
    const schoolBTeacherToken = backend.dbManager.writeTx((db) => {
      const schoolBId = Number(
        db
          .prepare(
            "INSERT INTO schools (slug, name, short_code) VALUES ('school-b', 'School B', 'SCB')",
          )
          .run().lastInsertRowid,
      );
      const userBId = Number(
        db
          .prepare(
            "INSERT INTO users (school_id, username, display_name, school_role) VALUES (?, 'teacher.b', 'Teacher B', 'teacher')",
          )
          .run(schoolBId).lastInsertRowid,
      );
      return backend.sessionService.createSession({
        userId: userBId,
        authMethod: "password",
      }).accessToken;
    });

    const schoolBClusters = await backend.app.inject({
      method: "GET",
      url: "/api/v2/cockpit/bug-clusters",
      headers: {
        host: "localhost",
        authorization: `Bearer ${schoolBTeacherToken}`,
      },
    });
    expect(schoolBClusters.statusCode).toBe(200);
    expect(
      (schoolBClusters.json() as Array<{ clusterId: string }>).some(
        (c) => c.clusterId === created.clusterId,
      ),
    ).toBe(false);

    const schoolBBundle = await backend.app.inject({
      method: "GET",
      url: `/api/v2/cockpit/bug-reports/${created.publicId}/bundle`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${schoolBTeacherToken}`,
      },
    });
    expect(schoolBBundle.statusCode).toBe(403);

    const schoolBTriage = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/cockpit/bug-clusters/${created.clusterId}/triage`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${schoolBTeacherToken}`,
      },
      payload: { status: "wontfix" },
    });
    expect(schoolBTriage.statusCode).toBe(403);

    // Attempting to approve the quarantined cluster for Agent API -> blocked by SQLite trigger (409)!
    const approveRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/cockpit/bug-clusters/${created.clusterId}/triage`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: {
        status: "confirmed_engine_bug",
        agentApproved: true,
      },
    });
    expect(approveRes.statusCode).toBe(409);
    expect(approveRes.json().code).toBe("exam_quarantine_blocked");
  });

  it("prevents ReDoS on 120 KB pathological email input, scrubs nested PII in env & reproBundle, and handles atomic double-undo", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Finding #5: Linear-time ReDoS check on 120 KB pathological input (< 100 ms).
    const { scrubPiiText } = await import("./bug-reports.js");
    const pathological = `${"a".repeat(120_000)}@`;
    const startMs = performance.now();
    const scrubbed = scrubPiiText(pathological);
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(100);
    expect(scrubbed.length).toBe(pathological.length);

    // Create student with first_name, last_name, email in DB.
    const schoolId = backend.sessionService.ensureDefaultSchool();
    const studentUserId = backend.dbManager.writeTx((db) => {
      return Number(
        db
          .prepare(
            `INSERT INTO users (school_id, username, display_name, first_name, last_name, email, school_role)
             VALUES (?, 'lena.meyer', 'Lena Meyer', 'Lena', 'Meyer', 'lena.meyer@gymnasium.de', 'student')`,
          )
          .run(schoolId).lastInsertRowid,
      );
    });
    const studentToken = backend.sessionService.createSession({
      userId: studentUserId,
      authMethod: "password",
    }).accessToken;

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "scrub-teacher", role: "teacher" },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string })
      .accessToken;

    const payload = makeSampleBugPayload({
      env: {
        zone: "ide",
        moduleKind: "java",
        uiProfile: "sek2",
        deviceKind: "web",
        osFamily: "macOS-LENA",
        browserFamily: "Safari for Meyer",
        viewportWidth: 1280,
        viewportHeight: 800,
        appBuildSha: "abc1234",
      },
      reproBundle: {
        schemaVersion: 1,
        moduleKind: "java",
        files: [{ path: "Main.java", content: "// Hi LENA MEYER" }],
        diagnostics: [
          {
            id: "d1",
            severity: "error",
            code: "ERR",
            messageDe: "Fehler bei lena",
            targetRef: {
              kind: "text_range",
              filePath: "meyer/Main.java",
              startLine: 1,
              startCol: 1,
              endLine: 1,
              endCol: 2,
            },
          },
        ],
        vmTraceTail: [{ frame: "user=LENA email=lena.meyer@gymnasium.de" }],
      },
    });

    const submitRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: { host: "localhost", authorization: `Bearer ${studentToken}` },
      payload,
    });
    expect(submitRes.statusCode).toBe(201);
    const created = submitRes.json() as {
      publicId: string;
      undoToken: string;
    };

    // Verify env_summary_json in SQLite was scrubbed!
    const envRow = backend.dbManager.read((db) => {
      return db
        .prepare("SELECT env_summary_json FROM bug_reports WHERE public_id = ?")
        .get(created.publicId) as { env_summary_json: string };
    });
    expect(envRow.env_summary_json.toLowerCase()).not.toContain("meyer");
    expect(envRow.env_summary_json.toLowerCase()).not.toContain("lena");

    // Verify nested reproBundle fields (targetRef.filePath, vmTraceTail) were scrubbed!
    const bundleRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/cockpit/bug-reports/${created.publicId}/bundle`,
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
    });
    expect(bundleRes.statusCode).toBe(200);
    const bundleStr = JSON.stringify(bundleRes.json()).toLowerCase();
    expect(bundleStr).not.toContain("lena");
    expect(bundleStr).not.toContain("meyer");
    expect(bundleStr).not.toContain("gymnasium.de");

    // Finding #6: Atomic double-undo race — exactly ONE succeeds (204), the other returns 410!
    const [u1, u2] = await Promise.all([
      backend.app.inject({
        method: "DELETE",
        url: `/api/v2/bug-reports/${created.publicId}/undo?undoToken=${encodeURIComponent(created.undoToken)}`,
        headers: { host: "localhost", authorization: `Bearer ${studentToken}` },
      }),
      backend.app.inject({
        method: "DELETE",
        url: `/api/v2/bug-reports/${created.publicId}/undo?undoToken=${encodeURIComponent(created.undoToken)}`,
        headers: { host: "localhost", authorization: `Bearer ${studentToken}` },
      }),
    ]);
    const codes = [u1.statusCode, u2.statusCode].sort((a, b) => a - b);
    expect(codes).toEqual([204, 410]);
  });
});
