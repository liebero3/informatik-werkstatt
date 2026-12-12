import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import { CasBlobStore } from "../storage/cas-blob-store.js";
import { seedDevPreviewDatabase } from "./seed-demo.js";
import {
  assertDevPreviewAllowed,
  buildDevPreviewConfig,
  createDevPreviewServer,
} from "./preview-server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeStaticWebDir(): string {
  const dir = makeTempDir("oide-preview-web-");
  writeFileSync(path.join(dir, "ide.html"), "<!doctype html><title>IDE</title>", "utf8");
  writeFileSync(path.join(dir, "control.html"), "<!doctype html><title>Control</title>", "utf8");
  writeFileSync(path.join(dir, "embed.html"), "<!doctype html><title>Embed</title>", "utf8");
  writeFileSync(path.join(dir, "sandbox.html"), "<!doctype html><title>Sandbox</title>", "utf8");
  writeFileSync(path.join(dir, "loader.js"), "console.log('loader');", "utf8");
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(path.join(dir, "assets", "app.js"), "console.log('app');", "utf8");
  writeFileSync(path.join(dir, "assets", "app.js.map"), "{}", "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Dev-Preview Seeder & Launcher", () => {
  it("refuses seeding when NODE_ENV === 'production' or allowDevSeed !== true", async () => {
    const dataDir = makeTempDir("oide-seed-guard-");
    const dbManager = new DatabaseManager({ dbPath: path.join(dataDir, "onlineide.db") });
    dbManager.migrate();
    const casStore = new CasBlobStore({ dataDir, dbManager });

    try {
      await expect(seedDevPreviewDatabase(dbManager, casStore)).rejects.toThrow(
        /allowDevSeed/i,
      );
      await expect(
        seedDevPreviewDatabase(dbManager, casStore, { allowDevSeed: false }),
      ).rejects.toThrow(/allowDevSeed/i);

      const prevNodeEnv = process.env["NODE_ENV"];
      process.env["NODE_ENV"] = "production";
      try {
        await expect(
          seedDevPreviewDatabase(dbManager, casStore, { allowDevSeed: true }),
        ).rejects.toThrow(/production/i);
      } finally {
        if (prevNodeEnv === undefined) {
          delete process.env["NODE_ENV"];
        } else {
          process.env["NODE_ENV"] = prevNodeEnv;
        }
      }
    } finally {
      dbManager.close();
    }
  });

  it("refuses preview server startup unless NODE_ENV !== 'production' and OIDE_DEV_AUTH === '1'", () => {
    expect(() =>
      assertDevPreviewAllowed({ NODE_ENV: "production", OIDE_DEV_AUTH: "1" }),
    ).toThrow(/production/i);
    expect(() =>
      assertDevPreviewAllowed({ NODE_ENV: "development", OIDE_DEV_AUTH: "0" }),
    ).toThrow(/OIDE_DEV_AUTH/i);
    expect(() =>
      assertDevPreviewAllowed({ NODE_ENV: "development" }),
    ).toThrow(/OIDE_DEV_AUTH/i);
    expect(() =>
      buildDevPreviewConfig({ NODE_ENV: "development", OIDE_DEV_AUTH: "1" }),
    ).not.toThrow();
  });

  it("seeds realistic demo data idempotently and passes PRAGMA foreign_key_check", async () => {
    const dataDir = makeTempDir("oide-seed-idempotent-");
    const dbManager = new DatabaseManager({ dbPath: path.join(dataDir, "onlineide.db") });
    dbManager.migrate();
    const casStore = new CasBlobStore({ dataDir, dbManager });

    try {
      const first = await seedDevPreviewDatabase(dbManager, casStore, {
        allowDevSeed: true,
      });
      const second = await seedDevPreviewDatabase(dbManager, casStore, {
        allowDevSeed: true,
      });

      expect(second).toEqual(first);
      expect(first.schoolSlug).toBe("luisen-dev");
      expect(first.exam.startCode).toBe("DEMO26");
      expect(first.exam.state).toBe("preparing");

      const counts = dbManager.read((db) => {
        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        const schoolCount = (
          db.prepare("SELECT COUNT(*) AS c FROM schools").get() as { c: number }
        ).c;
        const luisenSchool = db
          .prepare("SELECT slug, name FROM schools WHERE slug = 'luisen-dev'")
          .get() as { slug: string; name: string } | undefined;
        const userCount = (
          db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }
        ).c;
        const courseCount = (
          db.prepare("SELECT COUNT(*) AS c FROM courses").get() as { c: number }
        ).c;
        const membershipCount = (
          db.prepare("SELECT COUNT(*) AS c FROM course_memberships").get() as { c: number }
        ).c;
        const assignmentCount = (
          db.prepare("SELECT COUNT(*) AS c FROM assignments").get() as { c: number }
        ).c;
        const workspaceCount = (
          db.prepare("SELECT COUNT(*) AS c FROM workspaces").get() as { c: number }
        ).c;
        const fileCount = (
          db.prepare("SELECT COUNT(*) AS c FROM workspace_files").get() as { c: number }
        ).c;
        const examCount = (
          db.prepare("SELECT COUNT(*) AS c FROM exams").get() as { c: number }
        ).c;
        const benWs = db
          .prepare("SELECT showcase_opt_out FROM workspaces WHERE id = ?")
          .get(first.workspaces.benQueueId) as { showcase_opt_out: number };
        const annaWs = db
          .prepare("SELECT showcase_opt_out FROM workspaces WHERE id = ?")
          .get(first.workspaces.annaQueueId) as { showcase_opt_out: number };

        return {
          fkViolations,
          schoolCount,
          luisenSchool,
          userCount,
          courseCount,
          membershipCount,
          assignmentCount,
          workspaceCount,
          fileCount,
          examCount,
          benOptOut: benWs.showcase_opt_out,
          annaOptOut: annaWs.showcase_opt_out,
        };
      });

      expect(counts.fkViolations).toHaveLength(0);
      expect(counts.schoolCount).toBe(2);
      expect(counts.luisenSchool).toEqual({
        slug: "luisen-dev",
        name: "Luisen-Gymnasium (Dev Preview)",
      });
      expect(counts.userCount).toBe(6);
      expect(counts.courseCount).toBe(3);
      expect(counts.membershipCount).toBe(18);
      expect(counts.assignmentCount).toBe(5);
      expect(counts.workspaceCount).toBe(5);
      expect(counts.fileCount).toBe(5);
      expect(counts.examCount).toBe(1);
      expect(counts.benOptOut).toBe(1);
      expect(counts.annaOptOut).toBe(0);
    } finally {
      dbManager.close();
    }
  });

  it("serves all preview surfaces and APIs over a single Tailscale host+port with blind grading & beamer opt-out", async () => {
    const dataDir = makeTempDir("oide-preview-smoke-");
    const staticWebDir = makeFakeStaticWebDir();
    const tailscaleHost = "100.64.10.20:5580";

    const instance = await createDevPreviewServer({
      NODE_ENV: "test",
      OIDE_DEV_AUTH: "1",
      OIDE_PREVIEW_HOST: "127.0.0.1",
      OIDE_PREVIEW_PORT: "5580",
      OIDE_PREVIEW_DATA_DIR: dataDir,
      OIDE_STATIC_WEB_DIR: staticWebDir,
      OIDE_PUBLIC_ORIGIN: `http://${tailscaleHost}`,
      OIDE_LOG_LEVEL: "silent",
    });

    try {
      const { app } = instance.backend;
      const { seedSummary } = instance;
      const hostHeaders = { host: tailscaleHost };

      // 1. Health & all static zone entrypoints on single Tailscale host+port
      for (const route of [
        "/health/live",
        "/app",
        "/cockpit",
        "/beamer",
        "/e/sql",
        "/sandbox.html",
        "/assets/app.js",
      ]) {
        const res = await app.inject({
          method: "GET",
          url: route,
          headers: hostHeaders,
        });
        expect(res.statusCode, `GET ${route} should return 200`).toBe(200);
      }

      // Source maps must remain strictly hidden (404)
      const mapRes = await app.inject({
        method: "GET",
        url: "/assets/app.js.map",
        headers: hostHeaders,
      });
      expect(mapRes.statusCode).toBe(404);

      // 2. Dev-Login as teacher
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeaders,
        payload: {
          username: "lehrkraft@preview.local",
          role: "teacher",
          displayName: "Frau Informatik",
        },
      });
      expect(loginRes.statusCode).toBe(200);
      const loginBody = loginRes.json() as {
        accessToken: string;
        principal: { userId: string; schoolRole: string };
      };
      expect(loginBody.principal.userId).toBe(String(seedSummary.users.teacherId));
      expect(loginBody.principal.schoolRole).toBe("teacher");

      const authHeaders = {
        ...hostHeaders,
        authorization: `Bearer ${loginBody.accessToken}`,
      };

      // 3. Blind SpeedGrader submissions: anonymized "Abgabe #N" and 0 student PII
      const q1CourseId = seedSummary.courses.q1Q2InformatikId;
      const submissionsRes = await app.inject({
        method: "GET",
        url: `/api/v2/courses/${q1CourseId}/submissions?blind=1`,
        headers: authHeaders,
      });
      expect(submissionsRes.statusCode).toBe(200);
      const rawSubmissionsBody = submissionsRes.body;
      expect(rawSubmissionsBody).toContain("Abgabe #");
      expect(rawSubmissionsBody).not.toContain("anna@preview.local");
      expect(rawSubmissionsBody).not.toContain("ben@preview.local");
      expect(rawSubmissionsBody).not.toContain("clara@preview.local");
      expect(rawSubmissionsBody).not.toContain("Anna A.");
      expect(rawSubmissionsBody).not.toContain("Ben B.");
      expect(rawSubmissionsBody).not.toContain("Clara C.");

      // 4. Beamer candidates: excludes Ben's `// nicht zeigen` workspace
      const beamerRes = await app.inject({
        method: "GET",
        url: `/api/v2/courses/${q1CourseId}/beamer-candidates`,
        headers: authHeaders,
      });
      expect(beamerRes.statusCode).toBe(200);
      const candidates = beamerRes.json() as Array<{ workspaceId: string }>;
      const candidateIds = candidates.map((c) => c.workspaceId);

      expect(candidateIds).toContain(String(seedSummary.workspaces.annaQueueId));
      expect(candidateIds).toContain(String(seedSummary.workspaces.claraInstahubId));
      expect(candidateIds).not.toContain(String(seedSummary.workspaces.benQueueId));

      // 5. 1-click UI Dev-Login accounts (`demo-teacher` & `demo-student`) see all 3 seeded courses
      const demoTeacherLogin = await app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeaders,
        payload: {
          username: "demo-teacher",
          role: "teacher",
        },
      });
      expect(demoTeacherLogin.statusCode).toBe(200);
      const demoTeacherToken = (demoTeacherLogin.json() as { accessToken: string }).accessToken;
      const demoTeacherCoursesRes = await app.inject({
        method: "GET",
        url: "/api/v2/courses",
        headers: {
          ...hostHeaders,
          authorization: `Bearer ${demoTeacherToken}`,
        },
      });
      expect(demoTeacherCoursesRes.statusCode).toBe(200);
      const demoTeacherCourses = demoTeacherCoursesRes.json() as Array<{ slug: string }>;
      expect(demoTeacherCourses).toHaveLength(3);
      expect(demoTeacherCourses.map((c) => c.slug).sort()).toEqual([
        "2026-27/diff9-python-web",
        "2026-27/kl6-blocks",
        "2026-27/q1-q2-informatik",
      ]);

      const demoStudentLogin = await app.inject({
        method: "POST",
        url: "/api/v2/auth/dev-login",
        headers: hostHeaders,
        payload: {
          username: "demo-student",
          role: "student",
        },
      });
      expect(demoStudentLogin.statusCode).toBe(200);
      const demoStudentToken = (demoStudentLogin.json() as { accessToken: string }).accessToken;
      const demoStudentCoursesRes = await app.inject({
        method: "GET",
        url: "/api/v2/courses",
        headers: {
          ...hostHeaders,
          authorization: `Bearer ${demoStudentToken}`,
        },
      });
      expect(demoStudentCoursesRes.statusCode).toBe(200);
      expect((demoStudentCoursesRes.json() as Array<{ slug: string }>)).toHaveLength(3);
    } finally {
      await instance.backend.close();
    }
  });
});
