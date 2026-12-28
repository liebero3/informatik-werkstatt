import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import {
  buildDeterministicZip,
  readZipEntries,
  verifyExamArchive,
} from "../exams/archive-builder.js";

function makeTempConfig(
  overrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-exams-test-"));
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
): Promise<{ readonly token: string; readonly userId: number }> {
  const res = await backend.app.inject({
    method: "POST",
    url: "/api/v2/auth/dev-login",
    headers: { host: "ide.test.local" },
    payload: { username, role, mode: "bearer" },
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

describe("Unified Exam Engine 2.0 & Ed25519-Signed Klausur Archive", () => {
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

  it("enforces full Klausur lifecycle, allowances, brute-force lockout, frozen receipt, late-save CAS, Ed25519 ZIP export & SQLite delete guard", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "frau-meier", "teacher");
    const studentA = await devLogin(backend, "max-muster", "student");
    const studentB = await devLogin(backend, "lisa-lockout", "student");

    // Create course and enroll both students.
    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {
        slug: "2026-27/if-q1-gk1",
        title: "Q1 Informatik GK1",
        schoolYear: "2026/27",
      },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = Number.parseInt(courseRes.json<{ id: string }>().id, 10);

    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual'), (?, ?, 'student', 'manual')`,
      ).run(courseId, studentA.userId, courseId, studentB.userId);

      // Grant studentA Nachteilsausgleich: +20% and +5 min extra time.
      db.prepare(
        `INSERT INTO student_allowances (user_id, course_id, extra_time_percent, extra_time_minutes)
         VALUES (?, ?, 20, 5)`,
      ).run(studentA.userId, courseId);
    }, "test:enroll-and-allowance");

    // 1. Create Klausur exam.
    const createExamRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/exams`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {
        title: "Q1 Klausur 1 — Rekursion",
        moduleKind: "java",
        examMode: "klausur",
        durationMinutes: 60,
        startCode: "4821",
        checkAllowed: false,
        retentionDays: 30,
        starterFiles: [
          { path: "Main.java", content: "public class Main {}\n" },
        ],
      },
    });
    expect(createExamRes.statusCode).toBe(201);
    const exam = createExamRes.json<{ id: string; state: string; examMode: string }>();
    expect(exam.state).toBe("preparing");
    expect(exam.examMode).toBe("klausur");

    // Entering before 'running' is rejected (409).
    const earlyEnter = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/enter`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
      payload: { startCode: "4821" },
    });
    expect(earlyEnter.statusCode).toBe(409);

    // 2. Transition exam to 'running' (emits exam.state SSE event on exam:<id>).
    const stateRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/state`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: { state: "running" },
    });
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json<{ state: string }>().state).toBe("running");

    // 3. Brute-force wrong startCode locks out studentB on 5th failure (429).
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const badRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/enter`,
        headers: {
          host: "ide.test.local",
          authorization: `Bearer ${studentB.token}`,
        },
        payload: { startCode: "0000" },
      });
      expect(badRes.statusCode).toBe(403);
    }
    const fifthBadRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/enter`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentB.token}`,
      },
      payload: { startCode: "0000" },
    });
    expect(fifthBadRes.statusCode).toBe(429);
    // Even correct code is blocked while locked!
    const lockedGoodRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/enter`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentB.token}`,
      },
      payload: { startCode: "4821" },
    });
    expect(lockedGoodRes.statusCode).toBe(429);

    // 4. StudentA enters with valid startCode -> +20% (12 min) + 5 min = +17 min allowance applied!
    const enterRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/enter`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
      payload: { startCode: "4821" },
    });
    expect(enterRes.statusCode).toBe(200);
    const entered = enterRes.json<{
      attemptId: string;
      workspaceId: string;
      allowanceMinutes: number;
      remainingMs: number;
      deadlineAt: string;
      baselineCommitOid: string;
    }>();
    expect(entered.allowanceMinutes).toBe(17);
    expect(entered.remainingMs).toBe((60 + 17) * 60 * 1000);
    expect(entered.baselineCommitOid).toMatch(/^[0-9a-f]{40}$/);

    // Verify session exam_lock_attempt_id is set.
    const meLocked = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
    });
    expect(
      meLocked.json<{ principal: { examLockAttemptId?: string } }>().principal
        .examLockAttemptId,
    ).toBe(entered.attemptId);
    const objection = await backend.app.inject({
      method: "PUT",
      url: "/api/v2/auth/ai-feedback",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
      payload: { optOut: true },
    });
    expect(objection.statusCode).toBe(403);
    expect(objection.json<{ code: string }>().code).toBe("exam_mode_persistence_forbidden");

    // 5. StudentA edits and saves solution in exam workspace.
    const wsRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${entered.workspaceId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
    });
    expect(wsRes.statusCode).toBe(200);
    const mainFile = wsRes.json<{ files: Array<{ id: string; version: number }> }>()
      .files[0]!;

    const submittedCode =
      'public class Main {\n  public static void main(String[] a) { System.out.println("Klausur-Abgabe"); }\n}\n';
    const saveRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${entered.workspaceId}/files/${mainFile.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
      payload: {
        content: submittedCode,
        expectedVersion: mainFile.version,
        clientSessionId: "sess-a",
        clientSeq: 1,
      },
    });
    expect(saveRes.statusCode).toBe(200);

    // 6. StudentA submits -> refs/oide/exam-frozen sealed with Oide-Receipt-Sha256!
    const submitRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/submit`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
    });
    expect(submitRes.statusCode).toBe(200);
    const submitted = submitRes.json<{
      attemptId: string;
      state: string;
      frozenCommitOid: string;
      receiptSha256: string;
    }>();
    expect(submitted.state).toBe("frozen");
    expect(submitted.frozenCommitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(submitted.receiptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify commit trailer contains Oide-Receipt-Sha256.
    const rawCommit = await backend.gitStore.readCommitRaw(
      Number.parseInt(entered.workspaceId, 10),
      submitted.frozenCommitOid,
    );
    expect(rawCommit).toContain(`Oide-Receipt-Sha256: ${submitted.receiptSha256}`);

    // 7. Late save after submit lands in CAS exam_late_save (423), leaving frozen file untouched!
    const lateSaveRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${entered.workspaceId}/files/${mainFile.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${studentA.token}`,
      },
      payload: {
        content: "// sneaky late edit after submit\n",
        expectedVersion: 2,
        clientSessionId: "sess-a",
        clientSeq: 2,
      },
    });
    expect(lateSaveRes.statusCode).toBe(423);
    expect(lateSaveRes.json<{ outcome: string }>().outcome).toBe("exam_late_save");

    const lateArtifactCount = backend.dbManager.read((db) => {
      return (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM workspace_artifacts WHERE workspace_id = ? AND role = 'exam_late_save'",
          )
          .get(Number.parseInt(entered.workspaceId, 10)) as { c: number }
      ).c;
    });
    expect(lateArtifactCount).toBe(1);

    // 8. DELETE /exams/:id is BLOCKED (409) by SQLite Klausur delete guard trigger!
    const blockedDelete = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/exams/${exam.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(blockedDelete.statusCode).toBe(409);
    expect(blockedDelete.json<{ code: string }>().code).toBe(
      "klausur_delete_blocked",
    );

    // 9. Teacher builds Ed25519-signed ZIP archive (stored in CAS, 0 BLOBs in SQLite).
    const exportRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/export`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(exportRes.statusCode).toBe(201);
    const exported = exportRes.json<{
      exportId: string;
      blobSha256: string;
      manifestSha256: string;
      signatureEd25519: string;
      publicKeyPem: string;
      attemptCount: number;
    }>();
    expect(exported.attemptCount).toBe(1);
    expect(exported.blobSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.manifestSha256).toMatch(/^[0-9a-f]{64}$/);

    // Download archive and cryptographically verify it!
    const downloadRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/exams/${exam.id}/exports/${exported.exportId}/download`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers["content-type"]).toBe("application/zip");
    const zipBuf = downloadRes.rawPayload;

    const verified = verifyExamArchive(zipBuf, exported.publicKeyPem);
    expect(verified.valid).toBe(true);
    expect(verified.manifest?.examId).toBe(Number.parseInt(exam.id, 10));
    expect(verified.manifest?.attempts[0]?.receiptSha256).toBe(
      submitted.receiptSha256,
    );
    expect(verified.manifest?.attempts[0]?.allowanceMinutes).toBe(17);

    // Tampered ZIP must fail verification!
    const tampered = Buffer.from(zipBuf);
    tampered[tampered.byteLength - 40] = (tampered[tampered.byteLength - 40]! ^ 0xff) & 0xff;
    expect(verifyExamArchive(tampered, exported.publicKeyPem).valid).toBe(false);

    // Unconfirmed export STILL blocks DELETE (409)!
    const stillBlockedDelete = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/exams/${exam.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(stillBlockedDelete.statusCode).toBe(409);

    // 10. Teacher confirms export -> DELETE /exams/:id now SUCCEEDS (204)!
    const confirmRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${exam.id}/exports/${exported.exportId}/confirm`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(confirmRes.statusCode).toBe(200);

    const deleteOk = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/exams/${exam.id}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
    });
    expect(deleteOk.statusCode).toBe(204);
  });

  it("supports 10-minute modification task cloning student's own prior workspace with immutable refs/oide/baseline", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "herr-schmidt", "teacher");
    const student = await devLogin(backend, "anna-code", "student");

    const courseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {
        slug: "2026-27/if-ef-gk2",
        title: "EF Informatik GK2",
        schoolYear: "2026/27",
      },
    });
    const courseId = courseRes.json<{ id: string }>().id;

    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, 'student', 'manual')",
      ).run(Number.parseInt(courseId, 10), student.userId);
    }, "test:enroll");

    // Student creates their prior practice workspace.
    const priorCode = "def fib(n):\n    return n if n < 2 else fib(n-1) + fib(n-2)\n";
    const priorWsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student.token}`,
      },
      payload: {
        title: "Fibonacci Übung",
        moduleKind: "python",
        courseId,
        files: [{ path: "fib.py", content: priorCode }],
      },
    });
    expect(priorWsRes.statusCode).toBe(201);
    const priorWsId = priorWsRes.json<{ id: string }>().id;

    // Teacher creates 10-minute modification test.
    const examRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseId}/exams`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: {
        title: "10-Minuten-Änderungsaufgabe Fibonacci",
        moduleKind: "python",
        examMode: "test",
        durationMinutes: 10,
        startCode: "1337",
        sourceMode: "student_workspace",
      },
    });
    expect(examRes.statusCode).toBe(201);
    const examId = examRes.json<{ id: string }>().id;

    await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${examId}/state`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${teacher.token}`,
      },
      payload: { state: "running" },
    });

    // Student enters with their own prior workspace -> cloned with immutable refs/oide/baseline!
    const enterRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${examId}/enter`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${student.token}`,
      },
      payload: {
        startCode: "1337",
        sourceWorkspaceId: priorWsId,
      },
    });
    expect(enterRes.statusCode).toBe(200);
    const entered = enterRes.json<{
      workspaceId: string;
      baselineCommitOid: string;
    }>();
    expect(entered.workspaceId).not.toBe(priorWsId);

    const clonedWsId = Number.parseInt(entered.workspaceId, 10);
    const baselineOid = await backend.gitStore.readRef(
      clonedWsId,
      "refs/oide/baseline",
    );
    expect(baselineOid).toBe(entered.baselineCommitOid);

    const baselineFiles = await backend.gitStore.readCommitFiles(
      clonedWsId,
      baselineOid!,
    );
    expect(baselineFiles.get("fib.py")?.toString("utf8")).toBe(priorCode);
  });

  it("blocks template-exam sourceWorkspaceId injection, cross-course cloning, concurrent double-submit 500s, Zip-Slip, and unlisted archive entries", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "sec-teacher", "teacher");
    const student = await devLogin(backend, "sec-student", "student");

    // Create two separate courses.
    const c1Res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { slug: "2026-27/course-a", title: "Course A", schoolYear: "2026/27" },
    });
    const c2Res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/courses",
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { slug: "2026-27/course-b", title: "Course B", schoolYear: "2026/27" },
    });
    const courseAId = c1Res.json<{ id: string }>().id;
    const courseBId = c2Res.json<{ id: string }>().id;

    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO course_memberships (course_id, user_id, role, source)
         VALUES (?, ?, 'student', 'manual'), (?, ?, 'student', 'manual')`,
      ).run(
        Number.parseInt(courseAId, 10),
        student.userId,
        Number.parseInt(courseBId, 10),
        student.userId,
      );
    }, "test:enroll-both-courses");

    // Student creates a prepared workspace in Course B.
    const wsBRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      payload: {
        title: "Prepared Cheat Code",
        moduleKind: "python",
        courseId: courseBId,
        files: [{ path: "main.py", content: "print('prepared')\n" }],
      },
    });
    const wsBId = wsBRes.json<{ id: string }>().id;

    // 1. Template exam in Course A MUST reject sourceWorkspaceId (400)!
    const tplExamRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseAId}/exams`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: {
        title: "Regular Template Exam",
        moduleKind: "python",
        examMode: "test",
        durationMinutes: 30,
        startCode: "2222",
      },
    });
    const tplExamId = tplExamRes.json<{ id: string }>().id;
    await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${tplExamId}/state`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { state: "running" },
    });

    const injectOnTemplate = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${tplExamId}/enter`,
      headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      payload: { startCode: "2222", sourceWorkspaceId: wsBId },
    });
    expect(injectOnTemplate.statusCode).toBe(400);

    // 2. student_workspace exam in Course A MUST reject cross-course workspace from Course B (403)!
    const modExamRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/courses/${courseAId}/exams`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: {
        title: "Mod Exam Course A",
        moduleKind: "python",
        examMode: "test",
        durationMinutes: 10,
        startCode: "3333",
        sourceMode: "student_workspace",
      },
    });
    const modExamId = modExamRes.json<{ id: string }>().id;
    await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${modExamId}/state`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
      payload: { state: "running" },
    });

    const crossCourseClone = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${modExamId}/enter`,
      headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      payload: { startCode: "3333", sourceWorkspaceId: wsBId },
    });
    expect(crossCourseClone.statusCode).toBe(403);

    // 3. Concurrent double-submit produces ZERO HTTP 500s!
    const validEnter = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${tplExamId}/enter`,
      headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      payload: { startCode: "2222" },
    });
    expect(validEnter.statusCode).toBe(200);

    const [sub1, sub2] = await Promise.all([
      backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${tplExamId}/submit`,
        headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      }),
      backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${tplExamId}/submit`,
        headers: { host: "ide.test.local", authorization: `Bearer ${student.token}` },
      }),
    ]);
    const statuses = [sub1.statusCode, sub2.statusCode].sort();
    expect(statuses.every((s) => s < 500)).toBe(true);
    expect(statuses).toContain(200);

    // 4. ZIP Zip-Slip rejection & unlisted extra entry detection in verifyExamArchive!
    expect(() =>
      buildDeterministicZip([{ name: "../escape.txt", data: Buffer.from("x") }]),
    ).toThrow(/Unsafe ZIP entry path/);
    expect(() =>
      buildDeterministicZip([{ name: "/etc/passwd", data: Buffer.from("x") }]),
    ).toThrow(/Unsafe ZIP entry path/);

    const expRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/exams/${tplExamId}/export`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
    });
    const expBody = expRes.json<{ exportId: string; publicKeyPem: string }>();
    const dlRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/exams/${tplExamId}/exports/${expBody.exportId}/download`,
      headers: { host: "ide.test.local", authorization: `Bearer ${teacher.token}` },
    });
    const originalEntries = readZipEntries(dlRes.rawPayload);
    const withExtra = buildDeterministicZip([
      ...[...originalEntries.entries()].map(([name, data]) => ({ name, data })),
      { name: "unlisted-injected.txt", data: Buffer.from("sneaky") },
    ]);
    const extraResult = verifyExamArchive(withExtra, expBody.publicKeyPem);
    expect(extraResult.valid).toBe(false);
    expect(extraResult.reason).toContain("Unexpected unlisted entry");
  });
});
