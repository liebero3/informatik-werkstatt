import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PedagogicalPreset, WorkspaceDetail, WorkspaceSummary } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

const HOST = "localhost";
type InjectPayload = Record<string, unknown>;

interface Account {
  readonly userId: number;
  readonly call: <T>(
    method: "GET" | "POST",
    url: string,
    payload?: InjectPayload,
  ) => Promise<{ readonly status: number; readonly body: T }>;
}

describe("Exam mode in workspace responses (#212)", () => {
  const dirs: string[] = [];
  const apps: BackendApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setUp() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-exam-mode-"));
    dirs.push(dir);
    const backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: HOST,
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
    apps.push(backend);
    await backend.app.ready();

    const logIn = async (username: string, role: "teacher" | "student"): Promise<Account> => {
      const login = await backend.app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: { host: HOST },
        payload: { username, role },
      });
      const { accessToken, principal } = login.json<{
        accessToken: string;
        principal: { userId: string };
      }>();
      return {
        userId: Number(principal.userId),
        call: async <T>(method: "GET" | "POST", url: string, payload?: InjectPayload) => {
          const res = await backend.app.inject({
            method,
            url: `/api/v2${url}`,
            headers: { host: HOST, authorization: `Bearer ${accessToken}` },
            ...(payload !== undefined ? { payload } : {}),
          });
          return { status: res.statusCode, body: res.json<T>() };
        },
      };
    };

    const teacher = await logIn("teacher", "teacher");
    const student = await logIn("student", "student");
    const course = await teacher.call<{ id: string }>("POST", "/courses", {
      slug: "2026-27/q1-inf",
      title: "Q1",
      schoolYear: "2026/27",
    });
    const courseId = course.body.id;
    const enroll = (userId: number, role: "student" | "tutor"): void => {
      backend.dbManager.writeTx((db) => {
        db.prepare(
          "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, ?, 'manual')",
        ).run(Number(courseId), userId, role);
      });
    };
    enroll(student.userId, "student");

    const createAssignment = async (preset: PedagogicalPreset): Promise<string> => {
      const created = await teacher.call<{ id: string }>(
        "POST",
        `/courses/${courseId}/assignments`,
        { slug: `q1/${preset.replace("_", "-")}`, title: preset, moduleKind: "java", preset },
      );
      expect(created.status).toBe(201);
      return created.body.id;
    };
    return { backend, teacher, student, logIn, enroll, courseId, createAssignment };
  }

  it("reports the mode on every way a workspace reaches the client", async () => {
    const { teacher, student, courseId, createAssignment } = await setUp();
    const assignmentId = await createAssignment("exam");
    const openUrl = `/assignments/${assignmentId}/open`;

    const opened = await student.call<WorkspaceDetail>("POST", openUrl);
    expect(opened.status).toBe(201);
    expect(opened.body.preset).toBe("exam");
    expect(opened.body.frozen).toBe(false);
    const wsUrl = `/workspaces/${opened.body.id}`;

    const reopened = await student.call<WorkspaceDetail>("POST", openUrl);
    expect(reopened.status).toBe(200);
    expect(reopened.body.preset).toBe("exam");
    expect((await student.call<WorkspaceDetail>("GET", wsUrl)).body.preset).toBe("exam");

    for (const [account, url] of [
      [student, "/workspaces"],
      [teacher, `/workspaces?courseId=${courseId}`],
    ] as const) {
      const listed = await account.call<WorkspaceSummary[]>("GET", url);
      expect(listed.body.map((ws) => [ws.id, ws.preset])).toEqual([[opened.body.id, "exam"]]);
    }

    const snapshots = await student.call<{ snapshots: { id: string }[] }>(
      "GET",
      `${wsUrl}/snapshots`,
    );
    const restoreUrl = `${wsUrl}/snapshots/${snapshots.body.snapshots[0]!.id}/restore`;
    for (const payload of [
      {},
      { filePath: "Main.java", mode: "restore" },
      { filePath: "Main.java", mode: "copy" },
    ]) {
      const restored = await student.call<{ workspace: WorkspaceDetail }>(
        "POST",
        restoreUrl,
        payload,
      );
      expect(restored.status).toBe(200);
      expect(restored.body.workspace.preset).toBe("exam");
    }

    const created = await student.call<WorkspaceDetail>("POST", "/workspaces", {
      title: "Zweiter Versuch",
      moduleKind: "java",
      assignmentId,
    });
    expect(created.status).toBe(201);
    expect(created.body.preset).toBe("exam");
  });

  it("keeps practice and Abitur tasks apart from exams and leaves free workspaces without a mode", async () => {
    const { student, createAssignment } = await setUp();
    for (const preset of ["practice", "abitur_training"] as const) {
      const id = await createAssignment(preset);
      const opened = await student.call<WorkspaceDetail>("POST", `/assignments/${id}/open`);
      expect(opened.body.preset).toBe(preset);
    }
    const free = await student.call<WorkspaceDetail>("POST", "/workspaces", {
      title: "Frei",
      moduleKind: "java",
    });
    expect(free.body).not.toHaveProperty("preset");
  });

  it("follows a changed mode with the next load, in both directions", async () => {
    const { backend, student, createAssignment } = await setUp();
    const id = await createAssignment("practice");
    const { body: ws } = await student.call<WorkspaceDetail>("POST", `/assignments/${id}/open`);
    for (const preset of ["exam", "practice"]) {
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE assignments SET preset = ? WHERE id = ?").run(preset, Number(id));
      });
      const loaded = await student.call<WorkspaceDetail>("GET", `/workspaces/${ws.id}`);
      expect(loaded.body.preset).toBe(preset);
      const opened = await student.call<WorkspaceDetail>("POST", `/assignments/${id}/open`);
      expect(opened.body.preset).toBe(preset);
    }
  });

  it("tells teachers and tutors with a learner account the same mode", async () => {
    const { teacher, student, logIn, enroll, createAssignment } = await setUp();
    const tutor = await logIn("tutor", "student");
    enroll(tutor.userId, "tutor");
    const openUrl = `/assignments/${await createAssignment("exam")}/open`;
    const { body: ws } = await student.call<WorkspaceDetail>("POST", openUrl);
    for (const account of [teacher, tutor]) {
      expect((await account.call<WorkspaceDetail>("POST", openUrl)).body.preset).toBe("exam");
      const viewed = await account.call<WorkspaceDetail>("GET", `/workspaces/${ws.id}`);
      expect(viewed.body.preset).toBe("exam");
    }
  });

  it("marks the workspace of an exam attempt as an exam, before and after it is handed in", async () => {
    const { teacher, student, courseId } = await setUp();
    const { body: exam } = await teacher.call<{ id: string }>(
      "POST",
      `/courses/${courseId}/exams`,
      {
        title: "Klausur 1",
        moduleKind: "java",
        examMode: "klausur",
        durationMinutes: 60,
        startCode: "4821",
      },
    );
    await teacher.call("POST", `/exams/${exam.id}/state`, { state: "running" });
    const { body: entered } = await student.call<{ workspaceId: string }>(
      "POST",
      `/exams/${exam.id}/enter`,
      { startCode: "4821" },
    );
    const url = `/workspaces/${entered.workspaceId}`;
    expect((await student.call<WorkspaceDetail>("GET", url)).body).toMatchObject({
      preset: "exam",
      frozen: false,
    });
    expect((await student.call("POST", `/exams/${exam.id}/submit`)).status).toBe(200);
    expect((await student.call<WorkspaceDetail>("GET", url)).body).toMatchObject({
      preset: "exam",
      frozen: true,
    });
  });
});
