import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE_NAME,
  type AiDraftsResponse,
  type AiHintDraft,
  type PlenumDraftsResponse,
  type ReleasedAiHintsResponse,
} from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { sha256Hex } from "../auth/session-service.js";

const HOST = "ide.test.local";
const CODE = ["class Main {", "  int erstes(List<Integer> l) {", "    return l.get(0);", "  }", "}"].join("\n");

let backend: BackendApp;
let dir: string;
let courseId: number;
let assignmentId: number;
let teacher: Account;
let anna: Learner;
let ben: Learner;
let agentToken: string;

interface Account {
  readonly userId: number;
  readonly bearer: string;
}
interface Learner extends Account {
  readonly workspaceId: number;
}

function run(sql: string, ...values: (string | number | null)[]): number {
  return backend.dbManager.writeTx((db) => Number(db.prepare(sql).run(...values).lastInsertRowid));
}

function createAccount(name: string, schoolRole: string, courseRole: string | null): Account {
  const userId = run(
    `INSERT INTO users (school_id, username, display_name, first_name, last_name, school_role)
     VALUES (?, ?, ?, ?, 'Muster', ?)`,
    backend.sessionService.ensureDefaultSchool(),
    name.toLowerCase(),
    `${name} Muster`,
    name,
    schoolRole,
  );
  if (courseRole !== null) {
    run(
      "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, ?, 'manual')",
      courseId,
      userId,
      courseRole,
    );
  }
  const { accessToken } = backend.sessionService.createSession({
    userId,
    authMethod: "oidc",
    deviceKind: "web",
    sharedDevice: false,
  });
  return { userId, bearer: accessToken };
}

function createLearner(name: string): Learner {
  const account = createAccount(name, "student", "student");
  const workspaceId = run(
    `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name)
     VALUES (?, ?, ?, 'java', 'Abgabe')`,
    account.userId,
    courseId,
    assignmentId,
  );
  run(
    `INSERT INTO workspace_files (workspace_id, path, name, content_text, content_sha256, size_bytes)
     VALUES (?, 'Main.java', 'Main.java', ?, ?, ?)`,
    workspaceId,
    CODE,
    sha256Hex(CODE),
    CODE.length,
  );
  return { ...account, workspaceId };
}

async function call<T>(
  account: Account | string,
  method: "GET" | "POST" | "PATCH",
  route: string,
  payload?: object,
): Promise<{ status: number; body: T }> {
  const token = typeof account === "string" ? account : account.bearer;
  const res = await backend.app.inject({
    method,
    url: `/api/v2/${route}`,
    headers: { host: HOST, authorization: `Bearer ${token}` },
    ...(payload !== undefined ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

/** Submission IDs of Anna and Ben, the way the agent gets them. */
async function listSubmissionIds(): Promise<[string, string]> {
  const { body } = await call<{ submissions: { submissionId: string }[] }>(
    agentToken,
    "GET",
    `agent/assignments/${assignmentId}/submissions`,
  );
  return body.submissions.map(({ submissionId }) => submissionId) as [string, string];
}

const sendHints = (...hints: object[]) =>
  call<{ results: { status: string; code?: string }[] }>(
    agentToken,
    "POST",
    `agent/assignments/${assignmentId}/hints`,
    { hints },
  );

const emptyListHint = (submissionId: string, extra: object = {}) => ({
  submissionId,
  targetRef: {
    kind: "text_range",
    filePath: "Main.java",
    startLine: 3,
    startCol: 1,
    endLine: 3,
    endCol: 1,
  },
  baseSha256: sha256Hex(CODE),
  idempotencyKey: "ai-batch:1",
  category: "error",
  clusterKey: "leere liste nicht beachtet",
  title: "Leere Liste",
  body: "Was passiert, wenn die Liste leer ist?",
  ...extra,
});

async function sendEmptyListHints(): Promise<void> {
  const ids = await listSubmissionIds();
  expect((await sendHints(...ids.map((id) => emptyListHint(id)))).status).toBe(201);
}

const draftsUrl = () => `assignments/${assignmentId}/ai-drafts`;
const plenumUrl = () => `assignments/${assignmentId}/plenum-drafts`;

async function readHints(): Promise<AiHintDraft[]> {
  const { body } = await call<AiDraftsResponse>(teacher, "GET", draftsUrl());
  return body.groups.flatMap(({ hints }) => hints);
}

const versions = (hints: readonly AiHintDraft[]) =>
  hints.map(({ issueId, updatedAt }) => ({ issueId, updatedAt }));

const decide = (action: string, hints: readonly AiHintDraft[], account = teacher) =>
  call<AiDraftsResponse & { code?: string }>(account, "POST", `${draftsUrl()}/decisions`, {
    action,
    hints: versions(hints),
  });

const readAsLearner = async (learner: Learner) =>
  (await call<ReleasedAiHintsResponse>(learner, "GET", `workspaces/${learner.workspaceId}/ai-hints`))
    .body.hints;

const startExam = () =>
  run(
    `INSERT INTO exams (school_id, course_id, assignment_id, title, kind, duration_minutes)
     VALUES (?, ?, ?, 'Test', 'java', 45)`,
    backend.sessionService.ensureDefaultSchool(),
    courseId,
    assignmentId,
  );

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "oide-ai-drafts-"));
  backend = createApp(
    loadConfigFromEnv({
      OIDE_DATA_DIR: dir,
      OIDE_IDE_HOST: HOST,
      OIDE_AGENT_TOKEN_MASTER_KEY: "test-agent-master-key-256bit-secret-value",
      OIDE_LOG_LEVEL: "silent",
    }),
  );
  await backend.app.ready();
  const schoolId = backend.sessionService.ensureDefaultSchool();
  courseId = run(
    `INSERT INTO courses (school_id, slug, title, school_year, grade_band)
     VALUES (?, '2026-27/q1', 'Q1', '2026/27', 'sek2')`,
    schoolId,
  );
  assignmentId = run(
    `INSERT INTO assignments (school_id, course_id, slug, title, kind, layer, preset)
     VALUES (?, ?, 'q1/liste', 'Liste', 'java', 'core', 'practice')`,
    schoolId,
    courseId,
  );
  teacher = createAccount("Lea", "teacher", "teacher");
  anna = createLearner("Anna");
  ben = createLearner("Ben");
  agentToken = backend.agentAuthService.createAgentKey({
    ownerUserId: teacher.userId,
    schoolId,
    name: "Nachtlauf",
    profile: "nightly-daemon",
    scopes: ["submissions:read", "hints:draft", "plenum:draft"],
    expiresInDays: 30,
  }).token;
});

afterEach(async () => {
  await backend.app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("AI hints in the cockpit", () => {
  it("shows the drafts by mistake with the code they are about", async () => {
    const [annaId, benId] = await listSubmissionIds();
    await sendHints(
      { submissionId: annaId, targetRef: { kind: "workspace_root" }, category: "praise", body: "Gut" },
      emptyListHint(annaId),
      emptyListHint(benId),
    );
    await call(agentToken, "POST", `agent/assignments/${assignmentId}/plenum-drafts`, {
      modelLabel: "m",
      summaryMd: "s",
      selectedSubmissionIds: [],
      clusters: [
        {
          label: "Leere Liste nicht beachtet",
          clusterKey: "leere liste nicht beachtet",
          submissionIds: [annaId],
        },
      ],
    });

    const { status, body } = await call<AiDraftsResponse>(teacher, "GET", draftsUrl());
    expect(status).toBe(200);
    expect(body).toMatchObject({
      examLocked: false,
      groups: [
        {
          clusterKey: "leere liste nicht beachtet",
          label: "Leere Liste nicht beachtet",
          hints: [
            {
              workspaceId: String(anna.workspaceId),
              studentLabel: "Anna Muster",
              state: "open",
              filePath: "Main.java",
              startLine: 3,
              stale: false,
              code: { firstLine: 1, lines: CODE.split("\n") },
            },
            { studentLabel: "Ben Muster" },
          ],
        },
        { clusterKey: null, hints: [{ body: "Gut", filePath: null, code: null, stale: null }] },
      ],
    });

    run("UPDATE workspace_files SET content_sha256 = ? WHERE workspace_id = ?", "0".repeat(64), ben.workspaceId);
    expect((await readHints()).map(({ stale }) => stale)).toEqual([false, true, null]);
  });

  it("gives learners nothing but released hints, and takes them back", async () => {
    await sendEmptyListHints();
    expect(await readAsLearner(anna)).toEqual([]);

    const [annasHint, bensHint] = await readHints();
    const released = await decide("release", [annasHint!]);
    expect(released.status).toBe(200);
    expect(released.body.groups[0]!.hints.map(({ state }) => state)).toEqual(["released", "open"]);
    expect(await readAsLearner(anna)).toEqual([
      {
        issueId: annasHint!.issueId,
        category: "error",
        title: "Leere Liste",
        body: "Was passiert, wenn die Liste leer ist?",
        filePath: "Main.java",
        startLine: 3,
        endLine: 3,
        stale: false,
      },
    ]);
    expect(await readAsLearner(ben)).toEqual([]);
    expect(bensHint!.state).toBe("open");

    expect((await decide("reopen", [released.body.groups[0]!.hints[0]!])).status).toBe(200);
    expect(await readAsLearner(anna)).toEqual([]);
  });

  it("keeps a rejected hint away from the next run", async () => {
    await sendEmptyListHints();
    const hints = await readHints();
    expect((await decide("reject", hints)).body.groups[0]!.hints.map(({ state }) => state)).toEqual([
      "rejected",
      "rejected",
    ]);

    const [annaId, benId] = await listSubmissionIds();
    const { body } = await sendHints(emptyListHint(annaId), emptyListHint(benId, { body: "Neu" }));
    expect(body.results).toMatchObject([
      { status: "duplicate" },
      { status: "rejected", code: "already_handled" },
    ]);
    expect((await readHints()).map(({ state }) => state)).toEqual(["rejected", "rejected"]);

    await decide("reopen", await readHints());
    expect((await readHints()).map(({ state }) => state)).toEqual(["open", "open"]);
  });

  it("changes texts together and protects them from the next run", async () => {
    await sendEmptyListHints();
    const hints = await readHints();
    const edited = await call<AiDraftsResponse>(teacher, "PATCH", draftsUrl(), {
      hints: versions(hints).map((version) => ({ ...version, title: " ", body: "Denk an size()." })),
    });
    expect(edited.status).toBe(200);
    expect(await readHints()).toMatchObject([
      { title: null, body: "Denk an size().", state: "open" },
      { title: null, body: "Denk an size().", state: "open" },
    ]);
    const [annaId] = await listSubmissionIds();
    expect((await sendHints(emptyListHint(annaId, { body: "Neu" }))).body.results).toMatchObject([
      { code: "already_handled" },
    ]);
    const blank = await call(teacher, "PATCH", draftsUrl(), {
      hints: versions(await readHints()).map((version) => ({ ...version, title: "", body: " \n" })),
    });
    expect(blank.status).toBe(400);
  });

  it("releases nothing if one of the texts was replaced after the teacher had read it", async () => {
    await sendEmptyListHints();
    const seen = await readHints();
    const [, benId] = await listSubmissionIds();
    expect((await sendHints(emptyListHint(benId, { body: "Neuer Text" }))).body.results).toMatchObject([
      { status: "replaced" },
    ]);

    const late = await decide("release", seen);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("drafts_changed");
    expect((await readHints()).map(({ state }) => state)).toEqual(["open", "open"]);

    // The version moves on even if the clock does not: two changes may share a millisecond.
    const ahead = new Date(Date.now() + 60_000).toISOString();
    run("UPDATE workspace_issues SET created_at = ?, updated_at = ?", ahead, ahead);
    for (const body of ["Dritter Text", "Vierter Text"]) {
      const before = (await readHints())[1]!.updatedAt;
      expect((await sendHints(emptyListHint(benId, { body }))).body.results).toMatchObject([
        { status: "replaced" },
      ]);
      expect(Date.parse((await readHints())[1]!.updatedAt)).toBeGreaterThan(Date.parse(before));
    }

    // Nor twice, nor in another assignment.
    const [annasHint] = await readHints();
    await decide("release", [annasHint!]);
    expect((await decide("release", [annasHint!])).status).toBe(409);
    run("UPDATE workspaces SET assignment_id = NULL WHERE id = ?", ben.workspaceId);
    expect((await decide("release", [seen[1]!])).status).toBe(409);
  });

  it("releases and shows nothing while the assignment is part of an exam", async () => {
    await sendEmptyListHints();
    const [annasHint, bensHint] = await readHints();
    await decide("release", [annasHint!]);
    const examId = startExam();

    expect((await call<AiDraftsResponse>(teacher, "GET", draftsUrl())).body.examLocked).toBe(true);
    expect(await decide("release", [bensHint!])).toMatchObject({
      status: 409,
      body: { code: "exam_active" },
    });
    expect(await readAsLearner(anna)).toEqual([]);

    run("UPDATE exams SET state = 'archived' WHERE id = ?", examId);
    expect(await readAsLearner(anna)).toHaveLength(1);
    run("UPDATE assignments SET preset = 'exam' WHERE id = ?", assignmentId);
    expect(await readAsLearner(anna)).toEqual([]);
  });

  it("shows a learner nothing of any task while writing an exam", async () => {
    await sendEmptyListHints();
    await decide("release", await readHints());
    const examId = run(
      `INSERT INTO exams (school_id, course_id, title, kind, duration_minutes, state)
       VALUES (?, ?, 'Test', 'java', 45, 'running')`,
      backend.sessionService.ensureDefaultSchool(),
      courseId,
    );
    expect(await readAsLearner(anna)).toHaveLength(1);
    const attemptId = run(
      "INSERT INTO exam_attempts (exam_id, user_id, state) VALUES (?, ?, 'writing')",
      examId,
      anna.userId,
    );
    const { accessToken } = backend.sessionService.createSession({
      userId: anna.userId,
      authMethod: "oidc",
      sharedDevice: false,
      sessionScope: { kind: "exam_only", examAttemptId: String(attemptId) },
    });
    const examSession = { ...anna, bearer: accessToken };
    expect(await readAsLearner(anna)).toEqual([]);
    expect(await readAsLearner(examSession)).toEqual([]);
    expect(await readAsLearner(ben)).toHaveLength(1);

    // Nobody handed in; closing the exam still ends it, but not for the session made for it.
    run("UPDATE exams SET state = 'closed' WHERE id = ?", examId);
    expect(await readAsLearner(anna)).toHaveLength(1);
    expect(await readAsLearner(examSession)).toEqual([]);
  });

  it("drops the hints of learners who object to AI feedback later on", async () => {
    await sendEmptyListHints();
    const hints = await readHints();
    await decide("release", [hints[0]!]);
    run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id IN (?, ?)", anna.userId, ben.userId);
    expect(await readHints()).toEqual([]);
    expect(await readAsLearner(anna)).toEqual([]);
    expect((await decide("release", [hints[1]!])).status).toBe(409);
  });

  it("is closed to learners, other teachers and forged requests", async () => {
    await sendEmptyListHints();
    const hints = await readHints();
    const stranger = createAccount("Otto", "teacher", null);
    for (const account of [anna, stranger]) {
      expect((await call(account, "GET", draftsUrl())).status).toBe(403);
      expect((await call(account, "GET", plenumUrl())).status).toBe(403);
      expect((await decide("release", hints, account)).status).toBe(403);
    }
    expect((await call(ben, "GET", `workspaces/${anna.workspaceId}/ai-hints`)).status).toBe(404);

    const withoutCsrfToken = await backend.app.inject({
      method: "POST",
      url: `/api/v2/${draftsUrl()}/decisions`,
      headers: { host: HOST, cookie: `${SESSION_COOKIE_NAME}=${teacher.bearer}` },
      payload: { action: "release", hints: versions(hints) },
    });
    expect(withoutCsrfToken.statusCode).toBe(403);
    expect((await readHints()).map(({ state }) => state)).toEqual(["open", "open"]);
  });

  it("turns a released note for the teacher back into one", async () => {
    const [annaId, benId] = await listSubmissionIds();
    await sendHints(emptyListHint(annaId, { visibility: "teacher_only" }), emptyListHint(benId));
    const kinds = async () => (await readHints()).map(({ state, teacherOnly }) => [state, teacherOnly]);
    // More than once: the second release must not forget it either.
    for (let round = 0; round < 2; round++) {
      expect((await decide("release", await readHints())).status).toBe(200);
      expect(await readAsLearner(anna)).toHaveLength(1);
      expect((await decide("reopen", await readHints())).status).toBe(200);
      expect(await kinds()).toEqual([
        ["open", true],
        ["open", false],
      ]);
      expect(await readAsLearner(anna)).toEqual([]);
    }
  });

  it("takes back a hint the agent has published itself", async () => {
    await sendEmptyListHints();
    run("UPDATE workspace_issues SET visibility = 'student_visible' WHERE workspace_id = ?", anna.workspaceId);
    const [annasHint] = await readHints();
    expect(annasHint!.state).toBe("released");
    expect((await decide("reopen", [annasHint!])).status).toBe(200);
    expect((await readHints())[0]).toMatchObject({ state: "open", teacherOnly: false });
  });

  it("reads hints from before the current format", async () => {
    run(
      `INSERT INTO workspace_issues (workspace_id, number, target_ref_json, orig_target_ref_json,
                                     category, visibility, body, author_kind, author_name)
       VALUES (?, 1, '{"v":1,"kind":"workspace"}', '{}', 'hint', 'teacher_only', 'alt', 'agent', 'x')`,
      anna.workspaceId,
    );
    const [hint] = await readHints();
    expect(hint).toMatchObject({ state: "open", teacherOnly: true, filePath: null, stale: null });
    for (const action of ["reject", "release"]) {
      await decide(action, await readHints());
      expect((await readHints())[0]!.state).not.toBe("open");
      await decide("reopen", await readHints());
      expect(await readHints()).toMatchObject([{ state: "open", teacherOnly: true }]);
    }
  });
});

describe("plenum drafts in the cockpit", () => {
  async function savePlenumDraft(): Promise<void> {
    const [annaId, benId] = await listSubmissionIds();
    const { status } = await call(
      agentToken,
      "POST",
      `agent/assignments/${assignmentId}/plenum-drafts`,
      {
        idempotencyKey: "ai-batch",
        modelLabel: "Modell",
        summaryMd: "Viele vergessen die **leere** Liste.",
        guideQuestion: "Was liefert get(0)?",
        selectedSubmissionIds: [benId],
        cards: [{ submissionId: annaId, anonymousLabel: "Randfall", highlightNote: "Zeile 3" }],
        clusters: [{ label: "Leere Liste", submissionIds: [annaId, benId] }],
      },
    );
    expect([200, 201]).toContain(status);
  }
  const readPlenum = async () => (await call<PlenumDraftsResponse>(teacher, "GET", plenumUrl())).body;
  const solution = ({ workspaceId }: Learner, label: string | null = null, note: string | null = null) => ({
    workspaceId: String(workspaceId),
    label,
    note,
  });

  it("lists text, cards in the suggested order and common mistakes", async () => {
    await savePlenumDraft();
    const annasCard = solution(anna, "Randfall", "Zeile 3");
    expect(await readPlenum()).toMatchObject({
      examLocked: false,
      drafts: [
        {
          status: "draft",
          modelLabel: "Modell",
          summaryMarkdown: "Viele vergessen die **leere** Liste.",
          guideQuestion: "Was liefert get(0)?",
          solutions: [solution(ben), annasCard],
          clusters: [
            { label: "Leere Liste", description: null, count: 2, solutions: [annasCard, solution(ben)] },
          ],
        },
      ],
    });
  });

  it("offers no solution that is protected, objected to or part of an exam by now", async () => {
    await savePlenumDraft();
    const summarise = async () =>
      (await readPlenum()).drafts.map(({ solutions, clusters }) => [
        solutions.length,
        clusters[0]!.count,
        clusters[0]!.solutions.length,
      ]);
    expect(await summarise()).toEqual([[2, 2, 2]]);
    run("UPDATE workspaces SET showcase_opt_out = 1 WHERE id = ?", anna.workspaceId);
    expect(await summarise()).toEqual([[1, 2, 1]]);
    run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id = ?", anna.userId);
    expect(await summarise()).toEqual([[1, 1, 1]]);
    startExam();
    expect(await summarise()).toEqual([[0, 1, 0]]);
    expect((await readPlenum()).examLocked).toBe(true);
  });

  it("offers no exam work, not even after the exam, like the beamer itself", async () => {
    await savePlenumDraft();
    const summarise = async () => {
      const { examLocked, drafts } = await readPlenum();
      const [cluster] = drafts[0]!.clusters;
      return [examLocked, drafts[0]!.solutions.length, cluster!.count, cluster!.solutions.length];
    };
    const examId = startExam();
    run("UPDATE exams SET state = 'archived' WHERE id = ?", examId);
    expect(await summarise()).toEqual([false, 2, 2, 2]);
    run(
      `UPDATE workspaces SET exam_attempt_id = ? WHERE id = ?`,
      run("INSERT INTO exam_attempts (exam_id, user_id) VALUES (?, ?)", examId, anna.userId),
      anna.workspaceId,
    );
    expect(await summarise()).toEqual([false, 1, 2, 1]);
    run("UPDATE assignments SET preset = 'exam', visibility = 'archived' WHERE id = ?", assignmentId);
    expect(await summarise()).toEqual([false, 0, 2, 0]);
  });

  it("keeps a draft in use and an archived one", async () => {
    await savePlenumDraft();
    const [draft] = (await readPlenum()).drafts;
    for (const status of ["active", "archived"]) {
      const res = await call<PlenumDraftsResponse>(
        teacher,
        "PATCH",
        `${plenumUrl()}/${draft!.briefingId}`,
        { status },
      );
      expect(res).toMatchObject({ status: 200, body: { drafts: [{ status }] } });
    }
    expect((await call(teacher, "PATCH", `${plenumUrl()}/9999`, { status: "active" })).status).toBe(404);
    expect(
      (await call(anna, "PATCH", `${plenumUrl()}/${draft!.briefingId}`, { status: "active" })).status,
    ).toBe(403);
  });

  it("reads drafts from before the server counted the learners itself", async () => {
    run(
      `INSERT INTO assignment_briefings (assignment_id, model_label, briefing_json)
       VALUES (?, 'alt', '{"clusters":[{"label":"Leerfall","count":7}]}')`,
      assignmentId,
    );
    expect((await readPlenum()).drafts).toMatchObject([
      { solutions: [], clusters: [{ label: "Leerfall", count: 7, solutions: [] }] },
    ]);
    expect((await call(teacher, "GET", draftsUrl())).status).toBe(200);
  });
});
