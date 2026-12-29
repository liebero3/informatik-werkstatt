import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentAssignmentContext,
  AgentAssignmentListResponse,
  AgentScope,
  AgentSubmissionsResponse,
  AssignmentStarterFile,
  WorkspaceDetail,
} from "@oide/contracts";
import {
  createDefaultStruktogrammDocument,
  serializeStruktogrammDocument,
} from "@oide/edu-modules/struktogramm/doc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { sha256Hex } from "../auth/session-service.js";
import { loadConfigFromEnv } from "../config.js";
import type { UnifiedGradeResponse } from "../grader/types.js";
import { readWorkspaceState, recordVerificationRun } from "../grader/verification-runs.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

const COURSE = "2026-27/q1-gk1";
const SLUG = "q1-lds/schlange";
const QUEUE: AssignmentStarterFile = {
  path: "Queue.java",
  content: "public class Queue { int size() { return 1; } }",
};
const QUEUE_TEST: AssignmentStarterFile = {
  path: "QueueTest.java",
  content:
    "class QueueTest { @Test void leer() { Assertions.assertEquals(0, new Queue().size()); } }",
  mode: "readonly",
};
const HIDDEN_TEST: AssignmentStarterFile = {
  path: "Zebrafink.java",
  content:
    'class Zebrafink { @Test void nebelkraehe() { Assertions.assertEquals(777123, new Queue().size(), "Wiedehopf"); } }',
  mode: "hidden",
};
const HIDDEN_MARKERS = /zebrafink|nebelkraehe|777123|wiedehopf|hidden-tests/i;

describe("Agent-API: assignments, context and resuming a run", () => {
  let dir: string;
  let backend: BackendApp;
  let teacher: Account;
  let anna: Account;
  let ben: Account;
  let courseId: number;
  let assignmentId: string;
  let token: string;

  const login = async (username: string, role: "teacher" | "student"): Promise<Account> => {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username, displayName: username, role },
    });
    const body = res.json() as { accessToken: string; principal: { userId: string } };
    return {
      userId: Number(body.principal.userId),
      headers: { host: "localhost", authorization: `Bearer ${body.accessToken}` },
    };
  };

  const run = (sql: string, ...values: (string | number | null)[]) =>
    backend.dbManager.writeTx((db) => db.prepare(sql).run(...values));

  const enroll = (account: Account, course = courseId, role = "student") =>
    run(
      "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)",
      course,
      account.userId,
      role,
    );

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

  const createCourse = async (slug: string) => {
    const res = await call(teacher, "POST", "/courses", {
      slug,
      title: "Q1",
      schoolYear: "2026/27",
    });
    return Number((res.json() as { id: string }).id);
  };

  const createAssignment = async (
    course: number,
    slug: string,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await call(teacher, "POST", `/courses/${course}/assignments`, {
      slug,
      title: "Warteschlange",
      moduleKind: "java",
      instructionsMarkdown: "Implementiere `size()`.",
      starterFiles: [QUEUE, QUEUE_TEST, HIDDEN_TEST],
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  };

  const open = async (account: Account, id = assignmentId) => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    return res.json() as WorkspaceDetail;
  };

  const changeStarterFiles = async (starterFiles: readonly AssignmentStarterFile[]) => {
    const { updatedAt } = (
      await call(teacher, "GET", `/assignments/${assignmentId}`)
    ).json() as { updatedAt: string };
    const res = await call(teacher, "PATCH", `/assignments/${assignmentId}`, {
      expectedUpdatedAt: updatedAt,
      starterFiles,
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  let clientSeq = 0;
  const save = async (account: Account, content: string, filePath = "Queue.java") => {
    const ws = await open(account);
    const file = ws.files.find((candidate) => candidate.path === filePath)!;
    clientSeq += 1;
    const res = await call(account, "PUT", `/workspaces/${ws.id}/files/${file.id}`, {
      content,
      expectedVersion: file.version,
      clientSessionId: "tab-1",
      clientSeq,
    });
    expect(res.statusCode, res.body).toBe(200);
    return ws.id;
  };

  const createKey = (extra: { allowedCourses?: string[]; scopes?: AgentScope[] } = {}) =>
    backend.agentAuthService.createAgentKey({
      ownerUserId: teacher.userId,
      schoolId: backend.sessionService.ensureDefaultSchool(),
      name: "nachtlauf",
      profile: "nightly-daemon",
      scopes: ["submissions:read", "hints:draft", "plenum:draft", "analytics:read"],
      expiresInDays: 30,
      ...extra,
    }).token;

  const ask = (url: string, payload?: Record<string, unknown>, bearer = token) =>
    backend.app.inject({
      method: payload === undefined ? "GET" : "POST",
      url: `/api/v2/agent${url}`,
      headers: { host: "localhost", authorization: `Bearer ${bearer}` },
      ...(payload !== undefined ? { payload } : {}),
    });

  const list = async (query = "", bearer = token) => {
    const res = await ask(`/assignments${query}`, undefined, bearer);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AgentAssignmentListResponse;
  };

  const submissions = async (query = "") => {
    const res = await ask(`/assignments/${assignmentId}/submissions${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AgentSubmissionsResponse;
  };

  const context = async (reference = assignmentId) => {
    const res = await ask(`/assignments/${reference}/context`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AgentAssignmentContext;
  };

  const acknowledge = (...acks: { submissionId: string; contentRevision: string }[]) =>
    ask(`/assignments/${assignmentId}/acks`, {
      acks: acks.map(({ submissionId, contentRevision }) => ({ submissionId, contentRevision })),
    });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-agent-assignments-"));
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
    anna = await login("annabell", "student");
    ben = await login("benedikt", "student");
    courseId = await createCourse(COURSE);
    enroll(anna);
    enroll(ben);
    assignmentId = await createAssignment(courseId, SLUG);
    token = createKey();
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("finding assignments", () => {
    it("lists them with their slugs and the number of changed submissions", async () => {
      await open(anna);
      await save(ben, "public class Queue { int size() { return 0; } }");
      await open(teacher);
      const { assignments, nextCursor } = await list();
      expect(nextCursor).toBeNull();
      expect(assignments).toEqual([
        {
          assignmentId,
          courseSlug: COURSE,
          slug: SLUG,
          title: "Warteschlange",
          moduleKind: "java",
          visibility: "visible",
          dueAt: null,
          submissionCount: 2,
          changedSubmissionCount: 1,
          lastChangedAt: expect.stringMatching(/^\d{4}-.*Z$/),
        },
      ]);
    });

    it("lists only what the key may read, and no running exam", async () => {
      const other = await createCourse("2026-27/q1-gk2");
      const otherId = await createAssignment(other, SLUG);
      const examId = await createAssignment(courseId, "q1-lds/klausur", { preset: "exam" });
      const ids = async (query = "", bearer = token) =>
        (await list(query, bearer)).assignments.map((assignment) => assignment.assignmentId);

      expect(await ids()).toEqual([assignmentId, otherId]);
      expect(await ids(`?courseSlug=${encodeURIComponent(COURSE)}`)).toEqual([assignmentId]);
      expect(await ids("", createKey({ allowedCourses: ["2026-27/q1-gk2"] }))).toEqual([otherId]);
      run("DELETE FROM course_memberships WHERE course_id = ? AND user_id = ?", other, teacher.userId);
      expect(await ids()).toEqual([assignmentId]);
      run("UPDATE assignments SET visibility = 'archived' WHERE id = ?", Number(examId));
      expect(await ids()).toEqual([assignmentId, examId]);
      expect((await ask("/assignments", undefined, createKey({ scopes: ["bugs:read"] }))).statusCode).toBe(403);
    });

    it("goes through long lists page by page", async () => {
      const second = await createAssignment(courseId, "q1-lds/stapel");
      const third = await createAssignment(courseId, "q1-lds/liste");
      const first = await list("?limit=2");
      expect(first.assignments.map((a) => a.assignmentId)).toEqual([assignmentId, second]);
      const rest = await list(`?limit=2&cursor=${first.nextCursor}`);
      expect(rest.assignments.map((a) => a.assignmentId)).toEqual([third]);
      expect(rest.nextCursor).toBeNull();
    });

    it("accepts the slug wherever it accepts the number", async () => {
      await open(anna);
      const reference = encodeURIComponent(SLUG);
      const { submissions: found } = (
        await ask(`/assignments/${reference}/submissions`)
      ).json() as AgentSubmissionsResponse;
      expect(found).toHaveLength(1);
      const hint = {
        submissionId: found[0]!.submissionId,
        targetRef: { kind: "workspace_root" },
        body: "Tipp",
      };
      expect((await ask(`/assignments/${reference}/hints`, { hints: [hint] })).statusCode).toBe(201);
      expect((await context(reference)).assignmentId).toBe(assignmentId);
      expect((await ask("/assignments/q1-lds%2Funbekannt/context")).statusCode).toBe(404);

      // The same task in a second course.
      const otherId = await createAssignment(await createCourse("2026-27/q1-gk2"), SLUG);
      const ambiguous = await ask(`/assignments/${reference}/context`);
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json()).toMatchObject({ code: "ambiguous_assignment" });
      expect(ambiguous.body).toContain("2026-27/q1-gk2");
      const inCourse = await ask(`/assignments/${reference}/context?courseSlug=2026-27%2Fq1-gk2`);
      expect(inCourse.json()).toMatchObject({ assignmentId: otherId });
      // A key for one course only sees one of them.
      const single = createKey({ allowedCourses: [COURSE] });
      expect((await ask(`/assignments/${reference}/context`, undefined, single)).statusCode).toBe(200);
    });

    it("accepts every course slug it lists", async () => {
      // LTI launches and imports create slugs that the course form would reject.
      for (const [index, courseSlug] of ["lti/inf_q1.2", "informatik"].entries()) {
        const other = await createCourse(`2026-27/q1-gk${index + 2}`);
        run("UPDATE courses SET slug = ? WHERE id = ?", courseSlug, other);
        const otherId = await createAssignment(other, SLUG);
        const query = `?courseSlug=${encodeURIComponent(courseSlug)}`;
        const reference = encodeURIComponent(SLUG);
        expect((await list(query)).assignments).toMatchObject([{ assignmentId: otherId, courseSlug }]);
        for (const route of ["context", "submissions"]) {
          const res = await ask(`/assignments/${reference}/${route}${query}`);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json()).toMatchObject({ assignmentId: otherId });
        }
      }
    });

    it("gives the reason for its own school, whatever slugs other schools have", async () => {
      const other = await createCourse("2026-27/fremd");
      const foreignId = Number(await createAssignment(other, "q1-lds/gesperrt"));
      const { lastInsertRowid: school } = run("INSERT INTO schools (slug, name) VALUES ('fremd', 'Fremd')");
      run("UPDATE courses SET school_id = ? WHERE id = ?", Number(school), other);
      run("UPDATE assignments SET school_id = ? WHERE id = ?", Number(school), foreignId);
      await createAssignment(courseId, "q1-lds/gesperrt");
      const elsewhere = createKey({ allowedCourses: ["2026-27/q1-gk2"] });
      const res = await ask("/assignments/q1-lds%2Fgesperrt/context", undefined, elsewhere);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "course_not_allowed" });
      expect((await ask(`/assignments/${foreignId}/context`)).statusCode).toBe(404);

      // Nor does an exam show up by changing the answer.
      await createAssignment(courseId, "q1-lds/probe", { preset: "exam" });
      await createAssignment(await createCourse("2026-27/q1-gk3"), "q1-lds/probe");
      const besideExam = await ask("/assignments/q1-lds%2Fprobe/context", undefined, elsewhere);
      expect(besideExam.json()).toMatchObject({ code: "course_not_allowed" });
      expect((await list()).assignments.map((a) => a.assignmentId)).not.toContain(String(foreignId));
    });

    it("accepts slugs of the full length", async () => {
      const long = `${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}`;
      const id = await createAssignment(courseId, long);
      expect((await context(encodeURIComponent(long))).assignmentId).toBe(id);
    });
  });

  describe("context", () => {
    it("has the task and the visible starter files, but nothing of hidden tests", async () => {
      const res = await ask(`/assignments/${assignmentId}/context`);
      expect(res.body).not.toMatch(HIDDEN_MARKERS);
      expect(res.json()).toMatchObject({
        assignmentId,
        courseSlug: COURSE,
        slug: SLUG,
        title: "Warteschlange",
        moduleKind: "java",
        instructionsMarkdown: "Implementiere `size()`.",
        hasHiddenTests: true,
        starterFiles: [
          { ...QUEUE, readOnly: false, sha256: sha256Hex(QUEUE.content) },
          { path: "QueueTest.java", content: QUEUE_TEST.content, readOnly: true },
        ],
      });
    });

    it("changes its revision with the task and only then", async () => {
      const before = await context();
      await save(anna, "class Queue {}");
      expect((await context()).revision).toBe(before.revision);
      run("UPDATE assignments SET instructions_md = 'Neu' WHERE id = ?", Number(assignmentId));
      expect((await context()).revision).not.toBe(before.revision);
    });

    it("names the default file of the module if the assignment brings none", async () => {
      const id = await createAssignment(courseId, "q1-lds/leer", { starterFiles: [] });
      const { starterFiles, hasHiddenTests } = await context(id);
      expect(starterFiles.map((file) => file.path)).toEqual(["Main.java"]);
      expect(hasHiddenTests).toBe(false);
    });

    it("shows the same title in the list and in the context", async () => {
      run("UPDATE users SET last_name = 'Bauer' WHERE id = ?", ben.userId);
      await changeStarterFiles([{ path: "Bauer.java", content: "class Bauer {} // Annabell" }]);
      run("UPDATE assignments SET title = 'Klasse Bauer für Benedikt' WHERE id = ?", Number(assignmentId));
      const { title } = await context();
      expect(title).toMatch(/^Klasse Bauer für Person\d$/);
      expect((await list()).assignments[0]!.title).toBe(title);
    });

    it("names the default file like the submissions do", async () => {
      run("UPDATE users SET last_name = 'Main' WHERE id = ?", ben.userId);
      assignmentId = await createAssignment(courseId, "q1-lds/leer", { starterFiles: [] });
      await open(anna);
      const { files } = (await submissions()).submissions[0]!;
      const { starterFiles } = await context();
      expect(files.map((file) => [file.path.untrusted, file.content.untrusted])).toEqual(
        starterFiles.map((file) => [file.path, file.content]),
      );
      expect(starterFiles[0]!.path).toBe("Main.java");
    });

    it("replaces the names of course members", async () => {
      run(
        "UPDATE assignments SET instructions_md = 'Annabell beginnt.', title = 'Benedikts Schlange' WHERE id = ?",
        Number(assignmentId),
      );
      const res = await ask(`/assignments/${assignmentId}/context`);
      expect(res.body).not.toMatch(/annabell|benedikt/i);
      expect((await list()).assignments[0]!.title).not.toMatch(/benedikt/i);
      expect((res.json() as AgentAssignmentContext).instructionsMarkdown).toMatch(/^Person\d beginnt\.$/);
    });
  });

  describe("submissions", () => {
    it("say which words stand for people, so that no word of the task or the learner is one", async () => {
      const read = async () => {
        const { placeholderLabels, files } = (await submissions()).submissions[0]!;
        const { content } = files.find((file) => file.path.untrusted === "Queue.java")!;
        return [placeholderLabels, content.untrusted];
      };
      const usual = ["Person", "Nachname"];
      const other = ["Pseudonym", "Familienname"];
      await save(anna, "// Annabell");
      expect(await read()).toEqual([usual, "// Person1"]);
      await save(anna, "int person1; // Annabell");
      expect(await read()).toEqual([other, "int person1; // Pseudonym1"]);
      await save(anna, '"Person 2 gewinnt" // Annabell');
      expect(await read()).toEqual([other, '"Person 2 gewinnt" // Pseudonym1']);

      // The learner has not got that far yet, but hints and reports may name it.
      await save(anna, "// Annabell");
      const setTask = (text: string) =>
        run("UPDATE assignments SET instructions_md = ? WHERE id = ?", text, Number(assignmentId));
      setTask("Lege `person1` an. Benedikt hilft.");
      expect(await read()).toEqual([other, "// Pseudonym1"]);
      expect((await context()).instructionsMarkdown).toBe("Lege `person1` an. Pseudonym2 hilft.");
      setTask("Lege los.");
      await changeStarterFiles([QUEUE, { ...HIDDEN_TEST, content: `${HIDDEN_TEST.content}// person1` }]);
      expect(await read()).toEqual([other, "// Pseudonym1"]);
    });

    it("hide a name in a file of their own that is called like a hidden test", async () => {
      run("UPDATE users SET last_name = 'Bauer' WHERE id = ?", ben.userId);
      await changeStarterFiles([QUEUE, { ...HIDDEN_TEST, path: "Bauer.java" }]);
      const ws = await open(anna);
      const res = await call(anna, "POST", `/workspaces/${ws.id}/files`, {
        path: "Bauer.java",
        content: "class Bauer {}",
      });
      expect(res.statusCode, res.body).toBe(201);
      const own = (await submissions()).submissions[0]!.files.map((file) => file.path.untrusted);
      expect(own).toEqual(expect.arrayContaining(["Queue.java", "Nachname2.java"]));
    });

    it("come from learners only, with a mark on untouched ones", async () => {
      await open(teacher);
      await open(anna);
      await save(ben, "public class Queue { int size() { return 0; } }");
      const { submissions: found } = await submissions();
      expect(found.map((submission) => submission.unchangedFromStarter)).toEqual([true, false]);
      expect(found[0]!.files.map((file) => [file.path.untrusted, file.readOnly])).toEqual([
        ["Queue.java", false],
        ["QueueTest.java", true],
      ]);

      // Work of learners who left the course stays, that of a tutor does not count.
      run("DELETE FROM course_memberships WHERE user_id = ?", ben.userId);
      expect((await submissions()).submissions).toHaveLength(2);
      run("UPDATE course_memberships SET role = 'tutor' WHERE user_id = ?", anna.userId);
      expect((await submissions()).submissions).toHaveLength(1);
    });

    it("take no hints any more once the learner has become a tutor", async () => {
      await open(anna);
      const { submissionId } = (await submissions()).submissions[0]!;
      const hint = { submissionId, targetRef: { kind: "workspace_root" }, body: "Tipp" };
      const url = `/assignments/${assignmentId}`;
      const send = async (body: string) =>
        (await ask(`${url}/hints`, { hints: [{ ...hint, body }] })).json();
      const draft = { modelLabel: "test", summaryMd: "Plenum", selectedSubmissionIds: [submissionId] };
      expect(await send("Tipp 1")).toMatchObject({ results: [{ status: "created" }] });
      expect((await ask(`${url}/plenum-drafts`, draft)).statusCode).toBe(201);

      run("UPDATE course_memberships SET role = 'tutor' WHERE user_id = ?", anna.userId);
      expect(await send("Tipp 2")).toMatchObject({
        results: [{ status: "rejected", code: "not_found" }],
      });
      expect((await ask(`${url}/hints`)).json()).toMatchObject({ hints: [] });
      expect((await ask(`${url}/plenum-drafts`, draft)).statusCode).toBe(404);
    });

    it("count as changed as soon as there is a file of their own", async () => {
      const ws = await open(anna);
      const res = await call(anna, "POST", `/workspaces/${ws.id}/files`, { path: "Notiz.txt" });
      expect(res.statusCode).toBe(201);
      expect((await submissions()).submissions[0]!.unchangedFromStarter).toBe(false);
    });

    it.each([
      ["no starter file", []],
      ["an empty diagram", [{ path: "diagram.json", content: "{}" }]],
    ])("are untouched if a structogram with %s was only opened", async (_name, starterFiles) => {
      assignmentId = await createAssignment(courseId, "q1-lds/struktogramm", {
        moduleKind: "struktogramm",
        starterFiles,
      });
      const isUnchanged = async () => (await submissions()).submissions[0]!.unchangedFromStarter;
      const changed = async () =>
        (await list()).assignments.find((a) => a.assignmentId === assignmentId)!.changedSubmissionCount;
      // The editor saves the diagram it shows as soon as it is opened.
      const shown = serializeStruktogrammDocument(createDefaultStruktogrammDocument());
      await save(anna, shown, "diagram.json");
      expect(await isUnchanged()).toBe(true);
      expect(await changed()).toBe(0);

      await save(anna, shown.replace("Zahl n", "Zahl m"), "diagram.json");
      expect(await isUnchanged()).toBe(false);
      expect(await changed()).toBe(1);
    });

    it("keep their revision until a file changes", async () => {
      await open(anna);
      const before = (await submissions()).submissions[0]!;
      expect(before).not.toHaveProperty("version");
      expect((await submissions()).submissions[0]!.contentRevision).toBe(before.contentRevision);
      // Somebody new in the course changes placeholders, but not the work.
      enroll(await login("queue", "student"));
      expect((await submissions()).submissions[0]!.contentRevision).toBe(before.contentRevision);
      await save(anna, "public class Queue { }");
      const after = (await submissions()).submissions[0]!;
      expect(after.contentRevision).not.toBe(before.contentRevision);
      // The revision must not confirm a guessed name in the stored text, nor link two keys.
      token = createKey();
      expect((await submissions()).submissions[0]!.contentRevision).not.toBe(after.contentRevision);
    });

    it("can be read page by page", async () => {
      const learners = [anna, ben];
      for (const name of ["clara", "david", "emil"]) {
        const account = await login(name, "student");
        enroll(account);
        learners.push(account);
      }
      for (const account of learners) {
        await open(account);
      }
      const all = (await submissions()).submissions.map((s) => s.submissionId);
      expect(all).toHaveLength(5);

      const seen: string[] = [];
      const cursors: (string | null)[] = [];
      for (let query = "?limit=2"; cursors.length < 3; ) {
        const page = await submissions(query);
        seen.push(...page.submissions.map((s) => s.submissionId));
        cursors.push(page.nextCursor);
        query = `?limit=2&cursor=${page.nextCursor}`;
      }
      expect(seen).toEqual(all);
      expect(cursors).toEqual([all[1], all[3], null]);
    });

    it("end a page early when the files are large", async () => {
      const large = `// ${"x".repeat(300_000)}`;
      await save(anna, "class A {}");
      await save(ben, "class B {}");
      run(
        "UPDATE workspace_files SET content_text = ?, content_sha256 = ?, size_bytes = ? WHERE path = 'Queue.java'",
        large,
        sha256Hex(large),
        large.length,
      );
      const first = await submissions();
      expect(first.submissions).toHaveLength(1);
      const second = await submissions(`?cursor=${first.nextCursor}`);
      expect(second.submissions).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
    });

    it("can be limited to those changed since a point in time", async () => {
      await open(anna);
      await open(ben);
      run("UPDATE workspaces SET updated_at = '2026-01-01T00:00:00.000Z' WHERE owner_id = ?", anna.userId);
      expect((await submissions("?updatedSince=2026-06-01T00:00:00Z")).submissions).toHaveLength(1);
      // Inclusive, and independent of the notation.
      expect((await submissions("?updatedSince=2026-01-01T00:00:00Z")).submissions).toHaveLength(2);
      expect((await submissions("?updatedSince=2099-01-01T00:00:00.000Z")).submissions).toEqual([]);
    });

    it.each([
      "since=2099-01-01T00:00:00Z",
      "limit=0",
      "limit=1000",
      "limit=abc",
      "cursor=5",
      "updatedSince=gestern",
      "updatedSince=2026-99-99T00:00:00Z",
      "pending=vielleicht",
      "purpose=alles",
      "limit=1&limit=2",
    ])("reject the parameter %s instead of ignoring it", async (query) => {
      const res = await ask(`/assignments/${assignmentId}/submissions?${query}`);
      expect(res.statusCode, res.body).toBe(400);
    });

    it("reject unknown parameters on the other routes, too", async () => {
      for (const route of ["", ...["context", "hints", "analytics"].map((name) => `/${assignmentId}/${name}`)]) {
        const res = await ask(`/assignments${route}?since=1`);
        expect(res.statusCode, route).toBe(400);
        expect(res.json()).toMatchObject({
          code: "validation_error",
          message: "querystring must not have additional properties: since",
        });
      }
      for (const [route, payload] of [
        ["hints", { hints: [{}] }],
        ["acks", { acks: [{ submissionId: "sub_x", contentRevision: "0".repeat(64) }] }],
        ["plenum-drafts", { modelLabel: "m", summaryMd: "s", selectedSubmissionIds: [] }],
      ] as const) {
        const res = await ask(`/assignments/${assignmentId}/${route}?dryRun=1`, payload);
        expect(res.statusCode, route).toBe(400);
      }
    });
  });

  describe("acknowledging", () => {
    it("lets an interrupted run go on with what is left", async () => {
      await open(anna);
      await open(ben);
      const [first, second] = (await submissions("?pending=1")).submissions;
      const res = await acknowledge(first!);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({
        results: [
          { index: 0, submissionId: first!.submissionId, status: "acknowledged", isCurrent: true },
        ],
      });
      expect((await acknowledge(first!)).statusCode).toBe(200);

      const left = await submissions("?pending=1");
      expect(left.submissions.map((s) => s.submissionId)).toEqual([second!.submissionId]);
      expect((await submissions()).submissions.map((s) => s.pending)).toEqual([false, true]);

      // The learner goes on working: there is something to do again.
      await save(anna, "public class Queue { }");
      expect((await submissions("?pending=1")).submissions).toHaveLength(2);

      // Every key keeps its own books.
      await acknowledge(...(await submissions()).submissions);
      expect((await submissions("?pending=1")).submissions).toEqual([]);
      token = createKey();
      expect((await submissions("?pending=1")).submissions).toHaveLength(2);
    });

    it("notices changed files of the teacher, which updatedSince does not", async () => {
      await open(anna);
      const before = (await submissions()).submissions[0]!;
      await acknowledge(before);
      await changeStarterFiles([
        QUEUE,
        { ...QUEUE_TEST, content: QUEUE_TEST.content.replace("leer", "neu") },
        HIDDEN_TEST,
      ]);
      const after = (await submissions("?pending=1")).submissions[0]!;
      expect(after.contentRevision).not.toBe(before.contentRevision);
      expect(after.updatedAt).toBe(before.updatedAt);
    });

    it("does not hide work saved while the agent was reading", async () => {
      await open(anna);
      const read = (await submissions()).submissions[0]!;
      await save(anna, "public class Queue { }");
      expect((await acknowledge(read)).json()).toMatchObject({
        results: [{ status: "acknowledged", isCurrent: false }],
      });
      expect((await submissions("?pending=1")).submissions).toHaveLength(1);
    });

    it("is not undone by a late one for an older state", async () => {
      await open(anna);
      const older = (await submissions()).submissions[0]!;
      await save(anna, "public class Queue { }");
      const current = (await submissions()).submissions[0]!;
      await acknowledge(current);
      expect((await acknowledge(older)).json()).toMatchObject({
        results: [{ status: "acknowledged", isCurrent: false }],
      });
      expect((await submissions("?pending=1")).submissions).toEqual([]);
    });

    it("judges every entry on its own", async () => {
      await open(anna);
      await open(ben);
      const [first, second] = (await submissions()).submissions;
      run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id = ?", ben.userId);
      const invented = { submissionId: "sub_erfunden", contentRevision: "0".repeat(64) };
      const mixed = await acknowledge(first!, second!, invented);
      expect(mixed.statusCode).toBe(200);
      expect((mixed.json() as { results: { code?: string }[] }).results.map((r) => r.code)).toEqual([
        undefined,
        "ai_opt_out_enforced",
        "invalid_submission_id",
      ]);
      expect((await acknowledge(invented)).statusCode).toBe(422);
    });
  });

  // Every check starts a process, which takes a while on a busy machine.
  describe("results of „Prüfen“", { timeout: 60_000 }, () => {
    const grade = async (account: Account, wsId: string, payload: Record<string, unknown> = {}) => {
      const res = await call(account, "POST", `/workspaces/${wsId}/grade`, {
        timeoutMs: 5_000,
        ...payload,
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const check = async () => (await submissions()).submissions[0]!.latestCheck;
    const runs = () =>
      backend.dbManager.read((db) =>
        db.prepare("SELECT * FROM verification_runs ORDER BY id").all(),
      ) as unknown as { readonly details_json: string }[];

    it("tell the agent what failed, without hidden tests", async () => {
      const wsId = (await open(anna)).id;
      expect(await check()).toBeNull();
      await grade(anna, wsId);

      const res = await ask(`/assignments/${assignmentId}/submissions`);
      expect(res.body).not.toMatch(HIDDEN_MARKERS);
      const latest = (res.json() as AgentSubmissionsResponse).submissions[0]!.latestCheck!;
      expect(latest).toMatchObject({
        isCurrent: true,
        passed: false,
        totalTests: 2,
        passedTests: 0,
        failedTests: 2,
      });
      expect(latest.details.untrusted.tests).toEqual([
        expect.objectContaining({ name: "QueueTest.leer", hidden: false, passed: false }),
        { name: "Versteckter Test #1", hidden: true, passed: false },
      ]);
      expect(JSON.stringify(latest.details)).toContain("expected: <0> but was: <1>");
      expect(JSON.stringify(runs())).not.toMatch(HIDDEN_MARKERS);

      await save(anna, "public class Queue { int size() { return 0; } }");
      expect(await check()).toMatchObject({ isCurrent: false, passedTests: 0 });
      await grade(anna, wsId);
      expect(await check()).toMatchObject({ isCurrent: true, passedTests: 1 });
      // Only the latest run keeps its details.
      expect(runs().map((row) => row.details_json === "{}")).toEqual([true, false]);
    });

    it("contain compiler errors, with names replaced", async () => {
      const wsId = await save(anna, "public class Queue { int size() { return Annabell; } }");
      await grade(anna, wsId);
      const latest = (await check())!;
      expect(latest.details.untrusted.diagnostics[0]).toMatchObject({ severity: "error", line: 1 });
      expect(JSON.stringify(latest)).not.toMatch(/annabell/i);
      expect(latest.passed).toBe(false);
    });

    it("name classes the way the files do, and hide those that are gone", async () => {
      const wsId = (await open(anna)).id;
      const created = await call(anna, "POST", `/workspaces/${wsId}/files`, {
        path: "AnnabellLoesung.java",
        content:
          "class AnnabellLoesung { @Test void test1() { Assertions.assertEquals(1, 2); } }",
      });
      expect(created.statusCode, created.body).toBe(201);
      await grade(anna, wsId);
      const names = async () => (await check())!.details.untrusted.tests.map((test) => test.name);
      expect(await names()).toContain("Person1Loesung.test1");

      const { id } = (await open(anna)).files.find((file) => file.path === "AnnabellLoesung.java")!;
      expect((await call(anna, "DELETE", `/workspaces/${wsId}/files/${id}`)).statusCode).toBe(200);
      expect(await check()).toMatchObject({ isCurrent: false });
      expect(await names()).toEqual(expect.arrayContaining(["Person1Loesung.test1", "QueueTest.leer"]));
    });

    it("are outdated when the teacher changes a hidden test", async () => {
      const wsId = (await open(anna)).id;
      await grade(anna, wsId);
      await changeStarterFiles([
        QUEUE,
        QUEUE_TEST,
        { ...HIDDEN_TEST, content: HIDDEN_TEST.content.replace("777123", "777124") },
      ]);
      expect(await check()).toMatchObject({ isCurrent: false });
    });

    it("are not kept when the browser made up the expectations", async () => {
      assignmentId = await createAssignment(courseId, "q1-lds/python", {
        moduleKind: "python",
        starterFiles: [{ path: "main.py", content: "print('falsch')" }],
      });
      const wsId = (await open(anna)).id;
      await grade(anna, wsId, { expectedStdout: "falsch" });
      expect(runs()).toEqual([]);
      await grade(anna, wsId, { entryFile: "main.py" });
      expect(runs()).toHaveLength(1);
    });

    it("hide a deleted file in all parts, whatever comes first", async () => {
      run("UPDATE users SET last_name = 'Bauer' WHERE id = ?", ben.userId);
      const wsId = (await open(anna)).id;
      recordVerificationRun(backend.dbManager, {
        workspaceId: Number(wsId),
        state: backend.dbManager.read((db) => readWorkspaceState(db, Number(wsId))),
        userId: anna.userId,
        result: {
          ok: true,
          engine: "java",
          passed: false,
          summary: "package bauer",
          totalTests: 1,
          passedTests: 0,
          failedTests: 1,
          tests: [{ name: "bauer", hidden: false, passed: false, message: "in bauer" }],
          diagnostics: [
            { severity: "error", message: "package bauer", file: "bauer/Queue.java", line: 1 },
          ],
          durationMs: 5,
        },
      });
      const { untrusted } = (await check())!.details;
      expect(JSON.stringify(untrusted)).not.toMatch(/bauer/i);
      expect(untrusted.diagnostics[0]!.file).toBe("nachname2/Queue.java");
    });

    describe("that end out of order", () => {
      const COMPLETE: UnifiedGradeResponse = {
        ok: true,
        engine: "java",
        passed: true,
        summary: "Alles richtig",
        totalTests: 2,
        passedTests: 2,
        failedTests: 0,
        tests: [],
        durationMs: 5,
      };
      const FAILED = { ...COMPLETE, passed: false, passedTests: 0, failedTests: 2 };
      const TIMEOUT: UnifiedGradeResponse = {
        ...COMPLETE,
        ok: false,
        passed: false,
        totalTests: 0,
        passedTests: 0,
        errorCode: "timeout",
      };
      const stateOf = (wsId: string) =>
        backend.dbManager.read((db) => readWorkspaceState(db, Number(wsId)));
      const record = (wsId: string, state: string, result: UnifiedGradeResponse) =>
        recordVerificationRun(backend.dbManager, {
          workspaceId: Number(wsId),
          state,
          userId: anna.userId,
          result,
        });

      it("keep words that are not from the learner", async () => {
        for (const name of ["info", "timeout"]) {
          enroll(await login(name, "student"));
        }
        const wsId = (await open(anna)).id;
        record(wsId, stateOf(wsId), {
          ...TIMEOUT,
          diagnostics: [
            { severity: "info", message: "Hallo info", file: "Queue.java", line: 1 },
            { severity: "info", message: "Weg", file: "annabell/Queue.java" },
          ],
        });
        const latest = (await check())!;
        expect(latest.errorCode).toBe("timeout");
        expect(latest.details.untrusted.diagnostics).toEqual([
          { severity: "info", message: "Hallo person2", file: "Queue.java", line: 1 },
          { severity: "info", message: "Weg", file: "person1/Queue.java" },
        ]);
      });

      it("keep the result for the current files", async () => {
        const wsId = await save(anna, "public class Queue { int size() { while (true); } }");
        const older = stateOf(wsId);
        await save(anna, "public class Queue { int size() { return 0; } }");
        record(wsId, stateOf(wsId), COMPLETE);
        record(wsId, older, FAILED);
        expect(await check()).toMatchObject({ isCurrent: true, passed: true, passedTests: 2 });
        // It still counts as a run.
        expect(runs()).toHaveLength(2);

        // As soon as the learner goes on, the latest run is the best there is.
        await save(anna, "public class Queue { }");
        record(wsId, older, FAILED);
        expect(await check()).toMatchObject({ isCurrent: false, passed: false });
        record(wsId, stateOf(wsId), TIMEOUT);
        expect(await check()).toMatchObject({ isCurrent: true, errorCode: "timeout" });
      });

      it("count for the size of a page", async () => {
        const tests = Array.from({ length: 200 }, (_, index) => ({
          name: `A.test${index}`,
          hidden: false,
          passed: false,
          message: "x".repeat(1_400),
        }));
        await open(anna);
        await open(ben);
        run("UPDATE workspace_files SET size_bytes = 200000 WHERE path = 'Queue.java'");
        expect((await submissions()).submissions).toHaveLength(2);
        for (const account of [anna, ben]) {
          const wsId = (await open(account)).id;
          record(wsId, stateOf(wsId), { ...FAILED, tests });
        }
        const first = await submissions();
        expect(first.submissions).toHaveLength(1);
        expect((await submissions(`?cursor=${first.nextCursor}`)).submissions).toHaveLength(1);
      });

      it("do not lose a complete result to a timeout with the same files", async () => {
        const wsId = (await open(anna)).id;
        record(wsId, stateOf(wsId), TIMEOUT);
        expect(await check()).toMatchObject({ errorCode: "timeout" });
        record(wsId, stateOf(wsId), COMPLETE);
        record(wsId, stateOf(wsId), TIMEOUT);
        expect(await check()).toMatchObject({ isCurrent: true, passed: true, errorCode: null });
        record(wsId, stateOf(wsId), FAILED);
        expect(await check()).toMatchObject({ isCurrent: true, passed: false, errorCode: null });
      });
    });

    it("leave out problems of the grader, which say nothing about the program", async () => {
      const wsId = (await open(anna)).id;
      const summary = "Die Prüfung konnte nicht starten.";
      const problem = {
        ok: false,
        engine: "java",
        passed: false,
        summary,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        durationMs: 1,
        errorMessage: summary,
      } as const;
      const checking = vi.spyOn(backend.graderService, "grade");
      checking.mockResolvedValue({ ...problem, errorCode: "crashed" });
      await grade(anna, wsId);
      expect(runs()).toHaveLength(0);
      expect(await check()).toBeNull();
      // An endless loop does say something.
      checking.mockResolvedValue({ ...problem, errorCode: "timeout" });
      await grade(anna, wsId);
      expect(runs()).toHaveLength(1);
      expect(await check()).toMatchObject({ errorCode: "timeout" });
    });

    it("reach the learner even if they cannot be stored", async () => {
      const wsId = (await open(anna)).id;
      const writeTx = backend.dbManager.writeTx.bind(backend.dbManager);
      const failing = vi.spyOn(backend.dbManager, "writeTx").mockImplementation((fn, label) => {
        if (label === "grader:record-run") {
          throw new Error("database is locked");
        }
        return writeTx(fn, label);
      });
      await grade(anna, wsId);
      expect(failing).toHaveBeenCalledWith(expect.anything(), "grader:record-run");
      expect(await check()).toBeNull();
    });

    it("feed the statistics, which leave course staff out", async () => {
      for (const name of ["clara", "david", "emil"]) {
        const account = await login(name, "student");
        enroll(account);
        await open(account);
      }
      await open(ben);
      const trial = (await open(teacher)).id;
      expect((await ask(`/assignments/${assignmentId}/analytics`)).statusCode).toBe(403);
      await grade(teacher, trial);
      const wsId = await save(anna, "public class Queue { int");
      await grade(anna, wsId);
      const analytics = async () => (await ask(`/assignments/${assignmentId}/analytics`)).json();
      expect(await analytics()).toMatchObject({ verificationRunCount: 1, passRate: null });
      await save(anna, QUEUE.content);
      await grade(anna, wsId);
      expect(await analytics()).toMatchObject({
        cohortSize: 5,
        submissionCount: 5,
        verificationRunCount: 2,
        passRate: 0,
      });

      // Code that does not compile has not passed the tests either.
      await changeStarterFiles([QUEUE, QUEUE_TEST]);
      await save(ben, "public class Queue { int size() { return 0; } }");
      await grade(ben, (await open(ben)).id);
      expect(await analytics()).toMatchObject({ verificationRunCount: 3, passRate: 1 / 3 });
    });

    it("leave the pass rate open if the assignment has no tests", async () => {
      assignmentId = await createAssignment(courseId, "q1-lds/frei", { starterFiles: [QUEUE] });
      for (const name of ["clara", "david", "emil", "frida"]) {
        const account = await login(name, "student");
        enroll(account);
        await open(account);
      }
      const wsId = (await open(anna)).id;
      await grade(anna, wsId);
      await save(anna, "public class Queue { int");
      await grade(anna, wsId);
      expect((await ask(`/assignments/${assignmentId}/analytics`)).json()).toMatchObject({
        verificationRunCount: 2,
        passRate: null,
      });
    });
  });
});
