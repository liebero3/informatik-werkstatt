import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canCheckSolution,
  type AssignmentDetail,
  type AssignmentSummary,
  type TaskHint,
  type WorkspaceDetail,
  type WorkspaceHints,
} from "@oide/contracts";
import { runJUnitTests } from "@oide/java-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { isFailedCheck } from "../courses/assignment-hints.js";
import { readHiddenTests } from "../grader/hidden-spec.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

const FILES = [
  { path: "main.py", content: "print('falsch')\n" },
  { path: "test.json", content: '{"expectedStdout": "richtig"}', mode: "hidden" },
];
const HINTS: TaskHint[] = [
  { level: 1, title: "Denkanstoß", body: "Lies die **Aufgabe** noch einmal." },
  { level: 2, unlockAfterFailedRuns: 1, title: "Zebrafink", body: "Es fehlt ein Wiedehopf." },
  { level: 3, unlockAfterFailedRuns: 3, title: "Nebelkraehe", body: "print('Kolkrabe')" },
];
/** Unique words of the hints behind the first one. */
const LOCKED_MARKERS = ["zebrafink", "wiedehopf", "nebelkraehe", "kolkrabe"];

describe("Tiered hints of assignments (#188)", () => {
  let dir: string;
  let backend: BackendApp;
  let teacher: Account;
  let student: Account;
  let courseId: number;

  const login = async (username: string, role = "student"): Promise<Account> => {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username, displayName: username, role },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { accessToken: string; principal: { userId: string } };
    return {
      userId: Number(body.principal.userId),
      headers: { host: "localhost", authorization: `Bearer ${body.accessToken}` },
    };
  };

  const enroll = (account: Account, role = "student") =>
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)",
      ).run(courseId, account.userId, role);
    });

  const call = (
    account: Account,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) =>
    backend.app.inject({
      method,
      url: `/api/v2${url}`,
      headers: account.headers,
      ...(payload !== undefined ? { payload } : {}),
    });

  const create = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1/ausgabe",
      title: "Ausgabe",
      moduleKind: "python",
      starterFiles: FILES,
      hints: HINTS,
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).not.toHaveProperty("hints");
    return (res.json() as AssignmentSummary).id;
  };

  const read = async (id: string): Promise<AssignmentDetail> =>
    (await call(teacher, "GET", `/assignments/${id}`)).json() as AssignmentDetail;

  const patch = async (id: string, changes: Record<string, unknown>) =>
    call(teacher, "PATCH", `/assignments/${id}`, {
      expectedUpdatedAt: (await read(id)).updatedAt,
      ...changes,
    });

  const open = async (account: Account, id: string): Promise<WorkspaceDetail> => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    expect([200, 201], res.body).toContain(res.statusCode);
    return res.json() as WorkspaceDetail;
  };

  const load = async (account: Account, wsId: string): Promise<WorkspaceDetail> => {
    const res = await call(account, "GET", `/workspaces/${wsId}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as WorkspaceDetail;
  };

  const check = async (account: Account, wsId: string, payload: Record<string, unknown> = {}) => {
    const res = await call(account, "POST", `/workspaces/${wsId}/grade`, payload);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { passed: boolean; hints?: WorkspaceHints };
  };

  const titles = (hints: WorkspaceHints | undefined) => hints?.unlocked.map((h) => h.title);

  const settingsOf = (wsId: string) =>
    backend.dbManager.read(
      (db) =>
        db.prepare("SELECT settings_json, updated_at FROM workspaces WHERE id = ?").get(
          Number(wsId),
        ) as { settings_json: string; updated_at: string },
    );

  const startExam = async (): Promise<string> => {
    const exam = await call(teacher, "POST", `/courses/${courseId}/exams`, {
      title: "Prüfung",
      moduleKind: "python",
      durationMinutes: 10,
      startCode: "1234",
    });
    expect(exam.statusCode, exam.body).toBe(201);
    const examId = (exam.json() as { id: string }).id;
    const running = await call(teacher, "POST", `/exams/${examId}/state`, { state: "running" });
    expect(running.statusCode, running.body).toBe(200);
    return examId;
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-assignment-hints-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
      // The longest limit: the test machine may be busy.
      { graderRoutes: { graderOptions: { defaultTimeoutMs: 5_000 } } },
    );
    await backend.app.ready();
    // Workers are slow on a busy machine; "with the real grader" does without this stand-in.
    vi.spyOn(backend.graderService, "grade").mockImplementation(async (request) => {
      const passed = "source" in request && request.source.includes("richtig");
      return {
        ok: true,
        engine: "python",
        passed,
        summary: "",
        totalTests: 1,
        passedTests: passed ? 1 : 0,
        failedTests: passed ? 0 : 1,
        tests: [{ name: "Versteckter Test #1", hidden: true, passed }],
        durationMs: 1,
      };
    });
    teacher = await login("lehrkraft", "teacher");
    student = await login("lernende");
    const course = await call(teacher, "POST", "/courses", {
      slug: "2026-27/q1-hilfen",
      title: "Q1",
      schoolYear: "2026/27",
    });
    courseId = Number((course.json() as { id: string }).id);
    enroll(student);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("storing", () => {
    it("saves, changes and removes hints and keeps the other settings", async () => {
      const id = await create();
      expect((await read(id)).hints).toEqual(HINTS);

      const before = await read(id);
      const same = await patch(id, { hints: HINTS });
      expect((same.json() as AssignmentDetail).updatedAt).toBe(before.updatedAt);

      const files = await patch(id, { starterFiles: [FILES[0]!] });
      expect((files.json() as AssignmentDetail).hints).toEqual(HINTS);

      const changed = await patch(id, { hints: [HINTS[1]!] });
      expect(changed.json()).toMatchObject({
        hints: [{ ...HINTS[1], level: 1 }],
        starterFiles: [FILES[0]],
      });
      expect(((await patch(id, { hints: [] })).json() as AssignmentDetail).hints).toEqual([]);
    });

    it("sorts by level and closes gaps", async () => {
      const id = await create({
        hints: [
          { level: 7, title: "  Spät ", body: "b", unlockAfterFailedRuns: 0 },
          { level: 2, title: "Früh", body: "a" },
        ],
      });
      expect((await read(id)).hints).toEqual([
        { level: 1, title: "Früh", body: "a" },
        { level: 2, title: "Spät", body: "b" },
      ]);
    });

    it("refuses incomplete, oversized and too many hints", async () => {
      const id = await create();
      for (const blank of [{ title: " " }, { body: "\n " }]) {
        const res = await patch(id, { hints: [{ ...HINTS[0], ...blank }] });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: "assignment_hints_incomplete" });
      }
      for (const hints of [
        [{ ...HINTS[0], body: "x".repeat(20_001) }],
        [{ ...HINTS[0], level: 0 }],
        [{ ...HINTS[0], unlockAfterFailedRuns: -1 }],
        Array.from({ length: 11 }, () => HINTS[0]),
      ]) {
        expect((await patch(id, { hints })).statusCode).toBe(400);
      }
      expect((await read(id)).hints).toEqual(HINTS);
    });

    it("lets only course staff read or change them", async () => {
      const id = await create();
      const tutor = await login("tutorin");
      enroll(tutor, "tutor");
      for (const account of [student, tutor, await login("fremde", "teacher")]) {
        expect((await call(account, "GET", `/assignments/${id}`)).statusCode).toBe(403);
        const res = await call(account, "PATCH", `/assignments/${id}`, {
          expectedUpdatedAt: "x",
          hints: [],
        });
        expect(res.statusCode).toBe(403);
      }
    });
  });

  describe("unlocking", () => {
    it("hands out one level after the other as checks fail, and stops counting then", async () => {
      const id = await create();
      const ws = await open(student, id);
      expect(ws.hints).toEqual({
        unlocked: [HINTS[0]],
        lockedCount: 2,
        failedChecksUntilNext: 1,
      });
      expect(ws).not.toHaveProperty("helpDisabled");
      const { updated_at: updatedAt } = settingsOf(ws.id);

      const first = await check(student, ws.id);
      expect(first.passed).toBe(false);
      expect(first.hints).toEqual({
        unlocked: [HINTS[0], HINTS[1]],
        lockedCount: 1,
        failedChecksUntilNext: 2,
      });
      await check(student, ws.id);
      expect((await check(student, ws.id)).hints).toEqual({ unlocked: HINTS, lockedCount: 0 });
      await check(student, ws.id);
      expect(settingsOf(ws.id)).toEqual({
        settings_json: '{"failedChecks":3}',
        updated_at: updatedAt,
      });
      expect((await open(student, id)).hints).toEqual({ unlocked: HINTS, lockedCount: 0 });
      expect((await load(student, ws.id)).hints).toEqual({ unlocked: HINTS, lockedCount: 0 });
    });

    it("counts neither passed checks nor those of the teacher", async () => {
      const ws = await open(student, await create());
      await check(teacher, ws.id);
      const file = ws.files[0]!;
      await call(student, "PUT", `/workspaces/${ws.id}/files/${file.id}`, {
        content: "print('richtig')\n",
        expectedVersion: file.version,
        clientSessionId: "tab-1",
        clientSeq: 1,
      });
      const passed = await check(student, ws.id);
      expect(passed.passed).toBe(true);
      expect(titles(passed.hints)).toEqual(["Denkanstoß"]);
      expect(settingsOf(ws.id).settings_json).toBe("{}");
    });

    it("does not count problems of the server", () => {
      expect(isFailedCheck({ passed: false })).toBe(true);
      expect(isFailedCheck({ passed: false, errorCode: "timeout" })).toBe(true);
      expect(isFailedCheck({ passed: true })).toBe(false);
      expect(isFailedCheck({ passed: false, unchecked: true })).toBe(false);
      for (const errorCode of ["crashed", "grader_busy", "hidden_tests_invalid"] as const) {
        expect(isFailedCheck({ passed: false, errorCode })).toBe(false);
      }
    });

    it("does not count checks without a result because the hidden test came later", async () => {
      const id = await create({ preset: "exam", starterFiles: [FILES[0]] });
      const ws = await open(student, id);
      await patch(id, { visibility: "archived" });
      await patch(id, { preset: "practice", starterFiles: FILES, visibility: "visible" });
      const res = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: "hidden_tests_missing" });
      expect(settingsOf(ws.id).settings_json).toBe("{}");
      expect((await load(student, ws.id)).hints).toMatchObject({
        lockedCount: 2,
        failedChecksUntilNext: 1,
      });
    });

    it("records nothing for assignments without locked hints", async () => {
      const ws = await open(student, await create({ hints: [HINTS[0]] }));
      expect((await check(student, ws.id)).hints).toEqual({
        unlocked: [HINTS[0]],
        lockedCount: 0,
      });
      const plain = await open(student, await create({ slug: "q1/ohne", hints: [] }));
      expect(plain).not.toHaveProperty("hints");
      expect(await check(student, plain.id)).not.toHaveProperty("hints");
      expect(settingsOf(ws.id).settings_json).toBe("{}");
      expect(settingsOf(plain.id).settings_json).toBe("{}");
    });

    it("never unlocks a level before the previous one", async () => {
      const ws = await open(
        student,
        await create({
          hints: [
            { ...HINTS[0], unlockAfterFailedRuns: 2 },
            { ...HINTS[1], unlockAfterFailedRuns: 0 },
          ],
        }),
      );
      expect(ws.hints).toEqual({ unlocked: [], lockedCount: 2, failedChecksUntilNext: 2 });
      expect((await check(student, ws.id)).hints?.unlocked).toEqual([]);
      expect((await check(student, ws.id)).hints?.lockedCount).toBe(0);
    });

    it("unlocks everything where no check can recognise a wrong solution", async () => {
      const untested = await open(student, await create({ starterFiles: [FILES[0]] }));
      expect(untested.hints).toMatchObject({ lockedCount: 0 });
      const web = await open(
        student,
        await create({ slug: "q1/seite", moduleKind: "web", starterFiles: [] }),
      );
      expect(titles(web.hints)).toEqual(HINTS.map((h) => h.title));
    });

    it("agrees with the engine on what a JUnit test is", () => {
      const inClass = (member: string) => `class MainTest { ${member}\n }`;
      for (const content of [
        inClass("@Test void a() {}"),
        inClass("@org.junit.jupiter.api.Test void a() {}"),
        inClass("@ org . junit . jupiter . api . Test void a() {}"),
        inClass("@/* Pflicht */Test void a() {}"),
        inClass('String s = """\n \\""" """; @Test void a() {}'),
        inClass("// TODO: @Test"),
        inClass("/* @Test void a() {} */"),
        inClass('String s = "@Test";'),
        inClass('String s = """\n \\""" @Test\n """;'),
      ]) {
        const report = runJUnitTests([{ uri: "ws:///MainTest.java", source: content }]);
        expect(report.compiled, content).toBe(true);
        expect(
          canCheckSolution("java", [{ path: "MainTest.java", content, mode: "readonly" }]),
          content,
        ).toBe(report.total > 0);
        expect(
          readHiddenTests("java", [{ path: "MainTest.java", content }], { strict: true }).ok,
          content,
        ).toBe(report.total > 0);
      }
    });

    it("waits for failed checks of a readable JUnit class, with the real grader", async () => {
      vi.mocked(backend.graderService.grade).mockRestore();
      const ws = await open(
        student,
        await create({
          moduleKind: "java",
          starterFiles: [
            { path: "Main.java", content: "public class Main { int a() { return 0; } }" },
            {
              path: "MainTest.java",
              content:
                "class MainTest { @org.junit.jupiter.api.Test void a() { Assertions.assertEquals(1, new Main().a()); } }",
              mode: "readonly",
            },
          ],
        }),
      );
      expect(ws.hints?.lockedCount).toBe(2);
      expect((await check(student, ws.id)).hints?.lockedCount).toBe(1);
    }, 30_000);

    it("keeps existing workspaces when hints are added, changed or removed later", async () => {
      const id = await create({ hints: [] });
      const ws = await open(student, id);
      await patch(id, { hints: HINTS });
      expect(titles((await load(student, ws.id)).hints)).toEqual(["Denkanstoß"]);
      await check(student, ws.id);
      await patch(id, { hints: HINTS.map((h) => ({ ...h, unlockAfterFailedRuns: 4 })) });
      expect((await load(student, ws.id)).hints).toEqual({
        unlocked: [],
        lockedCount: 3,
        failedChecksUntilNext: 3,
      });
      await patch(id, { hints: [] });
      expect(await load(student, ws.id)).not.toHaveProperty("hints");
    });
  });

  describe("who sees them", () => {
    it("shows course staff every level, in their trial run and in the learner's work", async () => {
      const id = await create();
      const ws = await open(student, id);
      const coTeacher = await login("kollege", "teacher");
      enroll(coTeacher, "co_teacher");
      // Teachers from an LTI launch only hold the course role.
      const viaLti = await login("lti-lehrkraft");
      enroll(viaLti, "teacher");
      const admin = await login("schulleitung", "school_admin");
      for (const account of [teacher, coTeacher, viaLti, admin]) {
        expect((await open(account, id)).hints).toEqual({ unlocked: HINTS, lockedCount: 0 });
        expect((await load(account, ws.id)).hints).toEqual({ unlocked: HINTS, lockedCount: 0 });
      }
    });

    it("treats tutors with a learner account and enrolled teachers like learners", async () => {
      const id = await create();
      const ws = await open(student, id);
      for (let i = 0; i < 3; i += 1) {
        await check(student, ws.id);
      }
      const tutor = await login("tutorin");
      enroll(tutor, "tutor");
      const guest = await login("hospitant", "teacher");
      enroll(guest);
      for (const account of [tutor, guest]) {
        const own = await open(account, id);
        expect(titles(own.hints)).toEqual(["Denkanstoß"]);
        expect(titles((await check(account, own.id)).hints)).toEqual(["Denkanstoß", "Zebrafink"]);
      }
      // What a classmate has unlocked is not theirs.
      expect(await load(tutor, ws.id)).not.toHaveProperty("hints");
      expect(await check(tutor, ws.id)).not.toHaveProperty("hints");
      expect((await call(guest, "GET", `/workspaces/${ws.id}`)).statusCode).toBe(403);
    });

    it("hands out nothing more after the membership has ended", async () => {
      const id = await create();
      const guest = await login("ehemalige", "teacher");
      enroll(guest);
      for (const account of [student, guest]) {
        const ws = await open(account, id);
        backend.dbManager.writeTx((db) => {
          db.prepare("DELETE FROM course_memberships WHERE user_id = ?").run(account.userId);
        });
        expect(await load(account, ws.id)).not.toHaveProperty("hints");
        expect(await check(account, ws.id)).not.toHaveProperty("hints");
        expect(settingsOf(ws.id).settings_json).toBe("{}");
      }
    });

    it("never lets any trace of a locked hint reach a learner", async () => {
      const id = await create();
      const published: string[] = [];
      const publish = backend.broker.publish.bind(backend.broker);
      vi.spyOn(backend.broker, "publish").mockImplementation((topic, event) => {
        published.push(JSON.stringify(event));
        return publish(topic, event);
      });
      const answers: string[] = [];
      const ask = async (
        method: "GET" | "POST" | "PUT" | "PATCH",
        url: string,
        payload?: Record<string, unknown>,
      ) => {
        const res = await call(student, method, url, payload);
        answers.push(`${method} ${url} ${res.statusCode} ${JSON.stringify(res.headers)} ${res.body}`);
        return res;
      };

      const ws = (await ask("POST", `/assignments/${id}/open`)).json() as WorkspaceDetail;
      await ask("POST", `/assignments/${id}/open`);
      await ask("POST", "/workspaces", {
        title: "Zweiter Versuch",
        moduleKind: "python",
        assignmentId: id,
      });
      const base = `/workspaces/${ws.id}`;
      for (const url of [
        "/workspaces",
        base,
        `${base}/snapshots`,
        "/courses",
        "/courses/home-summary",
        `/courses/${courseId}/assignments`,
        `/courses/${courseId}/submissions`,
        `/courses/${courseId}/exams`,
        `/courses/${courseId}/beamer-candidates`,
        `/courses/${courseId}/help-requests`,
        `/courses/${courseId}/help-requests/mine`,
        `/assignments/${id}`,
        `/agent/assignments/${id}/submissions`,
        `/agent/assignments/${id}/hints`,
        "/auth/me",
      ]) {
        await ask("GET", url);
      }
      await ask("PATCH", `/assignments/${id}`, { expectedUpdatedAt: "x", hints: [] });
      const file = ws.files[0]!;
      await ask("PUT", `${base}/files/${file.id}`, {
        content: "print('richtig')\n",
        expectedVersion: file.version,
        clientSessionId: "tab-1",
        clientSeq: 1,
      });
      await ask("POST", `${base}/grade`, {});
      await ask("POST", `${base}/snapshots`, { label: "Stand" });
      const { snapshots } = (await ask("GET", `${base}/snapshots`)).json() as {
        snapshots: Array<{ id: string }>;
      };
      for (const snapshot of snapshots) {
        await ask("GET", `${base}/snapshots/${snapshot.id}`);
        await ask("POST", `${base}/snapshots/${snapshot.id}/restore`, {});
      }
      await ask("POST", `${base}/collab/join`, {});
      await ask("GET", `${base}/collab/files/${file.id}/state`);
      await ask("POST", `/courses/${courseId}/help-requests`, { workspaceId: ws.id });
      // The teacher rewrites hints and files meanwhile, which open editors are told about.
      const changed = await patch(id, {
        hints: [...HINTS, { level: 4, unlockAfterFailedRuns: 9, title: "Zebrafink", body: "x" }],
        starterFiles: [...FILES, { path: "neu.txt", content: "", mode: "readonly" }],
      });
      expect(changed.statusCode, changed.body).toBe(200);
      await ask("GET", base);

      expect(answers.filter((text) => text.includes("Denkanstoß")).length).toBeGreaterThan(4);
      expect(published.length).toBeGreaterThan(0);
      expect(
        [...answers, ...published].filter((text) =>
          LOCKED_MARKERS.some((marker) => text.toLowerCase().includes(marker)),
        ),
      ).toEqual([]);
    });
  });

  describe("exams", () => {
    it("shows nobody hints in a 'Klausur', and keeps them for later", async () => {
      const id = await create();
      const practice = await open(student, id);
      await patch(id, { visibility: "archived" });
      expect((await patch(id, { preset: "exam" })).statusCode).toBe(200);
      for (const account of [student, teacher]) {
        const ws = await open(account, id);
        expect(ws).toMatchObject({ helpDisabled: true });
        expect(ws).not.toHaveProperty("hints");
      }
      const checked = await check(student, practice.id);
      expect(checked).toMatchObject({ passed: false, helpDisabled: true });
      expect(checked).not.toHaveProperty("hints");
      expect(settingsOf(practice.id).settings_json).toBe("{}");
      expect((await read(id)).hints).toEqual(HINTS);

      expect((await patch(id, { preset: "practice" })).statusCode).toBe(200);
      expect(titles((await open(student, id)).hints)).toEqual(["Denkanstoß"]);
    });

    it("locks the hints together with the rest of a running 'Klausur'", async () => {
      const id = await create({ preset: "exam" });
      await open(student, id);
      const res = await patch(id, { hints: [] });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: "assignment_exam_running" });
    });

    it("hands out no hints of any assignment while the learner writes an exam", async () => {
      const id = await create();
      const practice = await open(student, id);
      const examId = await startExam();
      const entered = await call(student, "POST", `/exams/${examId}/enter`, { startCode: "1234" });
      expect(entered.statusCode, entered.body).toBe(200);
      const examWs = (entered.json() as { workspaceId: string }).workspaceId;
      // A second sign-in is not bound to the exam, but it is still the same person.
      const otherTab = await login("lernende");
      for (const account of [student, otherTab]) {
        for (const wsId of [practice.id, examWs]) {
          const ws = await load(account, wsId);
          expect(ws).toMatchObject({ helpDisabled: true });
          expect(ws).not.toHaveProperty("hints");
        }
        expect(await open(account, id)).not.toHaveProperty("hints");
      }
      expect(await check(otherTab, practice.id)).not.toHaveProperty("hints");
      expect(settingsOf(practice.id).settings_json).toBe("{}");

      // Nobody handed in; closing the exam still ends it.
      const closed = await call(teacher, "POST", `/exams/${examId}/state`, { state: "closed" });
      expect(closed.statusCode, closed.body).toBe(200);
      expect(titles((await load(otherTab, practice.id)).hints)).toEqual(["Denkanstoß"]);
      expect(await load(otherTab, examWs)).toMatchObject({ helpDisabled: true });
    });

    it("hands out no hints of the assignment an exam is running for", async () => {
      const id = await create();
      const ws = await open(student, id);
      const examId = await startExam();
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE exams SET assignment_id = ? WHERE id = ?").run(Number(id), examId);
      });
      expect(await load(student, ws.id)).toMatchObject({ helpDisabled: true });
      expect(await load(student, ws.id)).not.toHaveProperty("hints");
    });
  });
});
