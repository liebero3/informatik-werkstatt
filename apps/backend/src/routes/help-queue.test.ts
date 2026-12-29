import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import {
  DEFAULT_HELP_TTL_MS,
  HelpQueueCapacityError,
  HelpQueueService,
  MAX_OPEN_PER_COURSE,
} from "../realtime/help-queue.js";

function makeTempConfig(
  overrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-helpqueue-test-"));
  const base = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.test.local",
    OIDE_EMBED_HOST: "embed.test.local",
    OIDE_SANDBOX_HOST: "sandbox.test.local",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return {
    dir,
    config: { ...base, ...overrides },
  };
}

async function devLogin(
  backend: BackendApp,
  username: string,
  role: "teacher" | "student",
  displayName?: string,
): Promise<{ readonly token: string; readonly userId: number }> {
  const res = await backend.app.inject({
    method: "POST",
    url: "/api/v2/auth/dev-login",
    headers: { host: "ide.test.local" },
    payload: {
      username,
      role,
      mode: "bearer",
      ...(displayName !== undefined ? { displayName } : {}),
    },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json<{
    accessToken: string;
    principal: { userId: string };
  }>();
  return {
    token: body.accessToken,
    userId: Number.parseInt(body.principal.userId, 10),
  };
}

async function devLoginCookie(
  backend: BackendApp,
  username: string,
  role: "teacher" | "student",
): Promise<{
  readonly cookieHeader: string;
  readonly csrfToken: string;
  readonly userId: number;
}> {
  const res = await backend.app.inject({
    method: "POST",
    url: "/api/v2/auth/dev-login",
    headers: { host: "ide.test.local" },
    payload: { username, role, mode: "cookie" },
  });
  expect(res.statusCode).toBe(200);
  const setCookie = res.headers["set-cookie"];
  const rawCookie = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
  const cookiePair = rawCookie.split(";")[0]!;
  expect(cookiePair.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);

  const meRes = await backend.app.inject({
    method: "GET",
    url: "/api/v2/auth/me",
    headers: {
      host: "ide.test.local",
      cookie: cookiePair,
    },
  });
  expect(meRes.statusCode).toBe(200);
  const me = meRes.json<{
    csrfToken: string;
    principal: { userId: string };
  }>();
  return {
    cookieHeader: cookiePair,
    csrfToken: me.csrfToken,
    userId: Number.parseInt(me.principal.userId, 10),
  };
}

describe("Quiet Live-Help Queue & Sammel-Hinweis-Alarm", () => {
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

  it("handles student raise/lower hand, deduplication, >=3 cluster alerts, and staff claim/resolve", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const publishedEvents: Array<{ readonly topic: string; readonly event: unknown }> = [];
    const origPublish = backend.broker.publish.bind(backend.broker);
    backend.broker.publish = (topic, event) => {
      publishedEvents.push({ topic, event });
      return origPublish(topic, event);
    };

    const teacher = await devLogin(backend, "frau-schmidt", "teacher", "Frau Schmidt");
    const student1 = await devLogin(backend, "mia-m", "student", "Mia M.");
    const student2 = await devLogin(backend, "leon-k", "student", "Leon K.");
    const student3 = await devLogin(backend, "sara-t", "student", "Sara T.");

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {
        slug: "2026-27/q1-inf-help",
        title: "Q1 Informatik GK",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = Number.parseInt(courseRes.json<{ id: string }>().id, 10);

    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual'),
                (?, ?, 'student', 'manual'),
                (?, ?, 'student', 'manual')`,
      ).run(
        courseId,
        student1.userId,
        courseId,
        student2.userId,
        courseId,
        student3.userId,
      );
    }, "test:enroll-help-students");

    // Student 1 raises hand for "syntax"
    const raise1 = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student1.token}`,
      },
      payload: {
        topicTag: "syntax",
        note: "Semikolon fehlt?",
      },
    });
    expect(raise1.statusCode).toBe(201);
    const req1 = raise1.json<{ id: string; topicTag: string; note?: string; status: string }>();
    expect(req1.status).toBe("open");
    expect(req1.topicTag).toBe("syntax");

    // Deduplication: Student 1 updates topicTag to "pointers" and note in-place
    const raise1Update = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student1.token}`,
      },
      payload: {
        topicTag: "pointers",
        note: "head wird null nach dequeue",
      },
    });
    expect(raise1Update.statusCode).toBe(200);
    const req1Updated = raise1Update.json<{ id: string; topicTag: string; note?: string }>();
    expect(req1Updated.id).toBe(req1.id);
    expect(req1Updated.topicTag).toBe("pointers");
    expect(req1Updated.note).toBe("head wird null nach dequeue");

    // Student 2 and Student 3 also raise hand with "pointers" -> triggers Sammel-Hinweis-Alarm (>= 3)
    const raise2 = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student2.token}`,
      },
      payload: { topicTag: "pointers" },
    });
    expect(raise2.statusCode).toBe(201);

    const raise3 = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student3.token}`,
      },
      payload: { topicTag: "pointers", note: "nextNode zeigt falsch" },
    });
    expect(raise3.statusCode).toBe(201);

    // Verify SSE broadcast on course:<courseId> carries zero student PII
    expect(publishedEvents.length).toBeGreaterThanOrEqual(3);
    for (const evt of publishedEvents) {
      expect(evt.topic).toBe(`course:${courseId}`);
      const serialized = JSON.stringify(evt.event);
      expect(serialized).not.toContain("Mia");
      expect(serialized).not.toContain("Leon");
      expect(serialized).not.toContain("dequeue");
    }

    // Teacher fetches ordered FIFO queue + active clusterAlerts
    const listRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(listRes.statusCode).toBe(200);
    const queue = listRes.json<{
      requests: Array<{ id: string; studentDisplayName: string; topicTag: string; status: string }>;
      clusterAlerts: Array<{ topicTag: string; count: number; messageDe: string }>;
    }>();

    expect(queue.requests).toHaveLength(3);
    expect(queue.requests.map((r) => r.studentDisplayName)).toEqual([
      "Mia M.",
      "Leon K.",
      "Sara T.",
    ]);
    expect(queue.clusterAlerts).toHaveLength(1);
    expect(queue.clusterAlerts[0]!.topicTag).toBe("pointers");
    expect(queue.clusterAlerts[0]!.count).toBe(3);
    expect(queue.clusterAlerts[0]!.messageDe).toContain("Sammel-Hinweis-Alarm");
    expect(queue.clusterAlerts[0]!.messageDe).toContain("Zeiger & Referenzen");

    // Teacher claims Student 1's request -> still active, alert still active
    const claimRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/courses/${courseId}/help-requests/${req1.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: { status: "claimed" },
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json<{
      request: { status: string; claimedByDisplayName?: string };
      clusterAlerts: Array<{ topicTag: string; count: number }>;
    }>();
    expect(claimed.request.status).toBe("claimed");
    expect(claimed.request.claimedByDisplayName).toBe("Frau Schmidt");
    expect(claimed.clusterAlerts).toHaveLength(1);

    // Teacher resolves Student 1's request -> count drops to 2 -> cluster alert clears!
    const resolveRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/courses/${courseId}/help-requests/${req1.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: { status: "resolved" },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolved = resolveRes.json<{
      request: { status: string };
      clusterAlerts: Array<unknown>;
    }>();
    expect(resolved.request.status).toBe("resolved");
    expect(resolved.clusterAlerts).toHaveLength(0);

    // Student 2 quietly lowers their own hand
    const lowerRes = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/courses/${courseId}/help-requests/mine`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student2.token}`,
      },
    });
    expect(lowerRes.statusCode).toBe(200);
    expect(lowerRes.json<{ removed: boolean }>().removed).toBe(true);

    // Only Student 3 remains
    const afterRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${courseId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(afterRes.statusCode).toBe(200);
    expect(afterRes.json<{ requests: Array<{ studentDisplayName: string }> }>().requests).toHaveLength(1);
  });

  it("tells learners how their own request is doing and nothing about the others", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "frau-schmidt", "teacher", "Frau Schmidt");
    const mia = await devLogin(backend, "mia-m", "student", "Mia M.");
    const leon = await devLogin(backend, "leon-k", "student", "Leon K.");
    const outsider = await devLogin(backend, "outsider", "student");
    const call = (
      token: string,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      payload?: object,
    ) =>
      backend.app.inject({
        method,
        url: `/api/v2/courses${url}`,
        headers: { host: "ide.test.local", authorization: `Bearer ${token}` },
        ...(payload !== undefined ? { payload } : {}),
      });
    const created = await call(teacher.token, "POST", "", {
      slug: "2026-27/eigene-meldung",
      title: "Eigene Meldung",
      schoolYear: "2026/27",
    });
    const courseId = created.json<{ id: string }>().id;
    let workspaceId = 0;
    backend.dbManager.writeTx((db) => {
      const enroll = db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual')`,
      );
      enroll.run(courseId, mia.userId);
      enroll.run(courseId, leon.userId);
      workspaceId = Number(
        db
          .prepare("INSERT INTO workspaces (owner_id, course_id, kind, name) VALUES (?, ?, 'blocks', 'Leon')")
          .run(leon.userId, courseId).lastInsertRowid,
      );
    }, "test:own-request");
    const queueUrl = `/${courseId}/help-requests`;
    const readOwn = async (token: string) => {
      const res = await call(token, "GET", `${queueUrl}/mine`);
      expect(res.statusCode).toBe(200);
      return res.json<{ request: { id: string } | null }>().request;
    };

    expect(await readOwn(mia.token)).toBeNull();
    const miasId = (
      await call(mia.token, "POST", queueUrl, { topicTag: "syntax", note: "Geheime Notiz" })
    ).json<{ id: string }>().id;
    const leonsId = (
      await call(leon.token, "POST", queueUrl, {
        topicTag: "logic",
        workspaceId: String(workspaceId),
      })
    ).json<{ id: string }>().id;
    expect(await readOwn(mia.token)).toEqual({
      id: miasId,
      status: "open",
      topicTag: "syntax",
      note: "Geheime Notiz",
      position: 1,
    });
    expect(await readOwn(leon.token)).toEqual({
      id: leonsId,
      status: "open",
      topicTag: "logic",
      position: 2,
    });

    // Staff see which kind of work is behind a request.
    const queue = (await call(teacher.token, "GET", queueUrl)).json<{
      requests: { workspaceKind?: string }[];
    }>();
    expect(queue.requests.map((r) => r.workspaceKind)).toEqual([undefined, "blocks"]);

    // Somebody takes care of Mia, so Leon is next.
    await call(teacher.token, "PATCH", `${queueUrl}/${miasId}`, { status: "claimed" });
    expect(await readOwn(mia.token)).toEqual({
      id: miasId,
      status: "claimed",
      topicTag: "syntax",
      note: "Geheime Notiz",
    });
    expect(await readOwn(leon.token)).toMatchObject({ position: 1 });

    await call(teacher.token, "PATCH", `${queueUrl}/${miasId}`, { status: "resolved" });
    expect(await readOwn(mia.token)).toBeNull();
    expect((await call(outsider.token, "GET", `${queueUrl}/mine`)).statusCode).toBe(403);
  });

  it("enforces staff-only GET/PATCH (403 for students), cross-school 403, cross-course 404, and CSRF protection", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacherA = await devLogin(backend, "lehrer-a", "teacher");
    const studentCookie = await devLoginCookie(backend, "schueler-csrf", "student");
    const outsiderStudent = await devLogin(backend, "outsider-student", "student");

    const courseARes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacherA.token}`,
      },
      payload: {
        slug: "2026-27/kurs-a",
        title: "Kurs A",
        schoolYear: "2026/27",
      },
    });
    expect(courseARes.statusCode).toBe(201);
    const courseAId = Number.parseInt(courseARes.json<{ id: string }>().id, 10);

    const courseBRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacherA.token}`,
      },
      payload: {
        slug: "2026-27/kurs-b",
        title: "Kurs B",
        schoolYear: "2026/27",
      },
    });
    expect(courseBRes.statusCode).toBe(201);
    const courseBId = Number.parseInt(courseBRes.json<{ id: string }>().id, 10);

    // Enroll studentCookie in courseA; create a second school + teacherB in school 2
    let teacher2Id = 0;
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual')`,
      ).run(courseAId, studentCookie.userId);

      const s2 = db
        .prepare("INSERT INTO schools (slug, name) VALUES ('other-gym', 'Other Gymnasium')")
        .run();
      const school2Id = Number(s2.lastInsertRowid);
      const u2 = db
        .prepare(
          `INSERT INTO users (school_id, username, display_name, school_role)
           VALUES (?, 'teacher-school2', 'Lehrer Schule 2', 'teacher')`,
        )
        .run(school2Id);
      teacher2Id = Number(u2.lastInsertRowid);
    }, "test:multi-tenant-setup");

    const school2TeacherToken = backend.sessionService.createSession({
      userId: teacher2Id,
      authMethod: "oidc",
      sharedDevice: false,
    }).accessToken;

    // 1. CSRF enforcement on cookie-authenticated POST without x-csrf-token -> 403
    const noCsrfRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseAId}/help-requests`,
      headers: {
        host: "ide.test.local",
        cookie: studentCookie.cookieHeader,
      },
      payload: { topicTag: "logic" },
    });
    expect(noCsrfRes.statusCode).toBe(403);
    expect(noCsrfRes.json<{ code: string }>().code).toBe("csrf_invalid");

    // Valid CSRF token succeeds
    const validCsrfRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseAId}/help-requests`,
      headers: {
        host: "ide.test.local",
        cookie: studentCookie.cookieHeader,
        "x-csrf-token": studentCookie.csrfToken,
      },
      payload: { topicTag: "logic" },
    });
    expect(validCsrfRes.statusCode).toBe(201);
    const reqId = validCsrfRes.json<{ id: string }>().id;

    // 2. Unenrolled student cannot raise hand -> 403
    const outsiderRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseAId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${outsiderStudent.token}`,
      },
      payload: { topicTag: "sql" },
    });
    expect(outsiderRes.statusCode).toBe(403);

    // 3. Student gets 403 on staff GET & PATCH
    const studentGetRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${courseAId}/help-requests`,
      headers: {
        host: "ide.test.local",
        cookie: studentCookie.cookieHeader,
      },
    });
    expect(studentGetRes.statusCode).toBe(403);

    const studentPatchRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/courses/${courseAId}/help-requests/${reqId}`,
      headers: {
        host: "ide.test.local",
        cookie: studentCookie.cookieHeader,
        "x-csrf-token": studentCookie.csrfToken,
      },
      payload: { status: "resolved" },
    });
    expect(studentPatchRes.statusCode).toBe(403);

    // 4. Cross-school teacher gets 403 on GET & PATCH
    const crossSchoolGet = await backend.app.inject({
      method: "GET",
      url: `/api/v2/courses/${courseAId}/help-requests`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${school2TeacherToken}`,
      },
    });
    expect(crossSchoolGet.statusCode).toBe(403);

    const crossSchoolPatch = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/courses/${courseAId}/help-requests/${reqId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${school2TeacherToken}`,
      },
      payload: { status: "claimed" },
    });
    expect(crossSchoolPatch.statusCode).toBe(403);

    // 5. Cross-course PATCH (requestId from courseA patched via courseB) -> 404
    const crossCoursePatch = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/courses/${courseBId}/help-requests/${reqId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacherA.token}`,
      },
      payload: { status: "claimed" },
    });
    expect(crossCoursePatch.statusCode).toBe(404);
  });

  it("prevents workspaceId IDOR across students and courses while allowing own same-course workspaceId", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "lehrer-idor", "teacher");
    const studentA = await devLogin(backend, "alice-idor", "student");
    const studentB = await devLogin(backend, "bob-idor", "student");

    const course1Res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { slug: "2026-27/idor-c1", title: "IDOR Kurs 1", schoolYear: "2026/27" },
    });
    expect(course1Res.statusCode).toBe(201);
    const course1Id = Number.parseInt(course1Res.json<{ id: string }>().id, 10);

    const course2Res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { slug: "2026-27/idor-c2", title: "IDOR Kurs 2", schoolYear: "2026/27" },
    });
    expect(course2Res.statusCode).toBe(201);
    const course2Id = Number.parseInt(course2Res.json<{ id: string }>().id, 10);

    let wsACourse1Id = 0;
    let wsACourse2Id = 0;
    let wsBCourse1Id = 0;
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual'),
                (?, ?, 'student', 'manual'),
                (?, ?, 'student', 'manual')`,
      ).run(course1Id, studentA.userId, course2Id, studentA.userId, course1Id, studentB.userId);

      wsACourse1Id = Number(
        db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, kind, name)
             VALUES (?, ?, 'java', 'Alice C1')`,
          )
          .run(studentA.userId, course1Id).lastInsertRowid,
      );
      wsACourse2Id = Number(
        db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, kind, name)
             VALUES (?, ?, 'java', 'Alice C2')`,
          )
          .run(studentA.userId, course2Id).lastInsertRowid,
      );
      wsBCourse1Id = Number(
        db
          .prepare(
            `INSERT INTO workspaces (owner_id, course_id, kind, name)
             VALUES (?, ?, 'java', 'Bob C1')`,
          )
          .run(studentB.userId, course1Id).lastInsertRowid,
      );
    }, "test:idor-workspaces");

    // 1. Malformed workspaceId -> 400
    const badFormat = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course1Id}/help-requests`,
      headers: { host: "ide.test.local", authorization: `Bearer ${studentA.token}` },
      payload: { topicTag: "syntax", workspaceId: "not-a-number" },
    });
    expect(badFormat.statusCode).toBe(400);

    // 2. Another student's workspaceId in same course -> 403
    const otherStudentWs = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course1Id}/help-requests`,
      headers: { host: "ide.test.local", authorization: `Bearer ${studentA.token}` },
      payload: { topicTag: "syntax", workspaceId: String(wsBCourse1Id) },
    });
    expect(otherStudentWs.statusCode).toBe(403);

    // 3. Own workspaceId from a different course -> 403
    const foreignCourseWs = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course1Id}/help-requests`,
      headers: { host: "ide.test.local", authorization: `Bearer ${studentA.token}` },
      payload: { topicTag: "syntax", workspaceId: String(wsACourse2Id) },
    });
    expect(foreignCourseWs.statusCode).toBe(403);

    // 4. Own workspaceId in the same course -> 201
    const ownSameCourseWs = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${course1Id}/help-requests`,
      headers: { host: "ide.test.local", authorization: `Bearer ${studentA.token}` },
      payload: { topicTag: "syntax", workspaceId: String(wsACourse1Id) },
    });
    expect(ownSameCourseWs.statusCode).toBe(201);
    expect(ownSameCourseWs.json<{ workspaceId?: string }>().workspaceId).toBe(
      String(wsACourse1Id),
    );
  });

  it("prunes expired requests after 2-hour TTL and enforces MAX_OPEN_PER_COURSE cap", () => {
    let nowMs = 1_700_000_000_000;
    const service = new HelpQueueService({
      ttlMs: DEFAULT_HELP_TTL_MS,
      nowFn: () => nowMs,
    });

    service.raiseHand({
      courseId: "1",
      studentUserId: "u1",
      studentDisplayName: "Anna",
      topicTag: "syntax",
    });
    expect(service.listCourseQueue("1").requests).toHaveLength(1);

    // Advance past 2-hour TTL -> automatically pruned
    nowMs += DEFAULT_HELP_TTL_MS + 1;
    expect(service.listCourseQueue("1").requests).toHaveLength(0);
    expect(service.getActiveCourseCount()).toBe(0);

    // Fill course up to MAX_OPEN_PER_COURSE
    for (let i = 0; i < MAX_OPEN_PER_COURSE; i++) {
      service.raiseHand({
        courseId: "2",
        studentUserId: `student-${i}`,
        studentDisplayName: `Student ${i}`,
        topicTag: "other",
      });
    }

    expect(() =>
      service.raiseHand({
        courseId: "2",
        studentUserId: "overflow-student",
        studentDisplayName: "Overflow",
        topicTag: "other",
      }),
    ).toThrow(HelpQueueCapacityError);
  });
});
