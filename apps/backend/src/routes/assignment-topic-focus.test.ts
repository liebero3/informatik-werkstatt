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
  ModuleKind,
  WorkspaceDetail,
  WorkspaceSummary,
} from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

describe("Course assignment topic focus (allowedModules) & exam priority (#162)", () => {
  let dir: string;
  let backend: BackendApp;
  let teacher: Account;
  let student: Account;
  let courseId: number;

  const login = async (username: string, role: "teacher" | "student"): Promise<Account> => {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username, displayName: username, role },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { accessToken: string; principal: { userId: string } };
    return {
      userId: Number(body.principal.userId),
      headers: { host: "localhost", authorization: `Bearer ${body.accessToken}` },
    };
  };

  const enroll = (account: Account, role: string) => {
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role, source) VALUES (?, ?, ?, 'manual')",
      ).run(courseId, account.userId, role);
    });
  };

  const call = (
    account: Account,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) =>
    backend.app.inject({
      method,
      url: `/api/v2${url}`,
      headers: account.headers,
      ...(payload !== undefined ? { payload } : {}),
    });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-topic-focus-"));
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
    student = await login("lernende", "student");
    const course = await call(teacher, "POST", "/courses", {
      slug: "2026-27/q1-fokus",
      title: "Q1 Themen-Fokus",
      schoolYear: "2026/27",
    });
    expect(course.statusCode).toBe(201);
    courseId = Number((course.json() as { id: string }).id);
    enroll(student, "student");
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults course assignments to [moduleKind], persists extra modules in config_json, and omits allowedModules on free workspaces", async () => {
    const createdRes = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1/java-only",
      title: "Nur Java",
      moduleKind: "java",
    });
    expect(createdRes.statusCode).toBe(201);
    const summary = createdRes.json() as AssignmentSummary;
    expect(summary.allowedModules).toEqual(["java"]);

    // Default single-module focus is not stored redundantly in config_json.
    const rawConfigBefore = backend.dbManager.read(
      (db) =>
        (
          db.prepare("SELECT config_json FROM assignments WHERE id = ?").get(Number(summary.id)) as {
            config_json: string;
          }
        ).config_json,
    );
    expect(JSON.parse(rawConfigBefore)).not.toHaveProperty("allowedModules");

    // Opening the assignment returns allowedModules: ["java"] on workspace detail & list.
    const openedRes = await call(student, "POST", `/assignments/${summary.id}/open`);
    expect(openedRes.statusCode).toBe(201);
    const ws = openedRes.json() as WorkspaceDetail;
    expect(ws.allowedModules).toEqual(["java"]);

    const listWs = (await call(student, "GET", "/workspaces")).json() as WorkspaceSummary[];
    expect(listWs.find((item) => item.id === ws.id)?.allowedModules).toEqual(["java"]);

    // Teacher adds + SQL via PATCH (deduplicated, primary always included first).
    const detailBefore = (await call(teacher, "GET", `/assignments/${summary.id}`)).json() as AssignmentDetail;
    const patchedRes = await call(teacher, "PATCH", `/assignments/${summary.id}`, {
      expectedUpdatedAt: detailBefore.updatedAt,
      allowedModules: ["sql", "sql"],
    });
    expect(patchedRes.statusCode).toBe(200);
    const detailAfter = patchedRes.json() as AssignmentDetail;
    expect(detailAfter.allowedModules).toEqual(["java", "sql"]);

    // Stored cleanly inside config_json without any DB migration.
    const rawConfigAfter = backend.dbManager.read(
      (db) =>
        (
          db.prepare("SELECT config_json FROM assignments WHERE id = ?").get(Number(summary.id)) as {
            config_json: string;
          }
        ).config_json,
    );
    expect(JSON.parse(rawConfigAfter)).toMatchObject({ allowedModules: ["java", "sql"] });

    // Learner workspace immediately reflects updated allowedModules on GET /workspaces/:id and snapshot restore.
    const wsAfter = (await call(student, "GET", `/workspaces/${ws.id}`)).json() as WorkspaceDetail;
    expect(wsAfter.allowedModules).toEqual(["java", "sql"]);

    const snaps = (await call(student, "GET", `/workspaces/${ws.id}/snapshots`)).json() as {
      snapshots: { id: string }[];
    };
    const restored = (
      await call(student, "POST", `/workspaces/${ws.id}/snapshots/${snaps.snapshots[0]!.id}/restore`, {})
    ).json() as { workspace: WorkspaceDetail };
    expect(restored.workspace.allowedModules).toEqual(["java", "sql"]);

    // Removing + SQL resets back to default ["java"] and cleans config_json.
    const resetRes = await call(teacher, "PATCH", `/assignments/${summary.id}`, {
      expectedUpdatedAt: detailAfter.updatedAt,
      allowedModules: ["java"],
    });
    expect(resetRes.statusCode).toBe(200);
    expect((resetRes.json() as AssignmentDetail).allowedModules).toEqual(["java"]);
    const rawConfigReset = backend.dbManager.read(
      (db) =>
        (
          db.prepare("SELECT config_json FROM assignments WHERE id = ?").get(Number(summary.id)) as {
            config_json: string;
          }
        ).config_json,
    );
    expect(JSON.parse(rawConfigReset)).not.toHaveProperty("allowedModules");

    // Free workspaces (without course assignment) omit allowedModules.
    const freeRes = await call(student, "POST", "/workspaces", {
      title: "Freies Projekt",
      moduleKind: "python",
    });
    expect(freeRes.statusCode).toBe(201);
    expect(freeRes.json() as WorkspaceDetail).not.toHaveProperty("allowedModules");
  });

  it("rejects invalid allowedModules values on assignment create & update", async () => {
    const badCreate = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1/invalid-mod",
      title: "Ungültig",
      moduleKind: "java",
      allowedModules: ["cobol"],
    });
    expect(badCreate.statusCode).toBe(400);

    const okCreate = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1/valid-mod",
      title: "Gültig",
      moduleKind: "java",
      allowedModules: ["sql", "java"],
    });
    expect(okCreate.statusCode).toBe(201);
    const created = okCreate.json() as AssignmentSummary;
    expect(created.allowedModules).toEqual(["java", "sql"]);

    const detail = (await call(teacher, "GET", `/assignments/${created.id}`)).json() as AssignmentDetail;
    const badPatch = await call(teacher, "PATCH", `/assignments/${created.id}`, {
      expectedUpdatedAt: detail.updatedAt,
      allowedModules: ["fortran"],
    });
    expect(badPatch.statusCode).toBe(400);
  });

  it("preserves extra allowedModules on moduleKind switch before workspaces exist", async () => {
    const created = (
      await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1/switch-kind",
        title: "Modulwechsel",
        moduleKind: "java",
        allowedModules: ["java", "sql"],
      })
    ).json() as AssignmentSummary;
    const detail = (await call(teacher, "GET", `/assignments/${created.id}`)).json() as AssignmentDetail;
    const switched = await call(teacher, "PATCH", `/assignments/${created.id}`, {
      expectedUpdatedAt: detail.updatedAt,
      moduleKind: "python",
    });
    expect(switched.statusCode).toBe(200);
    expect((switched.json() as AssignmentDetail).allowedModules).toEqual(["python", "sql"]);
  });

  it("enforces exam priority: exam workspaces only expose their own module even when extra modules are stored", async () => {
    const created = (
      await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1/java-sql-klausur",
        title: "Java+SQL Klausur",
        moduleKind: "java",
        allowedModules: ["java", "sql"],
        preset: "exam",
      })
    ).json() as AssignmentSummary;

    // Teacher detail keeps stored allowedModules (so switching back to practice retains it).
    const detail = (await call(teacher, "GET", `/assignments/${created.id}`)).json() as AssignmentDetail;
    expect(detail.allowedModules).toEqual(["java", "sql"]);

    // Learner workspace strictly restricts allowedModules to [moduleKind] in exam preset!
    const ws = (await call(student, "POST", `/assignments/${created.id}/open`)).json() as WorkspaceDetail;
    expect(ws.preset).toBe("exam");
    expect(ws.allowedModules).toEqual(["java"]);

    // Changing allowedModules while learners write an in-progress exam is refused (409).
    const blockedPatch = await call(teacher, "PATCH", `/assignments/${created.id}`, {
      expectedUpdatedAt: detail.updatedAt,
      allowedModules: ["java", "python"],
    });
    expect(blockedPatch.statusCode).toBe(409);
    expect((blockedPatch.json() as ApiError).code).toBe("assignment_exam_running");
  });

  it("syncs allowedModules via POST /api/v2/agent/courses/sync and detects cockpit conflicts", async () => {
    const keyRes = await call(teacher, "POST", "/cockpit/agent-keys", {
      name: "Topic Focus Sync",
      profile: "gitops-ci",
      scopes: ["templates:sync"],
      expiresInDays: 30,
    });
    expect(keyRes.statusCode).toBe(201);
    const agentToken = (keyRes.json() as { token: string }).token;

    const sendSync = (body: CourseSyncRequest) =>
      backend.app.inject({
        method: "POST",
        url: "/api/v2/agent/courses/sync",
        headers: {
          host: "localhost",
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
        },
        payload: JSON.stringify(body),
      });

    const makeRequest = (
      allowedModules?: ModuleKind[],
      extra: Partial<CourseSyncRequest> = {},
    ): CourseSyncRequest => ({
      courseSlug: "2026-27/q1-fokus",
      tasks: [
        {
          position: 1,
          blockId: "block-1",
          instructionsMarkdown: "Löse mit Java und SQL.",
          files: [{ path: "starter/Main.java", content: "public class Main {}\n" }],
          manifest: {
            slug: "q1/synced-java-sql",
            title: "Java + SQL Sync",
            module: "java",
            ...(allowedModules !== undefined ? { allowedModules } : {}),
            visibility: "department",
            pedagogy: { layer: "core", preset: "practice" },
            files: { starterDir: "starter" },
          },
        },
      ],
      dryRun: false,
      ...extra,
    });

    // 1. Initial sync creates assignment with normalized ["java", "sql"].
    const firstRes = await sendSync(makeRequest(["sql"]));
    expect(firstRes.statusCode, firstRes.body).toBe(200);
    expect((firstRes.json() as CourseSyncResponse).tasks[0]!.action).toBe("created");

    const assignments1 = (
      await call(teacher, "GET", `/courses/${courseId}/assignments`)
    ).json() as AssignmentSummary[];
    const syncedAssign = assignments1.find((a) => a.slug === "q1/synced-java-sql")!;
    expect(syncedAssign.allowedModules).toEqual(["java", "sql"]);

    // 2. Teacher edits allowedModules in Cockpit -> next sync without overwrite triggers 409 conflict.
    const beforeCockpit = (
      await call(teacher, "GET", `/assignments/${syncedAssign.id}`)
    ).json() as AssignmentDetail;
    const editedInCockpit = await call(teacher, "PATCH", `/assignments/${syncedAssign.id}`, {
      expectedUpdatedAt: beforeCockpit.updatedAt,
      allowedModules: ["java", "python"],
    });
    expect(editedInCockpit.statusCode).toBe(200);

    const conflictRes = await sendSync(makeRequest(["java", "web"]));
    expect(conflictRes.statusCode).toBe(409);
    const problems = (
      (conflictRes.json() as ApiError).details as { problems: CourseSyncProblem[] }
    ).problems;
    expect(problems[0]!.code).toBe("assignment_changed_in_cockpit");
    expect(problems[0]!.message).toContain("Erlaubte Werkstätten");

    // 3. With overwrite: true, sync updates to ["java", "web"].
    const overwriteRes = await sendSync(makeRequest(["java", "web"], { overwrite: true }));
    expect(overwriteRes.statusCode).toBe(200);
    const afterOverwrite = (
      await call(teacher, "GET", `/assignments/${syncedAssign.id}`)
    ).json() as AssignmentDetail;
    expect(afterOverwrite.allowedModules).toEqual(["java", "web"]);

    // 4. Removing allowedModules from previously synced manifest resets back to default ["java"].
    const resetSyncRes = await sendSync(makeRequest(undefined));
    expect(resetSyncRes.statusCode).toBe(200);
    const afterReset = (
      await call(teacher, "GET", `/assignments/${syncedAssign.id}`)
    ).json() as AssignmentDetail;
    expect(afterReset.allowedModules).toEqual(["java"]);
  });
});
