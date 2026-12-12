import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OIDE_API_PREFIX, SESSION_COOKIE_NAME } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  applyCm6ChangeSetJson,
  CollabError,
} from "../realtime/collab-authority.js";

function createTestBackend(): {
  readonly backend: BackendApp;
  readonly dir: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-collab-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "127.0.0.1",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_SSE_HEARTBEAT_MS: "500",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

async function devLogin(
  backend: BackendApp,
  username: string,
  role: "student" | "teacher" = "student",
  displayName?: string,
  mode: "bearer" | "cookie" = "bearer",
): Promise<{
  readonly token: string;
  readonly userId: number;
  readonly csrfToken: string;
  readonly cookieHeader: string;
}> {
  const res = await backend.app.inject({
    method: "POST",
    url: `${OIDE_API_PREFIX}/auth/dev-login`,
    headers: { host: "127.0.0.1" },
    payload: {
      username,
      role,
      mode,
      ...(displayName !== undefined ? { displayName } : {}),
    },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as {
    accessToken: string;
    csrfToken: string;
    principal: { userId: string };
  };
  const setCookie = res.headers["set-cookie"];
  const rawCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const cookiePair =
    typeof rawCookie === "string"
      ? rawCookie.split(";")[0]!
      : `${SESSION_COOKIE_NAME}=`;

  return {
    token: body.accessToken,
    userId: Number.parseInt(body.principal.userId, 10),
    csrfToken: body.csrfToken,
    cookieHeader: cookiePair,
  };
}

function enroll(
  backend: BackendApp,
  courseId: number,
  userId: number,
  role: "student" | "teacher" = "student",
): void {
  backend.dbManager.writeTx((db) => {
    db.prepare(
      `INSERT OR IGNORE INTO course_memberships (course_id, user_id, role)
       VALUES (?, ?, ?)`,
    ).run(courseId, userId, role);
  }, "test:enroll");
}

function createCourseAndWorkspace(
  backend: BackendApp,
  ownerId: number,
  options?: {
    readonly schoolId?: number;
    readonly slug?: string;
    readonly initialContent?: string;
    readonly assignmentPreset?: "practice" | "exam";
    readonly isReadonly?: 0 | 1;
    readonly examAttemptId?: number | null;
  },
): {
  readonly courseId: number;
  readonly workspaceId: number;
  readonly fileId: number;
} {
  const schoolId = options?.schoolId ?? 1;
  const slug = options?.slug ?? `2026-27/if-collab-${Math.random().toString(36).slice(2, 8)}`;
  const initialContent = options?.initialContent ?? "public class Main {}\n";

  return backend.dbManager.writeTx((db) => {
    const courseRes = db
      .prepare(
        `INSERT INTO courses (school_id, slug, title, school_year)
         VALUES (?, ?, ?, '2026/27')`,
      )
      .run(schoolId, slug, "Q1 Informatik");
    const courseId = Number(courseRes.lastInsertRowid);

    let assignmentId: number | null = null;
    if (options?.assignmentPreset !== undefined) {
      const asgRes = db
        .prepare(
          `INSERT INTO assignments (school_id, course_id, slug, title, kind, preset)
           VALUES (?, ?, ?, ?, 'java', ?)`,
        )
        .run(
          schoolId,
          courseId,
          `task/${Math.random().toString(36).slice(2, 8)}`,
          "Task",
          options.assignmentPreset,
        );
      assignmentId = Number(asgRes.lastInsertRowid);
    }

    const wsRes = db
      .prepare(
        `INSERT INTO workspaces (
           owner_id, course_id, assignment_id, exam_attempt_id, kind, name, is_readonly
         ) VALUES (?, ?, ?, ?, 'java', 'Pair Workspace', ?)`,
      )
      .run(
        ownerId,
        courseId,
        assignmentId,
        options?.examAttemptId ?? null,
        options?.isReadonly ?? 0,
      );
    const workspaceId = Number(wsRes.lastInsertRowid);

    const fileRes = db
      .prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes, version
         ) VALUES (?, 'Main.java', 'Main.java', 'text/plain; charset=utf-8', ?, ?, ?, 1)`,
      )
      .run(
        workspaceId,
        initialContent,
        "a".repeat(64),
        Buffer.byteLength(initialContent, "utf8"),
      );
    const fileId = Number(fileRes.lastInsertRowid);

    return { courseId, workspaceId, fileId };
  }, "test:seed-collab");
}

describe("applyCm6ChangeSetJson", () => {
  it("applies retain, insert, delete, and multiline changes deterministically", () => {
    expect(applyCm6ChangeSetJson("", [[0, "hello"]])).toBe("hello");
    expect(applyCm6ChangeSetJson("hello", [5])).toBe("hello");
    expect(applyCm6ChangeSetJson("hello", [2, [1, "XX"], 2])).toBe("heXXlo");
    expect(applyCm6ChangeSetJson("hello", [1, [3], 1])).toBe("ho");
    expect(applyCm6ChangeSetJson("ab", [1, [0, "line1", "line2"], 1])).toBe(
      "aline1\nline2b",
    );
  });

  it("rejects mismatched lengths, raw newlines inside lines, or oversized changesets with HTTP 400", () => {
    expect(() => applyCm6ChangeSetJson("abc", [2])).toThrow(CollabError);
    expect(() => applyCm6ChangeSetJson("abc", [5])).toThrow(CollabError);
    expect(() => applyCm6ChangeSetJson("abc", [[4, "x"]])).toThrow(CollabError);
    expect(() => applyCm6ChangeSetJson("abc", [3, [0, "line1\nline2"]])).toThrow(
      CollabError,
    );
    expect(() => applyCm6ChangeSetJson("abc", [3, [0, "line1\rline2"]])).toThrow(
      CollabError,
    );
    const tooManyOps = Array.from({ length: 513 }, () => 0);
    expect(() => applyCm6ChangeSetJson("", tooManyOps)).toThrow(CollabError);
  });
});

describe("Wave C2 Realtime Pair-Programming Collab API & Security", () => {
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

  it("converges concurrent edits, returns 409 conflict with missedUpdates, resyncs, and persists on last leave", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const alice = await devLogin(backend, "alice", "student", "Alice A.");
    const bob = await devLogin(backend, "bob", "student", "Bob B.");
    const { courseId, workspaceId, fileId } = createCourseAndWorkspace(
      backend,
      alice.userId,
      { initialContent: "abc" },
    );
    enroll(backend, courseId, alice.userId, "student");
    enroll(backend, courseId, bob.userId, "student");

    // Alice joins as driver (owner)
    const joinA = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(joinA.statusCode).toBe(200);
    expect(joinA.json().role).toBe("driver");
    expect(joinA.json().colorSlot).toBe(0);

    // Bob tries to join with preferredRole: "driver" -> MUST be forced to "navigator"!
    const joinB = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${bob.token}` },
      payload: { preferredRole: "driver" },
    });
    expect(joinB.statusCode).toBe(200);
    expect(joinB.json().role).toBe("navigator");
    expect(joinB.json().colorSlot).toBe(1);

    // Owner Alice explicitly promotes Bob to "driver" for concurrent edits
    const promoteB = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/role`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${alice.token}` },
      payload: { targetUserId: String(bob.userId), role: "driver" },
    });
    expect(promoteB.statusCode).toBe(200);

    // Initial state at version 1 ("abc")
    const state0 = await backend.app.inject({
      method: "GET",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${alice.token}` },
    });
    expect(state0.statusCode).toBe(200);
    expect(state0.json().version).toBe(1);
    expect(state0.json().content).toBe("abc");

    // Alice appends "1" at version 1 -> "abc1", version 2
    const pushA = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${alice.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_alice", changes: [3, [0, "1"]] }],
      },
    });
    expect(pushA.statusCode).toBe(200);
    expect(pushA.json().version).toBe(2);

    // Bob tries to push at stale version 1 -> 409 with missedUpdates!
    const stalePushB = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${bob.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_bob", changes: [3, [0, "2"]] }],
      },
    });
    expect(stalePushB.statusCode).toBe(409);
    const conflictBody = stalePushB.json() as {
      code: string;
      details: { serverVersion: number; missedUpdates: unknown[] };
    };
    expect(conflictBody.code).toBe("collab_version_conflict");
    expect(conflictBody.details.serverVersion).toBe(2);
    expect(conflictBody.details.missedUpdates).toHaveLength(1);

    // Bob resyncs via GET /state and pushes at version 2 -> "abc12", version 3
    const stateResync = await backend.app.inject({
      method: "GET",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${bob.token}` },
    });
    expect(stateResync.statusCode).toBe(200);
    expect(stateResync.json().content).toBe("abc1");
    expect(stateResync.json().version).toBe(2);

    const pushB = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${bob.token}` },
      payload: {
        version: 2,
        updates: [{ clientId: "cli_bob", changes: [4, [0, "2"]] }],
      },
    });
    expect(pushB.statusCode).toBe(200);
    expect(pushB.json().version).toBe(3);

    // Both leave -> triggers immediate atomic flush to CAS + workspace_files
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/leave`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${alice.token}` },
    });
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/leave`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${bob.token}` },
    });

    const persisted = backend.dbManager.read((db) =>
      db
        .prepare("SELECT content_text, content_sha256, version FROM workspace_files WHERE id = ?")
        .get(fileId) as {
        content_text: string;
        content_sha256: string;
        version: number;
      },
    );
    expect(persisted.content_text).toBe("abc12");
    expect(persisted.version).toBe(3);

    // Verify blob was written to CAS (0 BLOBs in SQLite)
    const casBlob = await backend.casStore.get(persisted.content_sha256);
    expect(casBlob.data.toString("utf8")).toBe("abc12");
  });

  it("enforces driver vs navigator read-only 403 and owner/teacher role switching", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const owner = await devLogin(backend, "owner1", "student", "Owner");
    const nav = await devLogin(backend, "nav1", "student", "Navigator");
    const { courseId, workspaceId, fileId } = createCourseAndWorkspace(
      backend,
      owner.userId,
      { initialContent: "int x = 0;" },
    );
    enroll(backend, courseId, owner.userId, "student");
    enroll(backend, courseId, nav.userId, "student");

    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {},
    });

    // Second student defaults to navigator
    const navJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${nav.token}` },
      payload: {},
    });
    expect(navJoin.statusCode).toBe(200);
    expect(navJoin.json().role).toBe("navigator");

    // Navigator edit MUST be rejected with 403 collab_read_only_navigator
    const navEdit = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${nav.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_nav", changes: [10, [0, " // hi"]] }],
      },
    });
    expect(navEdit.statusCode).toBe(403);
    expect(navEdit.json().code).toBe("collab_read_only_navigator");

    // Navigator cannot promote themselves
    const selfPromote = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/role`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${nav.token}` },
      payload: { targetUserId: String(nav.userId), role: "driver" },
    });
    expect(selfPromote.statusCode).toBe(403);
    expect(selfPromote.json().code).toBe("collab_role_switch_forbidden");

    // Owner promotes navigator to driver
    const promote = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/role`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { targetUserId: String(nav.userId), role: "driver" },
    });
    expect(promote.statusCode).toBe(200);

    // Now promoted student can edit
    const navEditAfter = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${nav.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_nav", changes: [10, [0, " // hi"]] }],
      },
    });
    expect(navEditAfter.statusCode).toBe(200);
    expect(navEditAfter.json().version).toBe(2);
  });

  it("enforces 4-student room cap while allowing teacher_guest on top", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const students = await Promise.all([
      devLogin(backend, "s1", "student", "S1"),
      devLogin(backend, "s2", "student", "S2"),
      devLogin(backend, "s3", "student", "S3"),
      devLogin(backend, "s4", "student", "S4"),
      devLogin(backend, "s5", "student", "S5"),
    ]);
    const teacher = await devLogin(backend, "t1", "teacher", "Frau Meyer");

    const { courseId, workspaceId } = createCourseAndWorkspace(
      backend,
      students[0]!.userId,
    );
    for (const s of students) {
      enroll(backend, courseId, s.userId, "student");
    }
    enroll(backend, courseId, teacher.userId, "teacher");

    for (let i = 0; i < 4; i += 1) {
      const res = await backend.app.inject({
        method: "POST",
        url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
        headers: {
          host: "127.0.0.1",
          authorization: `Bearer ${students[i]!.token}`,
        },
        payload: {},
      });
      expect(res.statusCode).toBe(200);
    }

    // 5th student is rejected with 409 collab_room_full
    const fifth = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${students[4]!.token}`,
      },
      payload: {},
    });
    expect(fifth.statusCode).toBe(409);
    expect(fifth.json().code).toBe("collab_room_full");

    // Course teacher can still join as teacher_guest!
    const teacherJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {},
    });
    expect(teacherJoin.statusCode).toBe(200);
    expect(teacherJoin.json().role).toBe("teacher_guest");
    expect(teacherJoin.json().hasTeacherGuest).toBe(true);
    expect(teacherJoin.json().participants).toHaveLength(5);
  });

  it("enforces strict cross-course and cross-school 403 isolation", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const owner = await devLogin(backend, "iso_owner", "student");
    const otherCourseStudent = await devLogin(backend, "iso_other_course", "student");
    const otherSchoolStudent = await devLogin(backend, "iso_other_school", "student");

    const { courseId, workspaceId } = createCourseAndWorkspace(
      backend,
      owner.userId,
    );
    enroll(backend, courseId, owner.userId, "student");

    // Move otherSchoolStudent to school 2 and issue a fresh session for that user
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO schools (id, slug, name) VALUES (2, 'other-school', 'Other School')",
      ).run();
      db.prepare("UPDATE users SET school_id = 2 WHERE id = ?").run(
        otherSchoolStudent.userId,
      );
    }, "test:other-school");
    const otherSchoolSession = backend.sessionService.createSession({
      userId: otherSchoolStudent.userId,
      authMethod: "password",
      sharedDevice: false,
      deviceKind: "web",
    });

    const crossCourseRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${otherCourseStudent.token}`,
      },
      payload: {},
    });
    expect(crossCourseRes.statusCode).toBe(403);
    expect(crossCourseRes.json().code).toBe("collab_course_forbidden");

    const crossSchoolRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${otherSchoolSession.accessToken}`,
      },
      payload: {},
    });
    expect(crossSchoolRes.statusCode).toBe(403);
    expect(crossSchoolRes.json().code).toBe("collab_school_forbidden");
  });

  it("enforces exam-mode 403 fail-closed lockdown and auto-eviction on exam start", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const teacher = await devLogin(backend, "exam_teacher", "teacher");
    const student = await devLogin(backend, "exam_student", "student");

    // 1. Assignment with preset === 'exam' -> 403 exam_collab_forbidden
    const examPresetWs = createCourseAndWorkspace(backend, student.userId, {
      assignmentPreset: "exam",
    });
    enroll(backend, examPresetWs.courseId, student.userId, "student");
    const examPresetJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${examPresetWs.workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${student.token}` },
      payload: {},
    });
    expect(examPresetJoin.statusCode).toBe(403);
    expect(examPresetJoin.json().code).toBe("exam_collab_forbidden");

    // 2. Read-only workspace -> 403 exam_collab_forbidden
    const roWs = createCourseAndWorkspace(backend, student.userId, {
      isReadonly: 1,
    });
    enroll(backend, roWs.courseId, student.userId, "student");
    const roJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${roWs.workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${student.token}` },
      payload: {},
    });
    expect(roJoin.statusCode).toBe(403);
    expect(roJoin.json().code).toBe("exam_collab_forbidden");

    // 3. Student joins a normal practice collab session, then starts an exam -> auto-evicted!
    const practiceWs = createCourseAndWorkspace(backend, student.userId, {
      assignmentPreset: "practice",
    });
    enroll(backend, practiceWs.courseId, student.userId, "student");
    enroll(backend, practiceWs.courseId, teacher.userId, "teacher");

    const okJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${practiceWs.workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${student.token}` },
      payload: {},
    });
    expect(okJoin.statusCode).toBe(200);
    expect(
      backend.collabAuthority.isActiveCollaborator(
        practiceWs.workspaceId,
        student.userId,
      ),
    ).toBe(true);

    // Teacher creates and starts a running exam in the course
    const createExam = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/courses/${practiceWs.courseId}/exams`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${teacher.token}` },
      payload: {
        title: "Klausur 1",
        moduleKind: "java",
        examMode: "klausur",
        durationMinutes: 45,
        startCode: "1234",
        starterFiles: [{ path: "Main.java", content: "class Main {}" }],
      },
    });
    expect(createExam.statusCode).toBe(201);
    const examId = (createExam.json() as { id: string }).id;

    const startExam = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/exams/${examId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${teacher.token}` },
      payload: { state: "running" },
    });
    expect(startExam.statusCode).toBe(200);

    // Student enters the exam -> immediately evicted from active collab session!
    const enterExam = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/exams/${examId}/enter`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${student.token}` },
      payload: { startCode: "1234" },
    });
    expect(enterExam.statusCode).toBe(200);

    expect(
      backend.collabAuthority.isActiveCollaborator(
        practiceWs.workspaceId,
        student.userId,
      ),
    ).toBe(false);

    // Subsequent collab attempt with exam-locked session -> 403 exam_collab_forbidden
    const lockedJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${practiceWs.workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${student.token}` },
      payload: {},
    });
    expect(lockedJoin.statusCode).toBe(403);
    expect(lockedJoin.json().code).toBe("exam_collab_forbidden");
  });

  it("enforces cookie CSRF 403 and authorizes workspace:<wsId> SSE topic for active collaborators", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const owner = await devLogin(backend, "csrf_owner", "student");
    const peer = await devLogin(backend, "csrf_peer", "student", undefined, "cookie");
    const outsider = await devLogin(backend, "csrf_outsider", "student");
    const { courseId, workspaceId } = createCourseAndWorkspace(
      backend,
      owner.userId,
    );
    enroll(backend, courseId, owner.userId, "student");
    enroll(backend, courseId, peer.userId, "student");

    // Cookie auth WITHOUT X-CSRF-Token -> 403 csrf_invalid
    const noCsrf = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        cookie: peer.cookieHeader,
      },
      payload: {},
    });
    expect(noCsrf.statusCode).toBe(403);

    // Cookie auth WITH valid X-CSRF-Token -> 200
    const withCsrf = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        cookie: peer.cookieHeader,
        "x-csrf-token": peer.csrfToken,
      },
      payload: {},
    });
    expect(withCsrf.statusCode).toBe(200);

    // Verify SSE topic firewall: outsider gets 403, active collaborator gets 200!
    const address = await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const outsiderSse = await fetch(
      `${address}${OIDE_API_PREFIX}/realtime/stream?topics=workspace:${workspaceId}`,
      {
        headers: { authorization: `Bearer ${outsider.token}` },
      },
    );
    expect(outsiderSse.status).toBe(403);

    const abort = new AbortController();
    const peerSse = await fetch(
      `${address}${OIDE_API_PREFIX}/realtime/stream?topics=workspace:${workspaceId}`,
      {
        headers: { authorization: `Bearer ${peer.token}` },
        signal: abort.signal,
      },
    );
    expect(peerSse.status).toBe(200);
    abort.abort();
  });

  it("blocks hidden-test files (404), locked files (403), non-joined state reads (403), and normalizes CRLF", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const owner = await devLogin(backend, "sec_owner", "student");
    const classmate = await devLogin(backend, "sec_mate", "student");
    const { courseId, workspaceId, fileId } = createCourseAndWorkspace(
      backend,
      owner.userId,
      { initialContent: "line1\r\nline2" },
    );
    enroll(backend, courseId, owner.userId, "student");
    enroll(backend, courseId, classmate.userId, "student");

    // Seed a hidden test file and a locked file in the same workspace
    const { hiddenFileId, lockedFileId } = backend.dbManager.writeTx((db) => {
      const hidden = db
        .prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes, version, is_hidden_test
           ) VALUES (?, 'hidden_tests/SecretTest.java', 'SecretTest.java', 'text/plain; charset=utf-8', 'secret', ?, 6, 1, 1)`,
        )
        .run(workspaceId, "b".repeat(64));
      const locked = db
        .prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes, version, is_locked
           ) VALUES (?, 'Starter.java', 'Starter.java', 'text/plain; charset=utf-8', 'locked', ?, 6, 1, 1)`,
        )
        .run(workspaceId, "c".repeat(64));
      return {
        hiddenFileId: Number(hidden.lastInsertRowid),
        lockedFileId: Number(locked.lastInsertRowid),
      };
    }, "test:seed-hidden-locked");

    // Non-joined classmate CANNOT read file state -> 403 collab_not_joined
    const unjoinedState = await backend.app.inject({
      method: "GET",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${classmate.token}` },
    });
    expect(unjoinedState.statusCode).toBe(403);
    expect(unjoinedState.json().code).toBe("collab_not_joined");

    // Even when owner hasn't joined yet, classmate requesting preferredRole:"driver" is forced to "navigator"
    const firstMateJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${classmate.token}` },
      payload: { preferredRole: "driver" },
    });
    expect(firstMateJoin.statusCode).toBe(200);
    expect(firstMateJoin.json().role).toBe("navigator");

    // Owner joins as driver
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {},
    });

    // Hidden test file MUST return 404 on both GET state and POST updates
    const hiddenGet = await backend.app.inject({
      method: "GET",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${hiddenFileId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
    });
    expect(hiddenGet.statusCode).toBe(404);

    const hiddenPush = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${hiddenFileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_owner", changes: [6, [0, "x"]] }],
      },
    });
    expect(hiddenPush.statusCode).toBe(404);

    // Locked file MUST return 403 file_locked on POST updates
    const lockedPush = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${lockedFileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_owner", changes: [6, [0, "x"]] }],
      },
    });
    expect(lockedPush.statusCode).toBe(403);
    expect(lockedPush.json().code).toBe("file_locked");

    // CRLF file is normalized to LF ("line1\nline2", length 11) and accepts CM6 LF edits
    const crlfState = await backend.app.inject({
      method: "GET",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
    });
    expect(crlfState.statusCode).toBe(200);
    expect(crlfState.json().content).toBe("line1\nline2");

    // Raw newline inside ChangeSet line element is rejected with 400
    const badNewline = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/files/${fileId}/updates`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {
        version: 1,
        updates: [{ clientId: "cli_owner", changes: [11, [0, "a\nb"]] }],
      },
    });
    expect(badNewline.statusCode).toBe(400);
    expect(badNewline.json().code).toBe("collab_invalid_changeset");
  });

  it("blocks collab across separate sessions during active exam_attempts, severs SSE, and evicts on exam resume", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const teacher = await devLogin(backend, "ex2_teacher", "teacher");
    const studentTab1 = await devLogin(backend, "ex2_student", "student");
    // Second independent session for the same student (simulating a second browser tab)
    const studentTab2 = backend.sessionService.createSession({
      userId: studentTab1.userId,
      authMethod: "password",
      sharedDevice: false,
      deviceKind: "web",
    });

    const { courseId, workspaceId } = createCourseAndWorkspace(
      backend,
      studentTab1.userId,
      { assignmentPreset: "practice" },
    );
    enroll(backend, courseId, studentTab1.userId, "student");
    enroll(backend, courseId, teacher.userId, "teacher");

    // Student joins collab & opens a live workspace SSE stream before exam
    const joinRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${studentTab1.token}` },
      payload: {},
    });
    expect(joinRes.statusCode).toBe(200);

    const address = await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const abort = new AbortController();
    const sseRes = await fetch(
      `${address}${OIDE_API_PREFIX}/realtime/stream?topics=workspace:${workspaceId}`,
      {
        headers: { authorization: `Bearer ${studentTab1.token}` },
        signal: abort.signal,
      },
    );
    expect(sseRes.status).toBe(200);
    expect(backend.broker.getOwnerStreamCount(`user:${studentTab1.userId}`)).toBe(1);

    // Teacher creates & starts exam
    const createExam = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/courses/${courseId}/exams`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${teacher.token}` },
      payload: {
        title: "Klausur 2",
        moduleKind: "java",
        examMode: "klausur",
        durationMinutes: 45,
        startCode: "5678",
        starterFiles: [{ path: "Main.java", content: "class Main {}" }],
      },
    });
    expect(createExam.statusCode).toBe(201);
    const examId = (createExam.json() as { id: string }).id;

    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/exams/${examId}/state`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${teacher.token}` },
      payload: { state: "running" },
    });

    // Entering exam immediately severs the active workspace:* SSE stream!
    const enterRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/exams/${examId}/enter`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${studentTab1.token}` },
      payload: { startCode: "5678" },
    });
    expect(enterRes.statusCode).toBe(200);
    expect(backend.broker.getOwnerStreamCount(`user:${studentTab1.userId}`)).toBe(0);
    abort.abort();

    // Even the UNLOCKED second tab session is blocked by the DB exam_attempts check!
    const tab2Join = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${studentTab2.accessToken}`,
      },
      payload: {},
    });
    expect(tab2Join.statusCode).toBe(403);
    expect(tab2Join.json().code).toBe("exam_collab_forbidden");

    // Non-exam workspace SSE subscription is ALSO blocked with 403 during active exam!
    const tab2Sse = await fetch(
      `${address}${OIDE_API_PREFIX}/realtime/stream?topics=workspace:${workspaceId}`,
      {
        headers: { authorization: `Bearer ${studentTab2.accessToken}` },
      },
    );
    expect(tab2Sse.status).toBe(403);

    // Simulate a lingering collaborator row, then resume the exam -> resume path MUST evict too!
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `UPDATE workspace_collaborators SET left_at = NULL WHERE workspace_id = ? AND user_id = ?`,
      ).run(workspaceId, studentTab1.userId);
    }, "test:simulate-stale-collab");
    expect(
      backend.collabAuthority.isActiveCollaborator(workspaceId, studentTab1.userId),
    ).toBe(true);

    const resumeRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/exams/${examId}/enter`,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${studentTab2.accessToken}`,
      },
      payload: { startCode: "5678" },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(
      backend.collabAuthority.isActiveCollaborator(workspaceId, studentTab1.userId),
    ).toBe(false);
  });

  it("supports keyboard handover request/accept/decline with zero privilege escalation, teacher override, and course/exam guards (#128)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await devLogin(backend, "handover-owner", "student", "Ada");
    const partner = await devLogin(backend, "handover-partner", "student", "Alan");
    const teacher = await devLogin(backend, "handover-teacher", "teacher", "Frau Hopper");
    const outsider = await devLogin(backend, "handover-outsider", "student", "Mallory");

    const { courseId, workspaceId } = createCourseAndWorkspace(backend, owner.userId);
    enroll(backend, courseId, owner.userId, "student");
    enroll(backend, courseId, partner.userId, "student");
    enroll(backend, courseId, teacher.userId, "teacher");

    // Owner joins as driver, partner joins as navigator
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    // Driver cannot request handover (409)
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
        })
      ).statusCode,
    ).toBe(409);

    // Outsider cannot request handover (403 course boundary)
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${outsider.token}` },
        })
      ).statusCode,
    ).toBe(403);

    // Navigator requests handover
    const reqRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
    });
    expect(reqRes.statusCode).toBe(200);
    const reqBody = reqRes.json() as {
      status: string;
      pendingHandover?: { requesterUserId: string; requesterDisplayName: string };
    };
    expect(reqBody.status).toBe("requested");
    expect(reqBody.pendingHandover?.requesterUserId).toBe(String(partner.userId));

    // SECURITY: Navigator MUST NOT be able to self-accept (403)
    const selfAccept = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
      payload: { accept: true },
    });
    expect(selfAccept.statusCode).toBe(403);
    expect((selfAccept.json() as { code: string }).code).toBe(
      "collab_handover_self_accept_forbidden",
    );

    // Driver declines -> roles remain unchanged
    const declineRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { accept: false },
    });
    expect(declineRes.statusCode).toBe(200);
    expect((declineRes.json() as { status: string }).status).toBe("declined");

    // Request again, then driver accepts -> atomic role swap!
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
        })
      ).statusCode,
    ).toBe(200);

    const acceptRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { accept: true },
    });
    expect(acceptRes.statusCode).toBe(200);
    const acceptBody = acceptRes.json() as {
      status: string;
      newDriverUserId?: string;
      participants: Array<{ userId: string; role: string }>;
    };
    expect(acceptBody.status).toBe("accepted");
    expect(acceptBody.newDriverUserId).toBe(String(partner.userId));
    expect(
      acceptBody.participants.find((p) => p.userId === String(partner.userId))?.role,
    ).toBe("driver");
    expect(
      acceptBody.participants.find((p) => p.userId === String(owner.userId))?.role,
    ).toBe("navigator");

    // Now owner (currently navigator) requests handover, and teacher_guest confirms it!
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
        })
      ).statusCode,
    ).toBe(200);

    const teacherAccept = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${teacher.token}` },
      payload: { accept: true },
    });
    expect(teacherAccept.statusCode).toBe(200);
    const teacherBody = teacherAccept.json() as {
      newDriverUserId?: string;
      participants: Array<{ userId: string; role: string }>;
    };
    expect(teacherBody.newDriverUserId).toBe(String(owner.userId));
    expect(
      teacherBody.participants.find((p) => p.userId === String(owner.userId))?.role,
    ).toBe("driver");
    expect(
      teacherBody.participants.find((p) => p.userId === String(partner.userId))?.role,
    ).toBe("navigator");

    // REGRESSION (Blocker 1): If partner requests handover and owner promotes partner via /role,
    // stale pendingHandover MUST be cleared immediately so a subsequent /handover/respond returns 404.
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/role`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
          payload: { targetUserId: String(partner.userId), role: "driver" },
        })
      ).statusCode,
    ).toBe(200);

    const staleRespond = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { accept: true },
    });
    expect(staleRespond.statusCode).toBe(404);
    expect((staleRespond.json() as { code: string }).code).toBe(
      "collab_no_pending_handover",
    );

    // REGRESSION (Blocker 1): Even a workspace owner currently in navigator role MUST NOT self-accept their own request!
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/role`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
          payload: { targetUserId: String(owner.userId), role: "navigator" },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/request`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
        })
      ).statusCode,
    ).toBe(200);

    const ownerSelfAccept = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/handover/respond`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { accept: true },
    });
    expect(ownerSelfAccept.statusCode).toBe(403);
    expect((ownerSelfAccept.json() as { code: string }).code).toBe(
      "collab_handover_self_accept_forbidden",
    );
  });

  it("enriches presence with filePath/line/column while blocking hidden test files, and keeps sessionNote strictly ephemeral in RAM (#128)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await devLogin(backend, "note-owner", "student", "Ada");
    const partner = await devLogin(backend, "note-partner", "student", "Alan");

    const { courseId, workspaceId, fileId } = createCourseAndWorkspace(
      backend,
      owner.userId,
    );
    enroll(backend, courseId, owner.userId, "student");
    enroll(backend, courseId, partner.userId, "student");

    // Insert a hidden test file
    const hiddenFileId = backend.dbManager.writeTx((db) => {
      const res = db
        .prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, mime_type,
             content_text, content_sha256, size_bytes, is_hidden_test
           ) VALUES (?, 'hidden_tests/Secret.java', 'Secret.java', 99, 'text/plain', 'secret', ?, 6, 1)`,
        )
        .run(workspaceId, "c".repeat(64));
      return Number(res.lastInsertRowid);
    }, "test:hidden-file");

    // Join owner
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {},
    });

    // Presence on normal file succeeds
    const presenceOk = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/presence`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {
        fileId: String(fileId),
        anchor: 12,
        head: 12,
        filePath: "Main.java",
        line: 2,
        column: 5,
      },
    });
    expect(presenceOk.statusCode).toBe(200);
    expect((presenceOk.json() as { broadcast: boolean }).broadcast).toBe(true);

    // Presence on hidden test file is rejected with 404 (never broadcast!)
    const presenceHidden = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/presence`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {
        fileId: String(hiddenFileId),
        anchor: 0,
        head: 0,
        filePath: "hidden_tests/Secret.java",
        line: 1,
      },
    });
    expect(presenceHidden.statusCode).toBe(404);

    // Set ephemeral session note with control characters -> sanitized
    const noteRes = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/note`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: { note: "Als\tNaechstes:\nRandfall\x00pruefen" },
    });
    expect(noteRes.statusCode).toBe(200);
    expect((noteRes.json() as { note: string }).note).toBe(
      "Als Naechstes: Randfall pruefen",
    );

    // Joining partner sees the ephemeral sessionNote immediately
    const partnerJoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
      payload: {},
    });
    expect(partnerJoin.statusCode).toBe(200);
    expect((partnerJoin.json() as { sessionNote?: string }).sessionNote).toBe(
      "Als Naechstes: Randfall pruefen",
    );

    // When all participants leave, the session note is automatically discarded (0 persistence!)
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/leave`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
    });
    await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/leave`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${partner.token}` },
    });

    const rejoin = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/workspaces/${workspaceId}/collab/join`,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner.token}` },
      payload: {},
    });
    expect(rejoin.statusCode).toBe(200);
    expect((rejoin.json() as { sessionNote?: string }).sessionNote).toBeUndefined();
  });
});
