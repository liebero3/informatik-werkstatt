import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_AGENT_SCOPES, type AgentScope, type SchoolRole } from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

const ROLES: readonly SchoolRole[] = ["system_admin", "school_admin", "teacher", "student"];
const PROFILES = ["interactive-mcp", "gitops-ci", "nightly-daemon", "bug-triage"] as const;
const SCOPES: Readonly<Record<string, readonly AgentScope[]>> = {
  "only the sync": ["templates:sync"],
  "the sync and more": [...ALL_AGENT_SCOPES],
  "everything but the sync": ALL_AGENT_SCOPES.filter((scope) => scope !== "templates:sync"),
};
const COURSE = "2026-27/q1-inf";
const COURSE_LISTS: ReadonlyArray<readonly string[] | null> = [null, [], [COURSE]];

/** Every route for agent keys besides `me` and the sync, with the scope it needs. */
const OTHER_ROUTES: ReadonlyArray<readonly ["GET" | "POST" | "PATCH", string, AgentScope]> = [
  ["GET", "/agent/assignments/1/submissions", "submissions:read"],
  ["POST", "/agent/assignments/1/hints", "hints:draft"],
  ["POST", "/agent/assignments/1/plenum-drafts", "plenum:draft"],
  ["GET", "/agent/assignments/1/analytics", "analytics:read"],
  ["GET", "/agent/bug-reports", "bugs:read"],
  ["GET", "/agent/bug-reports/x", "bugs:read"],
  ["PATCH", "/agent/bug-reports/x/triage", "bugs:triage"],
];

interface Key {
  readonly keyId: string;
  readonly token: string;
}

describe("Agent keys while their owner changes", { timeout: 60_000 }, () => {
  let dir: string;
  let backend: BackendApp;
  let courseId: number;
  let admin: string;
  let users = 0;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-agent-key-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
    await backend.app.ready();
    const schoolId = backend.sessionService.ensureDefaultSchool();
    courseId = write(
      "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, ?, 'Q1', '2026/27')",
      schoolId,
      COURSE,
    );
    admin = addUser("system_admin").session;
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (sql: string, ...values: ReadonlyArray<string | number | null>): number =>
    backend.dbManager.writeTx((db) => Number(db.prepare(sql).run(...values).lastInsertRowid));

  /** Teaches the course, whatever the account is. */
  const addUser = (role: SchoolRole) => {
    users += 1;
    const userId = write(
      "INSERT INTO users (school_id, username, display_name, school_role) VALUES (?, ?, 'Konto', ?)",
      backend.sessionService.ensureDefaultSchool(),
      `konto-${users}`,
      role,
    );
    write(
      "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, 'teacher')",
      courseId,
      userId,
    );
    const session = backend.sessionService.createSession({
      userId,
      authMethod: "lti13",
      deviceKind: "web",
      sharedDevice: false,
    }).accessToken;
    return { userId, session };
  };

  const setRole = (userId: number, role: SchoolRole) =>
    write("UPDATE users SET school_role = ? WHERE id = ?", role, userId);

  const call = async (
    token: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) => {
    const res = await backend.app.inject({
      method,
      url: `/api/v2${url}`,
      headers: { host: "localhost", authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload } : {}),
    });
    return {
      status: res.statusCode,
      code: res.body === "" ? undefined : (res.json() as { code?: string }).code,
      body: res.body,
    };
  };

  const requestKey = (
    session: string,
    scopes: readonly AgentScope[],
    allowedCourses: readonly string[] | null,
    profile: (typeof PROFILES)[number] = "gitops-ci",
  ) =>
    call(session, "POST", "/cockpit/agent-keys", {
      name: "Schlüssel",
      profile,
      scopes: [...scopes],
      expiresInDays: 30,
      allowedCourses: allowedCourses === null ? null : [...allowedCourses],
    });

  const createKey = async (...args: Parameters<typeof requestKey>): Promise<Key> => {
    const res = await requestKey(...args);
    expect(res.status, res.body).toBe(201);
    return JSON.parse(res.body) as Key;
  };

  const me = (token: string) => call(token, "GET", "/agent/me");
  const sync = (token: string, tasks: readonly unknown[] = []) =>
    call(token, "POST", "/agent/courses/sync", { courseSlug: COURSE, tasks: [...tasks], dryRun: true });
  const rotate = (session: string, { keyId }: Key) =>
    call(session, "POST", `/cockpit/agent-keys/${keyId}/rotate`, {});
  const revoke = (session: string, { keyId }: Key) =>
    call(session, "DELETE", `/cockpit/agent-keys/${keyId}`);

  /** The rule: without a teaching account only the sync, and only for courses that are named. */
  const mayHold = (role: SchoolRole, scopes: readonly AgentScope[], courses: readonly string[] | null) =>
    role !== "student" ||
    (scopes.every((scope) => scope === "templates:sync") && courses !== null && courses.length > 0);

  const expectDead = async (key: Key, label: string) => {
    expect((await me(key.token)).status, label).toBe(401);
    expect((await sync(key.token)).status, label).toBe(401);
    for (const [method, url] of OTHER_ROUTES) {
      expect((await call(key.token, method, url)).status, `${label} ${url}`).toBe(401);
    }
  };

  it("can only be created as they may be used, whatever the profile", async () => {
    for (const role of ROLES) {
      const { session } = addUser(role);
      for (const profile of PROFILES) {
        for (const [name, scopes] of Object.entries(SCOPES)) {
          for (const courses of COURSE_LISTS) {
            const res = await requestKey(session, scopes, courses, profile);
            expect(res.status, `${role} ${profile} ${name} ${JSON.stringify(courses)}`).toBe(
              mayHold(role, scopes, courses) ? 201 : 403,
            );
          }
        }
      }
    }
  });

  it.each(ROLES.flatMap((before) => ROLES.map((after) => [before, after] as const)))(
    "follow the rule when a %s becomes a %s",
    async (before, after) => {
      for (const [name, scopes] of Object.entries(SCOPES)) {
        for (const courses of COURSE_LISTS) {
          if (!mayHold(before, scopes, courses)) {
            continue;
          }
          const label = `${name} ${JSON.stringify(courses)}`;
          const { userId, session } = addUser(before);
          const key = await createKey(session, scopes, courses);
          setRole(userId, after);

          if (mayHold(after, scopes, courses)) {
            expect((await me(key.token)).status, label).toBe(200);
            const synced = await sync(key.token);
            expect([synced.status, synced.code], label).toEqual(
              !scopes.includes("templates:sync")
                ? [403, "insufficient_scope"]
                : courses?.length === 0
                  ? [403, "course_not_allowed"]
                  : [200, undefined],
            );
            for (const [method, url, scope] of OTHER_ROUTES) {
              const res = await call(key.token, method, url);
              expect(res.status, `${label} ${url}`).not.toBe(401);
              expect(res.code === "insufficient_scope", `${label} ${url}`).toBe(
                !scopes.includes(scope),
              );
            }
            const rotated = await rotate(session, key);
            expect(rotated.status, label).toBe(200);
            expect((await me((JSON.parse(rotated.body) as Key).token)).status, label).toBe(200);
          } else {
            await expectDead(key, label);
            // Neither the owner nor an administrator gets a new token for it.
            expect((await rotate(session, key)).status, label).toBe(404);
            expect((await rotate(admin, key)).status, label).toBe(404);
          }

          expect((await revoke(session, key)).status, label).toBe(204);
          await expectDead(key, label);
          setRole(userId, before);
          expect((await me(key.token)).status, label).toBe(401);
          expect((await rotate(session, key)).status, label).toBe(404);
        }
      }
    },
  );

  it("stop with a locked account and can still be revoked", async () => {
    const { userId, session } = addUser("teacher");
    const key = await createKey(session, SCOPES["the sync and more"]!, null);
    write("UPDATE users SET is_locked = 1 WHERE id = ?", userId);
    await expectDead(key, "locked");
    expect((await rotate(admin, key)).status).toBe(404);
    expect((await revoke(admin, key)).status).toBe(204);
    write("UPDATE users SET is_locked = 0 WHERE id = ?", userId);
    await expectDead(key, "unlocked again, but revoked");
  });

  it("vanish with a deleted account", async () => {
    const { userId, session } = addUser("teacher");
    const key = await createKey(session, SCOPES["the sync and more"]!, null);
    write("DELETE FROM users WHERE id = ?", userId);
    await expectDead(key, "deleted");
    expect((await rotate(admin, key)).status).toBe(404);
    expect((await revoke(admin, key)).status).toBe(404);
  });

  it("cannot be rotated once expired, but still revoked", async () => {
    const { session } = addUser("teacher");
    const key = await createKey(session, SCOPES["only the sync"]!, null);
    write("UPDATE agent_keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE public_id = ?", key.keyId);
    await expectDead(key, "expired");
    expect((await rotate(session, key)).status).toBe(404);
    expect((await revoke(session, key)).status).toBe(204);
  });

  it.each(["teacher", "student"] as const)(
    "reach no course after the course role of a %s is gone",
    async (role) => {
      const { userId, session } = addUser(role);
      const key = await createKey(session, SCOPES["only the sync"]!, [COURSE]);
      for (const change of [
        "UPDATE course_memberships SET role = 'student' WHERE user_id = ?",
        "UPDATE course_memberships SET role = 'tutor' WHERE user_id = ?",
        "DELETE FROM course_memberships WHERE user_id = ?",
      ]) {
        write(change, userId);
        expect(await sync(key.token), change).toMatchObject({ status: 403, code: "forbidden" });
      }
      expect((await revoke(session, key)).status).toBe(204);
    },
  );

  it.each(["null", "{}", `"${COURSE}"`, "7", "true", "[]", "[null, 7]", '[""]'])(
    "allow nothing if a list in the database is broken: %s",
    async (broken) => {
      for (const role of ["teacher", "student"] as const) {
        const { session } = addUser(role);
        const key = await createKey(session, SCOPES["only the sync"]!, [COURSE]);
        write("UPDATE agent_keys SET allowed_courses_json = ? WHERE public_id = ?", broken, key.keyId);
        const isDead = role === "student";
        expect((await me(key.token)).status, role).toBe(isDead ? 401 : 200);
        expect(await sync(key.token), role).toMatchObject(
          isDead ? { status: 401 } : { status: 403, code: "course_not_allowed" },
        );
        expect((await rotate(session, key)).status, role).toBe(isDead ? 404 : 200);
        expect((await revoke(session, key)).status, role).toBe(204);
      }

      const { session } = addUser("teacher");
      const key = await createKey(session, SCOPES["only the sync"]!, null);
      write("UPDATE agent_keys SET allowed_namespaces_json = ? WHERE public_id = ?", broken, key.keyId);
      const task = {
        position: 1,
        blockId: "b",
        manifest: {
          slug: "q1/a",
          title: "A",
          module: "python",
          visibility: "department",
          pedagogy: { layer: "core", preset: "practice" },
          files: { starterDir: "starter" },
        },
        files: [],
      };
      expect((await sync(key.token, [task])).body).toContain("namespace_not_allowed");
    },
  );

  it("cannot hold a list that is no JSON at all", async () => {
    const { session } = addUser("teacher");
    const key = await createKey(session, SCOPES["only the sync"]!, null);
    expect(() =>
      write("UPDATE agent_keys SET allowed_courses_json = '[\"a' WHERE public_id = ?", key.keyId),
    ).toThrow(/CHECK constraint/);
  });
});
