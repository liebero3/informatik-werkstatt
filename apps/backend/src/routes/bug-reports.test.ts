import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-bug-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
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
    expect(
      publishedAlerts.some(
        (a) =>
          a.topic === `course:${courseId}` &&
          a.type === "exam.quarantine_alert",
      ),
    ).toBe(true);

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
});
