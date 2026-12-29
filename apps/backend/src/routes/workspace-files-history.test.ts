import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { validateWorkspaceFilePath } from "./workspaces.js";

function createTestBackend(): {
  readonly backend: BackendApp;
  readonly dir: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-ws-mf-hist-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

async function loginAs(
  backend: BackendApp,
  username: string,
  role: "student" | "teacher" = "student",
): Promise<{
  readonly token: string;
  readonly headers: { readonly host: string; readonly authorization: string };
}> {
  const res = await backend.app.inject({
    method: "POST",
    url: "/api/v2/auth/dev-login",
    headers: { host: "localhost" },
    payload: { username, role },
  });
  expect(res.statusCode).toBe(200);
  const token = (res.json() as { accessToken: string }).accessToken;
  return {
    token,
    headers: { host: "localhost", authorization: `Bearer ${token}` },
  };
}

function freezeWorkspaceWithExam(
  backend: BackendApp,
  wsId: number,
  username: string,
): void {
  backend.dbManager.writeTx((db) => {
    const schoolId = backend.sessionService.ensureDefaultSchool();
    const userId = (
      db.prepare("SELECT id FROM users WHERE username = ?").get(username) as {
        id: number;
      }
    ).id;
    const courseId = Number(
      db
        .prepare(
          "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, ?, 'Exam Course', '2026/27')",
        )
        .run(schoolId, `2026-27/exam-${wsId}`).lastInsertRowid,
    );
    const examId = Number(
      db
        .prepare(
          "INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes) VALUES (?, ?, 'Klausur', 'java', 'collecting', 90)",
        )
        .run(schoolId, courseId).lastInsertRowid,
    );
    const attemptId = Number(
      db
        .prepare(
          "INSERT INTO exam_attempts (exam_id, user_id, workspace_id, state) VALUES (?, ?, ?, 'frozen')",
        )
        .run(examId, userId, wsId).lastInsertRowid,
    );
    db.prepare("UPDATE workspaces SET exam_attempt_id = ? WHERE id = ?").run(
      attemptId,
      wsId,
    );
  });
}

describe("Multi-File Workspace CRUD & Snapshot History/Restore", () => {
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

  it("rejects traversal, absolute, backslash, NUL/control, over-deep, and over-long paths", () => {
    expect(validateWorkspaceFilePath("Main.java").ok).toBe(true);
    expect(validateWorkspaceFilePath("src/model/Queue.java").ok).toBe(true);
    expect(validateWorkspaceFilePath("Übung.java").ok).toBe(true);

    const invalidPaths = [
      "",
      "../evil.java",
      "src/../evil.java",
      "./Main.java",
      "/abs.java",
      "dir/",
      "a//b.java",
      "a\\b.java",
      "bad\0name.java",
      "bad\nname.java",
      "bad\tname.java",
      ".git/config",
      "src/.GIT/HEAD",
      " Main.java",
      "Main.java ",
      "a/b/c/d/e/f/g.java", // depth 7 > 6
      `${"a".repeat(116)}.java`, // length 121 > 120
    ];

    for (const p of invalidPaths) {
      expect(validateWorkspaceFilePath(p).ok, `path=${JSON.stringify(p)}`).toBe(
        false,
      );
    }
  });

  it("supports create, rename, delete, enforces path validation, duplicates (409), max files, last-file & locked protection", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-mf", "student");

    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "Java Multi-File",
        moduleKind: "java",
        files: [{ path: "Main.java", content: "class Main {}" }],
      },
    });
    expect(wsRes.statusCode).toBe(201);
    const ws = wsRes.json() as {
      id: string;
      files: Array<{ id: string; path: string }>;
    };
    const mainFileId = ws.files[0]!.id;

    // 1. Path traversal / malformed paths rejected with 400.
    for (const badPath of [
      "../evil.java",
      "/abs.java",
      "a\\b.java",
      "a\0b.java",
    ]) {
      const badCreate = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws.id}/files`,
        headers,
        payload: { path: badPath, content: "class X {}" },
      });
      expect(badCreate.statusCode, `bad create ${badPath}`).toBe(400);
      expect(badCreate.json().code).toBe("invalid_file_path");
    }

    // 2. Oversized initial content (> 256 KiB) rejected with 400.
    const oversized = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: {
        path: "Huge.java",
        content: "x".repeat(256 * 1024 + 1),
      },
    });
    expect(oversized.statusCode).toBe(400);
    expect(oversized.json().code).toBe("file_too_large");

    // 3. Cannot delete the last remaining file (400).
    const deleteLast = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFileId}`,
      headers,
    });
    expect(deleteLast.statusCode).toBe(400);
    expect(deleteLast.json().code).toBe("cannot_delete_last_file");

    // 4. Create a second file -> 201 and blob persisted in CAS.
    const createRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: {
        path: "src/Queue.java",
        content: "public class Queue {}",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json() as {
      workspaceId: string;
      file: { id: string; path: string; content: string; contentSha256: string };
      fileCount: number;
    };
    expect(createdBody.workspaceId).toBe(ws.id);
    expect(createdBody.file.path).toBe("src/Queue.java");
    expect(createdBody.fileCount).toBe(2);
    const casBlob = await backend.casStore.get(createdBody.file.contentSha256);
    expect(casBlob.data.toString("utf8")).toBe("public class Queue {}");

    // 5. Duplicate path & file/dir hierarchy conflict -> 409.
    const dupRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: { path: "src/Queue.java", content: "" },
    });
    expect(dupRes.statusCode).toBe(409);

    const hierarchyConflict = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: { path: "src", content: "" },
    });
    expect(hierarchyConflict.statusCode).toBe(409);

    // 6. Rename file -> 200, duplicate rename -> 409, invalid rename -> 400.
    const badRename = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
      payload: { path: "../escape.java" },
    });
    expect(badRename.statusCode).toBe(400);

    const dupRename = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
      payload: { path: "Main.java" },
    });
    expect(dupRename.statusCode).toBe(409);

    const renameRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
      payload: { path: "src/MyQueue.java" },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().file.path).toBe("src/MyQueue.java");

    // 7. Locked starter file cannot be renamed (403) or deleted (400).
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET is_locked = 1 WHERE id = ?").run(
        Number(mainFileId),
      );
    });

    const renameLocked = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFileId}`,
      headers,
      payload: { path: "Renamed.java" },
    });
    expect(renameLocked.statusCode).toBe(403);
    expect(renameLocked.json().code).toBe("file_locked");

    const deleteLocked = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFileId}`,
      headers,
    });
    expect(deleteLocked.statusCode).toBe(400);
    expect(deleteLocked.json().code).toBe("file_locked");

    // 8. The last unlocked file stays (400); with another one, deleting works (200).
    const lastOwn = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
    });
    expect(lastOwn.statusCode).toBe(400);
    expect(lastOwn.json().code).toBe("cannot_delete_last_file");
    const secondOwn = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: { path: "F2.java", content: "class F2 {}" },
    });
    expect(secondOwn.statusCode).toBe(201);

    const deleteRes = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json().deletedFileId).toBe(createdBody.file.id);
    expect(deleteRes.json().fileCount).toBe(2);

    // 9. Enforce max 32 files per workspace.
    for (let i = 3; i <= 32; i += 1) {
      const r = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws.id}/files`,
        headers,
        payload: { path: `F${i}.java`, content: `class F${i} {}` },
      });
      expect(r.statusCode, `file #${i}`).toBe(201);
    }

    const file33 = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: { path: "F33.java", content: "class F33 {}" },
    });
    expect(file33.statusCode).toBe(400);
    expect(file33.json().code).toBe("max_files_exceeded");
  });

  it("enforces cross-user IDOR (403), hidden-test redaction, cookie CSRF, and exam-frozen (423) across file & snapshot endpoints", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await loginAs(backend, "student-owner", "student");
    const intruder = await loginAs(backend, "student-intruder", "student");

    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: owner.headers,
      payload: {
        title: "Security WS",
        moduleKind: "java",
        files: [
          { path: "Main.java", content: "class Main { int v = 1; }" },
          { path: "Helper.java", content: "class Helper {}" },
        ],
      },
    });
    const ws = wsRes.json() as {
      id: string;
      files: Array<{ id: string; path: string }>;
    };
    const helperId = ws.files.find((f) => f.path === "Helper.java")!.id;

    // Insert a hidden test file directly in DB.
    const hiddenFileId = backend.dbManager.writeTx((db) => {
      const res = db
        .prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, content_text,
             content_sha256, size_bytes, is_hidden_test
           ) VALUES (?, 'SecretTest.java', 'SecretTest.java', 99, 'class SecretTest {}', ?, 19, 1)`,
        )
        .run(Number(ws.id), "a".repeat(64));
      return String(res.lastInsertRowid);
    });

    // Create a snapshot as owner.
    const snapRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers: owner.headers,
      payload: { message: "Checkpoint 1" },
    });
    expect(snapRes.statusCode).toBe(201);
    const snapId = (snapRes.json() as { id: string }).id;

    // Hidden test file must NOT be leaked in snapshot detail or mutable by student.
    const snapDetailOwner = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}`,
      headers: owner.headers,
    });
    expect(snapDetailOwner.statusCode).toBe(200);
    const snapFilePaths = (
      snapDetailOwner.json() as { files: Array<{ path: string }> }
    ).files.map((f) => f.path);
    expect(snapFilePaths).not.toContain("SecretTest.java");

    const renameHidden = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/workspaces/${ws.id}/files/${hiddenFileId}`,
      headers: owner.headers,
      payload: { path: "Exposed.java" },
    });
    expect(renameHidden.statusCode).toBe(404);

    const deleteHidden = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${hiddenFileId}`,
      headers: owner.headers,
    });
    expect(deleteHidden.statusCode).toBe(404);

    // Cross-user IDOR: intruder gets 403 on all 6 endpoints!
    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/files`,
          headers: intruder.headers,
          payload: { path: "Pwn.java", content: "" },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "PATCH",
          url: `/api/v2/workspaces/${ws.id}/files/${helperId}`,
          headers: intruder.headers,
          payload: { path: "Pwned.java" },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${helperId}`,
          headers: intruder.headers,
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots`,
          headers: intruder.headers,
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}`,
          headers: intruder.headers,
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}/restore`,
          headers: intruder.headers,
        })
      ).statusCode,
    ).toBe(403);

    // Cookie auth without CSRF token is rejected with 403.
    const cookieNoCsrf = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers: {
        host: "localhost",
        cookie: `__Host-oide_sid=${owner.token}`,
      },
      payload: { path: "CsrfTest.java", content: "" },
    });
    expect(cookieNoCsrf.statusCode).toBe(403);

    // Freeze workspace via exam attempt -> 423 on create, rename, delete, restore!
    freezeWorkspaceWithExam(backend, Number(ws.id), "student-owner");

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/files`,
          headers: owner.headers,
          payload: { path: "Late.java", content: "" },
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "PATCH",
          url: `/api/v2/workspaces/${ws.id}/files/${helperId}`,
          headers: owner.headers,
          payload: { path: "LateRename.java" },
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${helperId}`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}/restore`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(423);

    // Read-only snapshot history & detail remain accessible even when exam is frozen!
    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("performs full create -> edit -> snapshot -> modify -> restore -> safety-snapshot undo round-trip", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-history", "student");

    // 1. Create workspace with Main.java.
    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "History Roundtrip",
        moduleKind: "java",
        files: [{ path: "Main.java", content: "class Main { int step = 1; }" }],
      },
    });
    const ws = wsRes.json() as {
      id: string;
      files: Array<{ id: string; path: string; version: number }>;
    };
    const mainFileId = ws.files[0]!.id;

    // 2. Add a second file Node.java.
    const nodeRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/files`,
      headers,
      payload: { path: "Node.java", content: "class Node { int val = 10; }" },
    });
    expect(nodeRes.statusCode).toBe(201);
    const nodeFileId = (nodeRes.json() as { file: { id: string } }).file.id;

    // 3. Edit Main.java.
    const edit1 = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFileId}`,
      headers,
      payload: {
        content: "class Main { int step = 2; }",
        expectedVersion: 1,
        clientSessionId: "s1",
        clientSeq: 1,
      },
    });
    expect(edit1.statusCode).toBe(200);

    // 4. Take Snapshot #1 ("Good state").
    const snap1Res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
      payload: { message: "Good state" },
    });
    expect(snap1Res.statusCode).toBe(201);
    const snap1Id = (snap1Res.json() as { id: string }).id;

    // 5. Modify Main.java, delete Node.java, and add Broken.java.
    const edit2 = await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFileId}`,
      headers,
      payload: {
        content: "class Main { int step = 999; /* broken */ }",
        expectedVersion: 2,
        clientSessionId: "s1",
        clientSeq: 2,
      },
    });
    expect(edit2.statusCode).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${nodeFileId}`,
          headers,
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/files`,
          headers,
          payload: { path: "Broken.java", content: "class Broken {}" },
        })
      ).statusCode,
    ).toBe(201);

    // 6. Verify snapshot detail is read-only and reconstructs "Good state".
    const detail1 = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snap1Id}`,
      headers,
    });
    expect(detail1.statusCode).toBe(200);
    const detail1Body = detail1.json() as {
      snapshot: { id: string; label: string; kind: string };
      files: Array<{ path: string; content: string }>;
    };
    expect(detail1Body.snapshot.label).toBe("Good state");
    expect(detail1Body.snapshot.kind).toBe("manual");
    expect(detail1Body.files.map((f) => f.path)).toEqual([
      "Main.java",
      "Node.java",
    ]);
    expect(
      detail1Body.files.find((f) => f.path === "Main.java")!.content,
    ).toBe("class Main { int step = 2; }");

    // 7. Restore Snapshot #1 -> creates safety auto-snapshot first and restores files!
    const restoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snap1Id}/restore`,
      headers,
    });
    expect(restoreRes.statusCode).toBe(200);
    const restoreBody = restoreRes.json() as {
      workspace: {
        files: Array<{ path: string; content: string; version: number }>;
      };
      restoredSnapshotId: string;
      safetySnapshotId: string;
    };
    expect(restoreBody.restoredSnapshotId).toBe(snap1Id);
    expect(restoreBody.safetySnapshotId).not.toBe(snap1Id);

    const restoredByPath = new Map(
      restoreBody.workspace.files.map((f) => [f.path, f.content]),
    );
    expect([...restoredByPath.keys()].sort()).toEqual([
      "Main.java",
      "Node.java",
    ]);
    expect(restoredByPath.get("Main.java")).toBe(
      "class Main { int step = 2; }",
    );
    expect(restoredByPath.get("Node.java")).toBe(
      "class Node { int val = 10; }",
    );
    // OCC version was bumped on Main.java.
    expect(
      restoreBody.workspace.files.find((f) => f.path === "Main.java")!.version,
    ).toBe(4);

    // 8. List snapshots -> newest first (safety auto-snapshot first, then manual snapshot).
    const listRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      snapshots: Array<{ id: string; kind: string; reason?: string }>;
    };
    expect(listBody.snapshots.length).toBe(2);
    expect(listBody.snapshots[0]!.id).toBe(restoreBody.safetySnapshotId);
    expect(listBody.snapshots[0]!.kind).toBe("auto");
    expect(listBody.snapshots[0]!.reason).toBe("pre_restore");
    expect(listBody.snapshots[1]!.id).toBe(snap1Id);

    // 9. Undo the restore by restoring the safety auto-snapshot!
    const undoRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${restoreBody.safetySnapshotId}/restore`,
      headers,
    });
    expect(undoRes.statusCode).toBe(200);
    const undoFiles = new Map(
      (
        undoRes.json() as {
          workspace: { files: Array<{ path: string; content: string }> };
        }
      ).workspace.files.map((f) => [f.path, f.content]),
    );
    expect([...undoFiles.keys()].sort()).toEqual(["Broken.java", "Main.java"]);
    expect(undoFiles.get("Main.java")).toBe(
      "class Main { int step = 999; /* broken */ }",
    );
  });

  it("blocks cross-workspace snapshot IDOR (404) on detail and restore", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-cross-ws", "student");

    const ws1 = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "WS 1",
          moduleKind: "java",
          files: [{ path: "A.java", content: "class A {}" }],
        },
      })
    ).json() as { id: string };

    const ws2 = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "WS 2",
          moduleKind: "java",
          files: [{ path: "B.java", content: "class B {}" }],
        },
      })
    ).json() as { id: string };

    const snapWs1 = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws1.id}/snapshots`,
        headers,
        payload: { message: "WS1 snap" },
      })
    ).json() as { id: string };

    const crossDetail = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws2.id}/snapshots/${snapWs1.id}`,
      headers,
    });
    expect(crossDetail.statusCode).toBe(404);

    const crossRestore = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws2.id}/snapshots/${snapWs1.id}/restore`,
      headers,
    });
    expect(crossRestore.statusCode).toBe(404);
  });

  it("never commits hidden tests into snapshots and preserves is_locked & is_hidden_test files across restore", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-protected", "student");

    const ws = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "Protected Restore WS",
          moduleKind: "java",
          files: [
            { path: "Main.java", content: "class Main { int v = 1; }" },
            { path: "Starter.java", content: "class Starter { /* v1 */ }" },
          ],
        },
      })
    ).json() as {
      id: string;
      files: Array<{ id: string; path: string }>;
    };
    const mainId = ws.files.find((f) => f.path === "Main.java")!.id;
    const starterId = ws.files.find((f) => f.path === "Starter.java")!.id;

    // Add hidden test file and lock Starter.java.
    const hiddenId = backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET is_locked = 1 WHERE id = ?").run(
        Number(starterId),
      );
      const res = db
        .prepare(
          `INSERT INTO workspace_files (
             workspace_id, path, name, sorting_order, content_text,
             content_sha256, size_bytes, is_hidden_test
           ) VALUES (?, 'SecretGraderTest.java', 'SecretGraderTest.java', 99, 'class SecretGraderTest {}', ?, 25, 1)`,
        )
        .run(Number(ws.id), "b".repeat(64));
      return Number(res.lastInsertRowid);
    });

    // Take manual snapshot -> must exclude hidden test from both git tree AND fileCount!
    const snapRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
      payload: { message: "v1" },
    });
    expect(snapRes.statusCode).toBe(201);
    const snap = snapRes.json() as { id: string; oid: string };

    const listRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().snapshots[0].fileCount).toBe(2);

    // Even if the hidden test file is later renamed or removed in DB, it MUST NOT appear in the snapshot!
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET content_text = 'class Starter { /* teacher updated */ }' WHERE id = ?").run(
        Number(starterId),
      );
      db.prepare("DELETE FROM workspace_files WHERE id = ?").run(hiddenId);
    });

    const detailAfterDelete = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snap.id}`,
      headers,
    });
    expect(detailAfterDelete.statusCode).toBe(200);
    const detailPaths = (
      detailAfterDelete.json() as { files: Array<{ path: string }> }
    ).files.map((f) => f.path);
    expect(detailPaths).toEqual(["Main.java", "Starter.java"]);

    // Re-insert hidden test file, modify Main.java, and restore v1.
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, sorting_order, content_text,
           content_sha256, size_bytes, is_hidden_test
         ) VALUES (?, 'SecretGraderTest.java', 'SecretGraderTest.java', 99, 'class SecretGraderTest { int secret = 42; }', ?, 43, 1)`,
      ).run(Number(ws.id), "c".repeat(64));
    });

    expect(
      (
        await backend.app.inject({
          method: "PUT",
          url: `/api/v2/workspaces/${ws.id}/files/${mainId}`,
          headers,
          payload: {
            content: "class Main { int v = 99; }",
            expectedVersion: 1,
            clientSessionId: "s-prot",
            clientSeq: 1,
          },
        })
      ).statusCode,
    ).toBe(200);

    const restoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snap.id}/restore`,
      headers,
    });
    expect(restoreRes.statusCode).toBe(200);

    // Verify Main.java restored to v1, locked Starter.java preserved untouched, hidden test preserved untouched!
    const dbFiles = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT path, content_text, is_locked, is_hidden_test FROM workspace_files WHERE workspace_id = ? ORDER BY path ASC",
        )
        .all(Number(ws.id)) as Array<{
        path: string;
        content_text: string;
        is_locked: number;
        is_hidden_test: number;
      }>;
    });
    const byPath = new Map(dbFiles.map((f) => [f.path, f]));
    expect(byPath.get("Main.java")?.content_text).toBe("class Main { int v = 1; }");
    expect(byPath.get("Starter.java")?.content_text).toBe(
      "class Starter { /* teacher updated */ }",
    );
    expect(byPath.get("Starter.java")?.is_locked).toBe(1);
    expect(byPath.get("SecretGraderTest.java")?.content_text).toBe(
      "class SecretGraderTest { int secret = 42; }",
    );
    expect(byPath.get("SecretGraderTest.java")?.is_hidden_test).toBe(1);
  });

  it("rejects restore with 409 when a restored path conflicts hierarchically with a protected file", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-hier", "student");

    const ws = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "Hierarchy Guard WS",
          moduleKind: "java",
          files: [
            { path: "Main.java", content: "class Main {}" },
            { path: "tests", content: "plain file named tests" },
          ],
        },
      })
    ).json() as { id: string; files: Array<{ id: string; path: string }> };

    const snap = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws.id}/snapshots`,
        headers,
        payload: { message: "Has file named tests" },
      })
    ).json() as { id: string };

    // Delete file 'tests' and add protected hidden test 'tests/SecretTest.java'.
    const testsFileId = ws.files.find((f) => f.path === "tests")!.id;
    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${testsFileId}`,
          headers,
        })
      ).statusCode,
    ).toBe(200);

    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, sorting_order, content_text,
           content_sha256, size_bytes, is_hidden_test
         ) VALUES (?, 'tests/SecretTest.java', 'SecretTest.java', 50, 'class SecretTest {}', ?, 19, 1)`,
      ).run(Number(ws.id), "d".repeat(64));
    });

    const restoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snap.id}/restore`,
      headers,
    });
    expect(restoreRes.statusCode).toBe(409);
    expect(restoreRes.json().code).toBe("file_path_conflict");
  });

  it("handles binary and oversized (> 256 KiB) snapshot blobs safely on detail and rejects oversized restore", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-blobs", "student");

    const ws = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "Blob Bounds WS",
          moduleKind: "java",
          files: [{ path: "Main.java", content: "class Main {}" }],
        },
      })
    ).json() as { id: string };

    const hugeContent = "A".repeat(256 * 1024 + 512);
    const binaryContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);

    const commit = await backend.gitStore.commitSnapshot({
      workspaceId: Number(ws.id),
      ref: "refs/oide/manual",
      files: new Map<string, string | Buffer>([
        ["Main.java", "class Main {}"],
        ["Huge.txt", hugeContent],
        ["sprite.png", binaryContent],
      ]),
      message: "Binary and huge blob snapshot",
      author: { kind: "system" },
    });

    const snapId = backend.dbManager.writeTx((db) => {
      const res = db
        .prepare(
          `INSERT INTO snapshots (
             workspace_id, ref, oid, parent_oid, tree_oid, reason, message,
             changed_files, resolved_issues_json, created_at
           ) VALUES (?, 'refs/oide/manual', ?, ?, ?, 'manual', 'Binary and huge blob snapshot', 3, '[]', strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        )
        .run(Number(ws.id), commit.oid, commit.parentOid, commit.treeOid);
      return String(res.lastInsertRowid);
    });

    // GET snapshot detail returns clean truncation & binary flags.
    const detailRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}`,
      headers,
    });
    expect(detailRes.statusCode).toBe(200);
    const files = (
      detailRes.json() as {
        files: Array<{
          path: string;
          content: string;
          sizeBytes: number;
          truncated?: boolean;
          isBinary?: boolean;
        }>;
      }
    ).files;
    const huge = files.find((f) => f.path === "Huge.txt")!;
    expect(huge.truncated).toBe(true);
    expect(huge.isBinary).toBeUndefined();
    expect(huge.sizeBytes).toBe(256 * 1024 + 512);
    expect(Buffer.byteLength(huge.content, "utf8")).toBe(256 * 1024);

    const bin = files.find((f) => f.path === "sprite.png")!;
    expect(bin.isBinary).toBe(true);
    expect(bin.truncated).toBe(true);
    expect(bin.content).toBe("");
    expect(bin.sizeBytes).toBe(binaryContent.byteLength);

    // POST restore rejects oversized text blob cleanly with 400.
    const restoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapId}/restore`,
      headers,
    });
    expect(restoreRes.statusCode).toBe(400);
    expect(restoreRes.json().code).toBe("file_too_large");
  });

  it("enforces is_readonly (423) and cookie CSRF (403) on PATCH, DELETE, and snapshot restore", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await loginAs(backend, "student-ro-csrf", "student");

    const ws = (
      await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers: owner.headers,
        payload: {
          title: "Readonly & CSRF WS",
          moduleKind: "java",
          files: [
            { path: "Main.java", content: "class Main {}" },
            { path: "Util.java", content: "class Util {}" },
          ],
        },
      })
    ).json() as { id: string; files: Array<{ id: string; path: string }> };
    const utilId = ws.files.find((f) => f.path === "Util.java")!.id;

    const snap = (
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws.id}/snapshots`,
        headers: owner.headers,
        payload: { message: "Initial" },
      })
    ).json() as { id: string };

    // Cookie auth without CSRF token -> 403 on PATCH, DELETE, and restore.
    const cookieHeaders = {
      host: "localhost",
      cookie: `__Host-oide_sid=${owner.token}`,
    };

    expect(
      (
        await backend.app.inject({
          method: "PATCH",
          url: `/api/v2/workspaces/${ws.id}/files/${utilId}`,
          headers: cookieHeaders,
          payload: { path: "Util2.java" },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${utilId}`,
          headers: cookieHeaders,
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snap.id}/restore`,
          headers: cookieHeaders,
        })
      ).statusCode,
    ).toBe(403);

    // Set workspace is_readonly = 1 -> 423 on POST, PATCH, DELETE, and restore!
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspaces SET is_readonly = 1 WHERE id = ?").run(
        Number(ws.id),
      );
    });

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/files`,
          headers: owner.headers,
          payload: { path: "New.java", content: "" },
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "PATCH",
          url: `/api/v2/workspaces/${ws.id}/files/${utilId}`,
          headers: owner.headers,
          payload: { path: "Util2.java" },
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "DELETE",
          url: `/api/v2/workspaces/${ws.id}/files/${utilId}`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(423);

    expect(
      (
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${ws.id}/snapshots/${snap.id}/restore`,
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(423);
  });

  it("supports paginated snapshot summaries, sanitized custom labels, and changedFilePaths without leaking hidden tests (#125)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-hist-page", "student");

    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "Paginated History",
        moduleKind: "java",
        files: [
          { path: "Main.java", content: "class Main { int v = 1; }" },
          { path: "Helper.java", content: "class Helper {}" },
        ],
      },
    });
    expect(wsRes.statusCode).toBe(201);
    const ws = wsRes.json() as {
      id: string;
      files: Array<{ id: string; path: string; version: number }>;
    };
    const mainFile = ws.files.find((f) => f.path === "Main.java")!;

    // Inject a hidden test file that must never appear in changedFilePaths
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, sorting_order, mime_type,
           content_text, content_sha256, size_bytes, is_hidden_test
         ) VALUES (?, 'hidden_tests/SecretTest.java', 'SecretTest.java', 99, 'text/plain', 'secret', ?, 6, 1)`,
      ).run(Number(ws.id), "a".repeat(64));
    });

    // Create 3 named manual snapshots with different contents
    const snapIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const saveRes = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/workspaces/${ws.id}/files/${mainFile.id}`,
        headers,
        payload: {
          content: `class Main { int v = ${i + 1}; }`,
          expectedVersion: mainFile.version + i - 1,
          clientSessionId: "sess-page",
          clientSeq: i,
        },
      });
      expect(saveRes.statusCode).toBe(200);

      const snapRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws.id}/snapshots`,
        headers,
        payload: {
          label: `Stand\t#${i}\nmit\x00Steuerzeichen`,
        },
      });
      expect(snapRes.statusCode).toBe(201);
      const created = snapRes.json() as { id: string; label: string };
      expect(created.label).toBe(`Stand #${i} mit Steuerzeichen`);
      snapIds.push(created.id);
    }

    // Page 1: limit=2
    const page1Res = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots?limit=2`,
      headers,
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json() as {
      snapshots: Array<{
        id: string;
        label: string;
        changedFilePaths?: string[];
      }>;
      hasMore?: boolean;
      nextBeforeSeq?: string;
      totalCount?: number;
    };
    expect(page1.snapshots).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.totalCount).toBe(3);
    expect(page1.nextBeforeSeq).toBe(page1.snapshots[1]!.id);
    expect(page1.snapshots[0]!.label).toBe("Stand #3 mit Steuerzeichen");
    expect(page1.snapshots[0]!.changedFilePaths).toEqual([
      "Helper.java",
      "Main.java",
    ]);

    // Page 2 via beforeSeq cursor
    const page2Res = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots?limit=2&beforeSeq=${page1.nextBeforeSeq}`,
      headers,
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = page2Res.json() as {
      snapshots: Array<{ id: string; label: string }>;
      hasMore?: boolean;
      nextBeforeSeq?: string;
    };
    expect(page2.snapshots).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextBeforeSeq).toBeUndefined();
    expect(page2.snapshots[0]!.id).toBe(snapIds[0]);

    // Offset pagination
    const offsetRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots?limit=1&offset=1`,
      headers,
    });
    expect(offsetRes.statusCode).toBe(200);
    const offsetBody = offsetRes.json() as {
      snapshots: Array<{ id: string }>;
      hasMore?: boolean;
    };
    expect(offsetBody.snapshots).toHaveLength(1);
    expect(offsetBody.snapshots[0]!.id).toBe(snapIds[1]);
    expect(offsetBody.hasMore).toBe(true);

    // Invalid cursor / offset -> 400
    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots?beforeSeq=abc`,
          headers,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await backend.app.inject({
          method: "GET",
          url: `/api/v2/workspaces/${ws.id}/snapshots?offset=-1`,
          headers,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("supports single-file restore and copy with pre_restore safety snapshot and strict locked/hidden/frozen/traversal guards (#125)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const { headers } = await loginAs(backend, "student-single-restore", "student");

    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers,
      payload: {
        title: "Single File Restore",
        moduleKind: "java",
        files: [
          { path: "Main.java", content: "// v1 main\nclass Main {}" },
          { path: "Helper.java", content: "// v1 helper\nclass Helper {}" },
          { path: "Locked.java", content: "// v1 locked\nclass Locked {}" },
        ],
      },
    });
    expect(wsRes.statusCode).toBe(201);
    const ws = wsRes.json() as {
      id: string;
      files: Array<{ id: string; path: string; version: number }>;
    };

    // Snapshot v1
    const snapV1Res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots`,
      headers,
      payload: { label: "v1" },
    });
    expect(snapV1Res.statusCode).toBe(201);
    const snapV1 = snapV1Res.json() as { id: string };

    // Modify Main.java and Helper.java to v2, lock Locked.java, and add a hidden test
    const mainFile = ws.files.find((f) => f.path === "Main.java")!;
    const helperFile = ws.files.find((f) => f.path === "Helper.java")!;
    const lockedFile = ws.files.find((f) => f.path === "Locked.java")!;

    await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${mainFile.id}`,
      headers,
      payload: {
        content: "// v2 main\nclass Main {}",
        expectedVersion: mainFile.version,
        clientSessionId: "s1",
        clientSeq: 1,
      },
    });
    await backend.app.inject({
      method: "PUT",
      url: `/api/v2/workspaces/${ws.id}/files/${helperFile.id}`,
      headers,
      payload: {
        content: "// v2 helper\nclass Helper {}",
        expectedVersion: helperFile.version,
        clientSessionId: "s1",
        clientSeq: 2,
      },
    });

    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET is_locked = 1 WHERE id = ?").run(
        Number(lockedFile.id),
      );
      db.prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, sorting_order, mime_type,
           content_text, content_sha256, size_bytes, is_hidden_test
         ) VALUES (?, 'hidden_tests/Hidden.java', 'Hidden.java', 99, 'text/plain', 'secret', ?, 6, 1)`,
      ).run(Number(ws.id), "b".repeat(64));
    });

    // 1. Single-file restore of Main.java only -> Helper.java stays at v2, pre_restore safety snapshot created
    const restoreSingleRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "Main.java", mode: "restore" },
    });
    expect(restoreSingleRes.statusCode).toBe(200);
    const restoreSingle = restoreSingleRes.json() as {
      restoredFilePath?: string;
      mode?: string;
      safetySnapshotId: string;
      workspace: { files: Array<{ path: string; content: string }> };
    };
    expect(restoreSingle.restoredFilePath).toBe("Main.java");
    expect(restoreSingle.mode).toBe("restore");
    expect(
      restoreSingle.workspace.files.find((f) => f.path === "Main.java")?.content,
    ).toBe("// v1 main\nclass Main {}");
    expect(
      restoreSingle.workspace.files.find((f) => f.path === "Helper.java")?.content,
    ).toBe("// v2 helper\nclass Helper {}");

    // Verify safety snapshot never includes hidden test
    const safetyDetailRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${restoreSingle.safetySnapshotId}`,
      headers,
    });
    expect(safetyDetailRes.statusCode).toBe(200);
    const safetyDetail = safetyDetailRes.json() as {
      files: Array<{ path: string }>;
    };
    expect(safetyDetail.files.some((f) => f.path.includes("hidden_tests"))).toBe(
      false,
    );

    // 2. Single-file copy (auto-generated copy path) -> Helper.copy.java created, Helper.java untouched
    const copyRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "Helper.java", mode: "copy" },
    });
    expect(copyRes.statusCode).toBe(200);
    const copyBody = copyRes.json() as {
      restoredFilePath?: string;
      mode?: string;
      workspace: { files: Array<{ path: string; content: string }> };
    };
    expect(copyBody.restoredFilePath).toBe("Helper.copy.java");
    expect(copyBody.mode).toBe("copy");
    expect(
      copyBody.workspace.files.find((f) => f.path === "Helper.copy.java")?.content,
    ).toBe("// v1 helper\nclass Helper {}");
    expect(
      copyBody.workspace.files.find((f) => f.path === "Helper.java")?.content,
    ).toBe("// v2 helper\nclass Helper {}");

    // 3. Single-file copy with duplicate targetPath -> 409
    const dupCopyRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: {
        filePath: "Helper.java",
        mode: "copy",
        targetPath: "Helper.copy.java",
      },
    });
    expect(dupCopyRes.statusCode).toBe(409);

    // 4. Single-file restore of is_locked = 1 file -> 403 file_locked
    const lockedRestoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "Locked.java", mode: "restore" },
    });
    expect(lockedRestoreRes.statusCode).toBe(403);
    expect((lockedRestoreRes.json() as { code: string }).code).toBe("file_locked");

    // 5. Hidden-test convention path -> 404 (never leaked)
    const hiddenRestoreRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "hidden_tests/Hidden.java", mode: "restore" },
    });
    expect(hiddenRestoreRes.statusCode).toBe(404);

    // 6. Path traversal -> 400
    const traversalRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "../evil.java", mode: "restore" },
    });
    expect(traversalRes.statusCode).toBe(400);

    // 7. Path hierarchy conflict on copy -> 409
    const hierarchyRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: {
        filePath: "Helper.java",
        mode: "copy",
        targetPath: "Main.java/nested.java",
      },
    });
    expect(hierarchyRes.statusCode).toBe(409);

    // 8. Frozen exam workspace -> 423
    freezeWorkspaceWithExam(backend, Number(ws.id), "student-single-restore");
    const frozenRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${ws.id}/snapshots/${snapV1.id}/restore`,
      headers,
      payload: { filePath: "Main.java", mode: "restore" },
    });
    expect(frozenRes.statusCode).toBe(423);
  });
});
