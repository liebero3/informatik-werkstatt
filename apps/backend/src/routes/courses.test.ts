import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-courses-sg-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

describe("SpeedGrader 2.0 Course Submissions & Feedback Routes", () => {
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

  it("lists student submissions normally and strips all PII in ?blind=1 mode, plus enforces staff authZ, CSRF & multi-tenant school isolation", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Teacher login (cookie mode too to test CSRF enforcement)
    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "lehrer.ada",
        displayName: "Ada Lovelace",
        role: "teacher",
        mode: "cookie",
      },
    });
    expect(teacherLogin.statusCode).toBe(200);
    const teacherCookie = teacherLogin.cookies[0]!;
    const teacherCsrf = (teacherLogin.json() as { csrfToken: string }).csrfToken;
    const teacherAuthHeaders = {
      host: "localhost",
      cookie: `${teacherCookie.name}=${teacherCookie.value}`,
    };

    // Student login
    const studentLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "max.geheim",
        displayName: "Max Mustermann",
        role: "student",
      },
    });
    const student = studentLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };

    // Set student email in DB to verify 0 email leak in blind mode
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE users SET email = ? WHERE id = ?").run(
        "max.geheim@schule.example",
        Number(student.principal.userId),
      );
    });

    // Create course & assignment
    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { ...teacherAuthHeaders, "x-csrf-token": teacherCsrf },
      payload: {
        slug: "2026-27/q1-inf-sg",
        title: "Q1 SpeedGrader Kurs",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const course = courseRes.json() as { id: string };

    // Enroll student
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(student.principal.userId));
    });

    const assignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: { ...teacherAuthHeaders, "x-csrf-token": teacherCsrf },
      payload: {
        slug: "q1-sg/stack-check",
        title: "Stack Implementierung",
        moduleKind: "java",
        starterFiles: [
          { path: "Stack.java", content: "public class Stack { /* code */ }" },
        ],
      },
    });
    expect(assignRes.statusCode).toBe(201);
    const assignment = assignRes.json() as { id: string };

    // Student opens workspace
    const openRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${assignment.id}/open`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${student.accessToken}`,
      },
    });
    expect(openRes.statusCode).toBe(201);
    const ws = openRes.json() as { id: string };

    // 1. Student MUST get 403 on GET /submissions and POST /feedback
    const studentGetRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${student.accessToken}`,
      },
    });
    expect(studentGetRes.statusCode).toBe(403);

    const studentPostRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${ws.id}/feedback`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: { comment: "Self grade" },
    });
    expect(studentPostRes.statusCode).toBe(403);

    // 2. Teacher gets normal submissions with student identity
    const normalRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions?assignmentId=${assignment.id}&blind=0`,
      headers: teacherAuthHeaders,
    });
    expect(normalRes.statusCode).toBe(200);
    const normalList = normalRes.json() as Array<{
      workspaceId: string;
      studentLabel: string;
      blind: boolean;
      student?: { userId: string; username: string; displayName: string; email?: string };
      files: Array<{ path: string; content: string }>;
    }>;
    expect(normalList).toHaveLength(1);
    expect(normalList[0]!.blind).toBe(false);
    expect(normalList[0]!.studentLabel).toBe("Max Mustermann");
    expect(normalList[0]!.student?.username).toBe("max.geheim");
    expect(normalList[0]!.files[0]!.path).toBe("Stack.java");

    // 3. Teacher gets ?blind=1 submissions -> strictly 0 student PII!
    const blindRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions?assignmentId=${assignment.id}&blind=1`,
      headers: teacherAuthHeaders,
    });
    expect(blindRes.statusCode).toBe(200);
    const blindList = blindRes.json() as Array<{
      workspaceId: string;
      studentLabel: string;
      blind: boolean;
      student?: unknown;
    }>;
    expect(blindList).toHaveLength(1);
    expect(blindList[0]!.blind).toBe(true);
    expect(blindList[0]!.studentLabel).toBe("Abgabe #1");
    expect(blindList[0]!.student).toBeUndefined();
    const blindSerialized = JSON.stringify(blindList);
    expect(blindSerialized).not.toContain("Max Mustermann");
    expect(blindSerialized).not.toContain("max.geheim");
    expect(blindSerialized).not.toContain("schule.example");

    // 4. POST feedback without CSRF token on cookie auth MUST fail with 403
    const noCsrfRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${ws.id}/feedback`,
      headers: teacherAuthHeaders,
      payload: {
        comment: "#leerfall bitte abfangen",
        score: 8,
        status: "needs_revision",
      },
    });
    expect(noCsrfRes.statusCode).toBe(403);

    // 5. POST feedback WITH CSRF succeeds (201) and persists in workspace_issues + workspace_assessments
    const feedbackRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${ws.id}/feedback`,
      headers: { ...teacherAuthHeaders, "x-csrf-token": teacherCsrf },
      payload: {
        comment: "#leerfall Bitte isEmpty() vor top() prüfen.",
        targetRef: { v: 1, kind: "text_range", path: "Stack.java", start_line: 1, end_line: 1 },
        score: 8.5,
        scoreMax: 10,
        status: "needs_revision",
      },
    });
    expect(feedbackRes.statusCode).toBe(201);
    const saved = feedbackRes.json() as {
      issueId: string;
      issueNumber: number;
      status: string;
      score: number;
    };
    expect(saved.issueNumber).toBe(1);
    expect(saved.status).toBe("needs_revision");
    expect(saved.score).toBe(8.5);

    // Verify GET submissions now reflects feedback & status
    const afterRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions?assignmentId=${assignment.id}`,
      headers: teacherAuthHeaders,
    });
    expect(afterRes.statusCode).toBe(200);
    const afterList = afterRes.json() as Array<{
      submissionStatus: string;
      score: number;
      feedback: Array<{ body: string }>;
    }>;
    expect(afterList[0]!.submissionStatus).toBe("needs_revision");
    expect(afterList[0]!.score).toBe(8.5);
    expect(afterList[0]!.feedback[0]!.body).toContain("#leerfall");

    // A later comment without points (as the oral protocol sends it) keeps the points given before.
    const commentOnlyRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${ws.id}/feedback`,
      headers: { ...teacherAuthHeaders, "x-csrf-token": teacherCsrf },
      payload: { comment: "Im Gespräch sicher erklärt.", status: "reviewed" },
    });
    expect(commentOnlyRes.statusCode).toBe(201);
    const regradedRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions?assignmentId=${assignment.id}`,
      headers: teacherAuthHeaders,
    });
    expect(regradedRes.json()[0]).toMatchObject({
      submissionStatus: "reviewed",
      score: 8.5,
      scoreMax: 10,
    });

    // 6. Multi-tenant isolation: Teacher in a different school gets 403!
    const otherSchoolTeacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "fremd.lehrer",
        displayName: "Fremde Lehrkraft",
        role: "teacher",
      },
    });
    const otherTeacher = otherSchoolTeacherLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    // Move other teacher to a second school
    backend.dbManager.writeTx((db) => {
      const schRes = db
        .prepare("INSERT INTO schools (slug, name) VALUES ('other-school', 'Other School')")
        .run();
      const otherSchoolId = Number(schRes.lastInsertRowid);
      db.prepare("UPDATE users SET school_id = ? WHERE id = ?").run(
        otherSchoolId,
        Number(otherTeacher.principal.userId),
      );
    });

    const crossSchoolGet = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${otherTeacher.accessToken}`,
      },
    });
    expect(crossSchoolGet.statusCode).toBe(403);

    const crossSchoolPost = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${ws.id}/feedback`,
      headers: {
        host: "localhost",
        authorization: `Bearer ${otherTeacher.accessToken}`,
      },
      payload: { comment: "Cross-tenant attempt" },
    });
    expect(crossSchoolPost.statusCode).toBe(403);

    // 7. Regression: workspace with assignment_id = NULL and PII in workspace_name MUST NOT leak student name under ?blind=1!
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name, origin_source)
         VALUES (?, ?, NULL, 'java', 'Max Mustermanns Lösung', 'manual')`,
      ).run(Number(student.principal.userId), Number(course.id));
    });

    const blindAllRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/submissions?blind=1`,
      headers: teacherAuthHeaders,
    });
    expect(blindAllRes.statusCode).toBe(200);
    const blindAllList = blindAllRes.json() as Array<{
      assignmentId?: string;
      assignmentTitle: string;
    }>;
    const freeSubmission = blindAllList.find((s) => s.assignmentId === undefined);
    expect(freeSubmission).toBeDefined();
    expect(freeSubmission!.assignmentTitle).toBe("Freie Abgabe");
    expect(JSON.stringify(blindAllList)).not.toContain("Max Mustermann");
  });

  it("persists and returns instructionsMarkdown on assignment summary and workspace detail endpoints (#42)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "lehrer.task",
        displayName: "Lehrkraft Aufgabe",
        role: "teacher",
      },
    });
    expect(teacherLogin.statusCode).toBe(200);
    const teacher = teacherLogin.json() as { accessToken: string };
    const teacherHeaders = {
      host: "localhost",
      authorization: `Bearer ${teacher.accessToken}`,
    };

    const studentLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "schueler.task",
        displayName: "Schüler Aufgabe",
        role: "student",
      },
    });
    expect(studentLogin.statusCode).toBe(200);
    const student = studentLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    const studentHeaders = {
      host: "localhost",
      authorization: `Bearer ${student.accessToken}`,
    };

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: teacherHeaders,
      payload: {
        slug: "2026-27/q1-inf-tasks",
        title: "Q1 Aufgabenstellungen",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const course = courseRes.json() as { id: string };

    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(student.principal.userId));
    });

    const instructionsMd =
      "# Warteschlange (NRW Queue)\n\nImplementiere die Methode `druckeAlle(Queue<String> q)`.\n";

    // 1. Assignment WITH instructionsMarkdown
    const withTaskRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q1-tasks/queue-with-md",
        title: "Warteschlange mit Anleitung",
        moduleKind: "java",
        instructionsMarkdown: instructionsMd,
      },
    });
    expect(withTaskRes.statusCode).toBe(201);
    const withTask = withTaskRes.json() as { id: string; instructionsMarkdown?: string };
    expect(withTask.instructionsMarkdown).toBe(instructionsMd);

    // 2. Assignment with whitespace-only instructionsMarkdown -> omitted
    const emptyTaskRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q1-tasks/queue-empty-md",
        title: "Warteschlange ohne Anleitung",
        moduleKind: "java",
        instructionsMarkdown: "   \n\t  ",
      },
    });
    expect(emptyTaskRes.statusCode).toBe(201);
    const emptyTask = emptyTaskRes.json() as { id: string; instructionsMarkdown?: string };
    expect(emptyTask.instructionsMarkdown).toBeUndefined();

    // 3. GET /courses/:courseId/assignments returns instructionsMarkdown only when non-empty
    const listRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: studentHeaders,
    });
    expect(listRes.statusCode).toBe(200);
    const list = listRes.json() as Array<{ id: string; instructionsMarkdown?: string }>;
    expect(list.find((a) => a.id === withTask.id)?.instructionsMarkdown).toBe(instructionsMd);
    expect(list.find((a) => a.id === emptyTask.id)?.instructionsMarkdown).toBeUndefined();

    // 4. POST /assignments/:id/open and GET /workspaces/:wsId return instructionsMarkdown
    const openWithRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${withTask.id}/open`,
      headers: studentHeaders,
    });
    expect(openWithRes.statusCode).toBe(201);
    const openedWs = openWithRes.json() as { id: string; instructionsMarkdown?: string };
    expect(openedWs.instructionsMarkdown).toBe(instructionsMd);

    const getWsRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${openedWs.id}`,
      headers: studentHeaders,
    });
    expect(getWsRes.statusCode).toBe(200);
    expect((getWsRes.json() as { instructionsMarkdown?: string }).instructionsMarkdown).toBe(
      instructionsMd,
    );

    // 5. Opening assignment with empty instructions omits instructionsMarkdown
    const openEmptyRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${emptyTask.id}/open`,
      headers: studentHeaders,
    });
    expect(openEmptyRes.statusCode).toBe(201);
    expect(
      (openEmptyRes.json() as { instructionsMarkdown?: string }).instructionsMarkdown,
    ).toBeUndefined();
  });

  it("returns authorized continue-work, due tasks, and confirmed statuses via GET /api/v2/courses/home-summary (#118)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Unauthenticated call must fail with 401
    const unauthRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: { host: "localhost" },
    });
    expect(unauthRes.statusCode).toBe(401);

    const teacherLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "lehrer.home",
        displayName: "Lehrkraft Home",
        role: "teacher",
      },
    });
    const teacherToken = (teacherLogin.json() as { accessToken: string }).accessToken;
    const teacherHeaders = {
      host: "localhost",
      authorization: `Bearer ${teacherToken}`,
    };

    const studentALogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "student.alpha",
        displayName: "Alpha",
        role: "student",
      },
    });
    const studentA = studentALogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    const studentAHeaders = {
      host: "localhost",
      authorization: `Bearer ${studentA.accessToken}`,
    };

    const studentBLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: {
        username: "student.beta",
        displayName: "Beta",
        role: "student",
      },
    });
    const studentB = studentBLogin.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    const studentBHeaders = {
      host: "localhost",
      authorization: `Bearer ${studentB.accessToken}`,
    };

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: teacherHeaders,
      payload: {
        slug: "2026-27/q1-home-summary",
        title: "Q1 Datenbanken",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const course = courseRes.json() as { id: string };

    // Enroll both students in the same course
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(studentA.principal.userId));
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number(course.id), Number(studentB.principal.userId));
    });

    const assignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q1-home/left-join",
        title: "Instahub LEFT JOIN",
        moduleKind: "sql",
        dueAt: "2026-12-20T18:00:00.000Z",
      },
    });
    expect(assignRes.statusCode).toBe(201);
    const assignment = assignRes.json() as { id: string };

    // Before opening any workspace: latestItem is null and upcomingDue status is "open" (never completed!)
    const beforeRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: studentAHeaders,
    });
    expect(beforeRes.statusCode).toBe(200);
    const beforeBody = beforeRes.json() as {
      latestItem: unknown;
      upcomingDue: Array<{ assignmentId: string; status: string }>;
      assignmentStatuses: unknown[];
    };
    expect(beforeBody.latestItem).toBeNull();
    expect(beforeBody.assignmentStatuses).toEqual([]);
    expect(beforeBody.upcomingDue).toHaveLength(1);
    expect(beforeBody.upcomingDue[0]?.status).toBe("open");

    // Student A opens the assignment workspace -> confirmed "in_progress"
    const openRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/assignments/${assignment.id}/open`,
      headers: studentAHeaders,
    });
    expect(openRes.statusCode).toBe(201);
    const openedWs = openRes.json() as { id: string };

    const afterOpenA = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: studentAHeaders,
    });
    expect(afterOpenA.statusCode).toBe(200);
    const bodyA = afterOpenA.json() as {
      latestItem: {
        workspaceId: string;
        assignmentSlug: string;
        courseSlug: string;
        status: string;
      } | null;
      upcomingDue: Array<{ status: string; workspaceId?: string }>;
    };
    expect(bodyA.latestItem?.workspaceId).toBe(openedWs.id);
    expect(bodyA.latestItem?.courseSlug).toBe("2026-27/q1-home-summary");
    expect(bodyA.latestItem?.assignmentSlug).toBe("q1-home/left-join");
    expect(bodyA.latestItem?.status).toBe("in_progress");
    expect(bodyA.upcomingDue[0]?.status).toBe("in_progress");

    // Student B (account switch on shared device) must NOT see Student A's workspace!
    const summaryB = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: studentBHeaders,
    });
    expect(summaryB.statusCode).toBe(200);
    const bodyB = summaryB.json() as {
      latestItem: unknown;
      upcomingDue: Array<{ status: string }>;
      assignmentStatuses: unknown[];
    };
    expect(bodyB.latestItem).toBeNull();
    expect(bodyB.assignmentStatuses).toEqual([]);
    expect(bodyB.upcomingDue[0]?.status).toBe("open");

    // Teacher gives needs_revision feedback -> confirmed "needs_revision" for Student A
    const feedbackRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/submissions/${openedWs.id}/feedback`,
      headers: teacherHeaders,
      payload: {
        comment: "Bitte noch LEFT JOIN prüfen.",
        status: "needs_revision",
      },
    });
    expect(feedbackRes.statusCode).toBe(201);

    const afterFeedbackA = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: studentAHeaders,
    });
    expect(afterFeedbackA.statusCode).toBe(200);
    const revisedA = afterFeedbackA.json() as {
      latestItem: { status: string } | null;
      upcomingDue: Array<{ status: string }>;
    };
    expect(revisedA.latestItem?.status).toBe("needs_revision");
    expect(revisedA.upcomingDue[0]?.status).toBe("needs_revision");

    // Draft and archived assignments with due dates MUST be hidden from students in home-summary
    const draftAssignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q1-home/draft-exam",
        title: "Geheimer Klausur-Entwurf",
        moduleKind: "sql",
        dueAt: "2026-12-15T18:00:00.000Z",
      },
    });
    expect(draftAssignRes.statusCode).toBe(201);
    const draftAssign = draftAssignRes.json() as { id: string };

    const archivedAssignRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course.id}/assignments`,
      headers: teacherHeaders,
      payload: {
        slug: "q1-home/old-task",
        title: "Archivierte Aufgabe",
        moduleKind: "sql",
        dueAt: "2026-12-16T18:00:00.000Z",
      },
    });
    expect(archivedAssignRes.statusCode).toBe(201);
    const archivedAssign = archivedAssignRes.json() as { id: string };

    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE assignments SET visibility = 'draft' WHERE id = ?").run(
        Number(draftAssign.id),
      );
      db.prepare("UPDATE assignments SET visibility = 'archived' WHERE id = ?").run(
        Number(archivedAssign.id),
      );
    });

    const studentFilteredRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: studentAHeaders,
    });
    expect(studentFilteredRes.statusCode).toBe(200);
    const studentFiltered = studentFilteredRes.json() as {
      upcomingDue: Array<{ assignmentId: string; assignmentTitle: string }>;
    };
    expect(studentFiltered.upcomingDue.map((d) => d.assignmentId)).toEqual([assignment.id]);

    // Course teacher still sees draft assignments in home-summary, but archived ones are done
    const teacherRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: teacherHeaders,
    });
    expect(teacherRes.statusCode).toBe(200);
    const teacherBody = teacherRes.json() as {
      upcomingDue: Array<{ assignmentId: string }>;
    };
    expect(teacherBody.upcomingDue.map((d) => d.assignmentId)).toEqual([
      draftAssign.id,
      assignment.id,
    ]);

    // Eight old archived due dates (the size of the list) must not push out the current ones.
    for (let i = 0; i < 8; i += 1) {
      const old = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${course.id}/assignments`,
        headers: teacherHeaders,
        payload: {
          slug: `q1-home/alt-${i}`,
          title: `Alt ${i}`,
          moduleKind: "sql",
          dueAt: `2025-01-0${i + 1}T10:00:00.000Z`,
        },
      });
      const { id } = old.json() as { id: string };
      const detail = await backend.app.inject({
        method: "GET",
        url: `/api/v2/assignments/${id}`,
        headers: teacherHeaders,
      });
      const archived = await backend.app.inject({
        method: "PATCH",
        url: `/api/v2/assignments/${id}`,
        headers: teacherHeaders,
        payload: {
          expectedUpdatedAt: (detail.json() as { updatedAt: string }).updatedAt,
          visibility: "archived",
        },
      });
      expect(archived.statusCode).toBe(200);
    }
    const teacherLater = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses/home-summary",
      headers: teacherHeaders,
    });
    expect(
      (teacherLater.json() as { upcomingDue: Array<{ assignmentId: string }> }).upcomingDue.map(
        (d) => d.assignmentId,
      ),
    ).toEqual([draftAssign.id, assignment.id]);
  });
});
