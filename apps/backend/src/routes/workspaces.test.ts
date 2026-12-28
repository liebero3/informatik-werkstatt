import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { checkBeamerOptOut } from "../realtime/beamer-opt-out.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-ws-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

describe("Workspaces, Same-Session-OCC Save, Beamer Opt-Out & Snapshots", () => {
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

  it("detects line-1 opt-out directives across all comment styles", () => {
    expect(checkBeamerOptOut("// nicht zeigen\nclass A {}")).toBe(true);
    expect(checkBeamerOptOut("# nicht zeigen\nprint(1)")).toBe(true);
    expect(checkBeamerOptOut("-- nicht zeigen\nSELECT 1;")).toBe(true);
    expect(checkBeamerOptOut("<!-- nicht zeigen -->\n<p>hi</p>")).toBe(true);
    expect(checkBeamerOptOut("  //   NICHT ZEIGEN  \n")).toBe(true);
    expect(checkBeamerOptOut("class A {}\n// nicht zeigen")).toBe(false);
  });

  it("handles all 7 Same-Session-OCC save outcomes including conflict_backup and exam_late_save", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const loginRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "student-occ", role: "student" },
    });
    const token = (loginRes.json() as { accessToken: string }).accessToken;
    const headers = { host: "localhost", authorization: `Bearer ${token}` };

    // Create workspace with 1 initial file (version = 1).
    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "OCC Test WS",
        moduleKind: "java",
        files: [{ path: "Main.java", content: "class Main { int x = 0; }" }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const ws = createRes.json() as {
      id: string;
      files: Array<{ id: string; version: number }>;
    };
    const fileId = ws.files[0]!.id;
    const saveUrl = `/api/v2/workspaces/${ws.id}/files/${fileId}`;

    // 1. saved (expectedVersion === 1 -> version 2)
    const r1 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: "class Main { int x = 1; }",
        expectedVersion: 1,
        clientSessionId: "sess-A",
        clientSeq: 1,
      },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().outcome).toBe("saved");
    expect(r1.json().version).toBe(2);

    // 2. idempotent_replay (same session + same seq + same hash, stale expectedVersion)
    const r2 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: "class Main { int x = 1; }",
        expectedVersion: 1,
        clientSessionId: "sess-A",
        clientSeq: 1,
      },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().outcome).toBe("idempotent_replay");
    expect(r2.json().version).toBe(2);

    // 3. semantic_noop (different session, stale version, but identical content)
    const r3 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: "class Main { int x = 1; }",
        expectedVersion: 1,
        clientSessionId: "sess-B",
        clientSeq: 1,
      },
    });
    expect(r3.statusCode).toBe(200);
    expect(r3.json().outcome).toBe("semantic_noop");
    expect(r3.json().version).toBe(2);

    // 4. continued (same session sess-A, stale expectedVersion=1, strictly newer clientSeq=2 -> version 3!)
    const r4 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: "class Main { int x = 2; }",
        expectedVersion: 1,
        clientSessionId: "sess-A",
        clientSeq: 2,
      },
    });
    expect(r4.statusCode).toBe(200);
    expect(r4.json().outcome).toBe("continued");
    expect(r4.json().version).toBe(3);

    // 5. stale_client_seq (same session sess-A, older clientSeq=1, different content -> 409)
    const r5 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: "class Main { int x = 999; }",
        expectedVersion: 1,
        clientSessionId: "sess-A",
        clientSeq: 1,
      },
    });
    expect(r5.statusCode).toBe(409);
    expect(r5.json().outcome).toBe("stale_client_seq");
    expect(r5.json().serverVersion).toBe(3);
    expect(r5.json().serverContent).toBe("class Main { int x = 2; }");

    // 6. conflict (different session sess-B, stale expectedVersion=2, different content -> 409 + CAS backup!)
    const rejectedDraft = "class Main { int x = 42; /* from iPad */ }";
    const r6 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: rejectedDraft,
        expectedVersion: 2,
        clientSessionId: "sess-B",
        clientSeq: 1,
      },
    });
    expect(r6.statusCode).toBe(409);
    const conflictBody = r6.json() as {
      outcome: string;
      serverVersion: number;
      serverContent: string;
      conflictBackupArtifactId?: string;
    };
    expect(conflictBody.outcome).toBe("conflict");
    expect(conflictBody.serverVersion).toBe(3);
    expect(conflictBody.serverContent).toBe("class Main { int x = 2; }");
    expect(conflictBody.conflictBackupArtifactId).toBeDefined();

    // Verify conflict_backup is stored intact in CAS (0 bytes lost!).
    const artifactRow = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT role, blob_sha256 FROM workspace_artifacts WHERE id = ?",
        )
        .get(Number(conflictBody.conflictBackupArtifactId)) as {
        role: string;
        blob_sha256: string;
      };
    });
    expect(artifactRow.role).toBe("conflict_backup");
    const casBackup = await backend.casStore.get(artifactRow.blob_sha256);
    expect(casBackup.data.toString("utf8")).toBe(rejectedDraft);

    // 7. exam_late_save: attach frozen exam attempt -> workspace_files untouched, late draft in CAS!
    backend.dbManager.writeTx((db) => {
      const schoolId = backend.sessionService.ensureDefaultSchool();
      const userId = (
        db
          .prepare("SELECT id FROM users WHERE username = 'student-occ'")
          .get() as { id: number }
      ).id;
      const courseId = Number(
        db
          .prepare(
            "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, '2026-27/exam-c', 'Exam Course', '2026/27')",
          )
          .run(schoolId).lastInsertRowid,
      );
      const examId = Number(
        db
          .prepare(
            "INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes) VALUES (?, ?, 'Klausur 1', 'java', 'collecting', 90)",
          )
          .run(schoolId, courseId).lastInsertRowid,
      );
      const attemptId = Number(
        db
          .prepare(
            "INSERT INTO exam_attempts (exam_id, user_id, workspace_id, state) VALUES (?, ?, ?, 'frozen')",
          )
          .run(examId, userId, Number(ws.id)).lastInsertRowid,
      );
      db.prepare("UPDATE workspaces SET exam_attempt_id = ? WHERE id = ?").run(
        attemptId,
        Number(ws.id),
      );
    });

    const lateContent = "class Main { int x = 777; /* too late */ }";
    const r7 = await backend.app.inject({
      method: "PUT",
      url: saveUrl,
      headers,
      payload: {
        content: lateContent,
        expectedVersion: 3,
        clientSessionId: "sess-A",
        clientSeq: 3,
      },
    });
    expect(r7.statusCode).toBe(423);
    expect(r7.json().outcome).toBe("exam_late_save");
    expect(r7.json().version).toBe(3);

    // Verify workspace_files was NOT modified, and late draft landed in CAS.
    const fileAfterLate = backend.dbManager.read((db) => {
      return db
        .prepare("SELECT content_text, version FROM workspace_files WHERE id = ?")
        .get(Number(fileId)) as { content_text: string; version: number };
    });
    expect(fileAfterLate.content_text).toBe("class Main { int x = 2; }");
    expect(fileAfterLate.version).toBe(3);

    const lateArtifact = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT blob_sha256 FROM workspace_artifacts WHERE workspace_id = ? AND role = 'exam_late_save'",
        )
        .get(Number(ws.id)) as { blob_sha256: string };
    });
    const lateBlob = await backend.casStore.get(lateArtifact.blob_sha256);
    expect(lateBlob.data.toString("utf8")).toBe(lateContent);
  });

  it("sets showcase_opt_out on line-1 '// nicht zeigen', broadcasts beamer.optout, and commits manual snapshot", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const loginRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "student-snap", role: "student" },
    });
    const token = (loginRes.json() as { accessToken: string }).accessToken;
    const headers = { host: "localhost", authorization: `Bearer ${token}` };

    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "OptOut & Snap WS",
        moduleKind: "java",
        files: [{ path: "Main.java", content: "class Main {}" }],
      },
    });
    const ws = createRes.json() as {
      id: string;
      files: Array<{ id: string }>;
    };

    const published: Array<{ topic: string; type: string }> = [];
    const origPublish = backend.broker.publish.bind(backend.broker);
    backend.broker.publish = (topic, event) => {
      published.push({ topic, type: event.type });
      return origPublish(topic, event);
    };

    // Save with line-1 "// nicht zeigen" -> flips showcaseOptOut to true & emits beamer.optout!
    const saveRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${ws.files[0]!.id}`,
      headers,
      payload: {
        content: "// nicht zeigen\nclass Main { int a = 1; }",
        expectedVersion: 1,
        clientSessionId: "s1",
        clientSeq: 1,
      },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().showcaseOptOut).toBe(true);
    expect(
      published.some(
        (e) => e.topic === `workspace:${ws.id}` && e.type === "beamer.optout",
      ),
    ).toBe(true);

    // Explicit toggle back to false via PATCH.
    const patchRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/showcase-opt-out`,
      headers,
      payload: { showcaseOptOut: false },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().showcaseOptOut).toBe(false);

    // Manual snapshot commits to refs/oide/manual in GitObjectStore + snapshots table.
    const snapRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
      payload: { message: "Ready for review fixes #2" },
    });
    expect(snapRes.statusCode).toBe(201);
    const snapBody = snapRes.json() as {
      oid: string;
      ref: string;
      resolvedIssues: number[];
    };
    expect(snapBody.ref).toBe("refs/oide/manual");
    expect(snapBody.resolvedIssues).toEqual([2]);

    const refOid = await backend.gitStore.readRef(
      Number(ws.id),
      "refs/oide/manual",
    );
    expect(refOid).toBe(snapBody.oid);
  });

  it("blocks hidden-test IDOR (404), locked file overwrite (403), readonly workspace (423), and unauthorized course binding (403)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const studentLogin = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "idor-student", role: "student" },
    });
    const studentToken = (studentLogin.json() as { accessToken: string })
      .accessToken;
    const headers = { host: "localhost", authorization: `Bearer ${studentToken}` };

    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "Security WS",
        moduleKind: "java",
        files: [
          { path: "Main.java", content: "class Main {}" },
          { path: "HiddenTest.java", content: "SECRET_TEST_ORACLE_KEY_999" },
          { path: "Locked.java", content: "LOCKED_TEMPLATE_CONTENT" },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const ws = createRes.json() as {
      id: string;
      files: Array<{ id: string; path: string }>;
    };
    const hiddenFile = ws.files.find((f) => f.path === "HiddenTest.java")!;
    const lockedFile = ws.files.find((f) => f.path === "Locked.java")!;
    const mainFile = ws.files.find((f) => f.path === "Main.java")!;

    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET is_hidden_test = 1 WHERE id = ?").run(
        Number(hiddenFile.id),
      );
      db.prepare("UPDATE workspace_files SET is_locked = 1 WHERE id = ?").run(
        Number(lockedFile.id),
      );
    });

    // Student attempting to probe hidden test via PUT with wrong expectedVersion -> 404, zero content leak!
    const hiddenRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${hiddenFile.id}`,
      headers,
      payload: {
        content: "probe",
        expectedVersion: 0,
        clientSessionId: "probe",
        clientSeq: 1,
      },
    });
    expect(hiddenRes.statusCode).toBe(404);
    expect(hiddenRes.body).not.toContain("SECRET_TEST_ORACLE_KEY_999");

    // Student attempting to overwrite locked file -> 403, zero serverContent leak!
    const lockedRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${lockedFile.id}`,
      headers,
      payload: {
        content: "hacked",
        expectedVersion: 0,
        clientSessionId: "probe",
        clientSeq: 1,
      },
    });
    expect(lockedRes.statusCode).toBe(403);
    expect(lockedRes.body).not.toContain("LOCKED_TEMPLATE_CONTENT");

    // Readonly workspace -> 423!
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspaces SET is_readonly = 1 WHERE id = ?").run(
        Number(ws.id),
      );
    });
    const readonlyRes = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFile.id}`,
      headers,
      payload: {
        content: "edit readonly",
        expectedVersion: 1,
        clientSessionId: "s1",
        clientSeq: 1,
      },
    });
    expect(readonlyRes.statusCode).toBe(423);

    // POST /workspaces with courseId the student is NOT enrolled in -> 403!
    const otherCourseId = backend.dbManager.writeTx((db) => {
      const schoolId = backend.sessionService.ensureDefaultSchool();
      return Number(
        db
          .prepare(
            "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, '2026-27/private-c', 'Private', '2026/27')",
          )
          .run(schoolId).lastInsertRowid,
      );
    });
    const unauthCourseWs = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "Unauthorized Course WS",
        moduleKind: "java",
        courseId: String(otherCourseId),
      },
    });
    expect(unauthCourseWs.statusCode).toBe(403);
  });
});
