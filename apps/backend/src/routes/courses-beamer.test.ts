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

    // Atomic teacher-only GET /api/v2/courses/:courseId/beamer-candidates returns exact workspaceId <-> anonymousLabel mapping, excluding opt-outs and 0 PII.
    const candidatesRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/beamer-candidates?assignmentId=${assignment.id}`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${teacherToken}`,
      },
    });
    expect(candidatesRes.statusCode).toBe(200);
    const candidates = candidatesRes.json() as Array<{
      workspaceId: string;
      slotId: string;
      anonymousLabel: string;
      moduleKind: string;
      fileCount: number;
      updatedAt: string;
    }>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.workspaceId).toBe(wsA.id);
    expect(candidates[0]!.slotId).toBe("slot-1");
    expect(candidates[0]!.anonymousLabel).toBe("Lösung A");
    expect(candidates[0]!.fileCount).toBe(1);
    expect(JSON.stringify(candidates)).not.toContain("clara.schueler");
    expect(JSON.stringify(candidates)).not.toContain("Clara Geheimname");

    // Students are refused access to beamer-candidates (403).
    const studentCandidatesRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/beamer-candidates`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${studentA.accessToken}`,
      },
    });
    expect(studentCandidatesRes.statusCode).toBe(403);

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
    // Finding #1: Staged topic uses public non-secret ID, never oideb_!
    expect(stageOk.json().topic).not.toContain("oideb_");
  });

  it("shows free projects but never exam work when a beamer session covers the whole course", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "frau.beamer", role: "teacher" },
    });
    const teacher = login.json() as {
      accessToken: string;
      principal: { userId: string; schoolId: string };
    };
    const headers = {
      host: "localhost",
      authorization: `Bearer ${teacher.accessToken}`,
    };
    const { id: courseId } = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/courses",
        headers,
        payload: { slug: "2026-27/beamer-all", title: "Beamer", schoolYear: "2026/27" },
      })
    ).json() as { id: string };

    const [freeId, examId] = backend.dbManager.writeTx((db) => {
      const userId = Number(teacher.principal.userId);
      const exam = db
        .prepare(
          `INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes, created_by)
           SELECT school_id, id, 'Klausur', 'java', 'running', 60, ? FROM courses WHERE id = ?`,
        )
        .run(userId, Number(courseId));
      const attempt = db
        .prepare("INSERT INTO exam_attempts (exam_id, user_id) VALUES (?, ?)")
        .run(Number(exam.lastInsertRowid), userId);
      return [null, Number(attempt.lastInsertRowid)].map((attemptId) =>
        String(
          db
            .prepare(
              `INSERT INTO workspaces (owner_id, course_id, exam_attempt_id, kind, name)
               VALUES (?, ?, ?, 'java', 'Arbeit')`,
            )
            .run(userId, Number(courseId), attemptId).lastInsertRowid,
        ),
      );
    }) as [string, string];

    // The other kind of exam work: an assignment in exam mode.
    const { id: examAssignmentId } = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseId}/assignments`,
        headers,
        payload: {
          slug: "2026-27/beamer-all/klausur",
          title: "Klausur",
          moduleKind: "java",
          preset: "exam",
          starterFiles: [{ path: "Main.java", content: "public class Main {}" }],
        },
      })
    ).json() as { id: string };
    const { id: examModeId } = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/assignments/${examAssignmentId}/open`,
        headers,
      })
    ).json() as { id: string };

    const candidates = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${courseId}/beamer-candidates`,
      headers,
    });
    expect(
      (candidates.json() as { workspaceId: string }[]).map((c) => c.workspaceId),
    ).toEqual([freeId]);

    const { token } = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseId}/beamer-sessions`,
        headers,
        payload: {},
      })
    ).json() as { token: string };
    const views = await backend.app.inject({
      method: "GET",
      url: "/api/v2/beamer/workspaces",
      headers: { host: "localhost", authorization: `Bearer ${token}` },
    });
    expect((views.json() as { slotId: string }[]).map((v) => v.slotId)).toEqual([
      `slot-${freeId}`,
    ]);

    const stage = async (payload: object) =>
      (
        await backend.app.inject({
          method: "POST",
          url: "/api/v2/beamer/stage",
          headers,
          payload: { beamerToken: token, ...payload },
        })
      ).statusCode;
    expect(await stage({ workspaceId: freeId })).toBe(200);
    expect(examModeId).toMatch(/^\d+$/);
    for (const id of [examId, examModeId]) {
      expect(await stage({ workspaceId: id })).toBe(404);
      expect(await stage({ workspaceId: freeId, secondaryWorkspaceId: id })).toBe(404);
    }
  });

  it("enforces strict multi-tenant school_id and course_memberships isolation across courses and beamer", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Teacher A in School A creates Course A.
    const teacherALogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "teacher.a", role: "teacher" },
    });
    const teacherAToken = (teacherALogin.json() as { accessToken: string })
      .accessToken;

    const courseARes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "localhost", authorization: `Bearer ${teacherAToken}` },
      payload: {
        slug: "2026-27/school-a-course",
        title: "School A Course",
        schoolYear: "2026/27",
      },
    });
    expect(courseARes.statusCode).toBe(201);
    const courseA = courseARes.json() as { id: string };

    // Unrelated Teacher A2 in SAME School A (NOT a member of Course A).
    const teacherA2Login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "teacher.a2", role: "teacher" },
    });
    const teacherA2Token = (teacherA2Login.json() as { accessToken: string })
      .accessToken;

    // School Admin B in DIFFERENT School B.
    const schoolBAdminToken = backend.dbManager.writeTx((db) => {
      const schoolBId = Number(
        db
          .prepare(
            "INSERT INTO schools (slug, name, short_code) VALUES ('school-b-mt', 'School B', 'SCB')",
          )
          .run().lastInsertRowid,
      );
      const adminBId = Number(
        db
          .prepare(
            "INSERT INTO users (school_id, username, display_name, school_role) VALUES (?, 'admin.b', 'Admin B', 'school_admin')",
          )
          .run(schoolBId).lastInsertRowid,
      );
      return backend.sessionService.createSession({
        userId: adminBId,
        authMethod: "password",
      }).accessToken;
    });

    // Neither Teacher A2 nor School B's school_admin can create assignments in Course A (403)!
    for (const token of [teacherA2Token, schoolBAdminToken]) {
      const res = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseA.id}/assignments`,
        headers: { host: "localhost", authorization: `Bearer ${token}` },
        payload: {
          slug: "q1/unauth-assign",
          title: "Unauth",
          moduleKind: "java",
        },
      });
      expect(res.statusCode).toBe(403);

      const beamerRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseA.id}/beamer-sessions`,
        headers: { host: "localhost", authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(beamerRes.statusCode).toBe(403);

      const candidatesRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/courses/${courseA.id}/beamer-candidates`,
        headers: { host: "localhost", authorization: `Bearer ${token}` },
      });
      expect(candidatesRes.statusCode).toBe(403);
    }

    // Teacher A creates a valid beamer session for Course A; Teacher A2 & School Admin B CANNOT stage to it (403)!
    const beamerA = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${courseA.id}/beamer-sessions`,
        headers: { host: "localhost", authorization: `Bearer ${teacherAToken}` },
        payload: {},
      })
    ).json() as { token: string };

    for (const token of [teacherA2Token, schoolBAdminToken]) {
      const stageRes = await backend.app.inject({
        method: "POST",
        url: "/api/v2/beamer/stage",
        headers: { host: "localhost", authorization: `Bearer ${token}` },
        payload: { beamerToken: beamerA.token, workspaceId: "1" },
      });
      expect(stageRes.statusCode).toBe(403);
    }
  });

  it("supports dual-solution beamer staging with excerpt/highlights and enforces opt-out on secondary + mid-comparison revocation", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "teacher.dual", displayName: "Frau Dual", role: "teacher" },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string }).accessToken;

    const student1Login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "s1.dual", displayName: "Anna Geheim", role: "student" },
    });
    const s1 = student1Login.json() as { accessToken: string; principal: { userId: string } };

    const student2Login = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "s2.dual", displayName: "Ben Geheim", role: "student" },
    });
    const s2 = student2Login.json() as { accessToken: string; principal: { userId: string } };

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
      payload: { slug: "2026-27/dual-compare", title: "Dual Compare", schoolYear: "2026/27" },
    });
    const course = courseRes.json() as { id: string };

    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(s1.principal.userId));
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(s2.principal.userId));
    });

    const assignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
      payload: {
        slug: "dual/branching",
        title: "Verzweigung vergleichen",
        moduleKind: "python",
        starterFiles: [{ path: "main.py", content: "x = 5\nif x > 0:\n    print('pos')\n" }],
      },
    });
    const assignment = assignRes.json() as { id: string };

    const ws1 = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/assignments/${assignment.id}/open`,
        headers: { host: "localhost", authorization: `Bearer ${s1.accessToken}` },
      })
    ).json() as { id: string };

    const ws2 = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/assignments/${assignment.id}/open`,
        headers: { host: "localhost", authorization: `Bearer ${s2.accessToken}` },
      })
    ).json() as { id: string };

    const beamerSession = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${course.id}/beamer-sessions`,
        headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
        payload: { assignmentId: assignment.id },
      })
    ).json() as { token: string; streamTopic: string };

    // Stage dual comparison with excerpt, highlights, wrap, fontScale, paused.
    const dualStageRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/beamer/stage",
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
      payload: {
        beamerToken: beamerSession.token,
        workspaceId: ws1.id,
        anonymousLabel: "Lösung A",
        secondaryWorkspaceId: ws2.id,
        secondaryAnonymousLabel: "Lösung B",
        compareMode: "split",
        activePane: "a",
        fontScale: "xl",
        lineWrap: true,
        paused: true,
        excerptStartLine: 1,
        excerptEndLine: 3,
        highlightLines: [2, 3],
        secondaryExcerptStartLine: 1,
        secondaryExcerptEndLine: 2,
        secondaryHighlightLines: [2],
      },
    });
    expect(dualStageRes.statusCode).toBe(200);
    const dualBody = dualStageRes.json() as {
      staged: boolean;
      slotId: string;
      secondarySlotId: string;
      compareMode: string;
    };
    expect(dualBody.staged).toBe(true);
    expect(dualBody.slotId).toBe(`slot-${ws1.id}`);
    expect(dualBody.secondarySlotId).toBe(`slot-${ws2.id}`);
    expect(dualBody.compareMode).toBe("split");

    // Student 2 revokes consent mid-comparison via explicit showcase-opt-out PATCH.
    const optOutRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws2.id}/showcase-opt-out`,
      headers: { host: "localhost", authorization: `Bearer ${s2.accessToken}` },
      payload: { showcaseOptOut: true },
    });
    expect(optOutRes.statusCode).toBe(200);

    // Re-fetching /api/v2/beamer/workspaces immediately omits ws2 while preserving ws1's stable slotId.
    const viewsAfterOptOut = (
      await backend.app.inject({
        method: "GET",
        url: "/api/v2/beamer/workspaces",
        headers: { host: "localhost", authorization: `Bearer ${beamerSession.token}` },
      })
    ).json() as Array<{ slotId: string; anonymousLabel: string }>;
    expect(viewsAfterOptOut).toHaveLength(1);
    expect(viewsAfterOptOut[0]!.slotId).toBe(`slot-${ws1.id}`);
    expect(JSON.stringify(viewsAfterOptOut)).not.toContain("Anna Geheim");
    expect(JSON.stringify(viewsAfterOptOut)).not.toContain("Ben Geheim");

    // Attempting to stage ws2 as secondary is now refused with 403 opt_out_enforced.
    const blockedSecondaryRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/beamer/stage",
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
      payload: {
        beamerToken: beamerSession.token,
        workspaceId: ws1.id,
        secondaryWorkspaceId: ws2.id,
        compareMode: "split",
      },
    });
    expect(blockedSecondaryRes.statusCode).toBe(403);
    expect(blockedSecondaryRes.json().code).toBe("opt_out_enforced");

    // Assignment-scoped beamer session rejects staging a workspace from a different assignment in the same course (404).
    const otherAssign = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${course.id}/assignments`,
        headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
        payload: {
          slug: "dual/other-task",
          title: "Andere Aufgabe",
          moduleKind: "python",
          starterFiles: [{ path: "other.py", content: "print(1)\n" }],
        },
      })
    ).json() as { id: string };

    const wsOtherAssign = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/assignments/${otherAssign.id}/open`,
        headers: { host: "localhost", authorization: `Bearer ${s1.accessToken}` },
      })
    ).json() as { id: string };

    const wrongScopeRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/beamer/stage",
      headers: { host: "localhost", authorization: `Bearer ${teacherToken}` },
      payload: {
        beamerToken: beamerSession.token,
        workspaceId: wsOtherAssign.id,
      },
    });
    expect(wrongScopeRes.statusCode).toBe(404);
    expect(wrongScopeRes.json().code).toBe("workspace_not_found");
  });
});
