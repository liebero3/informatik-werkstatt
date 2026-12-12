import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-cb-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

describe("Courses, Assignments, Baseline Git Ref & Anonymous /beamer API", () => {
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

  it("creates course -> assignment -> student workspace + refs/oide/baseline, and serves strictly anonymous /beamer views excluding opt-outs", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Login teacher + two students.
    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "frau.turing",
        displayName: "Alan Turing",
        role: "teacher",
      },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string })
      .accessToken;

    const studentALogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "clara.schueler",
        displayName: "Clara Geheimname",
        role: "student",
      },
    });
    const studentA = studentALogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };

    const studentBLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "lukas.optout",
        displayName: "Lukas Privatname",
        role: "student",
      },
    });
    const studentB = studentBLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };

    // Teacher creates course.
    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: {
        slug: "2026-27/if-q1-gk1",
        title: "Informatik Q1 GK1",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const course = courseRes.json() as { id: string; slug: string };

    // Enroll both students in the course.
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(studentA.principal.userId));
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(studentB.principal.userId));
    });

    // Teacher creates assignment.
    const assignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: {
        slug: "q1-lds/queue-intro",
        title: "Warteschlange Einführung",
        moduleKind: "java",
        starterFiles: [
          { path: "Queue.java", content: "public class Queue { /* starter */ }" },
        ],
      },
    });
    expect(assignRes.statusCode).toBe(201);
    const assignment = assignRes.json() as { id: string };

    // Student A opens assignment -> creates workspace + refs/oide/baseline!
    const openARes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${assignment.id}/open`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentA.accessToken}`,
      },
    });
    expect(openARes.statusCode).toBe(201);
    const wsA = openARes.json() as {
      id: string;
      files: Array<{ id: string; path: string }>;
    };
    expect(wsA.files[0]!.path).toBe("Queue.java");

    // Verify refs/oide/baseline exists in GitObjectStore.
    const baselineOid = await backend.gitStore.readRef(
      Number(wsA.id),
      "refs/oide/baseline",
    );
    expect(baselineOid).toMatch(/^[0-9a-f]{40}$/);

    // Re-opening returns same workspace idempotently (200).
    const reopenARes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${assignment.id}/open`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentA.accessToken}`,
      },
    });
    expect(reopenARes.statusCode).toBe(200);
    expect(reopenARes.json().id).toBe(wsA.id);

    // Student B opens assignment and writes "// nicht zeigen" on line 1!
    const openBRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${assignment.id}/open`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentB.accessToken}`,
      },
    });
    expect(openBRes.statusCode).toBe(201);
    const wsB = openBRes.json() as {
      id: string;
      files: Array<{ id: string }>;
    };

    const optOutSave = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${wsB.id}/files/${wsB.files[0]!.id}`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentB.accessToken}`,
      },
      payload: {
        content: "// nicht zeigen\npublic class Queue { /* private */ }",
        expectedVersion: 1,
        clientSessionId: "sess-B",
        clientSeq: 1,
      },
    });
    expect(optOutSave.statusCode).toBe(200);
    expect(optOutSave.json().showcaseOptOut).toBe(true);

    // Teacher creates a /beamer session (oideb_ token).
    const beamerSessionRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/beamer-sessions`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: { assignmentId: assignment.id },
    });
    expect(beamerSessionRes.statusCode).toBe(201);
    const beamerSession = beamerSessionRes.json() as {
      token: string;
      streamTopic: string;
    };
    expect(beamerSession.token.startsWith("oideb_")).toBe(true);

    // GET /api/v2/beamer/workspaces returns ONLY Student A's workspace, strictly PII-free!
    const beamerWsRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/beamer/workspaces",
      headers: {
        host: "localhost",
        authorization: `Bearer ${beamerSession.token}`,
      },
    });
    expect(beamerWsRes.statusCode).toBe(200);
    const views = beamerWsRes.json() as Array<{
      slotId: string;
      anonymousLabel: string;
      files: Array<{ path: string; content: string }>;
    }>;
    expect(views.length).toBe(1);
    expect(views[0]!.anonymousLabel).toBe("Lösung A");

    const serialized = JSON.stringify(views);
    expect(serialized).not.toContain("clara.schueler");
    expect(serialized).not.toContain("Clara Geheimname");
    expect(serialized).not.toContain("lukas.optout");
    expect(serialized).not.toContain("Lukas Privatname");
    expect(serialized).not.toContain("private");

    // Teacher staging Student B's opted-out workspace is refused with 403 opt_out_enforced!
    const stageBlocked = await backend.app.inject({
      method: "POST",
      url: "/api/v2/beamer/stage",
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: {
        beamerToken: beamerSession.token,
        workspaceId: wsB.id,
      },
    });
    expect(stageBlocked.statusCode).toBe(403);
    expect(stageBlocked.json().code).toBe("opt_out_enforced");

    // Teacher staging Student A's non-opted-out workspace succeeds!
    const stageOk = await backend.app.inject({
      method: "POST",
      url: "/api/v2/beamer/stage",
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
      payload: {
        beamerToken: beamerSession.token,
        workspaceId: wsA.id,
        anonymousLabel: "Lösung A",
      },
    });
    expect(stageOk.statusCode).toBe(200);
    expect(stageOk.json().staged).toBe(true);
  });
});
