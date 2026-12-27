import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssignmentDetail, AssignmentSummary, WorkspaceDetail } from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  resolveLtiLaunchIdentityAndBindings,
  type LtiPlatformRow,
} from "../docks/lti-shared.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

describe("Editing, archiving and deleting course assignments (#181)", () => {
  let dir: string;
  let backend: BackendApp;
  let teacher: Account;
  let student: Account;
  let courseId: number;

  const login = async (username: string, role: "teacher" | "student"): Promise<Account> => {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username, displayName: username, role },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { accessToken: string; principal: { userId: string } };
    return {
      userId: Number(body.principal.userId),
      headers: { host: "localhost", authorization: `Bearer ${body.accessToken}` },
    };
  };

  const enroll = (account: Account, role: string, source = "manual") => {
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, ?, ?)",
      ).run(courseId, account.userId, role, source);
    });
  };

  const call = (
    account: Account,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) =>
    backend.app.inject({
      method,
      url: `/api/v2${url}`,
      headers: account.headers,
      ...(payload !== undefined ? { payload } : {}),
    });

  const create = async (extra: Record<string, unknown> = {}): Promise<AssignmentDetail> => {
    const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1-lds/schlange",
      title: "Warteschlange",
      moduleKind: "java",
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return read((res.json() as AssignmentSummary).id);
  };

  const read = async (id: string): Promise<AssignmentDetail> => {
    const res = await call(teacher, "GET", `/assignments/${id}`);
    expect(res.statusCode).toBe(200);
    return res.json() as AssignmentDetail;
  };

  const patch = (
    account: Account,
    assignment: Pick<AssignmentDetail, "id" | "updatedAt">,
    changes: Record<string, unknown>,
  ) =>
    call(account, "PATCH", `/assignments/${assignment.id}`, {
      expectedUpdatedAt: assignment.updatedAt,
      ...changes,
    });

  const remove = (account: Account, assignment: Pick<AssignmentDetail, "id" | "updatedAt">) =>
    call(
      account,
      "DELETE",
      `/assignments/${assignment.id}?expectedUpdatedAt=${encodeURIComponent(assignment.updatedAt)}`,
    );

  const open = async (account: Account, id: string): Promise<WorkspaceDetail> => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    expect([200, 201]).toContain(res.statusCode);
    return res.json() as WorkspaceDetail;
  };

  const list = async (account: Account): Promise<AssignmentSummary[]> => {
    const res = await call(account, "GET", `/courses/${courseId}/assignments`);
    expect(res.statusCode).toBe(200);
    return res.json() as AssignmentSummary[];
  };

  /** Assignments the account can open. */
  const listIds = async (account: Account): Promise<string[]> =>
    (await list(account)).filter((a) => a.startable !== false).map((a) => a.id);

  const linkExam = (assignmentId: string, state: string): number =>
    backend.dbManager.writeTx((db) =>
      Number(
        db
          .prepare(
            `INSERT INTO exams (school_id, course_id, assignment_id, title, kind, state, duration_minutes)
             SELECT school_id, id, ?, 'Klausur', 'java', ?, 45 FROM courses WHERE id = ?`,
          )
          .run(Number(assignmentId), state, courseId).lastInsertRowid,
      ),
    );

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-assignment-edit-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
    await backend.app.ready();
    teacher = await login("lehrkraft", "teacher");
    student = await login("lernende", "student");
    const course = await call(teacher, "POST", "/courses", {
      slug: "2026-27/q1-edit",
      title: "Q1",
      schoolYear: "2026/27",
    });
    courseId = Number((course.json() as { id: string }).id);
    enroll(student, "student");
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps opened workspaces untouched and gives new starter files only to first-time openers", async () => {
    const assignment = await create({
      instructionsMarkdown: "Alter Auftrag",
      starterFiles: [{ path: "Main.java", content: "// alt" }],
    });
    const before = await open(student, assignment.id);

    const res = await patch(teacher, assignment, {
      title: "Druckerwarteschlange",
      instructionsMarkdown: "Neuer Auftrag",
      dueAt: "2027-01-31T10:00:00.000Z",
      starterFiles: [
        { path: "Main.java", content: "// neu" },
        { path: "Queue.java", content: "class Queue {}" },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      slug: "q1-lds/schlange",
      title: "Druckerwarteschlange",
      dueAt: "2027-01-31T10:00:00.000Z",
      workspaceCount: 1,
    });

    const after = await open(student, assignment.id);
    expect(after.id).toBe(before.id);
    expect(after.files).toEqual(before.files);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.title).toBe("Druckerwarteschlange");
    expect(after.instructionsMarkdown).toBe("Neuer Auftrag");

    const latecomer = await login("nachzuegler", "student");
    enroll(latecomer, "student");
    const fresh = await open(latecomer, assignment.id);
    expect(fresh.files.map((f) => [f.path, f.content])).toEqual([
      ["Main.java", "// neu"],
      ["Queue.java", "class Queue {}"],
    ]);
  });

  it("fills an assignment that was created empty and clears optional fields with null", async () => {
    const empty = await create({ dueAt: "2027-01-31T10:00:00.000Z" });
    expect(empty.starterFiles).toEqual([]);
    expect(empty.instructionsMarkdown).toBeUndefined();

    const filled = (
      await patch(teacher, empty, {
        instructionsMarkdown: "Jetzt mit Auftrag",
        starterFiles: [{ path: "Start.java", content: "class Start {}" }],
        dueAt: null,
      })
    ).json() as AssignmentDetail;
    expect(filled.instructionsMarkdown).toBe("Jetzt mit Auftrag");
    expect(filled.dueAt).toBeUndefined();
    expect(filled.starterFiles).toEqual([{ path: "Start.java", content: "class Start {}" }]);
    expect((await open(student, empty.id)).files.map((f) => f.path)).toEqual(["Start.java"]);
  });

  it("lets a course teacher from an LTI launch change, archive and delete, but nobody else", async () => {
    // LTI never promotes `users.school_role`; only the course role is "teacher".
    const ltiTeacher = await login("lti.lehrkraft", "student");
    enroll(ltiTeacher, "teacher", "lti_launch");
    const assignment = await create();

    const tutor = await login("tutorin", "student");
    enroll(tutor, "tutor");
    const outsider = await login("fremde.lehrkraft", "teacher");
    for (const account of [student, tutor, outsider]) {
      const statuses = [
        (await call(account, "GET", `/assignments/${assignment.id}`)).statusCode,
        (await patch(account, assignment, { title: "Fremd" })).statusCode,
        (await patch(account, assignment, { visibility: "archived" })).statusCode,
        (await remove(account, assignment)).statusCode,
      ];
      expect(statuses).toEqual([403, 403, 403, 403]);
    }

    expect((await call(ltiTeacher, "GET", `/assignments/${assignment.id}`)).statusCode).toBe(200);
    const archived = await patch(ltiTeacher, assignment, { visibility: "archived" });
    expect(archived.statusCode).toBe(200);
    const updated = await patch(ltiTeacher, archived.json() as AssignmentDetail, { title: "Neu" });
    expect(updated.statusCode).toBe(200);
    expect((await remove(ltiTeacher, updated.json() as AssignmentDetail)).statusCode).toBe(204);
    expect((await call(teacher, "GET", `/assignments/${assignment.id}`)).statusCode).toBe(404);
  });

  it("rejects a change or deletion based on an outdated state", async () => {
    const assignment = await create();
    const first = await patch(teacher, assignment, { title: "Erste Änderung" });
    expect(first.statusCode).toBe(200);

    const second = await patch(teacher, assignment, { instructionsMarkdown: "Zweite" });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { code: string }).code).toBe("assignment_changed");
    expect((await remove(teacher, assignment)).statusCode).toBe(409);

    const current = await read(assignment.id);
    expect(current.title).toBe("Erste Änderung");
    expect(current.instructionsMarkdown).toBeUndefined();
  });

  it("issues a new token for every change, even within one millisecond", async () => {
    let current = await create();
    const tokens = new Set([current.updatedAt]);
    for (let i = 0; i < 20; i += 1) {
      current = (await patch(teacher, current, { title: `Titel ${i}` })).json() as AssignmentDetail;
      tokens.add(current.updatedAt);
    }
    expect(tokens.size).toBe(21);
  });

  it("allows a new module only before the first workspace and never a new slug", async () => {
    const assignment = await create();
    const slugRes = await patch(teacher, assignment, { slug: "q1-lds/anders" });
    expect(slugRes.statusCode).toBe(409);
    expect((slugRes.json() as { code: string }).code).toBe("assignment_slug_immutable");

    const python = await patch(teacher, assignment, {
      slug: assignment.slug,
      moduleKind: "python",
    });
    expect(python.statusCode).toBe(200);
    await open(student, assignment.id);
    const locked = await patch(teacher, python.json() as AssignmentDetail, { moduleKind: "java" });
    expect(locked.statusCode).toBe(409);
    expect((locked.json() as { code: string }).code).toBe("assignment_kind_locked");
  });

  it("rejects starter files that could not be opened later", async () => {
    const assignment = await create();
    for (const paths of [["../x.java"], ["A.java", "A.java"], ["src", "src/A.java"]]) {
      const starterFiles = paths.map((p) => ({ path: p, content: "" }));
      const changed = await patch(teacher, assignment, { starterFiles });
      expect(changed.statusCode).toBe(400);
      const created = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1-lds/defekt",
        title: "Defekt",
        moduleKind: "java",
        starterFiles,
      });
      expect(created.statusCode).toBe(400);
    }
    expect((await read(assignment.id)).updatedAt).toBe(assignment.updatedAt);
  });

  it("refuses to delete assignments with work and offers archiving instead", async () => {
    const assignment = await create();
    const ws = await open(student, assignment.id);
    const res = await remove(teacher, assignment);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "assignment_has_work" });
    expect((res.json() as { message: string }).message).toContain("archivieren");
    expect((await open(student, assignment.id)).id).toBe(ws.id);

    const withExam = await create({ slug: "q1-lds/klausur" });
    linkExam(withExam.id, "archived");
    expect((await remove(teacher, withExam)).statusCode).toBe(409);
  });

  it("removes LMS bindings together with an unused assignment", async () => {
    const assignment = await create();
    const other = await create({ slug: "q1-lds/bleibt" });
    const bindings = () =>
      backend.dbManager.read((db) =>
        db.prepare("SELECT target_type, target_id FROM dock_bindings ORDER BY id").all(),
      ) as Array<{ target_type: string; target_id: number }>;
    backend.dbManager.writeTx((db) => {
      const platform = Number(
        db
          .prepare(
            `INSERT INTO dock_platforms (school_id, dock_kind, name, issuer)
             SELECT school_id, 'lti13', 'LMS', 'https://lms.example' FROM courses WHERE id = ?`,
          )
          .run(courseId).lastInsertRowid,
      );
      const insert = db.prepare(
        `INSERT INTO dock_bindings (school_id, platform_id, dock_kind, target_type, target_id,
                                    external_context, external_resource)
         SELECT school_id, ?, 'lti13', ?, ?, 'ctx', ? FROM courses WHERE id = ?`,
      );
      // A course may share the numeric id of the assignment; its binding has to survive.
      insert.run(platform, "course", Number(assignment.id), "", courseId);
      insert.run(platform, "assignment", Number(assignment.id), "link-1", courseId);
      insert.run(platform, "assignment", Number(other.id), "link-2", courseId);
    });

    expect((await remove(teacher, assignment)).statusCode).toBe(204);
    expect(bindings()).toEqual([
      { target_type: "course", target_id: Number(assignment.id) },
      { target_type: "assignment", target_id: Number(other.id) },
    ]);
    expect(await listIds(teacher)).toEqual([other.id]);
  });

  it("closes archived assignments for new learners and keeps existing work reachable", async () => {
    const assignment = await create({ instructionsMarkdown: "Geheim" });
    const latecomer = await login("nachzuegler", "student");
    enroll(latecomer, "student");
    const ws = await open(student, assignment.id);

    const archived = await patch(teacher, assignment, { visibility: "archived" });
    expect(archived.statusCode).toBe(200);

    // Only the fact that it is archived, so an old link can explain itself.
    const closed = await list(latecomer);
    expect(closed).toMatchObject([{ id: assignment.id, visibility: "archived", startable: false }]);
    expect(closed[0]!.instructionsMarkdown).toBeUndefined();
    const denied = await call(latecomer, "POST", `/assignments/${assignment.id}/open`);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({
      code: "assignment_not_available",
      message: expect.stringContaining("archiviert") as string,
    });
    const detour = await call(latecomer, "POST", "/workspaces", {
      title: "Umweg",
      moduleKind: "java",
      assignmentId: assignment.id,
    });
    expect(detour.statusCode).toBe(403);

    expect(await listIds(student)).toEqual([assignment.id]);
    expect((await open(student, assignment.id)).id).toBe(ws.id);
    expect(await listIds(teacher)).toEqual([assignment.id]);
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE assignments SET visibility = 'draft' WHERE id = ?").run(
        Number(assignment.id),
      );
    });
    expect(await list(latecomer)).toEqual([]);
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE assignments SET visibility = 'archived' WHERE id = ?").run(
        Number(assignment.id),
      );
    });

    // An LTI launch leads to the same address, so the rules above apply there as well.
    const launch = resolveLtiLaunchIdentityAndBindings(
      backend.dbManager,
      backend.sessionService,
      {
        platform: ltiPlatformForCourse(),
        dockKind: "lti13",
        externalSubject: "lms-user-1",
        rawRoles: ["Learner"],
        contextId: "ctx-archiv",
        assignmentSlug: assignment.slug,
        resourceLinkId: "link-archiv",
      },
    );
    expect(launch.assignmentId).toBe(Number(assignment.id));
    expect(launch.handoffUrl).toContain(encodeURIComponent(encodeURIComponent(assignment.slug)));
    const exchange = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "localhost" },
      payload: { exchangeToken: launch.exchangeCode },
    });
    const { accessToken } = exchange.json() as { accessToken: string };
    const ltiStudent: Account = {
      userId: launch.userId,
      headers: { host: "localhost", authorization: `Bearer ${accessToken}` },
    };
    expect(await listIds(ltiStudent)).toEqual([]);
    expect((await call(ltiStudent, "POST", `/assignments/${assignment.id}/open`)).statusCode).toBe(
      403,
    );

    const restored = await patch(teacher, archived.json() as AssignmentDetail, {
      visibility: "visible",
    });
    expect(restored.statusCode).toBe(200);
    expect(await listIds(latecomer)).toEqual([assignment.id]);
  });

  it("blocks every change while an exam of the assignment is running", async () => {
    const assignment = await create({ preset: "exam" });
    const examId = linkExam(assignment.id, "running");
    for (const change of [
      { title: "Neu" },
      { dueAt: "2027-01-31T10:00:00.000Z" },
      { visibility: "archived" },
    ]) {
      const res = await patch(teacher, assignment, change);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { code: string }).code).toBe("assignment_exam_running");
    }
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE exams SET state = 'closed' WHERE id = ?").run(examId);
    });
    expect((await patch(teacher, assignment, { title: "Neu" })).statusCode).toBe(200);
  });

  it("locks a 'Klausur' for learners' sake until its due date, but not for a teacher's trial run", async () => {
    const assignment = await create({ preset: "exam", dueAt: "2099-01-31T10:00:00.000Z" });
    await open(teacher, assignment.id);
    const fixed = await patch(teacher, assignment, { instructionsMarkdown: "Tippfehler behoben" });
    expect(fixed.statusCode).toBe(200);
    expect(fixed.json()).toMatchObject({ examLocked: false });

    const ws = await open(student, assignment.id);
    const current = await read(assignment.id);
    expect(current.examLocked).toBe(true);
    for (const change of [
      { instructionsMarkdown: "Anders" },
      { preset: "practice" },
      { title: "Anders" },
      // Moving the due date does not smuggle other changes in.
      { title: "Anders", dueAt: "2020-01-31T10:00:00.000Z" },
    ]) {
      const res = await patch(teacher, current, change);
      expect(res.statusCode).toBe(409);
      const body = res.json() as { code: string; message: string };
      expect(body.code).toBe("assignment_exam_running");
      expect(body.message).toMatch(/Abgabetermin.*archivier/);
    }

    const over = await patch(teacher, current, { dueAt: "2020-01-31T10:00:00.000Z" });
    expect(over.statusCode).toBe(200);
    expect(over.json()).toMatchObject({ examLocked: false });
    const reopened = await patch(teacher, over.json() as AssignmentDetail, {
      title: "Zum Üben",
      preset: "practice",
      instructionsMarkdown: "Nachbesprechung",
    });
    expect(reopened.statusCode).toBe(200);
    const after = await open(student, assignment.id);
    expect(after.files).toEqual(ws.files);
    expect(after.updatedAt).toBe(ws.updatedAt);
  });

  it("unlocks a 'Klausur' without due date by archiving it", async () => {
    const assignment = await create({ preset: "exam" });
    await open(student, assignment.id);
    expect((await patch(teacher, assignment, { title: "Neu" })).statusCode).toBe(409);

    const archived = await patch(teacher, assignment, { visibility: "archived" });
    expect(archived.json()).toMatchObject({ visibility: "archived", examLocked: false });
    const changed = await patch(teacher, archived.json() as AssignmentDetail, { title: "Neu" });
    expect(changed.statusCode).toBe(200);
  });

  it("is not blocked by an attempt nobody handed in once the exam is over", async () => {
    const assignment = await create({ preset: "exam" });
    const examId = linkExam(assignment.id, "running");
    backend.dbManager.writeTx((db) => {
      const attemptId = Number(
        db
          .prepare("INSERT INTO exam_attempts (exam_id, user_id, state) VALUES (?, ?, 'writing')")
          .run(examId, student.userId).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO workspaces (owner_id, course_id, assignment_id, exam_attempt_id, kind, name, is_readonly)
         VALUES (?, ?, ?, ?, 'java', 'Exam', 0)`,
      ).run(student.userId, courseId, Number(assignment.id), attemptId);
    });
    expect((await patch(teacher, assignment, { title: "Neu" })).statusCode).toBe(409);

    let current: AssignmentDetail = assignment;
    for (const state of ["collecting", "closed", "archived"]) {
      const moved = await call(teacher, "POST", `/exams/${examId}/state`, { state });
      expect(moved.statusCode).toBe(200);
      const res = await patch(teacher, current, { title: `Neu ${state}` });
      expect(res.statusCode).toBe(state === "collecting" ? 409 : 200);
      if (res.statusCode === 200) {
        current = res.json() as AssignmentDetail;
      }
    }
  });

  it("answers a repeated save as unchanged when only the first reply got lost", async () => {
    const assignment = await create();
    const change = { title: "Neu", starterFiles: [{ path: "A.java", content: "class A {}" }] };
    const saved = (await patch(teacher, assignment, change)).json() as AssignmentDetail;

    const repeated = await patch(teacher, assignment, change);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual(saved);
    // Rights still come first, and a real change still needs the current state.
    expect((await patch(student, assignment, change)).statusCode).toBe(403);
    expect((await patch(teacher, assignment, { title: "Anders" })).statusCode).toBe(409);
  });

  it("names the plenum drafts that would be deleted along with an assignment", async () => {
    const assignment = await create();
    expect(assignment.briefingCount).toBe(0);
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO assignment_briefings (assignment_id, model_label, briefing_json)
         VALUES (?, 'test', '{}')`,
      ).run(Number(assignment.id));
    });
    expect((await read(assignment.id)).briefingCount).toBe(1);
  });

  it("keeps other settings of the assignment when the starter files change", async () => {
    const assignment = await create();
    const readConfig = () =>
      backend.dbManager.read(
        (db) =>
          JSON.parse(
            (
              db
                .prepare("SELECT config_json FROM assignments WHERE id = ?")
                .get(Number(assignment.id)) as { config_json: string }
            ).config_json,
          ) as unknown,
      );
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "UPDATE assignments SET config_json = json_set(config_json, '$.other', 1) WHERE id = ?",
      ).run(Number(assignment.id));
    });
    const starterFiles = [{ path: "A.java", content: "class A {}" }];
    expect((await patch(teacher, assignment, { starterFiles })).statusCode).toBe(200);
    expect(readConfig()).toEqual({ other: 1, starterFiles });
  });

  it("trims titles and rejects blank ones when creating and changing", async () => {
    const post = (slug: string, title: string) =>
      call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug,
        title,
        moduleKind: "java",
      });
    const blank = await post("q1-lds/leer", " \t ");
    expect(blank.statusCode).toBe(400);
    expect(blank.json()).toMatchObject({ code: "assignment_title_empty" });
    expect(await listIds(teacher)).toHaveLength(0);

    const created = await post("q1-lds/rand", "  Mit Rand ");
    expect(created.statusCode).toBe(201);
    const assignment = await read((created.json() as { id: string }).id);
    expect(assignment.title).toBe("Mit Rand");

    const cleared = await patch(teacher, assignment, { title: "   " });
    expect(cleared.statusCode).toBe(400);
    expect(cleared.json()).toMatchObject({
      code: "assignment_title_empty",
      message: "Bitte einen Titel eingeben.",
    });
    const same = await patch(teacher, assignment, { title: " Mit Rand  " });
    expect(same.json()).toEqual(assignment);
    const renamed = await patch(teacher, assignment, { title: " Neu " });
    expect(renamed.json()).toMatchObject({ title: "Neu" });
  });

  /** Platform already bound to the test course. */
  function ltiPlatformForCourse(): LtiPlatformRow {
    return backend.dbManager.writeTx((db) => {
      const platformId = Number(
        db
          .prepare(
            `INSERT INTO dock_platforms (school_id, dock_kind, name, issuer)
             SELECT school_id, 'lti13', 'LMS', 'https://lms.example' FROM courses WHERE id = ?`,
          )
          .run(courseId).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO dock_bindings (school_id, platform_id, dock_kind, target_type, target_id, external_context)
         SELECT school_id, ?, 'lti13', 'course', id, 'ctx-archiv' FROM courses WHERE id = ?`,
      ).run(platformId, courseId);
      return db
        .prepare("SELECT * FROM dock_platforms WHERE id = ?")
        .get(platformId) as unknown as LtiPlatformRow;
    });
  }
});
