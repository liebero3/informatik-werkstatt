import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";

function makeTempConfig(
  overrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-prefs-test-"));
  const base = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_LOG_LEVEL: "silent",
  });
  return {
    dir,
    config: {
      ...base,
      ...overrides,
    },
  };
}

describe("PATCH /api/v2/auth/preferences & GET /api/v2/auth/me hydration", () => {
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

  async function setupBackend(overrides: Partial<BackendConfig> = {}): Promise<BackendApp> {
    const { config, dir } = makeTempConfig(overrides);
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();
    return backend;
  }

  it("rejects unauthenticated PATCH requests with 401", async () => {
    const backend = await setupBackend();
    const res = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: { host: "localhost" },
      payload: { editorFontSizePx: 18 },
    });
    expect(res.statusCode).toBe(401);
  });

  it("persists partial updates via Bearer auth, preserves unrelated app_state_json keys, and hydrates via /auth/me", async () => {
    const backend = await setupBackend();
    const userId = backend.sessionService.ensureDemoUser({
      username: "grace.hopper",
      schoolRole: "student",
      displayName: "Grace Hopper",
    });

    // Seed an unrelated app_state_json key to verify safe merge.
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE users SET app_state_json = ? WHERE id = ?").run(
        JSON.stringify({ onboardingSeen: true }),
        userId,
      );
    }, "test:seed-app-state");

    const session = backend.sessionService.createSession({
      userId,
      authMethod: "password",
      sharedDevice: false,
      deviceKind: "web",
    });

    // Initially /auth/me has no uiPreferences.
    const meBefore = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${session.accessToken}`,
      },
    });
    expect(meBefore.statusCode).toBe(200);
    expect(meBefore.json().preferences).toBeUndefined();

    // First partial PATCH.
    const patch1 = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${session.accessToken}`,
      },
      payload: {
        theme: "dark",
        editorFontSizePx: 18,
        editorWordWrap: true,
      },
    });
    expect(patch1.statusCode).toBe(200);
    expect(patch1.json()).toEqual({
      preferences: {
        theme: "dark",
        editorFontSizePx: 18,
        editorWordWrap: true,
      },
    });

    // Second partial PATCH merges cleanly without erasing previous fields.
    const patch2 = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${session.accessToken}`,
      },
      payload: {
        profile: "workshop",
        editorTabSize: 4,
      },
    });
    expect(patch2.statusCode).toBe(200);
    expect(patch2.json()).toEqual({
      preferences: {
        theme: "dark",
        profile: "workshop",
        editorFontSizePx: 18,
        editorWordWrap: true,
        editorTabSize: 4,
      },
    });

    // Verify /auth/me hydrates the merged preferences.
    const meAfter = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${session.accessToken}`,
      },
    });
    expect(meAfter.statusCode).toBe(200);
    expect(meAfter.json().preferences).toEqual({
      theme: "dark",
      profile: "workshop",
      editorFontSizePx: 18,
      editorWordWrap: true,
      editorTabSize: 4,
    });

    // Verify unrelated app_state_json keys were preserved.
    const rawRow = backend.dbManager.read((db) => {
      return db
        .prepare("SELECT app_state_json FROM users WHERE id = ?")
        .get(userId) as { app_state_json: string };
    });
    expect(JSON.parse(rawRow.app_state_json)).toEqual({
      onboardingSeen: true,
      uiPreferences: {
        theme: "dark",
        profile: "workshop",
        editorFontSizePx: 18,
        editorWordWrap: true,
        editorTabSize: 4,
      },
    });
  });

  it("enforces CSRF for cookie-authenticated PATCH requests", async () => {
    const backend = await setupBackend();
    const userId = backend.sessionService.ensureDemoUser({
      username: "alan.turing",
      schoolRole: "teacher",
      displayName: "Alan Turing",
    });
    const session = backend.sessionService.createSession({
      userId,
      authMethod: "password",
      sharedDevice: false,
      deviceKind: "web",
    });

    const missingCsrf = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        cookie: `${SESSION_COOKIE_NAME}=${session.accessToken}`,
      },
      payload: { editorFontSizePx: 20 },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const withCsrf = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        cookie: `${SESSION_COOKIE_NAME}=${session.accessToken}`,
        "x-csrf-token": session.csrfToken,
      },
      payload: { editorFontSizePx: 20, editorTabSize: 2 },
    });
    expect(withCsrf.statusCode).toBe(200);
    expect(withCsrf.json().preferences).toEqual({
      editorFontSizePx: 20,
      editorTabSize: 2,
    });
  });

  it("strictly validates bounds and rejects unknown properties", async () => {
    const backend = await setupBackend();
    const userId = backend.sessionService.ensureDemoUser({
      username: "ada.byron",
      schoolRole: "student",
    });
    const session = backend.sessionService.createSession({
      userId,
      authMethod: "password",
      sharedDevice: false,
    });

    const invalidPayloads = [
      { editorFontSizePx: 99 },
      { editorFontSizePx: 11 },
      { editorFontSizePx: 14.5 },
      { editorTabSize: 3 },
      { theme: "neon-rainbow" },
      { profile: "admin" },
      { editorFontSizePx: 16, unknownExtraField: true },
    ];

    for (const payload of invalidPayloads) {
      const res = await backend.app.inject({
        method: "PATCH",
        url: "/api/v2/auth/preferences",
        headers: {
          host: "localhost",
          authorization: `Bearer ${session.accessToken}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("forbids persistence on sharedDevice sessions (0 DB writes) and omits preferences in /auth/me", async () => {
    const backend = await setupBackend();
    const userId = backend.sessionService.ensureDemoUser({
      username: "shared.student",
      schoolRole: "student",
    });

    // Pre-existing preferences stored from a personal device.
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE users SET app_state_json = ? WHERE id = ?").run(
        JSON.stringify({ uiPreferences: { theme: "dark", editorFontSizePx: 20 } }),
        userId,
      );
    }, "test:seed-prefs");

    const sharedSession = backend.sessionService.createSession({
      userId,
      authMethod: "qr_card",
      sharedDevice: true,
      deviceKind: "ipad_native",
    });

    const patchRes = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${sharedSession.accessToken}`,
      },
      payload: { editorFontSizePx: 12 },
    });
    expect(patchRes.statusCode).toBe(403);
    expect(patchRes.json().code).toBe("shared_device_persistence_forbidden");

    // Verify DB was NOT modified.
    const row = backend.dbManager.read((db) => {
      return db
        .prepare("SELECT app_state_json FROM users WHERE id = ?")
        .get(userId) as { app_state_json: string };
    });
    expect(JSON.parse(row.app_state_json)).toEqual({
      uiPreferences: { theme: "dark", editorFontSizePx: 20 },
    });

    // Shared device /auth/me must NOT hydrate personal preferences.
    const meRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${sharedSession.accessToken}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().preferences).toBeUndefined();
  });

  it("forbids persistence in exam_only sessions and enforces the 4096-byte app_state_json cap", async () => {
    const backend = await setupBackend();
    const userId = backend.sessionService.ensureDemoUser({
      username: "exam.student",
      schoolRole: "student",
    });

    const examSession = backend.sessionService.createSession({
      userId,
      authMethod: "password",
      sharedDevice: false,
      sessionScope: { kind: "exam_only", examAttemptId: "42" },
    });

    const examRes = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${examSession.accessToken}`,
      },
      payload: { editorFontSizePx: 16 },
    });
    expect(examRes.statusCode).toBe(403);
    expect(examRes.json().code).toBe("exam_mode_persistence_forbidden");
    const objection = await backend.app.inject({
      method: "PUT",
      url: "/api/v2/auth/ai-feedback",
      headers: {
        host: "localhost",
        authorization: `Bearer ${examSession.accessToken}`,
      },
      payload: { optOut: true },
    });
    expect(objection.statusCode).toBe(403);
    expect(objection.json().code).toBe("exam_mode_persistence_forbidden");

    // Seed an oversized unrelated payload to trigger the 4096-byte cap.
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE users SET app_state_json = ? WHERE id = ?").run(
        JSON.stringify({ padding: "x".repeat(4080) }),
        userId,
      );
    }, "test:seed-oversized");

    const normalSession = backend.sessionService.createSession({
      userId,
      authMethod: "password",
      sharedDevice: false,
    });

    const capRes = await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${normalSession.accessToken}`,
      },
      payload: { theme: "dark", editorFontSizePx: 16 },
    });
    expect(capRes.statusCode).toBe(413);
    expect(capRes.json().code).toBe("app_state_too_large");
  });

  it("isolates persisted preferences between distinct users", async () => {
    const backend = await setupBackend();
    const userA = backend.sessionService.ensureDemoUser({
      username: "student.a",
      schoolRole: "student",
    });
    const userB = backend.sessionService.ensureDemoUser({
      username: "student.b",
      schoolRole: "student",
    });

    const sessionA = backend.sessionService.createSession({
      userId: userA,
      authMethod: "password",
      sharedDevice: false,
    });
    const sessionB = backend.sessionService.createSession({
      userId: userB,
      authMethod: "password",
      sharedDevice: false,
    });

    await backend.app.inject({
      method: "PATCH",
      url: "/api/v2/auth/preferences",
      headers: {
        host: "localhost",
        authorization: `Bearer ${sessionA.accessToken}`,
      },
      payload: { theme: "hc-dark", editorFontSizePx: 22 },
    });

    const meB = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${sessionB.accessToken}`,
      },
    });
    expect(meB.statusCode).toBe(200);
    expect(meB.json().preferences).toBeUndefined();
  });
});
