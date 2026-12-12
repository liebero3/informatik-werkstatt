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

    // 8. Delete unlocked second file -> 200.
    const deleteRes = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/workspaces/${ws.id}/files/${createdBody.file.id}`,
      headers,
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json().deletedFileId).toBe(createdBody.file.id);
    expect(deleteRes.json().fileCount).toBe(1);

    // 9. Enforce max 32 files per workspace.
    for (let i = 2; i <= 32; i += 1) {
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
});
