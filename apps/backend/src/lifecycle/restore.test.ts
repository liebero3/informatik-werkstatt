import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { readZipEntries } from "../exams/archive-builder.js";
import { runMaintenance } from "./maintenance.js";

const HOST = "ide.test.local";

describe("restoring a backup while the old Git folder is still there", { timeout: 30_000 }, () => {
  let dataDir: string;
  let config: BackendConfig;
  let backend: BackendApp;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-restore-"));
    config = loadConfigFromEnv({
      OIDE_DATA_DIR: dataDir,
      OIDE_IDE_HOST: HOST,
      OIDE_DEV_AUTH_ENABLED: "true",
      OIDE_LOG_LEVEL: "silent",
    });
    backend = createApp(config);
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function post(token: string | undefined, url: string, payload?: object) {
    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2${url}`,
      headers: {
        host: HOST,
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(payload !== undefined ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  }

  async function login(username: string, role: "teacher" | "student") {
    const { body } = await post(undefined, "/auth/dev-login", { username, role, mode: "bearer" });
    return { token: body.accessToken as string, userId: Number(body.principal.userId) };
  }

  async function startExam(teacher: string, courseId: string): Promise<string> {
    const exam = await post(teacher, `/courses/${courseId}/exams`, {
      title: "Klausur",
      moduleKind: "java",
      examMode: "klausur",
      durationMinutes: 60,
      startCode: "4821",
      starterFiles: [{ path: "Main.java", content: "class Main {}\n" }],
    });
    expect(exam.status).toBe(201);
    await post(teacher, `/exams/${exam.body.id}/state`, { state: "running" });
    return exam.body.id;
  }

  function write(workspaceId: number, content: string): void {
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET content_text = ? WHERE workspace_id = ?").run(
        content,
        workspaceId,
      );
    });
  }

  async function exportedFiles(teacher: string, examId: string): Promise<string[]> {
    const exported = await post(teacher, `/exams/${examId}/export`);
    expect(exported.status).toBe(201);
    const zip = (await backend.casStore.get(exported.body.blobSha256)).data;
    return [...readZipEntries(zip)]
      .filter(([name]) => name.endsWith("Main.java"))
      .map(([, content]) => content.toString("utf8"));
  }

  async function setUpCourse() {
    const teacher = (await login("frau-meier", "teacher")).token;
    const anna = await login("anna", "student");
    const ben = await login("ben", "student");
    const course = await post(teacher, "/courses", {
      slug: "2026-27/if-q1",
      title: "Q1",
      schoolYear: "2026/27",
    });
    expect(course.status).toBe(201);
    backend.dbManager.writeTx((db) => {
      const enroll = db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      );
      enroll.run(Number(course.body.id), anna.userId);
      enroll.run(Number(course.body.id), ben.userId);
    });
    return { teacher, anna, ben, courseId: course.body.id as string };
  }

  it("never gives a new workspace the number of an old Git folder", async () => {
    const { teacher, anna, ben, courseId } = await setUpCourse();
    await runMaintenance({ ...backend, backupDir: config.backupDir, log: backend.app.log });

    const annasExam = await startExam(teacher, courseId);
    const annasWorkspace = Number(
      (await post(anna.token, `/exams/${annasExam}/enter`, { startCode: "4821" })).body.workspaceId,
    );
    write(annasWorkspace, "/* ANNA */");
    expect((await post(anna.token, `/exams/${annasExam}/submit`)).status).toBe(200);

    // Only the database goes back to the state of the backup, as with the former instructions.
    await backend.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(path.join(dataDir, `onlineide.db${suffix}`), { force: true });
    }
    cpSync(path.join(config.backupDir, "onlineide.db"), path.join(dataDir, "onlineide.db"));
    backend = createApp(config);

    const bensExam = await startExam(teacher, courseId);
    const entered = await post(ben.token, `/exams/${bensExam}/enter`, { startCode: "4821" });
    expect(entered.status).toBe(200);
    const bensWorkspace = Number(entered.body.workspaceId);
    expect(bensWorkspace).toBeGreaterThan(annasWorkspace);
    write(bensWorkspace, "/* BEN */");
    expect((await post(ben.token, `/exams/${bensExam}/submit`)).status).toBe(200);
    expect(await exportedFiles(teacher, bensExam)).toEqual(["/* BEN */"]);
  });

  it("exports the saved files when no frozen commit is recorded for the attempt", async () => {
    const { teacher, ben, courseId } = await setUpCourse();
    const examId = await startExam(teacher, courseId);
    const { body } = await post(ben.token, `/exams/${examId}/enter`, { startCode: "4821" });
    const workspaceId = Number(body.workspaceId);
    await backend.gitStore.commitSnapshot({
      workspaceId,
      ref: "refs/oide/exam-frozen",
      files: { "Main.java": "/* ANNA */" },
      message: "left over from another workspace",
      author: { kind: "system" },
    });
    write(workspaceId, "/* BEN */");
    expect((await post(ben.token, `/exams/${examId}/submit`)).status).toBe(409);
    expect(await exportedFiles(teacher, examId)).toEqual(["/* BEN */"]);
  });
});
