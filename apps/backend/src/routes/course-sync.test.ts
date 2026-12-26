import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_AGENT_SCOPES,
  MAX_COURSE_SYNC_BODY_BYTES,
  type ApiError,
  type AssignmentDetail,
  type AssignmentSummary,
  type CourseSyncProblem,
  type CourseSyncRequest,
  type CourseSyncResponse,
  type CourseSyncTask,
  type SchoolRole,
  type TaskHint,
  type WorkspaceDetail,
} from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  resolveLtiLaunchIdentityAndBindings,
  type LtiPlatformRow,
} from "../docks/lti-shared.js";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/bin.js", import.meta.url));

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

const STARTER = "public class Schlange {\n    int laenge() { return 0; }\n}\n";
const VISIBLE_TEST =
  "class SchlangeTest { @Test void leer() { Assertions.assertEquals(0, new Schlange().laenge()); } }";
const HIDDEN_TEST =
  "class Zebrafink { @Test void leer() { Assertions.assertEquals(0, new Schlange().laenge()); } }";

function syncTask(
  slug: string,
  overrides: Partial<Omit<CourseSyncTask, "manifest">> & {
    readonly manifest?: Partial<CourseSyncTask["manifest"]>;
  } = {},
): CourseSyncTask {
  const { manifest, ...rest } = overrides;
  return {
    blockId: "block-1",
    instructionsMarkdown: "Implementiere `laenge()`.",
    files: [
      { path: "starter/Schlange.java", content: STARTER },
      { path: "tests/basis/SchlangeTest.java", content: VISIBLE_TEST },
      { path: "tests/extra/Zebrafink.java", content: HIDDEN_TEST },
    ],
    ...rest,
    manifest: {
      slug,
      title: "Warteschlange",
      module: "java",
      visibility: "department",
      pedagogy: { layer: "core", preset: "practice" },
      files: { starterDir: "starter", solutionDir: "loesung" },
      testing: {
        runner: "junit5",
        tiers: [
          { name: "basis", dir: "tests/basis", visibleToStudents: true, weight: 1 },
          { name: "extra", dir: "tests/extra", visibleToStudents: false, weight: 1 },
        ],
        misconceptionChecks: [{ dir: "fehler", mustFailTier: "extra" }],
      },
      ...manifest,
    },
  };
}

describe("Filling a course from files (`oide sync`, #181)", () => {
  let dir: string;
  let backend: BackendApp;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-course-sync-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: path.join(dir, "data"),
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
    await backend.app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const defaultSchool = () => backend.sessionService.ensureDefaultSchool();

  const signIn = (userId: number): Account => ({
    userId,
    headers: {
      host: "localhost",
      authorization: `Bearer ${backend.sessionService.createSession({ userId, authMethod: "lti13", deviceKind: "web", sharedDevice: false }).accessToken}`,
    },
  });

  const addUser = (username: string, role: SchoolRole, schoolId = defaultSchool()): Account =>
    signIn(
      backend.dbManager.writeTx((db) =>
        Number(
          db
            .prepare(
              "INSERT INTO users (school_id, username, display_name, school_role) VALUES (?, ?, ?, ?)",
            )
            .run(schoolId, username, username, role).lastInsertRowid,
        ),
      ),
    );

  const addCourse = (slug: string, schoolId = defaultSchool()): number =>
    backend.dbManager.writeTx((db) =>
      Number(
        db
          .prepare("INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, ?, 'Alt', '2026/27')")
          .run(schoolId, slug).lastInsertRowid,
      ),
    );

  const enroll = (courseId: number, account: Account, role: string) => {
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT OR REPLACE INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)",
      ).run(courseId, account.userId, role);
    });
  };

  const call = (
    account: Account,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) =>
    backend.app.inject({
      method,
      url: `/api/v2${url}`,
      headers: account.headers,
      ...(payload !== undefined ? { payload } : {}),
    });

  const requestKey = (account: Account, extra: Record<string, unknown> = {}) =>
    call(account, "POST", "/cockpit/agent-keys", {
      name: "Abgleich",
      profile: "gitops-ci",
      scopes: ["templates:sync"],
      expiresInDays: 30,
      ...extra,
    });

  const createKey = async (account: Account, extra?: Record<string, unknown>): Promise<string> => {
    const res = await requestKey(account, extra);
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { token: string }).token;
  };

  const request = (
    tasks: readonly CourseSyncTask[],
    extra: Partial<CourseSyncRequest> = {},
  ): CourseSyncRequest => ({
    courseSlug: "2026-27/q1-inf",
    course: { title: "Q1 Informatik", schoolYear: "2026/27", gradeBand: "sek2" },
    tasks: [...tasks],
    dryRun: false,
    ...extra,
  });

  const sync = (token: string, body: unknown) =>
    backend.app.inject({
      method: "POST",
      url: "/api/v2/agent/courses/sync",
      headers: {
        host: "localhost",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify(body),
    });

  const synced = async (token: string, body: CourseSyncRequest): Promise<CourseSyncResponse> => {
    const res = await sync(token, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as CourseSyncResponse;
  };

  const problemsOf = (res: { json: () => unknown }): readonly CourseSyncProblem[] =>
    ((res.json() as ApiError).details as { problems: CourseSyncProblem[] }).problems;

  const courseId = (slug = "2026-27/q1-inf"): string => {
    const row = backend.dbManager.read((db) =>
      db.prepare("SELECT id FROM courses WHERE slug = ?").get(slug),
    ) as { id: number };
    return String(row.id);
  };

  const listAssignments = async (account: Account, slug?: string) =>
    (await call(account, "GET", `/courses/${courseId(slug)}/assignments`)).json() as AssignmentSummary[];

  const detail = async (account: Account, taskSlug: string, slug?: string) => {
    const { id } = (await listAssignments(account, slug)).find((a) => a.slug === taskSlug)!;
    return (await call(account, "GET", `/assignments/${id}`)).json() as AssignmentDetail;
  };

  const patch = async (account: Account, before: AssignmentDetail, changes: Record<string, unknown>) => {
    const res = await call(account, "PATCH", `/assignments/${before.id}`, {
      expectedUpdatedAt: before.updatedAt,
      ...changes,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AssignmentDetail;
  };

  const open = async (account: Account, id: string) => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    expect([200, 201], res.body).toContain(res.statusCode);
    return res.json() as WorkspaceDetail;
  };

  const contents = (ws: WorkspaceDetail) =>
    Object.fromEntries(ws.files.map((f) => [f.path, f.content]));

  /** Every table a sync may write to; the audit log and the key itself do not count. */
  const dump = () =>
    backend.dbManager.read((db) =>
      ["courses", "course_memberships", "assignments", "workspaces", "workspace_files"].map((table) =>
        db.prepare(`SELECT * FROM ${table}`).all(),
      ),
    );

  // Every run starts a new process, which takes seconds on a busy machine.
  describe("with the real CLI", { timeout: 60_000 }, () => {
    let url: string;

    beforeEach(async () => {
      await backend.app.listen({ host: "127.0.0.1", port: 0 });
      url = `http://127.0.0.1:${(backend.app.server.address() as AddressInfo).port}`;
    });

    const put = (relPath: string, content: string) => {
      const full = path.join(dir, "kurs", relPath);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    const putTask = (name: string, title: string) => {
      put(
        `${name}/oide.yaml`,
        `apiVersion: oide.dev/v1
kind: Task
slug: q1-lds/${name}
title: "${title}"
module: java
visibility: department
materialScope: school_internal
pedagogy:
  layer: core
  preset: practice
files:
  statement: auftrag.md
  starterDir: starter
  solutionDir: loesung
testing:
  runner: junit5
  tiers:
    - name: basis
      dir: tests/basis
      visibleToStudents: true
      weight: 0.5
    - name: extra
      dir: tests/extra
      visibleToStudents: false
      weight: 0.5
  misconceptionChecks:
    - dir: fehler/immer-null
      mustFailTier: extra
hints:
  - level: 1
    title: "Tipp"
    body: "Zähle mit."
`,
      );
      put(`${name}/auftrag.md`, `# ${title}\n`);
      put(`${name}/starter/Schlange.java`, STARTER);
      put(`${name}/tests/basis/SchlangeTest.java`, VISIBLE_TEST);
      put(`${name}/tests/extra/Zebrafink.java`, HIDDEN_TEST);
      put(`${name}/loesung/Schlange.java`, "class Schlange { /* MUSTERLOESUNG */ }");
      put(`${name}/fehler/immer-null/Schlange.java`, "class Schlange { /* FEHLVORSTELLUNG */ }");
    };

    const putCourse = (names: readonly string[]) => {
      put(
        "oide-course.yaml",
        `apiVersion: oide.dev/v1
kind: Course
namespace: q1-lds
slug: 2026-27/q1-inf
title: "Q1 Informatik"
schoolYear: "2026/27"
gradeBand: sek2
blocks:
  - slug: schlangen
    title: "Schlangen"
    tasks:
${names.map((name) => `      - path: ${name}\n`).join("")}`,
      );
    };

    const cli = (token: string, ...args: readonly string[]) =>
      new Promise<{ code: number; output: string }>((resolve) => {
        execFile(
          process.execPath,
          [CLI, "sync", "--dir", path.join(dir, "kurs"), "--api", url, ...args],
          { env: { ...process.env, OIDE_AGENT_TOKEN: token } },
          (err, stdout, stderr) => {
            const output = `${stdout}${stderr}`;
            expect(output).not.toContain(token);
            resolve({ code: err === null ? 0 : Number(err.code), output });
          },
        );
      });

    it("fills a course from an LTI launch for a teacher who only holds the course role", async () => {
      const platform = backend.dbManager.writeTx((db) => {
        db.prepare(
          `INSERT INTO dock_platforms (school_id, dock_kind, name, issuer, client_id, deployment_id, enabled)
           VALUES (?, 'lti13', 'LMS', 'https://lms.example', 'c', 'd', 1)`,
        ).run(defaultSchool());
        return db.prepare("SELECT * FROM dock_platforms").get() as unknown as LtiPlatformRow;
      });
      const launch = (externalSubject: string, role: string) => {
        const { userId } = resolveLtiLaunchIdentityAndBindings(
          backend.dbManager,
          backend.sessionService,
          {
            platform,
            dockKind: "lti13",
            externalSubject,
            rawRoles: [role],
            contextId: "4711",
            // Not a canonical slug, but what an LMS really sends.
            contextLabel: "INF_Q1.2",
            contextTitle: "Informatik aus dem LMS",
          },
        );
        return signIn(userId);
      };
      const teacher = launch("lehrkraft", "Instructor");
      const learner = launch("anna", "Learner");
      const slug = "lti/inf_q1.2";
      const token = await createKey(teacher, { allowedCourses: [courseId(slug)] });
      putTask("schlange", "Warteschlange");
      putTask("stapel", "Stapel");
      putCourse(["schlange", "stapel"]);

      // The own slug of the directory would need a new course.
      const wrongCourse = await cli(token);
      expect(wrongCourse.code).toBe(1);
      const before = dump();
      const trial = await cli(token, "--course", slug, "--dry-run");
      expect(trial.code, trial.output).toBe(0);
      expect(trial.output).toContain("+ q1-lds/schlange „Warteschlange“: neu");
      expect(dump()).toEqual(before);

      const first = await cli(token, "--course", slug);
      expect(first.code, first.output).toBe(0);
      expect(first.output).toContain("Musterlösung: loesung/Schlange.java");
      expect(JSON.stringify(dump())).not.toMatch(/MUSTERLOESUNG|FEHLVORSTELLUNG/);
      const course = (await call(teacher, "GET", "/courses")).json() as Array<{ title: string }>;
      expect(course.map((c) => c.title)).toEqual(["Informatik aus dem LMS"]);

      const [assignment] = await listAssignments(learner, slug);
      expect(assignment).toMatchObject({
        title: "Warteschlange",
        instructionsMarkdown: "# Warteschlange\n",
      });
      const ws = await open(learner, assignment!.id);
      expect(contents(ws)).toEqual({
        "Schlange.java": STARTER,
        "SchlangeTest.java": VISIBLE_TEST,
      });
      expect(ws.hints).toEqual({
        unlocked: [{ level: 1, title: "Tipp", body: "Zähle mit." }],
        lockedCount: 0,
      });
      expect(ws.files.find((f) => f.path === "SchlangeTest.java")!.readOnly).toBe(true);

      const afterFirst = dump();
      const again = await cli(token, "--course", slug);
      expect(again.code, again.output).toBe(0);
      expect(again.output).toContain("Keine Änderungen");
      expect(dump()).toEqual(afterFirst);
    });

    it("updates protected files of running work and leaves the rest alone", async () => {
      const teacher = addUser("lehrkraft", "teacher");
      const learner = addUser("anna", "student");
      const newcomer = addUser("ben", "student");
      const token = await createKey(teacher);
      putTask("schlange", "Warteschlange");
      putTask("stapel", "Stapel");
      putCourse(["schlange", "stapel"]);
      const first = await cli(token);
      expect(first.output).toContain("Der Kurs „Q1 Informatik“ (2026-27/q1-inf) ist neu angelegt.");
      for (const account of [learner, newcomer]) {
        enroll(Number(courseId()), account, "student");
      }
      const { id } = await detail(teacher, "q1-lds/schlange");
      await open(learner, id);

      put("schlange/starter/Schlange.java", "class Schlange { /* neu */ }");
      put("schlange/tests/basis/SchlangeTest.java", VISIBLE_TEST.replace("leer", "neu"));
      put("schlange/auftrag.md", "Neuer Auftrag");
      putCourse(["schlange"]);
      const second = await cli(token);
      expect(second.code, second.output).toBe(0);
      expect(second.output).toContain("~ q1-lds/schlange „Warteschlange“: geändert: Auftrag, Dateien");
      expect(second.output).toContain(
        "q1-lds/stapel „Stapel“: fehlt im Verzeichnis und bleibt im Kurs (archivieren mit --archive-missing)",
      );
      expect(contents(await open(learner, id))).toEqual({
        "Schlange.java": STARTER,
        "SchlangeTest.java": VISIBLE_TEST.replace("leer", "neu"),
      });
      expect(contents(await open(newcomer, id))["Schlange.java"]).toBe("class Schlange { /* neu */ }");

      const archived = await cli(token, "--archive-missing");
      expect(archived.output).toContain("ist jetzt archiviert");
      expect((await detail(teacher, "q1-lds/stapel")).visibility).toBe("archived");

      // Changed in the cockpit: refused as a whole, then replaced on request.
      await patch(teacher, await detail(teacher, "q1-lds/schlange"), { title: "Aus dem Cockpit" });
      const before = dump();
      const refused = await cli(token);
      expect(refused.code).toBe(1);
      expect(refused.output).toContain("seit dem letzten Abgleich im Cockpit geändert (Titel)");
      expect(refused.output).toContain("--overwrite");
      expect(dump()).toEqual(before);
      const forced = await cli(token, "--overwrite");
      expect(forced.code, forced.output).toBe(0);
      expect(forced.output).toContain("ersetzt Änderungen aus dem Cockpit: Titel");
    });

    it("explains a wrong token without repeating it", async () => {
      putTask("schlange", "Warteschlange");
      putCourse(["schlange"]);
      const token = `oidea2_${"a".repeat(12)}_${"b".repeat(43)}`;
      const res = await cli(token);
      expect(res.code).toBe(1);
      expect(res.output).toContain("HTTP 401");
    });
  });

  describe("permissions", () => {
    it("gives course staff without a teaching account a key for their courses only", async () => {
      const course = String(addCourse("lti/inf"));
      const foreign = String(addCourse("lti/fremd"));
      const staff = addUser("lti.lehrkraft", "student");
      enroll(Number(course), staff, "teacher");
      const learner = addUser("anna", "student");
      enroll(Number(course), learner, "student");
      const tutor = addUser("tutor", "student");
      enroll(Number(course), tutor, "tutor");

      for (const [account, extra] of [
        [staff, {}],
        [staff, { allowedCourses: [] }],
        [staff, { allowedCourses: [course], scopes: ["templates:sync", "submissions:read"] }],
        [staff, { allowedCourses: [course], scopes: [...ALL_AGENT_SCOPES] }],
        [staff, { allowedCourses: [course, foreign] }],
        [learner, { allowedCourses: [course] }],
        [tutor, { allowedCourses: [course] }],
      ] as const) {
        expect((await requestKey(account, extra)).statusCode).toBe(403);
      }

      const token = await createKey(staff, { allowedCourses: ["lti/inf"] });
      const fill = request([syncTask("q1-lds/schlange")], { courseSlug: "lti/inf" });
      expect((await synced(token, fill)).course).toBe("updated");
      expect((await sync(token, { ...fill, courseSlug: "lti/fremd" })).statusCode).toBe(403);

      // The course role counts on every request, not only when the key is created.
      enroll(Number(course), staff, "student");
      expect((await sync(token, fill)).statusCode).toBe(403);
    });

    it("lets course staff revoke their own key and nobody else's", async () => {
      const course = String(addCourse("lti/inf"));
      const [staff, other] = ["a", "b"].map((name) => {
        const account = addUser(name, "student");
        enroll(Number(course), account, "teacher");
        return account;
      }) as [Account, Account];
      const created = (await requestKey(staff, { allowedCourses: [course] })).json() as {
        keyId: string;
        token: string;
      };
      expect((await call(other, "DELETE", `/cockpit/agent-keys/${created.keyId}`)).statusCode).toBe(404);
      expect((await call(staff, "DELETE", `/cockpit/agent-keys/${created.keyId}`)).statusCode).toBe(204);
      expect((await sync(created.token, request([]))).statusCode).toBe(401);
    });

    it("creates courses only for those who may create them in the web app", async () => {
      const course = addCourse("lti/inf");
      const staff = addUser("lti.lehrkraft", "student");
      enroll(course, staff, "teacher");
      const token = await createKey(staff, { allowedCourses: ["lti/inf"] });
      expect((await sync(token, request([]))).statusCode).toBe(403);

      const teacher = addUser("lehrkraft", "teacher");
      const limited = addCourse("2026-27/eigener");
      enroll(limited, teacher, "teacher");
      const scoped = await createKey(teacher, { allowedCourses: ["2026-27/eigener"] });
      expect((await sync(scoped, request([]))).json()).toMatchObject({ code: "course_not_allowed" });
      const teacherToken = await createKey(teacher);
      // No title: the caller means an existing course. The answer names the own ones.
      const { course: _course, ...existingOnly } = request([]);
      const missing = await sync(teacherToken, existingOnly);
      expect(missing.statusCode).toBe(404);
      expect((missing.json() as ApiError).message).toContain("2026-27/eigener („Alt“)");
      expect((missing.json() as ApiError).message).not.toContain("lti/inf");
      expect((await sync(teacherToken, request([], { courseSlug: "Kein Slug" }))).statusCode).toBe(400);
      expect((await synced(teacherToken, request([]))).course).toBe("created");
      expect((await call(teacher, "GET", "/courses")).json()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ slug: "2026-27/q1-inf", role: "teacher", schoolYear: "2026/27" }),
        ]),
      );
    });

    it("never touches foreign courses or other schools", async () => {
      const otherSchool = backend.dbManager.writeTx((db) =>
        Number(
          db.prepare("INSERT INTO schools (slug, name) VALUES ('andere', 'Andere')").run()
            .lastInsertRowid,
        ),
      );
      const foreignId = addCourse("2026-27/q1-inf", otherSchool);
      const colleague = addCourse("2026-27/kollegin");
      const teacher = addUser("lehrkraft", "teacher");
      const token = await createKey(teacher);

      expect((await sync(token, request([], { courseSlug: "2026-27/kollegin" }))).statusCode).toBe(403);
      // The same slug at another school is another course, even for its members and admins.
      enroll(foreignId, teacher, "teacher");
      expect((await synced(token, request([syncTask("a/b")]))).course).toBe("created");
      const admin = await createKey(addUser("admin", "system_admin"));
      expect((await synced(admin, request([syncTask("a/b")]))).tasks[0]!.action).toBe("unchanged");
      const count = (id: number) =>
        backend.dbManager.read(
          (db) =>
            (
              db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE course_id = ?").get(id) as {
                n: number;
              }
            ).n,
        );
      expect([count(foreignId), count(colleague)]).toEqual([0, 0]);
    });

    it("needs the scope and respects the namespaces of the key", async () => {
      const teacher = addUser("lehrkraft", "teacher");
      const reader = await createKey(teacher, { scopes: ["templates:read"] });
      expect((await sync(reader, request([]))).statusCode).toBe(403);

      const all = await createKey(teacher);
      await synced(all, request([syncTask("frei/a"), syncTask("andere/b")]));
      const limited = await createKey(teacher, { allowedNamespaces: ["frei"] });
      const refused = await sync(limited, request([syncTask("frei/a"), syncTask("andere/b")]));
      expect(refused.statusCode).toBe(403);
      expect(problemsOf(refused)).toEqual([
        expect.objectContaining({ slug: "andere/b", code: "namespace_not_allowed" }),
      ]);
      expect((await synced(limited, request([], { archiveMissing: true }))).missing).toEqual([
        expect.objectContaining({ slug: "frei/a", action: "archived" }),
      ]);
    });
  });

  describe("all or nothing", () => {
    let teacher: Account;
    let token: string;

    beforeEach(async () => {
      teacher = addUser("lehrkraft", "teacher");
      token = await createKey(teacher);
    });

    it("writes nothing if one hidden test cannot be used, and names every problem", async () => {
      const before = dump();
      const res = await sync(
        token,
        request([
          syncTask("q1/gut"),
          syncTask("q1/nichts-geprueft", {
            files: [
              { path: "starter/Schlange.java", content: STARTER },
              { path: "tests/extra/Leer.java", content: "class Leer {}" },
            ],
          }),
          syncTask("q1/pfad", { files: [{ path: "starter/a:b?.java", content: "" }, { path: "starter/ .java", content: "" }] }),
          syncTask("q1/titel", { manifest: { title: "   " } }),
        ]),
      );
      expect(res.statusCode).toBe(400);
      expect(problemsOf(res).map(({ slug }) => slug)).toEqual([
        "q1/nichts-geprueft",
        "q1/pfad",
        "q1/titel",
      ]);
      expect(problemsOf(res)[0]!.message).toContain("prüft nichts");
      expect(dump()).toEqual(before);
    });

    it("refuses solutions and other files learners must not get, however they are named", async () => {
      const before = dump();
      for (const files of [
        [{ path: "loesung/Schlange.java", content: "x" }],
        [{ path: "LOESUNG/Schlange.java", content: "x" }],
        [{ path: "starter/../loesung/Schlange.java", content: "x" }],
        [{ path: "loesung\\Schlange.java", content: "x" }],
        [{ path: "fehler/Schlange.java", content: "x" }],
        [{ path: "/etc/passwd", content: "x" }],
        [{ path: "notizen.txt", content: "x" }],
        [{ path: "starter/oide.yaml", content: "x" }],
        [
          { path: "starter/Zebrafink.java", content: "x" },
          { path: "tests/extra/Zebrafink.java", content: HIDDEN_TEST },
        ],
      ]) {
        const res = await sync(token, request([syncTask("q1/schlange", { files })]));
        expect(res.statusCode, JSON.stringify(files)).toBe(400);
        expect(problemsOf(res)[0]!.code).toBe("task_files_not_allowed");
      }
      expect(dump()).toEqual(before);
    });

    it("refuses nonsense and the same slug twice", async () => {
      const before = dump();
      const { dryRun: _dryRun, ...withoutDryRun } = request([]);
      for (const body of [
        null,
        [],
        {},
        // A misspelled name must not start a real run.
        { ...withoutDryRun, dryrun: true },
        request([syncTask("4711")]),
        request([syncTask("q1/x", { files: Array.from({ length: 31 }, (_, i) => ({ path: `starter/${i}.java`, content: "" })) })]),
        request([syncTask("q1/x"), syncTask("q1/x")]),
      ]) {
        expect((await sync(token, body)).statusCode).toBe(400);
      }
      expect(dump()).toEqual(before);
    });

    it("takes a large course and explains the limit for this route only", async () => {
      const large = request(
        Array.from({ length: 24 }, (_, i) =>
          syncTask(`q1/aufgabe-${i}`, {
            files: [
              { path: "starter/Schlange.java", content: STARTER },
              { path: "starter/daten.csv", content: "ä1;".repeat(50_000) },
              { path: "tests/extra/Zebrafink.java", content: HIDDEN_TEST },
            ],
          }),
        ),
      );
      expect(JSON.stringify(large).length).toBeGreaterThan(3_000_000);
      expect((await synced(token, large)).tasks).toHaveLength(24);
      expect((await listAssignments(teacher)).map((a) => a.slug)).toEqual(
        large.tasks.map((task) => task.manifest.slug),
      );

      const tooLarge = await sync(token, "x".repeat(MAX_COURSE_SYNC_BODY_BYTES));
      expect(tooLarge.statusCode).toBe(413);
      expect((tooLarge.json() as ApiError).message).toContain("höchstens 8 MB");
      const elsewhere = await call(teacher, "POST", "/courses", { slug: "x".repeat(1_100_000) });
      expect(elsewhere.statusCode).toBe(413);
    });

    it("is not kept busy by a hidden test full of open quotation marks", async () => {
      const started = performance.now();
      const res = await sync(
        token,
        request([
          syncTask("q1/x", {
            files: [{ path: "tests/extra/A.java", content: '"\\'.repeat(500_000) }],
          }),
        ]),
      );
      expect(res.statusCode).toBe(400);
      // Milliseconds instead of many minutes.
      expect(performance.now() - started).toBeLessThan(10_000);
    });

    it("handles simultaneous syncs one after the other", async () => {
      const body = request([syncTask("q1/a"), syncTask("q1/b")]);
      const results = await Promise.all([synced(token, body), synced(token, body), synced(token, body)]);
      expect(results.map((r) => r.course).sort()).toEqual(["created", "unchanged", "unchanged"]);
      expect(await listAssignments(teacher)).toHaveLength(2);
    });

    it("reports in a trial run exactly what the real run does, including refusals", async () => {
      await synced(token, request([syncTask("q1/a"), syncTask("q1/b")]));
      const next = request(
        [syncTask("q1/c"), syncTask("q1/a", { instructionsMarkdown: "Neu", blockId: "block-2" })],
        { archiveMissing: true },
      );
      const publish = vi.spyOn(backend.broker, "publish");
      const before = dump();
      const trial = await synced(token, { ...next, dryRun: true });
      expect(dump()).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
      const real = await synced(token, next);
      expect({ ...trial, dryRun: false }).toEqual(real);
      expect(real).toMatchObject({
        orderChanged: true,
        tasks: [
          { slug: "q1/c", action: "created" },
          { slug: "q1/a", action: "updated", changes: ["blockId", "instructionsMarkdown"] },
        ],
        missing: [{ slug: "q1/b", action: "archived" }],
      });
    });
  });

  describe("changes made in the cockpit", () => {
    let teacher: Account;
    let token: string;
    const slug = "q1/schlange";

    beforeEach(async () => {
      teacher = addUser("lehrkraft", "teacher");
      token = await createKey(teacher);
      await synced(token, request([syncTask(slug)]));
    });

    it("are never replaced without a word", async () => {
      await patch(teacher, await detail(teacher, slug), { instructionsMarkdown: "Tippfehler behoben" });
      const refused = await sync(token, request([syncTask(slug), syncTask("q1/neu")]));
      expect(refused.statusCode).toBe(409);
      expect(problemsOf(refused)).toEqual([
        expect.objectContaining({ slug, message: expect.stringContaining("(Auftrag)") }),
      ]);
      expect(await listAssignments(teacher)).toHaveLength(1);

      // Taking the change over into the files settles it.
      const settled = request([syncTask(slug, { instructionsMarkdown: "Tippfehler behoben" })]);
      expect((await synced(token, settled)).tasks[0]!.action).toBe("unchanged");
      const next = request([syncTask(slug, { instructionsMarkdown: "Weiter in den Dateien" })]);
      expect((await synced(token, next)).tasks[0]!.changes).toEqual(["instructionsMarkdown"]);
    });

    it("do not matter where the directory says nothing", async () => {
      const before = await detail(teacher, slug);
      await patch(teacher, before, { dueAt: "2027-01-31T10:00:00.000Z", visibility: "archived" });
      const updated = await synced(token, request([syncTask(slug, { manifest: { title: "Neu" } })]));
      expect(updated.tasks[0]).toMatchObject({ changes: ["title"], visibility: "archived" });
      expect(await detail(teacher, slug)).toMatchObject({
        title: "Neu",
        dueAt: "2027-01-31T10:00:00.000Z",
        visibility: "archived",
      });

      // Without `files.statement` the text belongs to the cockpit.
      const { instructionsMarkdown: _text, ...withoutStatement } = syncTask(slug, {
        manifest: { title: "Neu" },
      });
      await synced(token, request([withoutStatement]));
      await patch(teacher, await detail(teacher, slug), { instructionsMarkdown: "Im Cockpit" });
      expect((await synced(token, request([withoutStatement]))).tasks[0]!.action).toBe("unchanged");
      expect((await detail(teacher, slug)).instructionsMarkdown).toBe("Im Cockpit");
    });

    it("can be replaced on request", async () => {
      await patch(teacher, await detail(teacher, slug), { starterFiles: [] });
      const result = await synced(token, request([syncTask(slug)], { overwrite: true }));
      expect(result.tasks[0]).toMatchObject({
        changes: ["starterFiles"],
        overwritten: ["starterFiles"],
      });
      expect((await detail(teacher, slug)).starterFiles).toHaveLength(3);
    });

    it("include assignments that were created by hand", async () => {
      const create = async (name: string, extra: Record<string, unknown>) => {
        const res = await call(teacher, "POST", `/courses/${courseId()}/assignments`, {
          slug: name,
          title: "Warteschlange",
          moduleKind: "java",
          ...extra,
        });
        expect(res.statusCode, res.body).toBe(201);
      };
      // Empty, e.g. created from an LMS link: there is nothing to lose.
      await create("q1/leer", {});
      await create("q1/gefuellt", { instructionsMarkdown: "Von Hand" });
      await create("q1/nur-im-kurs", {});
      const tasks = [syncTask(slug), syncTask("q1/leer"), syncTask("q1/gefuellt")];
      const refused = await sync(token, request(tasks));
      expect(problemsOf(refused)).toEqual([
        expect.objectContaining({
          slug: "q1/gefuellt",
          message: expect.stringContaining("nicht aus einem Abgleich"),
        }),
      ]);
      const result = await synced(token, request(tasks, { overwrite: true, archiveMissing: true }));
      expect(result.tasks.map((t) => t.action)).toEqual(["unchanged", "updated", "updated"]);
      expect(result.missing).toEqual([
        { slug: "q1/nur-im-kurs", title: "Warteschlange", action: "kept", synced: false },
      ]);
    });
  });

  describe("hints", () => {
    let teacher: Account;
    let learner: Account;
    let token: string;
    const slug = "q1/schlange";
    const FIRST: TaskHint = { level: 1, title: "Tipp", body: "Zähle mit." };
    const SECOND: TaskHint = { level: 2, unlockAfterFailedRuns: 2, title: "Zaunkönig", body: "+ 1" };
    const withHints = (hints?: TaskHint[], extra: Partial<CourseSyncRequest> = {}) =>
      request([syncTask(slug, hints !== undefined ? { manifest: { hints } } : {})], extra);

    beforeEach(async () => {
      teacher = addUser("lehrkraft", "teacher");
      learner = addUser("anna", "student");
      token = await createKey(teacher);
    });

    const syncedChanges = async (body: CourseSyncRequest) =>
      (await synced(token, body)).tasks[0]!.changes;
    const storedHints = async () => (await detail(teacher, slug)).hints;

    it("are added, changed and removed with the directory, and unchanged ones are no change", async () => {
      await synced(token, withHints());
      expect(await storedHints()).toEqual([]);

      expect(await syncedChanges(withHints([SECOND, FIRST]))).toEqual(["hints"]);
      expect(await storedHints()).toEqual([FIRST, SECOND]);
      const before = dump();
      // Order and gaps in the levels mean nothing.
      expect(await syncedChanges(withHints([FIRST, { ...SECOND, level: 7 }]))).toEqual([]);
      expect(dump()).toEqual(before);

      const changed = { ...FIRST, body: "Zähle genau mit." };
      expect(await syncedChanges(withHints([changed]))).toEqual(["hints"]);
      expect(await storedHints()).toEqual([changed]);

      // `hints` is gone from oide.yaml.
      expect(await syncedChanges(withHints())).toEqual(["hints"]);
      expect(await storedHints()).toEqual([]);
      expect(await syncedChanges(withHints())).toEqual([]);
    });

    it("written in the cockpit are not lost", async () => {
      await synced(token, withHints());
      await patch(teacher, await detail(teacher, slug), { hints: [SECOND] });
      const own = [{ ...SECOND, level: 1 }];
      expect(await syncedChanges(withHints())).toEqual([]);
      expect(await storedHints()).toEqual(own);

      const refused = await sync(token, withHints([FIRST]));
      expect(refused.statusCode).toBe(409);
      expect(problemsOf(refused)[0]!.message).toContain("(Hilfen)");
      expect(await storedHints()).toEqual(own);
      expect((await synced(token, withHints([FIRST], { overwrite: true }))).tasks[0]!.overwritten)
        .toEqual(["hints"]);

      // Changed after they came from the directory, then removed there.
      await patch(teacher, await detail(teacher, slug), { hints: [FIRST, SECOND] });
      expect((await sync(token, withHints())).statusCode).toBe(409);
      expect(await storedHints()).toEqual([FIRST, SECOND]);
    });

    it("without a text are refused before anything is written", async () => {
      const refused = await sync(token, withHints([{ ...FIRST, body: "  " }]));
      expect(refused.statusCode).toBe(400);
      expect(problemsOf(refused)).toEqual([
        {
          slug,
          code: "assignment_hints_incomplete",
          message: "Bitte jeder Hilfe einen Titel und einen Text geben.",
        },
      ]);
      expect((await call(teacher, "GET", "/courses")).json()).toEqual([]);
    });

    it("keep the failed checks learners already have", async () => {
      vi.spyOn(backend.graderService, "grade").mockResolvedValue({
        ok: true,
        engine: "java",
        passed: false,
        summary: "",
        totalTests: 1,
        passedTests: 0,
        failedTests: 1,
        tests: [{ name: "Versteckter Test #1", hidden: true, passed: false }],
        durationMs: 1,
      });
      await synced(token, withHints([FIRST, SECOND]));
      enroll(Number(courseId()), learner, "student");
      const { id } = await detail(teacher, slug);
      const ws = await open(learner, id);
      const locked = await call(learner, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(locked.body).not.toContain("Zaunkönig");
      expect((locked.json() as WorkspaceDetail).hints).toMatchObject({
        lockedCount: 1,
        failedChecksUntilNext: 1,
      });

      // One failed check is enough for the new hint; a third one still waits.
      const third = { ...SECOND, level: 3, unlockAfterFailedRuns: 5, title: "Wiedehopf" };
      await synced(token, withHints([FIRST, { ...SECOND, unlockAfterFailedRuns: 1 }, third]));
      const reopened = await open(learner, id);
      expect(reopened.hints).toMatchObject({ lockedCount: 1, failedChecksUntilNext: 4 });
      expect(reopened.hints!.unlocked.map((h) => h.title)).toEqual(["Tipp", "Zaunkönig"]);

      // Not even a time without any hints resets them.
      await synced(token, withHints());
      expect((await open(learner, id)).hints).toBeUndefined();
      await synced(token, withHints([FIRST, SECOND]));
      expect((await open(learner, id)).hints).toMatchObject({ failedChecksUntilNext: 1 });
    });

    it("stay out of exams, and those of a running exam cannot be changed", async () => {
      const exam = (hints: TaskHint[]) =>
        syncTask("q1/klausur", {
          manifest: {
            visibility: "exam_vault",
            pedagogy: { layer: "exam", preset: "exam" },
            exam: { mode: "exam", durationMinutes: 90 },
            hints,
          },
        });
      await synced(token, request([syncTask(slug), exam([FIRST])]));
      enroll(Number(courseId()), learner, "student");
      const { id } = await patch(teacher, await detail(teacher, "q1/klausur"), {
        visibility: "visible",
      });
      const res = await call(learner, "POST", `/assignments/${id}/open`);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ helpDisabled: true });
      expect(res.json()).not.toHaveProperty("hints");
      expect(res.body).not.toContain(FIRST.body);

      // The other task of the same sync does not change either.
      const before = dump();
      const other = syncTask(slug, { manifest: { title: "Neu", hints: [FIRST] } });
      const refused = await sync(token, request([other, exam([SECOND])]));
      expect(refused.statusCode).toBe(409);
      expect(problemsOf(refused)).toEqual([
        {
          slug: "q1/klausur",
          code: "assignment_exam_running",
          message: expect.stringContaining("Lernende bearbeiten diese Klausur gerade."),
        },
      ]);
      expect(dump()).toEqual(before);
      // Without a change of the exam the rest goes through.
      expect(await syncedChanges(request([other, exam([FIRST])]))).toEqual(["title", "hints"]);
    });
  });

  describe("learners at work", () => {
    let teacher: Account;
    let learner: Account;
    let token: string;
    const slug = "q1/schlange";

    beforeEach(async () => {
      teacher = addUser("lehrkraft", "teacher");
      learner = addUser("anna", "student");
      token = await createKey(teacher);
      await synced(token, request([syncTask(slug)]));
      enroll(Number(courseId()), learner, "student");
    });

    it("keep text typed together that is not saved yet, and hear about new files", async () => {
      const { id } = await detail(teacher, slug);
      const ws = await open(learner, id);
      const file = ws.files.find((f) => f.path === "Schlange.java")!;
      const base = `/workspaces/${ws.id}/collab`;
      await call(learner, "POST", `${base}/join`, {});
      const typed = await call(learner, "POST", `${base}/files/${file.id}/updates`, {
        version: 1,
        updates: [{ clientId: "c1", changes: [STARTER.length, [0, "// von uns"]] }],
      });
      expect(typed.statusCode, typed.body).toBe(200);
      const publish = vi.spyOn(backend.broker, "publish");

      // The program becomes read-only and a second one is there to work in.
      await synced(
        token,
        request([
          syncTask(slug, {
            files: [
              { path: "starter/Main.java", content: "class Main {}" },
              { path: "tests/basis/Schlange.java", content: "class Schlange {}" },
            ],
          }),
        ]),
      );
      expect(publish).toHaveBeenCalledWith(`workspace:${ws.id}`, {
        type: "workspace.files_changed",
        workspaceId: ws.id,
      });
      await backend.collabAuthority.flushWorkspace(Number(ws.id));
      const files = contents(await open(learner, id));
      expect(files["Schlange.java"]).toBe("class Schlange {}");
      expect(files["Schlange.java.eigene-fassung.txt"]).toBe(`${STARTER}// von uns`);
      expect(files["Main.java"]).toBe("class Main {}");
    });

    it("never see a new exam ahead of time, and a running one stays as it is", async () => {
      const exam = syncTask("q1/klausur", {
        manifest: {
          visibility: "exam_vault",
          pedagogy: { layer: "exam", preset: "exam" },
          exam: { mode: "exam", durationMinutes: 90 },
        },
      });
      expect((await synced(token, request([syncTask(slug), exam]))).tasks[1]!.visibility).toBe("draft");
      expect((await listAssignments(learner)).map((a) => a.slug)).toEqual([slug]);

      const { id } = await patch(teacher, await detail(teacher, "q1/klausur"), { visibility: "visible" });
      await open(learner, id);
      const before = dump();
      const changed = await sync(
        token,
        request([syncTask(slug), { ...exam, instructionsMarkdown: "Neu" }]),
      );
      expect(changed.statusCode).toBe(409);
      expect(problemsOf(changed)[0]!.code).toBe("assignment_exam_running");
      const removed = await sync(token, request([syncTask(slug)], { archiveMissing: true }));
      expect(removed.statusCode).toBe(409);
      expect(dump()).toEqual(before);
    });

    it("write exams the agent key learns nothing about", async () => {
      const { id } = await detail(teacher, slug);
      backend.dbManager.writeTx((db) => {
        db.prepare(
          `INSERT INTO exams (school_id, course_id, assignment_id, title, kind, state, duration_minutes)
           SELECT school_id, course_id, id, 'Klausur', 'java', 'preparing', 90 FROM assignments WHERE id = ?`,
        ).run(Number(id));
      });
      const result = await synced(token, request([], { archiveMissing: true }));
      expect(result.missing).toEqual([]);
      expect((await detail(teacher, slug)).visibility).toBe("visible");
    });
  });
});
