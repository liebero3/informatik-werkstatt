import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ApiError,
  AssignmentDetail,
  AssignmentSummary,
  CourseSyncProblem,
  CourseSyncRequest,
  CourseSyncResponse,
  CourseSyncTask,
  JavaRunLimits,
  WorkspaceDetail,
} from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type BackendApp, type CreateAppOverrides } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

const STARTER_JAVA =
  "public class Main {\n  public static void main(String[] args) {\n    System.out.println(1);\n  }\n}\n";

function syncJavaTask(
  slug: string,
  javaLimits?: JavaRunLimits,
  files: CourseSyncTask["files"] = [{ path: "starter/Main.java", content: STARTER_JAVA }],
): CourseSyncTask {
  return {
    position: 1,
    blockId: "block-1",
    instructionsMarkdown: "Teste Laufzeiten.",
    files,
    manifest: {
      slug,
      title: "Laufzeitvergleich",
      module: "java",
      visibility: "department",
      pedagogy: { layer: "core", preset: "practice" },
      ...(javaLimits !== undefined ? { runtime: { java: javaLimits } } : {}),
      files: { starterDir: "starter" },
    },
  };
}

describe("Per-task Java browser run limits (#185)", () => {
  let dir: string;
  let backend: BackendApp;
  let teacher: Account;
  let student: Account;
  let courseId: number;

  const initBackend = async (overrides?: CreateAppOverrides) => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-java-limits-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
      overrides,
    );
    await backend.app.ready();
    teacher = await login("lehrkraft", "teacher");
    student = await login("lernende", "student");
    const course = await call(teacher, "POST", "/courses", {
      slug: "2026-27/q1-limits",
      title: "Q1 Informatik",
      schoolYear: "2026/27",
    });
    expect(course.statusCode, course.body).toBe(201);
    courseId = Number((course.json() as { id: string }).id);
    enroll(student, "student");
  };

  const login = async (username: string, role: "teacher" | "student"): Promise<Account> => {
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

  const enroll = (account: Account, role: string) => {
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT OR REPLACE INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)",
      ).run(courseId, account.userId, role);
    });
  };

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

  const createAssignment = async (extra: Record<string, unknown> = {}): Promise<AssignmentDetail> => {
    const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1-algo/sortieren",
      title: "Sortieren vergleichen",
      moduleKind: "java",
      starterFiles: [{ path: "Main.java", content: STARTER_JAVA }],
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    return readAssignment((res.json() as AssignmentSummary).id);
  };

  const readAssignment = async (id: string): Promise<AssignmentDetail> => {
    const res = await call(teacher, "GET", `/assignments/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AssignmentDetail;
  };

  const patchAssignment = (
    assignment: Pick<AssignmentDetail, "id" | "updatedAt">,
    changes: Record<string, unknown>,
  ) =>
    call(teacher, "PATCH", `/assignments/${assignment.id}`, {
      expectedUpdatedAt: assignment.updatedAt,
      ...changes,
    });

  const openAssignment = async (account: Account, id: string): Promise<WorkspaceDetail> => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    expect([200, 201], res.body).toContain(res.statusCode);
    return res.json() as WorkspaceDetail;
  };

  const createSyncToken = async (): Promise<string> => {
    const res = await call(teacher, "POST", "/cockpit/agent-keys", {
      name: "Abgleich",
      profile: "gitops-ci",
      scopes: ["templates:sync"],
      expiresInDays: 30,
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { token: string }).token;
  };

  const sync = (token: string, body: CourseSyncRequest) =>
    backend.app.inject({
      method: "POST",
      url: "/api/v2/agent/courses/sync",
      headers: {
        host: "localhost",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify(body),
    });

  beforeEach(async () => {
    await initBackend();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores, updates, resets, validates, and delivers Java run limits to workspaces", async () => {
    const created = await createAssignment({
      javaRunLimits: { timeLimitMs: 30_000, stepBudget: 50_000_000 },
    });
    expect(created.javaRunLimits).toEqual({ timeLimitMs: 30_000, stepBudget: 50_000_000 });

    // No-op update does not bump updatedAt.
    const same = await patchAssignment(created, {
      javaRunLimits: { stepBudget: 50_000_000, timeLimitMs: 30_000 },
    });
    expect(same.statusCode).toBe(200);
    expect((same.json() as AssignmentDetail).updatedAt).toBe(created.updatedAt);

    // Delivered in POST /assignments/:id/open, GET /workspaces/:wsId, and snapshot restore.
    const opened = await openAssignment(student, created.id);
    expect(opened.javaRunLimits).toEqual({ timeLimitMs: 30_000, stepBudget: 50_000_000 });

    const loaded = (await call(student, "GET", `/workspaces/${opened.id}`)).json() as WorkspaceDetail;
    expect(loaded.javaRunLimits).toEqual({ timeLimitMs: 30_000, stepBudget: 50_000_000 });

    const snapRes = await call(student, "POST", `/workspaces/${opened.id}/snapshots`, {
      label: "Stand 1",
    });
    expect(snapRes.statusCode, snapRes.body).toBe(201);
    const snapId = (snapRes.json() as { id: string }).id;
    const restored = (
      await call(student, "POST", `/workspaces/${opened.id}/snapshots/${snapId}/restore`, {})
    ).json() as { workspace: WorkspaceDetail };
    expect(restored.workspace.javaRunLimits).toEqual({ timeLimitMs: 30_000, stepBudget: 50_000_000 });

    // Updating the assignment live-updates subsequent workspace loads while keeping starterFiles & hints.
    const updatedRes = await patchAssignment(created, {
      hints: [{ level: 1, title: "Tipp", body: "Vergleiche n und n^2." }],
      javaRunLimits: { timeLimitMs: 45_000 },
    });
    expect(updatedRes.statusCode, updatedRes.body).toBe(200);
    const updated = updatedRes.json() as AssignmentDetail;
    expect(updated.javaRunLimits).toEqual({ timeLimitMs: 45_000 });
    expect(updated.starterFiles).toEqual([{ path: "Main.java", content: STARTER_JAVA }]);
    expect(updated.hints).toHaveLength(1);
    expect((await openAssignment(student, created.id)).javaRunLimits).toEqual({
      timeLimitMs: 45_000,
    });

    // Clearing with null resets to defaults (omitted from DTOs) without touching hints.
    const clearedRes = await patchAssignment(updated, { javaRunLimits: null });
    expect(clearedRes.statusCode, clearedRes.body).toBe(200);
    const cleared = clearedRes.json() as AssignmentDetail;
    expect(cleared.javaRunLimits).toBeUndefined();
    expect(cleared.hints).toHaveLength(1);
    expect((await openAssignment(student, created.id)).javaRunLimits).toBeUndefined();

    // Free Java workspace (not tied to an assignment) has no per-task javaRunLimits.
    const freeRes = await call(student, "POST", "/workspaces", {
      title: "Freie Werkstatt",
      moduleKind: "java",
    });
    expect(freeRes.statusCode, freeRes.body).toBe(201);
    expect((freeRes.json() as WorkspaceDetail).javaRunLimits).toBeUndefined();
  });

  it("rejects out-of-range limits, non-Java limits, and exam-locked edits, and clears on module switch", async () => {
    const javaTask = await createAssignment({ javaRunLimits: { timeLimitMs: 25_000 } });

    for (const invalid of [
      { timeLimitMs: 99 },
      { timeLimitMs: 120_001 },
      { timeLimitMs: 1500.5 },
      { timeLimitMs: "10000" },
      { stepBudget: 0 },
      { stepBudget: -5 },
      { stepBudget: 1_000_000_001 },
    ]) {
      expect(
        (await patchAssignment(javaTask, { javaRunLimits: invalid })).statusCode,
        JSON.stringify(invalid),
      ).toBe(400);
    }
    expect((await readAssignment(javaTask.id)).javaRunLimits).toEqual({ timeLimitMs: 25_000 });

    // Reject setting Java run limits on a Python assignment.
    const pyCreate = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1-algo/python",
      title: "Python",
      moduleKind: "python",
      javaRunLimits: { timeLimitMs: 20_000 },
    });
    expect(pyCreate.statusCode).toBe(400);
    expect(pyCreate.json()).toMatchObject({ code: "invalid_java_run_limits" });

    // Switching moduleKind away from Java clears stored javaRunLimits cleanly.
    const switchedRes = await patchAssignment(javaTask, {
      moduleKind: "python",
      starterFiles: [{ path: "main.py", content: "print(1)\n" }],
    });
    expect(switchedRes.statusCode, switchedRes.body).toBe(200);
    expect((switchedRes.json() as AssignmentDetail).javaRunLimits).toBeUndefined();
    expect(
      (await patchAssignment(switchedRes.json() as AssignmentDetail, {
        javaRunLimits: { timeLimitMs: 20_000 },
      })).statusCode,
    ).toBe(400);

    // Exam lock blocks changing javaRunLimits while a learner writes a Klausur.
    const exam = await createAssignment({
      slug: "q1-algo/klausur",
      preset: "exam",
      javaRunLimits: { timeLimitMs: 20_000 },
    });
    await openAssignment(student, exam.id);
    const blocked = await patchAssignment(exam, { javaRunLimits: { timeLimitMs: 40_000 } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: "assignment_exam_running" });
  });

  it("syncs runtime.java limits via course-sync with cockpit conflict protection", async () => {
    const token = await createSyncToken();
    const slug = "q1-algo/vergleich";
    const syncReq = (javaLimits?: JavaRunLimits, extra: Partial<CourseSyncRequest> = {}): CourseSyncRequest => ({
      courseSlug: "2026-27/q1-limits",
      tasks: [syncJavaTask(slug, javaLimits)],
      dryRun: false,
      ...extra,
    });

    const getBySlug = async (): Promise<AssignmentDetail> => {
      const list = (
        await call(teacher, "GET", `/courses/${courseId}/assignments`)
      ).json() as AssignmentSummary[];
      const match = list.find((a) => a.slug === slug)!;
      return readAssignment(match.id);
    };

    // 1. Create with runtime.java limits
    const created = (await sync(token, syncReq({ timeLimitMs: 30_000, stepBudget: 80_000_000 })))
      .json() as CourseSyncResponse;
    expect(created.tasks[0]!.action).toBe("created");
    expect((await getBySlug()).javaRunLimits).toEqual({
      timeLimitMs: 30_000,
      stepBudget: 80_000_000,
    });

    // 2. Idempotent re-sync -> unchanged
    const again = (await sync(token, syncReq({ stepBudget: 80_000_000, timeLimitMs: 30_000 })))
      .json() as CourseSyncResponse;
    expect(again.tasks[0]!.action).toBe("unchanged");

    // 3. Update from directory
    const updated = (await sync(token, syncReq({ timeLimitMs: 45_000 }))).json() as CourseSyncResponse;
    expect(updated.tasks[0]).toMatchObject({ action: "updated", changes: ["javaRunLimits"] });
    expect((await getBySlug()).javaRunLimits).toEqual({ timeLimitMs: 45_000 });

    // 4. Edit in cockpit -> next directory sync refuses with conflict unless overwrite=true
    await patchAssignment(await getBySlug(), { javaRunLimits: { timeLimitMs: 60_000 } });
    const refused = await sync(token, syncReq({ timeLimitMs: 25_000 }));
    expect(refused.statusCode).toBe(409);
    const problems = ((refused.json() as ApiError).details as { problems: CourseSyncProblem[] })
      .problems;
    expect(problems[0]!.message).toContain("(Laufzeitgrenzen)");
    expect((await getBySlug()).javaRunLimits).toEqual({ timeLimitMs: 60_000 });

    const forced = (
      await sync(token, syncReq({ timeLimitMs: 25_000 }, { overwrite: true }))
    ).json() as CourseSyncResponse;
    expect(forced.tasks[0]).toMatchObject({
      action: "updated",
      changes: ["javaRunLimits"],
      overwritten: ["javaRunLimits"],
    });
    expect((await getBySlug()).javaRunLimits).toEqual({ timeLimitMs: 25_000 });

    // 5. Removing runtime.java from oide.yaml after it was synced clears the stored limits
    const removed = (await sync(token, syncReq(undefined))).json() as CourseSyncResponse;
    expect(removed.tasks[0]).toMatchObject({ action: "updated", changes: ["javaRunLimits"] });
    expect((await getBySlug()).javaRunLimits).toBeUndefined();

    // 6. Setting limits in cockpit while directory omits them keeps cockpit limits intact
    await patchAssignment(await getBySlug(), { javaRunLimits: { stepBudget: 200_000 } });
    const kept = (await sync(token, syncReq(undefined))).json() as CourseSyncResponse;
    expect(kept.tasks[0]!.action).toBe("unchanged");
    expect((await getBySlug()).javaRunLimits).toEqual({ stepBudget: 200_000 });

    // 7. Out-of-range limits in course-sync runtime.java are strictly rejected with 400
    for (const invalid of [{ timeLimitMs: 50 }, { timeLimitMs: 120_001 }, { stepBudget: 0 }]) {
      const badSync = await sync(token, syncReq(invalid, { overwrite: true }));
      expect(badSync.statusCode, JSON.stringify(invalid)).toBe(400);
    }
    expect((await getBySlug()).javaRunLimits).toEqual({ stepBudget: 200_000 });
  });

  describe("SECURITY INVARIANT: server-side grader limits remain strictly separate", { timeout: 60_000 }, () => {
    it("does NOT relax the 5M server step limit or tighten grading via per-task browser javaRunLimits", async () => {
      // Re-init with generous wall-clock timeout so only the 5M server step limit decides.
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
      await initBackend({
        graderRoutes: {
          graderOptions: {
            maxConcurrent: 2,
            defaultTimeoutMs: 20_000,
            maxTimeoutMs: 20_000,
          },
        },
      });

      const token = await createSyncToken();
      const countTestSource = (rounds: number) => `
        public class CountTest {
          @Test
          public void counts() {
            long sum = 0;
            for (int i = 0; i < ${rounds}; i++) { sum += i; }
            Assertions.assertTrue(sum > 0);
          }
        }
      `;

      // 1. Huge browser limits synced via runtime.java MUST NOT relax server grader's 5M step limit.
      const syncRes = await sync(token, {
        courseSlug: "2026-27/q1-limits",
        tasks: [
          {
            ...syncJavaTask("q1-algo/gross", { timeLimitMs: 120_000, stepBudget: 500_000_000 }, [
              { path: "starter/Main.java", content: STARTER_JAVA },
              { path: "tests/basis/CountTest.java", content: countTestSource(400_000) },
            ]),
            manifest: {
              ...syncJavaTask("q1-algo/gross", { timeLimitMs: 120_000, stepBudget: 500_000_000 })
                .manifest,
              testing: {
                runner: "junit5",
                tiers: [{ name: "basis", dir: "tests/basis", visibleToStudents: true, weight: 1 }],
              },
            },
          },
        ],
        dryRun: false,
      });
      expect(syncRes.statusCode, syncRes.body).toBe(200);
      const assignments = (
        await call(teacher, "GET", `/courses/${courseId}/assignments`)
      ).json() as AssignmentSummary[];
      const hugeAssignment = assignments.find((a) => a.slug === "q1-algo/gross")!;
      const hugeWs = await openAssignment(student, hugeAssignment.id);
      expect(hugeWs.javaRunLimits).toEqual({ timeLimitMs: 120_000, stepBudget: 500_000_000 });

      const gradeSpy = vi.spyOn(backend.graderService, "grade");
      const hugeGradeRes = await call(student, "POST", `/workspaces/${hugeWs.id}/grade`, {
        timeoutMs: 5_000,
        maxSteps: 5_000_000,
      });
      expect(hugeGradeRes.statusCode, hugeGradeRes.body).toBe(200);

      // Verify neither assignment browser limits nor learner body overrides reached the grader.
      expect(gradeSpy).toHaveBeenCalledTimes(1);
      const forwardedReq = gradeSpy.mock.calls[0]![0];
      expect(forwardedReq.engine).toBe("java");
      expect(forwardedReq.timeoutMs).toBeUndefined();
      expect("maxSteps" in forwardedReq ? forwardedReq.maxSteps : undefined).toBeUndefined();

      const hugeGrade = hugeGradeRes.json() as {
        ok: boolean;
        passed: boolean;
        tests: Array<{ message?: string }>;
      };
      expect(hugeGrade.ok).toBe(true);
      expect(hugeGrade.passed).toBe(false);
      expect(hugeGrade.tests[0]?.message).toContain("nach sehr vielen Schritten angehalten");

      // 2. Tiny browser limits MUST NOT tighten or break server grading either.
      const tinyAssignment = await createAssignment({
        slug: "q1-algo/klein",
        javaRunLimits: { timeLimitMs: 100, stepBudget: 1_000 },
        starterFiles: [
          { path: "Main.java", content: STARTER_JAVA },
          { path: "CountTest.java", content: countTestSource(20_000), mode: "readonly" },
        ],
      });
      const tinyWs = await openAssignment(student, tinyAssignment.id);
      expect(tinyWs.javaRunLimits).toEqual({ timeLimitMs: 100, stepBudget: 1_000 });

      const tinyGradeRes = await call(student, "POST", `/workspaces/${tinyWs.id}/grade`, {});
      expect(tinyGradeRes.statusCode, tinyGradeRes.body).toBe(200);
      expect(tinyGradeRes.json()).toMatchObject({ ok: true, passed: true, passedTests: 1 });
    });

    it("does NOT relax server grader wall-clock timeout when browser timeLimitMs is 120s", async () => {
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
      await initBackend({
        graderRoutes: {
          graderOptions: {
            maxConcurrent: 2,
            defaultTimeoutMs: 400,
            maxTimeoutMs: 500,
          },
        },
      });

      const slowTest = `
        public class SlowTest {
          private static long work() {
            long sum = 0;
            for (int i = 0; i < 250000; i++) { sum += i; }
            return sum;
          }
          @Test public void t1() { Assertions.assertTrue(work() > 0); }
          @Test public void t2() { Assertions.assertTrue(work() > 0); }
          @Test public void t3() { Assertions.assertTrue(work() > 0); }
          @Test public void t4() { Assertions.assertTrue(work() > 0); }
          @Test public void t5() { Assertions.assertTrue(work() > 0); }
          @Test public void t6() { Assertions.assertTrue(work() > 0); }
          @Test public void t7() { Assertions.assertTrue(work() > 0); }
          @Test public void t8() { Assertions.assertTrue(work() > 0); }
          @Test public void t9() { Assertions.assertTrue(work() > 0); }
          @Test public void t10() { Assertions.assertTrue(work() > 0); }
        }
      `;
      const assignment = await createAssignment({
        slug: "q1-algo/zeitlimit",
        javaRunLimits: { timeLimitMs: 120_000, stepBudget: 500_000_000 },
        starterFiles: [
          { path: "Main.java", content: STARTER_JAVA },
          { path: "SlowTest.java", content: slowTest, mode: "readonly" },
        ],
      });
      const ws = await openAssignment(student, assignment.id);
      expect(ws.javaRunLimits).toEqual({ timeLimitMs: 120_000, stepBudget: 500_000_000 });

      const res = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, passed: false, errorCode: "timeout" });
    });
  });
});
