import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AssignmentDetail,
  AssignmentStarterFile,
  AssignmentSummary,
  WorkspaceDetail,
} from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

interface Account {
  readonly userId: number;
  readonly headers: Record<string, string>;
}

const QUEUE: AssignmentStarterFile = {
  path: "Queue.java",
  content: "public class Queue { int size() { return 0; } }",
};
const QUEUE_TEST: AssignmentStarterFile = {
  path: "QueueTest.java",
  content:
    "class QueueTest { @Test void leer() { Assertions.assertEquals(0, new Queue().size()); } }",
  mode: "readonly",
};
/** Unique in name, class, method, message and numbers, so any trace of it can be found. */
const HIDDEN_TEST: AssignmentStarterFile = {
  path: "Zebrafink.java",
  content:
    'class Zebrafink { @Test void nebelkraehe() { Assertions.assertEquals(777123, new Queue().size(), "Wiedehopf"); } }',
  mode: "hidden",
};
const HIDDEN_MARKERS = ["zebrafink", "nebelkraehe", "777123", "wiedehopf", "hidden-tests"];

const maze = (goalCol: number) => ({
  schema: "oide.gridworld.v1",
  title: "Labyrinth",
  cols: 3,
  rows: 1,
  cells: [goalCol === 1 ? "SG." : "S.G"],
  actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
});
const mazeProgram = (goalCol: number, steps: number) =>
  JSON.stringify({
    schema: "oide.blocks.v1",
    mode: "grid",
    gridMap: maze(goalCol),
    fibers: [
      {
        id: "f1",
        trigger: "on_start",
        blocks: Array.from({ length: steps }, (_, i) => ({ id: `b${i}`, kind: "grid_move" })),
      },
    ],
  });

describe("Read-only files and hidden tests of assignments (#186)", () => {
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

  const enroll = (account: Account, role = "student") => {
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)",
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

  const read = async (id: string): Promise<AssignmentDetail> =>
    (await call(teacher, "GET", `/assignments/${id}`)).json() as AssignmentDetail;

  const create = async (
    starterFiles: readonly AssignmentStarterFile[],
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
      slug: "q1-lds/schlange",
      title: "Warteschlange",
      moduleKind: "java",
      starterFiles,
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as AssignmentSummary).id;
  };

  const patch = async (id: string, changes: Record<string, unknown>) =>
    call(teacher, "PATCH", `/assignments/${id}`, {
      expectedUpdatedAt: (await read(id)).updatedAt,
      ...changes,
    });

  const change = async (id: string, starterFiles: readonly AssignmentStarterFile[]) => {
    const res = await patch(id, { starterFiles });
    expect(res.statusCode, res.body).toBe(200);
  };

  const open = async (account: Account, id: string): Promise<WorkspaceDetail> => {
    const res = await call(account, "POST", `/assignments/${id}/open`);
    expect([200, 201]).toContain(res.statusCode);
    return res.json() as WorkspaceDetail;
  };

  const save = (
    account: Account,
    ws: WorkspaceDetail,
    filePath: string,
    content: string,
    clientSeq = 1,
  ) => {
    const file = fileOf(ws, filePath);
    return call(account, "PUT", `/workspaces/${ws.id}/files/${file.id}`, {
      content,
      expectedVersion: file.version,
      clientSessionId: "tab-1",
      clientSeq,
    });
  };

  const fileOf = (ws: WorkspaceDetail, filePath: string) => {
    const file = ws.files.find((f) => f.path === filePath);
    expect(file, `${filePath} in ${ws.files.map((f) => f.path).join(", ")}`).toBeDefined();
    return file!;
  };

  const contents = (ws: WorkspaceDetail) =>
    Object.fromEntries(ws.files.map((f) => [f.path, f.content]));

  const rows = (wsId: string) =>
    backend.dbManager.read(
      (db) =>
        db
          .prepare(
            "SELECT id, path, content_text, is_locked, is_hidden_test, version FROM workspace_files WHERE workspace_id = ? ORDER BY id",
          )
          .all(Number(wsId)) as Array<{
          id: number;
          path: string;
          content_text: string;
          is_locked: number;
          is_hidden_test: number;
          version: number;
        }>,
    );

  /** As if stored by an earlier version. */
  const storeWithoutChecks = (id: string, starterFiles: readonly AssignmentStarterFile[]) => {
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE assignments SET config_json = ? WHERE id = ?").run(
        JSON.stringify({ starterFiles }),
        Number(id),
      );
    });
  };

  const hiddenRows = (wsId: string) => rows(wsId).filter((row) => row.is_hidden_test === 1);

  const grade = async (account: Account, wsId: string, payload: Record<string, unknown> = {}) => {
    const res = await call(account, "POST", `/workspaces/${wsId}/grade`, payload);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as {
      passed: boolean;
      summary: string;
      tests: Array<{ name: string; hidden: boolean; passed: boolean; message?: string }>;
      diagnostics?: Array<{ message: string }>;
    };
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-protected-files-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: "localhost",
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
      // The longest limit: the test machine may be busy.
      { graderRoutes: { graderOptions: { defaultTimeoutMs: 5_000 } } },
    );
    await backend.app.ready();
    teacher = await login("lehrkraft", "teacher");
    student = await login("lernende", "student");
    const course = await call(teacher, "POST", "/courses", {
      slug: "2026-27/q1-schutz",
      title: "Q1",
      schoolYear: "2026/27",
    });
    courseId = Number((course.json() as { id: string }).id);
    enroll(student);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("opening", () => {
    it("marks read-only files, keeps hidden tests on the server and shows them to staff", async () => {
      const id = await create([HIDDEN_TEST, QUEUE, QUEUE_TEST]);
      expect((await read(id)).starterFiles).toEqual([HIDDEN_TEST, QUEUE, QUEUE_TEST]);

      const ws = await open(student, id);
      expect(ws.files.map((f) => [f.path, f.readOnly === true])).toEqual([
        ["Queue.java", false],
        ["QueueTest.java", true],
      ]);
      expect(hiddenRows(ws.id)).toHaveLength(1);

      const trial = await open(teacher, id);
      expect(trial.files.filter((f) => f.hiddenFromStudents === true)).toHaveLength(1);
    });

    it("leaves hidden tests out of the Git baseline and its file count", async () => {
      const ws = await open(student, await create([QUEUE, HIDDEN_TEST]));
      const oid = await backend.gitStore.readRef(Number(ws.id), "refs/oide/baseline");
      const files = await backend.gitStore.readCommitFiles(Number(ws.id), oid!);
      expect([...files.keys()]).toEqual(["Queue.java"]);
      const history = (await call(student, "GET", `/workspaces/${ws.id}/snapshots`)).json() as {
        snapshots: Array<{ fileCount: number }>;
      };
      expect(history.snapshots.map((s) => s.fileCount)).toEqual([1]);
    });

    it("adds the default files of the module when only protected files are defined", async () => {
      const ws = await open(student, await create([HIDDEN_TEST, QUEUE_TEST]));
      expect(ws.files.map((f) => f.path)).toEqual(["Main.java", "QueueTest.java"]);
    });

    it("stores nothing new for editable files", async () => {
      const id = await create([{ ...QUEUE, mode: "editable" }]);
      expect((await read(id)).starterFiles).toEqual([QUEUE]);
    });

    it("treats a teacher account enrolled as a learner like a learner", async () => {
      const colleague = await login("hospitant", "teacher");
      enroll(colleague);
      const id = await create([QUEUE, HIDDEN_TEST]);
      expect((await open(colleague, id)).files.map((f) => f.path)).toEqual(["Queue.java"]);
      const again = await open(colleague, id);
      expect(again.files.map((f) => f.path)).toEqual(["Queue.java"]);
      const loaded = await call(colleague, "GET", `/workspaces/${again.id}`);
      expect((loaded.json() as WorkspaceDetail).files).toHaveLength(1);
    });

    it("rejects files that would clash with a protected one or check nothing", async () => {
      const attempt = async (starterFiles: readonly AssignmentStarterFile[]) =>
        (
          await call(teacher, "POST", `/courses/${courseId}/assignments`, {
            slug: "q1-lds/fehler",
            title: "Fehler",
            moduleKind: "java",
            starterFiles,
          })
        ).statusCode;
      expect(await attempt([QUEUE_TEST, { path: "queuetest.java", content: "" }])).toBe(400);
      expect(await attempt([QUEUE_TEST, { path: "QueueTest.java/x.txt", content: "" }])).toBe(400);
      expect(await attempt([{ path: "hidden_tests/A.java", content: "" }])).toBe(400);
      expect(await attempt([{ path: "spec.json", content: "{ kaputt", mode: "hidden" }])).toBe(400);
      expect(await attempt([{ ...HIDDEN_TEST, path: "hidden_tests/A.java" }])).toBe(201);
    });

    it.each<[string, string, string, string]>([
      ["java", "Leer.java", "", "@Test"],
      ["java", "Leer.java", "class Leer { /* @Test */ void a() {} }", "@Test"],
      ["java", "test.json", '{"expectedStdout": "x"}', ".java"],
      ["python", "test_x.py", "assert False", ".json"],
      ["python", "x.json", "{}", "expectedStdout"],
      ["python", "x.json", '{"expectedStdOut": "x"}', "expectedStdOut"],
      ["python", "x.json", '{"expectedStdout": 5}', "expectedStdout"],
      ["python", "x.json", '{"stdoutContains": []}', "stdoutContains"],
      ["python", "x.json", '{"hiddenAssertions": [{"stdout": "x"}]}', "hiddenAssertions"],
      ["python", "x.json", '{"turtleAssertions": {"segments": 4}}', "turtleAssertions"],
      ["blocks", "x.json", "{}", "expectedStdout"],
      ["blocks", "x.json", '{"gridGoalRequired": false}', "expectedStdout"],
      ["blocks", "x.json", '{"blocksPolicy": {"toolboxProfile": "turtel-basic"}}', "blocksPolicy"],
      ["blocks", "x.json", '{"blocksPolicy": {"maxBlocks": "zehn"}}', "blocksPolicy"],
      ["blocks", "x.json", '{"blocksPolicy": {"blockQuotas": {"repeat": -2}}}', "blocksPolicy"],
      ["blocks", "x.json", '{"blocksPolicy": {"allowedBlocks": ["turtle_fly"]}}', "blocksPolicy"],
      ["blocks", "x.json", '{"blocksPolicy": {"toolboxProfile": "full"}}', "blocksPolicy"],
      ["blocks", "x.json", '{"blocksPolicy": {"allowExtraBlocksToggle": true}}', "blocksPolicy"],
      ["automata", "x.json", '{"wordTests": [{"word": "a", "expected": "ja"}]}', "wordTests"],
      ["automata", "x.json", '{"referenceDoc": {"kind": "dfa"}}', "referenceDoc"],
      ["sql", "loesung.sql", "SELECT 1;", ".json"],
      ["python", "x.json", '{"stdinLines": ["Ada"]}', "expectedStdout"],
      ["python", "x.json", '{"stdinLines": [5], "expectedStdout": "a"}', "stdinLines"],
      ["python", "x.json", '{"stdinLines": ["a\\nb"], "expectedStdout": "a"}', "stdinLines"],
      ["python", "x.json", '{"hiddenAssertions": [{"stdinLines": ["Ada"]}]}', "hiddenAssertions"],
      ["sql", "x.json", '{"seedSql": "CREATE TABLE t (a);"}', "referenceSql"],
      // Everybody would pass these.
      ["python", "x.json", '{"expectedStdout": " "}', "expectedStdout"],
      ["python", "x.json", '{"turtleAssertions": {"minSegments": 0}}', "turtleAssertions"],
      ["blocks", "x.json", '{"gridGoalRequired": true, "gridMap": {}}', "gridMap"],
      ["automata", "x.json", '{"schema":"oide.automata.v1","kind":"dfa","alphabet":[],"states":[],"transitions":[]}', "referenceDoc"],
      ["sql", "x.json", '{"referenceSql": "-- folgt", "seedSql": ""}', "referenceSql"],
      ["sql", "x.json", '{"referenceSql": "CREATE TABLE t (a);", "seedSql": ""}', "referenceSql"],
    ])("refuses a hidden %s test in %s that checks nothing: %s", async (kind, name, content, hint) => {
      const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1-lds/wirkungslos",
        title: "Wirkungslos",
        moduleKind: kind,
        starterFiles: [{ path: name, content, mode: "hidden" }],
      });
      expect(res.statusCode).toBe(400);
      const { code, message } = res.json() as { code: string; message: string };
      expect(code).toBe("invalid_starter_files");
      expect(message).toContain(name);
      expect(message).toContain(hint);
    });

    it("checks hidden tests again when the module changes, but not for other edits", async () => {
      const id = await create([QUEUE, HIDDEN_TEST]);
      const res = await patch(id, { moduleKind: "python" });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_starter_files" });
      storeWithoutChecks(id, [QUEUE, { ...HIDDEN_TEST, content: "" }]);
      expect((await patch(id, { title: "Nur der Titel" })).statusCode).toBe(200);
    });

    it.each<[string, readonly unknown[], string]>([
      ["python", [{ expectedStdout: "a" }, { expectedStdout: "b" }], "expectedStdout"],
      [
        "python",
        [{ expectedStdout: "a" }, { hiddenAssertions: [{ stdoutContains: "b" }] }],
        "stdoutContains",
      ],
      [
        "python",
        [{ stdinLines: ["1"], expectedStdout: "a" }, { stdinLines: ["2"], expectedStdout: "a" }],
        "stdinLines",
      ],
      [
        "python",
        [{ hiddenAssertions: [{ stdinLines: ["1"], expectedStdout: "a" }, { stdoutContains: "a" }] }],
        "stdinLines",
      ],
      ["blocks", [{ expectedStdout: "a" }, { expectedStdout: "b" }], "expectedStdout"],
      [
        "blocks",
        [{ turtleAssertions: { minSegments: 4 } }, { turtleAssertions: { maxSegments: 3 } }],
        "turtleAssertions",
      ],
      ["blocks", [{ expectedStdout: "a", gridMap: maze(1) }, { gridMap: maze(2) }], "gridMap"],
      // The map in the program belongs to the learner.
      ["blocks", [{ gridGoalRequired: true }], "gridMap"],
      [
        "blocks",
        [{ evaluateGridVariants: true, gridGoalRequired: false, gridMap: maze(2) }],
        "forbidCollisions",
      ],
      ["blocks", [{ expectedStdout: "a" }, { forbidCollisions: true }], "gridMap"],
      [
        "automata",
        [JSON.parse(automaton(true)), { referenceDoc: JSON.parse(automaton(false)) as unknown }],
        "referenceDoc",
      ],
      [
        "automata",
        [
          { wordTests: [{ word: "a", expected: true }] },
          { wordTests: [{ word: "a", expected: false }] },
        ],
        "wordTests",
      ],
      [
        "sql",
        [{ referenceSql: "SELECT 1;", seedSql: "" }, { referenceSql: "SELECT 2;" }],
        "referenceSql",
      ],
      [
        "sql",
        [{ referenceSql: "SELECT 1;", seedSql: "", profile: "abitur-nrw" }, { profile: "sqlite-standard" }],
        "profile",
      ],
    ])("refuses hidden %s tests that do not fit together: %j", async (kind, specs, key) => {
      const hidden = specs.map((spec, i) => ({
        path: `${i}.json`,
        content: JSON.stringify(spec),
        mode: "hidden" as const,
      }));
      const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1-lds/widerspruch",
        title: "Widerspruch",
        moduleKind: kind,
        starterFiles: hidden,
      });
      expect(res.statusCode, res.body).toBe(400);
      expect((res.json() as { message: string }).message).toContain(`„${key}“`);

      // Stored by an earlier version: closed as well.
      const own = { path: "eigenes.json", content: "{}" };
      const id = await create([own], { moduleKind: kind });
      storeWithoutChecks(id, [own, ...hidden]);
      const ws = await open(student, id);
      const graded = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(graded.statusCode, graded.body).toBe(422);
    });

    it.each([
      ["python", "MAIN.PY", "eigenes.py"],
      ["java", "Main.java/daten.txt", "Eigenes.java"],
      ["sql", "query.sql", "eigenes.sql"],
      ["web", "Index.html", "eigenes.css"],
      ["struktogramm", "diagram.json", "eigenes.json"],
      ["automata", "automaton.json", "eigenes.json"],
      ["blocks", "blocks.json", "eigenes.json"],
    ])("refuses %s assignments that leave learners nothing to edit (%s)", async (kind, name, program) => {
      const locked = { path: name, content: "", mode: "readonly" as const };
      const res = await call(teacher, "POST", `/courses/${courseId}/assignments`, {
        slug: "q1-lds/gesperrt",
        title: "Gesperrt",
        moduleKind: kind,
        starterFiles: [locked],
      });
      expect(res.statusCode).toBe(400);
      const { code, message } = res.json() as { code: string; message: string };
      expect(code).toBe("invalid_starter_files");
      expect(message).toContain(`„${name}“`);
      expect(message).toContain("„Bearbeitbar“");

      const own = { path: program, content: "" };
      const text = { path: "notiz.txt", content: "" };
      const id = await create([own], { moduleKind: kind });
      const ws = await open(student, id);
      expect((await patch(id, { starterFiles: [locked] })).statusCode).toBe(400);
      // A text file is no program.
      expect((await patch(id, { starterFiles: [locked, text] })).statusCode).toBe(400);
      expect(contents(await open(student, id))).toEqual({ [program]: "" });
      expect(ws.files).toHaveLength(1);
      // With a file to work in, the same name is fine.
      expect((await patch(id, { starterFiles: [own, locked] })).statusCode).toBe(200);
    });

    it("adds the template to an assignment whose only editable file is a text", async () => {
      const data = { path: "werte.csv", content: "1;2" };
      const given = { path: "hilfe.py", content: "", mode: "readonly" as const };
      const id = await create([data, given], { moduleKind: "python" });
      const direct = await call(student, "POST", "/workspaces", {
        title: "Direkt",
        moduleKind: "python",
        assignmentId: id,
        files: [{ path: "notiz.txt", content: "" }],
      });
      expect(Object.keys(contents(direct.json() as WorkspaceDetail)).sort()).toEqual([
        "hilfe.py",
        "main.py",
        "notiz.txt",
        "werte.csv",
      ]);
      const other = await login("zweite", "student");
      enroll(other);
      expect(Object.keys(contents(await open(other, id))).sort()).toEqual([
        "hilfe.py",
        "main.py",
        "werte.csv",
      ]);
    });

    it("also checks for something to edit when only the module changes", async () => {
      const id = await create([{ path: "index.html", content: "", mode: "readonly" }]);
      const res = await patch(id, { moduleKind: "web" });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_starter_files" });
    });

    it("never opens a workspace without an editable file", async () => {
      const given = { path: "main.py", content: "print(1)", mode: "readonly" as const };
      const id = await create([{ path: "main.py", content: "" }], { moduleKind: "python" });
      storeWithoutChecks(id, [given]);
      const opened = await call(student, "POST", `/assignments/${id}/open`);
      expect(opened.statusCode).toBe(409);
      expect(opened.json()).toMatchObject({ code: "assignment_without_editable_file" });
      const direct = await call(student, "POST", "/workspaces", {
        title: "Direkt",
        moduleKind: "python",
        assignmentId: id,
        files: [{ path: "main.py", content: "eigenes" }],
      });
      expect(direct.statusCode).toBe(409);
      expect(direct.json()).toMatchObject({ code: "assignment_without_editable_file" });
    });

    it("spreads the settings of a hidden test over several files", async () => {
      const hidden = (name: string, spec: unknown) => ({
        path: name,
        content: JSON.stringify(spec),
        mode: "hidden" as const,
      });
      const id = await create(
        [hidden("a.json", { referenceSql: "SELECT 1 AS n;" }), hidden("b.json", { seedSql: "" })],
        { moduleKind: "sql" },
      );
      expect((await read(id)).starterFiles).toHaveLength(2);
    });

    it("hides the folders of a hidden test as well", async () => {
      const id = await create([QUEUE, { ...HIDDEN_TEST, path: "geheim/hidden_tests/A.java" }]);
      const ws = await open(student, id);
      expect(hiddenRows(ws.id).map((row) => row.path)).toEqual([
        ".hidden-tests/geheim/hidden_tests/A.java",
      ]);
      const res = await call(student, "POST", `/workspaces/${ws.id}/files`, {
        path: "geheim",
        content: "",
      });
      expect(res.statusCode).toBe(201);
    });
  });

  describe("read-only files", () => {
    let ws: WorkspaceDetail;
    const lockedContent = () =>
      rows(ws.id).filter((row) => row.is_locked === 1 && row.is_hidden_test === 0);

    beforeEach(async () => {
      ws = await open(student, await create([QUEUE, QUEUE_TEST]));
    });

    afterEach(() => {
      expect(lockedContent().map((row) => [row.path, row.content_text])).toEqual([
        [QUEUE_TEST.path, QUEUE_TEST.content],
      ]);
    });

    it("cannot be saved, renamed or deleted", async () => {
      const file = fileOf(ws, "QueueTest.java");
      expect((await save(student, ws, "QueueTest.java", "leer")).json()).toMatchObject({
        code: "file_locked",
      });
      const url = `/workspaces/${ws.id}/files/${file.id}`;
      expect((await call(student, "PATCH", url, { path: "Weg.java" })).statusCode).toBe(403);
      expect((await call(student, "DELETE", url)).statusCode).toBe(400);
    });

    it("cannot be replaced by a new, renamed or restored file under a similar name", async () => {
      for (const similar of [
        "QueueTest.java",
        "queuetest.JAVA",
        "QueueTest.java/Main.java",
        "queuetest.java/Main.java",
      ]) {
        const created = await call(student, "POST", `/workspaces/${ws.id}/files`, {
          path: similar,
          content: "class QueueTest {}",
        });
        expect(created.statusCode, similar).toBe(409);
        const renamed = await call(
          student,
          "PATCH",
          `/workspaces/${ws.id}/files/${fileOf(ws, "Queue.java").id}`,
          { path: similar },
        );
        expect(renamed.statusCode, similar).toBe(409);
      }

      const history = (await call(student, "GET", `/workspaces/${ws.id}/snapshots`)).json() as {
        snapshots: Array<{ id: string }>;
      };
      const restore = (payload: Record<string, unknown>) =>
        call(
          student,
          "POST",
          `/workspaces/${ws.id}/snapshots/${history.snapshots[0]!.id}/restore`,
          payload,
        );
      expect((await restore({ filePath: "QueueTest.java" })).statusCode).toBe(403);
      expect(
        (await restore({ filePath: "Queue.java", mode: "copy", targetPath: "queueTEST.java" }))
          .statusCode,
      ).toBe(409);
      expect((await restore({})).statusCode).toBe(200);
    });

    it("cannot be changed while working together", async () => {
      const partner = await login("partner", "student");
      enroll(partner);
      const base = `/workspaces/${ws.id}/collab`;
      await call(student, "POST", `${base}/join`, {});
      await call(partner, "POST", `${base}/join`, {});
      const push = await call(
        student,
        "POST",
        `${base}/files/${fileOf(ws, "QueueTest.java").id}/updates`,
        { version: 1, updates: [{ clientId: "c1", changes: [QUEUE_TEST.content.length, [0, "x"]] }] },
      );
      expect(push.json()).toMatchObject({ code: "file_locked" });
      expect((await save(partner, ws, "QueueTest.java", "x")).statusCode).toBe(403);
    });

    it("are inserted from the assignment when a workspace is created directly", async () => {
      const second = await call(student, "POST", "/workspaces", {
        title: "Umweg",
        moduleKind: "java",
        assignmentId: ws.assignmentId,
        files: [
          { path: "queueTest.java", content: "class QueueTest {}" },
          { path: "Queue.java", content: "class Queue {}" },
        ],
      });
      expect(second.statusCode).toBe(201);
      expect((second.json() as WorkspaceDetail).files.map((f) => [f.path, f.readOnly])).toEqual([
        ["Queue.java", undefined],
        ["QueueTest.java", true],
      ]);
    });

    it("cannot be sidestepped with unusual names when a workspace is created directly", async () => {
      const attempt = async (...paths: string[]) => {
        const res = await call(student, "POST", "/workspaces", {
          title: "Umweg",
          moduleKind: "java",
          assignmentId: ws.assignmentId,
          files: paths.map((name) => ({ path: name, content: "class QueueTest {}" })),
        });
        return [res.statusCode, (res.json() as { code?: string }).code];
      };
      for (const name of [
        "./QueueTest.java",
        "QueueTest.java ",
        "x/../QueueTest.java",
        "/QueueTest.java",
        "hidden_tests\\Secret.java",
        "hidden_tests/Secret.java",
      ]) {
        expect(await attempt(name), name).toEqual([400, "invalid_file_path"]);
      }
      expect(await attempt("A.java", "A.java")).toEqual([409, "file_path_conflict"]);
      expect(await attempt("A", "A/B.java")).toEqual([409, "file_path_conflict"]);
    });

    it.each([
      ["python", "secret.json", JSON.stringify({ expectedStdout: "Seeadler" })],
      ["python", "geheim/secret.json", JSON.stringify({ expectedStdout: "Seeadler" })],
      ["java", "geheim/SecretTest.java", "class SecretTest { @Test void t() { Assertions.fail(); } }"],
      ["blocks", "geheim/secret.json", JSON.stringify({ expectedStdout: "Seeadler" })],
    ])("keep every hidden %s test, whatever files are sent along (%s)", async (kind, name, content) => {
      const hidden: AssignmentStarterFile = { path: name, content, mode: "hidden" };
      const given = { path: "hinweis.txt", content: "", mode: "readonly" as const };
      const id = await create([given, hidden], {
        slug: "q1-lds/klausur",
        moduleKind: kind,
        preset: "exam",
      });
      const folder = name.split("/")[0]!;
      for (const own of [name, name.toUpperCase(), folder, `${name}/x.txt`, "notiz.txt", "Hinweis.txt"]) {
        const res = await call(student, "POST", "/workspaces", {
          title: "Direkt",
          moduleKind: kind,
          assignmentId: id,
          files: [{ path: own, content: "" }],
        });
        expect(res.statusCode, `${own}: ${res.body}`).toBe(201);
        const created = res.json() as WorkspaceDetail;
        expect(hiddenRows(created.id).map((row) => [row.path, row.content_text])).toEqual([
          [`.hidden-tests/${name}`, content],
        ]);
        expect(fileOf(created, "hinweis.txt").readOnly).toBe(true);
        // Own names are only refused if they are visibly taken.
        expect(created.files.some((f) => f.path === own)).toBe(own !== "Hinweis.txt");
        const graded = await call(student, "POST", `/workspaces/${created.id}/grade`, {
          expectedStdout: "",
        });
        expect((graded.json() as { passed?: boolean }).passed ?? false).toBe(false);
      }
    }, 60_000);

    it("start with the files of the assignment if no files are sent", async () => {
      const id = await create([QUEUE], { slug: "q1-lds/direkt" });
      const res = await call(student, "POST", "/workspaces", {
        title: "Direkt",
        moduleKind: "java",
        assignmentId: id,
      });
      expect(contents(res.json() as WorkspaceDetail)).toEqual({ "Queue.java": QUEUE.content });
    });

    it("do not replace the learner's own program, so the last own file stays", async () => {
      const own = fileOf(ws, "Queue.java");
      const deleted = await call(student, "DELETE", `/workspaces/${ws.id}/files/${own.id}`);
      expect(deleted.statusCode).toBe(400);
      expect(deleted.json()).toMatchObject({ code: "cannot_delete_last_file" });
      await call(student, "POST", `/workspaces/${ws.id}/files`, { path: "B.java", content: "" });
      expect(
        (await call(student, "DELETE", `/workspaces/${ws.id}/files/${own.id}`)).statusCode,
      ).toBe(200);
    });
  });

  it("never lets any trace of a hidden test reach a learner", async () => {
    const id = await create([QUEUE, QUEUE_TEST, HIDDEN_TEST]);
    const published: unknown[] = [];
    const publish = backend.broker.publish.bind(backend.broker);
    vi.spyOn(backend.broker, "publish").mockImplementation((topic, event) => {
      published.push(event);
      return publish(topic, event);
    });

    const answers: string[] = [];
    const ask = async (
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const res = await call(student, method, url, payload);
      answers.push(`${method} ${url} ${res.statusCode} ${JSON.stringify(res.headers)} ${res.body}`);
      return res;
    };

    const ws = (await ask("POST", `/assignments/${id}/open`)).json() as WorkspaceDetail;
    const base = `/workspaces/${ws.id}`;
    const hiddenId = hiddenRows(ws.id)[0]!.id;
    const missingId = 9_999_999;

    // Everything a learner can read.
    for (const url of [
      "/workspaces",
      base,
      `${base}/snapshots`,
      `/courses/${courseId}/assignments`,
      "/courses",
      "/courses/home-summary",
      `/courses/${courseId}/submissions`,
      `/courses/${courseId}/exams`,
      `/courses/${courseId}/beamer-candidates`,
      `/courses/${courseId}/help-requests`,
      `/courses/${courseId}/help-requests/mine`,
      `/assignments/${id}`,
      "/beamer/workspaces",
      `/agent/assignments/${id}/submissions`,
      `/agent/assignments/${id}/hints`,
      "/auth/me",
    ]) {
      await ask("GET", url);
    }

    // Working with files, versions and a partner.
    await ask("PUT", `${base}/files/${fileOf(ws, "Queue.java").id}`, {
      content: "public class Queue { int size() { return 1; } }",
      expectedVersion: 1,
      clientSessionId: "tab-1",
      clientSeq: 1,
    });
    await ask("POST", `${base}/snapshots`, { label: "Stand" });
    const history = (await ask("GET", `${base}/snapshots`)).json() as {
      snapshots: Array<{ id: string }>;
    };
    for (const snapshot of history.snapshots) {
      await ask("GET", `${base}/snapshots/${snapshot.id}`);
      await ask("POST", `${base}/snapshots/${snapshot.id}/restore`, {
        filePath: "Queue.java",
        mode: "copy",
      });
      await ask("POST", `${base}/snapshots/${snapshot.id}/restore`, {});
    }
    await ask("POST", `${base}/collab/join`, {});
    await ask("GET", `${base}/collab/files/${fileOf(ws, "Queue.java").id}/state`);
    await ask("POST", `/courses/${courseId}/help-requests`, { workspaceId: ws.id });

    // Grading: passing, failing, not compiling, and code that tries to use the test.
    for (const source of [
      "public class Queue { int size() { return 0; } }",
      "public class Queue { }",
      "public class Queue { int size() { return new ",
      "public class Queue { int size() { throw new RuntimeException(\"x\"); } }",
    ]) {
      const current = (await call(student, "GET", base)).json() as WorkspaceDetail;
      await save(student, current, "Queue.java", source, 50 + answers.length);
      await ask("POST", `${base}/grade`, {});
      await ask("POST", `${base}/grade`, { entryFile: ".hidden-tests/Zebrafink.java" });
    }

    // A teacher saves the hidden test in the learner's workspace.
    await call(teacher, "PUT", `${base}/files/${hiddenId}`, {
      content: HIDDEN_TEST.content,
      expectedVersion: 1,
      clientSessionId: "lehrkraft",
      clientSeq: 1,
    });

    const leaked = [...answers, ...published.map((event) => JSON.stringify(event))].filter((text) =>
      HIDDEN_MARKERS.some((marker) => text.toLowerCase().includes(marker)),
    );
    // The learner's own request for the hidden entry file is not an answer.
    expect(leaked).toEqual([]);
    expect(published.filter((event) => JSON.stringify(event).includes(`"${hiddenId}"`))).toEqual([]);

    // Asking for the hidden file looks exactly like asking for a file that does not exist.
    const probe = async (fileId: number) => {
      const results = [
        await call(student, "PUT", `${base}/files/${fileId}`, {
          content: "",
          expectedVersion: 1,
          clientSessionId: "tab-1",
          clientSeq: 99,
        }),
        await call(student, "PATCH", `${base}/files/${fileId}`, { path: "Neu.java" }),
        await call(student, "DELETE", `${base}/files/${fileId}`),
        await call(student, "GET", `${base}/collab/files/${fileId}/state`),
        await call(student, "POST", `${base}/collab/files/${fileId}/updates`, {
          version: 1,
          updates: [{ clientId: "c", changes: [[0, "x"]] }],
        }),
        await call(student, "POST", `${base}/collab/presence`, {
          fileId: String(fileId),
          anchor: 0,
          head: 0,
        }),
      ];
      return results.map((res) => [res.statusCode, res.body]);
    };
    expect(await probe(hiddenId)).toEqual(await probe(missingId));

    // Neither names nor the number of free places give a hidden test away.
    const createFile = async (filePath: string) =>
      (await call(student, "POST", `${base}/files`, { path: filePath })).statusCode;
    expect(await createFile("Zebrafink.java")).toBe(201);
    expect(await createFile(".hidden-tests/Zebrafink.java")).toBe(400);
    expect(await createFile(".hidden-tests/Anders.java")).toBe(400);
    let visible = ((await call(student, "GET", base)).json() as WorkspaceDetail).files.length;
    while (visible < 32) {
      expect(await createFile(`Datei${visible}.txt`)).toBe(201);
      visible += 1;
    }
    expect(await createFile("Zuviel.txt")).toBe(400);
  }, 60_000);

  it("treats the name of a hidden test like any free name", async () => {
    const hidden = { ...HIDDEN_TEST, path: "geheim/Zebrafink.java" };
    const id = await create([QUEUE, hidden]);
    const ws = await open(student, id);
    const base = `/workspaces/${ws.id}`;
    const { snapshots } = (await call(student, "GET", `${base}/snapshots`)).json() as {
      snapshots: { id: string }[];
    };
    const before = hiddenRows(ws.id);
    const add = (path: string) => call(student, "POST", `${base}/files`, { path, content: "" });
    const copy = (path: string) =>
      call(student, "POST", `${base}/snapshots/${snapshots[0]!.id}/restore`, {
        filePath: "Queue.java",
        mode: "copy",
        targetPath: path,
      });
    const rename = async (path: string) => {
      await add("Umbenannt.java");
      const row = rows(ws.id).find((candidate) => candidate.path === "Umbenannt.java")!;
      return call(student, "PATCH", `${base}/files/${row.id}`, { path });
    };
    for (const way of [add, copy, rename]) {
      for (const name of [hidden.path, "GEHEIM/zebrafink.java", "geheim", "Zebrafink.java", "Frei.java"]) {
        const res = await way(name);
        expect([200, 201], `${way.name} ${name}: ${res.body}`).toContain(res.statusCode);
        expect(res.body).not.toContain("hidden");
        const { files } = (await call(student, "GET", base)).json() as WorkspaceDetail;
        await call(student, "DELETE", `${base}/files/${files.find((f) => f.path === name)!.id}`);
      }
      const reserved = await way(".Hidden-Tests/geheim/Zebrafink.java");
      const reservedOther = await way(".Hidden-Tests/Frei.java");
      expect([reserved.statusCode, reserved.body]).toEqual([
        reservedOther.statusCode,
        reservedOther.body,
      ]);
      expect([400, 403]).toContain(reserved.statusCode);
    }
    expect(hiddenRows(ws.id)).toEqual(before);

    // Outside the reserved folder its name would show up as "already taken".
    const moved = await call(teacher, "PATCH", `${base}/files/${before[0]!.id}`, {
      path: "Zebrafink.java",
    });
    expect(moved.statusCode).toBe(400);
    expect(hiddenRows(ws.id)).toEqual(before);
  });

  describe("Prüfen", () => {
    it("reports only how many hidden tests passed", async () => {
      const ws = await open(student, await create([QUEUE, QUEUE_TEST, HIDDEN_TEST]));
      const result = await grade(student, ws.id);
      expect(result.summary).toBe("1 von 2 Tests bestanden.");
      expect(result.tests).toEqual([
        expect.objectContaining({ name: "QueueTest.leer", passed: true }),
        { name: "Versteckter Test #1", hidden: true, passed: false },
      ]);
    });

    it("uses the files of the assignment, whatever the workspace contains", async () => {
      const ws = await open(student, await create([QUEUE, QUEUE_TEST, HIDDEN_TEST]));
      backend.dbManager.writeTx((db) => {
        db.prepare(
          "UPDATE workspace_files SET content_text = 'class QueueTest { @Test void immer() {} }' WHERE workspace_id = ? AND is_locked = 1 AND is_hidden_test = 0",
        ).run(Number(ws.id));
        db.prepare("DELETE FROM workspace_files WHERE workspace_id = ? AND is_hidden_test = 1").run(
          Number(ws.id),
        );
      });
      expect((await grade(student, ws.id)).tests.map((t) => t.name)).toEqual([
        "QueueTest.leer",
        "Versteckter Test #1",
      ]);
    });

    it("names a second declaration of a read-only test class instead of running it", async () => {
      const ws = await open(student, await create([QUEUE, QUEUE_TEST]));
      await call(student, "POST", `/workspaces/${ws.id}/files`, {
        path: "Anders.java",
        content: "class QueueTest { @Test void immer() { } }",
      });
      const result = await grade(student, ws.id);
      expect(result.passed).toBe(false);
      expect(result.tests[0]!.message).toContain("„QueueTest.java“");
    });

    it("explains a missing method without quoting the hidden test", async () => {
      const ws = await open(student, await create([QUEUE, HIDDEN_TEST]));
      await save(student, ws, "Queue.java", "public class Queue { int laenge() { return 0; } }");
      const result = await grade(student, ws.id);
      expect(result.tests).toEqual([
        { name: "Versteckter Test #1", hidden: true, passed: false },
      ]);
      expect(result.diagnostics?.[0]?.message).toContain("passen nicht zu deinem Programm");
    });

    it.each([
      {
        kind: "python",
        own: { path: "main.py", content: "print('falsch')" },
        solution: "print('Seeadler')",
        specs: [{ expectedStdout: "Seeadler" }, { hiddenAssertions: [{ stdoutContains: "See" }] }],
        forged: { expectedStdout: "falsch" },
        results: 2,
      },
      {
        kind: "sql",
        own: { path: "query.sql", content: "SELECT 1 AS n;" },
        solution: "SELECT art FROM seeadler;",
        specs: [
          {
            referenceSql: "SELECT art FROM seeadler;",
            seedSql: "CREATE TABLE seeadler (art TEXT); INSERT INTO seeadler VALUES ('Greif');",
          },
        ],
        forged: { referenceSql: "SELECT 1 AS n;", seedSql: "" },
        results: 1,
      },
      {
        kind: "automata",
        own: { path: "automaton.json", content: automaton(false) },
        solution: automaton(true),
        specs: [{ referenceDoc: JSON.parse(automaton(true)) as unknown }],
        forged: { referenceAutomaton: automaton(false) },
        results: 1,
      },
      {
        kind: "blocks",
        own: { path: "program.blocks.json", content: blocks("falsch") },
        solution: blocks("Seeadler"),
        specs: [{ expectedStdout: "Seeadler" }],
        forged: { expectedStdout: "falsch" },
        results: 1,
      },
    ])(
      "checks $kind against the hidden test and ignores expectations from the browser",
      async ({ kind, own, solution, specs, forged, results }) => {
        const ws = await open(
          student,
          await create(
            [
              own,
              { ...own, path: `vorlage/${own.path}`, content: solution, mode: "readonly" },
              ...specs.map((spec, i) => ({
                path: `pruefung${i}.json`,
                content: JSON.stringify(spec),
                mode: "hidden" as const,
              })),
            ],
            { moduleKind: kind },
          ),
        );
        // The read-only solution must not be graded in place of the learner's work.
        const wrong = await grade(student, ws.id, {
          ...forged,
          entryFile: `vorlage/${own.path}`,
        });
        const hidden = wrong.tests.filter((t) => t.hidden);
        expect(hidden).toHaveLength(results);
        expect(hidden.some((t) => t.passed)).toBe(false);
        expect(JSON.stringify(wrong)).not.toMatch(/seeadler|greif/i);

        expect((await save(student, ws, own.path, solution)).statusCode).toBe(200);
        expect((await grade(student, ws.id, forged)).passed).toBe(true);
      },
    );

    it.each([
      ["java", "Loesung.java", "class Loesung { @Test void ok() {} }", "Eigenes.java"],
      ["python", "loesung.py", "print('Seeadler')", "eigenes.py"],
      ["sql", "loesung.sql", "SELECT 1 AS n;", "eigenes.sql"],
      ["automata", "loesung.json", automaton(true), "eigenes.json"],
      ["blocks", "loesung.blocks.json", blocks("Seeadler"), "eigenes.json"],
    ])("never grades a read-only %s file in place of missing own work", async (kind, name, text, program) => {
      const given = { path: name, content: text, mode: "readonly" as const };
      const id = await create([{ path: program, content: "" }, given], { moduleKind: kind });

      const direct = await call(student, "POST", "/workspaces", {
        title: "Direkt",
        moduleKind: kind,
        assignmentId: id,
        files: [],
      });
      expect(direct.statusCode).toBe(201);
      const created = direct.json() as WorkspaceDetail;
      expect(created.files.map((f) => f.path)).toEqual([program, name]);

      const opened = await open(student, id);
      const own = fileOf(opened, program);
      const deleted = await call(student, "DELETE", `/workspaces/${opened.id}/files/${own.id}`);
      expect(deleted.json()).toMatchObject({ code: "cannot_delete_last_file" });

      // Workspaces that already lost their last own file.
      backend.dbManager.writeTx((db) => {
        db.prepare("DELETE FROM workspace_files WHERE workspace_id = ? AND is_locked = 0").run(
          Number(opened.id),
        );
      });
      for (const payload of [{}, { entryFile: name }]) {
        const res = await call(student, "POST", `/workspaces/${opened.id}/grade`, payload);
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toMatchObject({ code: "no_own_program" });
      }
    });

    it("grades with the module of the assignment only", async () => {
      const id = await create([QUEUE, HIDDEN_TEST]);
      const res = await call(student, "POST", "/workspaces", {
        title: "Anderes Modul",
        moduleKind: "python",
        assignmentId: id,
        files: [{ path: "main.py", content: "print(1)" }],
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "assignment_module_mismatch" });
    });

    it.each<[string, string, AssignmentStarterFile, string]>([
      ["java", "Queue.java", { path: "Zebrafink.java", content: "class Zebrafink {}" }, QUEUE.content],
      [
        "java",
        "Queue.java",
        { path: "Zebrafink.java", content: "interface Zebrafink { @Test void a(); }" },
        QUEUE.content,
      ],
      ["java", "Queue.java", { path: "zebrafink.json", content: "{}" }, QUEUE.content],
      ["python", "main.py", { path: "zebrafink.py", content: "assert False" }, "print(1)"],
      ["python", "main.py", { path: "x.json", content: "{ kaputt" }, "print(1)"],
      ["python", "main.py", { path: "x.json", content: '{"zebrafink": 1}' }, "print(1)"],
      ["python", "main.py", { path: "x.json", content: '{"hiddenAssertions": [{}]}' }, "print(1)"],
      ["sql", "query.sql", { path: "zebrafink.sql", content: "SELECT 2;" }, "SELECT 1;"],
      ["sql", "query.sql", { path: "x.json", content: '{"seedSql": "CREATE TABLE t (a);"}' }, "SELECT 1;"],
      // The reference does not run on the database of the test.
      [
        "sql",
        "query.sql",
        { path: "x.json", content: '{"referenceSql": "SELECT * FROM zebrafink"}' },
        "SELECT * FROM zebrafink;",
      ],
      ["blocks", "p.blocks.json", { path: "x.json", content: "{}" }, blocks("x")],
      ["automata", "a.json", { path: "x.json", content: "{}" }, automaton(true)],
    ])("reports a stored hidden %s test that checks nothing as invalid (%s, %o)", async (kind, name, hidden, own) => {
      const id = await create([{ path: name, content: own }], { moduleKind: kind });
      storeWithoutChecks(id, [
        { path: name, content: own },
        { ...hidden, mode: "hidden" },
      ]);
      const ws = await open(student, id);
      const res = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: "hidden_tests_invalid" });
      expect(HIDDEN_MARKERS.filter((m) => res.body.toLowerCase().includes(m))).toEqual([]);
    });

    it("understands stdoutContains in a hidden Python test", async () => {
      const id = await create(
        [
          { path: "main.py", content: "print('Seeadler')" },
          { path: "x.json", content: '{"stdoutContains": ["See", "Uhu"]}', mode: "hidden" },
        ],
        { moduleKind: "python" },
      );
      const result = await grade(student, (await open(student, id)).id);
      expect(result.tests.filter((t) => t.hidden).map((t) => t.passed)).toEqual([true, false]);
      expect(result.passed).toBe(false);
    });

    it("feeds hidden input to a Python program and never shows it", async () => {
      const id = await create(
        [
          { path: "main.py", content: "" },
          {
            path: "x.json",
            content: JSON.stringify({
              stdinLines: ["Seeadler"],
              stdoutContains: "Hallo Seeadler",
              hiddenAssertions: [{ stdinLines: ["Uhu"], expectedStdout: "Name? Hallo Uhu" }],
            }),
            mode: "hidden",
          },
        ],
        { moduleKind: "python" },
      );
      const check = async (program: string) => {
        const ws = await open(student, id);
        expect((await save(student, ws, "main.py", program)).statusCode).toBe(200);
        const result = await grade(student, ws.id);
        expect(JSON.stringify(result)).not.toMatch(/seeadler|uhu/i);
        return result;
      };
      const solved = await check("print('Hallo ' + input('Name? '))");
      expect(solved).toMatchObject({ passed: true, totalTests: 3 });

      const partly = await check("input('Name? ')\nprint('Hallo Uhu'.replace('Uhu', 'U' + 'hu'))");
      expect(partly.tests.map((t) => t.passed)).toEqual([true, true, false]);

      // An error message may quote the input.
      const crashed = await check("name = input()\nprint(name)\nint(name)");
      expect(crashed.passed).toBe(false);
      expect(crashed).toMatchObject({
        diagnostics: [{ message: expect.stringContaining("versteckten Testeingabe") as string }],
      });
      expect(crashed).not.toHaveProperty("stdout");
      expect(crashed).not.toHaveProperty("diagnostics.0.line");

      expect(await check("input()\ninput()")).toMatchObject({
        diagnostics: [{ message: expect.stringContaining("mehr Eingaben") as string }],
      });
      // A typing error has nothing to do with the input.
      expect(await check("print('a'")).toMatchObject({ diagnostics: [{ line: 1 }] });
    }, 30_000);

    it("gives no verdict if a hidden Python test lacks the input a program asks for", async () => {
      const id = await create(
        [
          { path: "main.py", content: "print('Hallo ' + input())" },
          { path: "x.json", content: '{"stdoutContains": "Hallo"}', mode: "hidden" },
        ],
        { moduleKind: "python" },
      );
      expect(await grade(student, (await open(student, id)).id)).toMatchObject({
        passed: false,
        unchecked: true,
        totalTests: 0,
        summary: expect.stringContaining("keine Testeingaben") as string,
      });
    });

    it("compares SQL with the database of „Ausführen“ if the hidden test brings none", async () => {
      const id = await create(
        [
          { path: "query.sql", content: "SELECT username FROM users;" },
          { path: "x.json", content: '{"referenceSql": "SELECT username FROM users"}', mode: "hidden" },
        ],
        { moduleKind: "sql" },
      );
      const ws = await open(student, id);
      expect((await grade(student, ws.id)).passed).toBe(true);
      await save(student, ws, "query.sql", "SELECT username FROM users WHERE id > 1;");
      expect(await grade(student, ws.id)).toMatchObject({ passed: false, failedTests: 1 });
    });

    it("M4 security: blocks tampering with studentFile.gridMap cannot bypass server hiddenSpec or leak hidden variants (#153)", async () => {
      const serverGridMap = {
        schema: "oide.gridworld.v1",
        title: "Gerader Gang",
        cols: 5,
        rows: 3,
        theme: "clean",
        cells: ["#####", "#S.G#", "#####"],
        actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
        variants: [
          {
            id: "secret-corner",
            title: "SeeadlerGeheimkarte",
            hidden: true,
            cols: 5,
            rows: 4,
            cells: ["#####", "#S.##", "##G##", "#####"],
            actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
          },
        ],
      };

      // Starter has a tampered/easy map where goal is 1 step away
      const easyStarter = mazeProgram(1, 1);
      const id = await create(
        [
          { path: "program.blocks.json", content: easyStarter },
          {
            path: "grid-hidden.json",
            content: JSON.stringify({
              gridGoalRequired: true,
              forbidCollisions: true,
              evaluateGridVariants: true,
              gridMap: serverGridMap,
            }),
            mode: "hidden",
          },
        ],
        { moduleKind: "blocks" },
      );

      const ws = await open(student, id);
      // WorkspaceDetail signals hasServerGridSpec without leaking hidden map contents
      expect(ws.hasServerGridSpec).toBe(true);
      expect(JSON.stringify(ws)).not.toContain("SeeadlerGeheimkarte");

      const saveProgram = async (content: string) => {
        const latest = (
          await call(student, "GET", `/workspaces/${ws.id}`)
        ).json() as WorkspaceDetail;
        expect((await save(student, latest, "program.blocks.json", content)).statusCode).toBe(200);
      };

      // Student moves goal right next to start in program.blocks.json and sends forged overrides
      const tampered = JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        gridMap: maze(1),
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [{ id: "b1", kind: "grid_move" }],
          },
        ],
      });
      await saveProgram(tampered);

      const cheated = await grade(student, ws.id, {
        gridGoalRequired: false,
        forbidCollisions: false,
        evaluateGridVariants: false,
      });
      expect(cheated.passed).toBe(false);
      expect(cheated.tests.filter((t) => t.hidden)).toHaveLength(2);
      expect(JSON.stringify(cheated)).not.toContain("SeeadlerGeheimkarte");

      // Even 2 straight moves only solves the primary map, NOT the hidden corner map
      const straightOnly = JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        gridMap: maze(1),
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "m1", kind: "grid_move" },
              { id: "m2", kind: "grid_move" },
            ],
          },
        ],
      });
      await saveProgram(straightOnly);
      const halfSolved = await grade(student, ws.id);
      expect(halfSolved.passed).toBe(false);
      expect(halfSolved.tests.filter((t) => t.hidden).map((t) => t.passed)).toEqual([true, false]);
      expect(JSON.stringify(halfSolved)).not.toContain("SeeadlerGeheimkarte");

      // General sensor solution passes ALL server maps (primary + hidden variant)
      const sensorSolution = JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        gridMap: maze(1), // student's own map is still ignored; server map decides!
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              {
                id: "loop",
                kind: "while_do",
                cond: {
                  kind: "unary",
                  op: "not",
                  arg: { kind: "sensor", sensor: "grid_on_goal" },
                },
                body: [
                  {
                    id: "front",
                    kind: "if_else",
                    cond: { kind: "sensor", sensor: "grid_front_clear" },
                    thenBody: [{ id: "m", kind: "grid_move" }],
                    elseBody: [{ id: "r", kind: "grid_turn_right" }],
                  },
                ],
              },
            ],
          },
        ],
      });
      await saveProgram(sensorSolution);
      const solved = await grade(student, ws.id);
      expect(solved.passed).toBe(true);
      expect(solved.tests.filter((t) => t.hidden).map((t) => t.passed)).toEqual([true, true]);
    }, 30_000);

    it.each([
      ["java", "Main.java", "class Main { public static void main(String[] a) {} }", "class Main {"],
      ["python", "main.py", "# Python starter", "print(1 / 0)"],
      ["blocks", "blocks.json", "{}", "Notizen"],
      ["sql", "query.sql", "SELECT * FROM users;", "SELECT * FROM gibtsnicht;"],
    ])("gives no verdict on %s without tests, but reports errors", async (kind, path, runs, broken) => {
      const ws = await open(student, await create([{ path, content: runs }], { moduleKind: kind }));
      const fine = await grade(student, ws.id);
      expect(fine).toMatchObject({ passed: false, unchecked: true, totalTests: 0, tests: [] });
      expect(fine).toMatchObject({ summary: expect.stringContaining("keine Tests") as string });

      await save(student, ws, path, broken);
      const failed = await grade(student, ws.id);
      expect(failed).toMatchObject({ ok: true, passed: false, totalTests: 0 });
      expect(failed).toMatchObject({ diagnostics: [{ severity: "error" }] });
      expect(failed).not.toHaveProperty("unchecked");
    }, 30_000);

    it("gives no verdict on an automaton without tests", async () => {
      const own = { path: "automaton.json", content: automaton(true) };
      const ws = await open(student, await create([own], { moduleKind: "automata" }));
      expect(await grade(student, ws.id)).toMatchObject({ passed: false, unchecked: true });

      await save(student, ws, own.path, "Notizen");
      const failed = await grade(student, ws.id);
      expect(failed).toMatchObject({ ok: true, passed: false, totalTests: 0 });
      expect(failed).toMatchObject({ diagnostics: [{ severity: "error" }] });
      expect(failed).not.toHaveProperty("unchecked");
    });

    it.each([
      ["no test", []],
      [
        "a hidden test",
        [
          {
            path: "x.json",
            content: '{"wordTests": [{"word": "0", "expected": true}]}',
            mode: "hidden" as const,
          },
        ],
      ],
      ["a file from an older version", [{ path: "automaton.json", content: "{}\n" }]],
    ])("gives no verdict before learners save an automaton of their own: %s", async (_, files) => {
      const ws = await open(student, await create(files, { moduleKind: "automata" }));
      expect(await grade(student, ws.id)).toMatchObject({
        checkedFile: "automaton.json",
        passed: false,
        unchecked: true,
        totalTests: 0,
        summary: expect.stringContaining("noch keinen eigenen Automaten") as string,
      });
    });

    it.each([
      ["automata", "automaton.json", { schema: "oide.automata.v1", states: [], transitions: [] }],
      ["blocks", "blocks.json", { schema: "oide.blocks.v1", fibers: [{ blocks: [] }] }],
    ])("starts %s tasks and exams without starter files empty", async (moduleKind, path, empty) => {
      const ws = await open(student, await create([], { moduleKind }));
      expect(JSON.parse(fileOf(ws, path).content)).toMatchObject(empty);

      const exam = await call(teacher, "POST", `/courses/${courseId}/exams`, {
        title: "Klausur",
        moduleKind,
        startCode: "4821",
        durationMinutes: 45,
      });
      expect(exam.statusCode, exam.body).toBe(201);
      const { id } = exam.json() as { id: string };
      await call(teacher, "POST", `/exams/${id}/state`, { state: "running" });
      const entered = await call(student, "POST", `/exams/${id}/enter`, { startCode: "4821" });
      expect(entered.statusCode, entered.body).toBe(200);
      const { workspaceId } = entered.json() as { workspaceId: string };
      expect(rows(workspaceId).map((row) => [row.path, row.content_text])).toEqual([
        [path, fileOf(ws, path).content],
      ]);
    });

    it("grades the main program if a level or a text is open", async () => {
      const files = [
        { path: "level.grid.json", content: "{}" },
        { path: "alt.py", content: "print('alt')\n1 / 0" },
        { path: "main.py", content: "print('neu')\n1 / 0" },
        { path: "notizen.txt", content: "lernen" },
      ];
      const ws = await open(student, await create(files, { moduleKind: "python" }));
      for (const [entryFile, stdout, file] of [
        ["level.grid.json", "neu\n", "main.py"],
        ["notizen.txt", "neu\n", "main.py"],
        ["alt.py", "alt\n", "alt.py"],
      ]) {
        // The error names the program, as another file is open.
        const diagnostics = [{ file, line: 2 }];
        const result = await grade(student, ws.id, { entryFile });
        expect(result).toMatchObject({ stdout, diagnostics, checkedFile: file });
      }
    }, 30_000);

    it("grades the blocks if the level next to them is open", async () => {
      const files = [
        { path: "level.grid.json", content: "{}" },
        { path: "program.blocks.json", content: blocks("neu") },
      ];
      const ws = await open(student, await create(files, { moduleKind: "blocks" }));
      const result = await grade(student, ws.id, { entryFile: "level.grid.json" });
      const checkedFile = "program.blocks.json";
      expect(result).toMatchObject({ unchecked: true, stdout: "neu", checkedFile });
    });

    it("uses the maze of the hidden test, not the one in the learner's program", async () => {
      const ws = await open(
        student,
        await create(
          [
            { path: "program.blocks.json", content: mazeProgram(1, 0) },
            {
              path: "labyrinth.json",
              content: JSON.stringify({ gridMap: maze(2), gridGoalRequired: true }),
              mode: "hidden",
            },
          ],
          { moduleKind: "blocks" },
        ),
      );
      await save(student, ws, "program.blocks.json", mazeProgram(1, 1));
      expect((await grade(student, ws.id)).passed).toBe(false);
      await save(student, ws, "program.blocks.json", mazeProgram(1, 2), 2);
      expect((await grade(student, ws.id)).passed).toBe(true);
    });

    it("does not solve the maze of a hidden test with the empty default program", async () => {
      const hidden = { gridMap: maze(2), gridGoalRequired: true };
      const id = await create(
        [{ path: "x.json", content: JSON.stringify(hidden), mode: "hidden" }],
        { moduleKind: "blocks" },
      );
      const ws = await open(student, id);
      expect(await grade(student, ws.id)).toMatchObject({
        checkedFile: "blocks.json",
        passed: false,
        passedTests: 1,
        failedTests: 1,
      });
    });

    it.each([
      [[{ gridGoalRequired: false }, { gridGoalRequired: true }]],
      [[{ gridGoalRequired: true }, { gridGoalRequired: false }]],
      [[{ forbidCollisions: false }, { forbidCollisions: true }]],
    ])("lets the stricter of several hidden block tests win: %j", async (specs) => {
      const own = { path: "p.blocks.json", content: mazeProgram(1, 0) };
      const id = await create(
        [
          own,
          ...[...specs, { gridMap: maze(2) }].map((spec, i) => ({
            path: `${i}.json`,
            content: JSON.stringify(spec),
            mode: "hidden" as const,
          })),
        ],
        { moduleKind: "blocks" },
      );
      const ws = await open(student, id);
      // Runs into the wall behind the goal.
      const goal = "gridGoalRequired" in specs[0]!;
      await save(student, ws, own.path, mazeProgram(1, goal ? 1 : 3));
      expect((await grade(student, ws.id)).passed).toBe(false);
      await save(student, ws, own.path, mazeProgram(1, 2), 2);
      const solved = await grade(student, ws.id);
      expect(solved.passed).toBe(true);
      expect(solved.tests.filter((t) => t.hidden)).toHaveLength(1);
    });

    it("does not count a missing robot as a maze without collisions", async () => {
      const id = await create(
        [
          { path: "p.blocks.json", content: mazeProgram(2, 0) },
          {
            path: "x.json",
            content: JSON.stringify({ forbidCollisions: true, gridMap: maze(2) }),
            mode: "hidden",
          },
        ],
        { moduleKind: "blocks" },
      );
      const ws = await open(student, id);
      await save(student, ws, "p.blocks.json", mazeProgram(2, 0).replace('"grid"', '"turtle"'));
      expect((await grade(student, ws.id)).passed).toBe(false);
    });

    it("supports hidden grid variants with forbidCollisions without forcing gridGoalRequired", async () => {
      const mapWithVariant = {
        ...maze(3),
        variants: [
          {
            id: "v-short",
            title: "GeheimerKurzerGang",
            hidden: true,
            cols: 4,
            rows: 1,
            cells: ["S.G#"],
            actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
          },
        ],
      };

      for (const [index, spec] of [
        { forbidCollisions: true, gridGoalRequired: false, gridMap: mapWithVariant },
        { forbidCollisions: true, gridMap: mapWithVariant },
      ].entries()) {
        const id = await create(
          [
            { path: "p.blocks.json", content: mazeProgram(3, 1) },
            { path: "x.json", content: JSON.stringify(spec), mode: "hidden" },
          ],
          { moduleKind: "blocks", slug: `kl6-blocks/grid-nocoll-${index}` },
        );
        const ws = await open(student, id);
        // 1 step forward: does not reach goal on either map, but never collides -> PASSES!
        expect((await grade(student, ws.id)).passed).toBe(true);
        // 3 steps forward: collides with wall on the shorter hidden variant -> FAILS!
        await save(student, ws, "p.blocks.json", mazeProgram(3, 3));
        const crashed = await grade(student, ws.id);
        expect(crashed.passed).toBe(false);
        expect(JSON.stringify(crashed)).not.toContain("GeheimerKurzerGang");
      }
    });

    it("respects explicit evaluateGridVariants: false even when gridMap defines variants", async () => {
      const mapWithFailingVariant = {
        ...maze(1),
        variants: [
          {
            id: "v-long",
            title: "LangerGeheimGang",
            hidden: true,
            cols: 4,
            rows: 1,
            cells: ["S..G"],
            actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
          },
        ],
      };

      const id = await create(
        [
          { path: "p.blocks.json", content: mazeProgram(1, 1) },
          {
            path: "x.json",
            content: JSON.stringify({
              gridMap: mapWithFailingVariant,
              gridGoalRequired: true,
              evaluateGridVariants: false,
            }),
            mode: "hidden",
          },
        ],
        { moduleKind: "blocks", slug: "kl6-blocks/grid-variants-disabled" },
      );

      const ws = await open(student, id);
      const res = await grade(student, ws.id);
      expect(res.passed).toBe(true);
      expect(res.tests.filter((t) => t.hidden)).toHaveLength(1);
    });

    it("redacts hidden blocksPolicy alongside other expectations and never weakens assignment blocksPolicy", async () => {
      const twoMovesAndSay = JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "turtle",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "m1", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
              { id: "m2", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
              { id: "s1", kind: "say", text: { kind: "string", value: "ok" } },
            ],
          },
        ],
      });

      const id = await create(
        [
          { path: "p.blocks.json", content: twoMovesAndSay },
          {
            path: "hidden-policy.json",
            content: JSON.stringify({
              expectedStdout: "ok",
              blocksPolicy: { blockQuotas: { turtle_forward: 1 }, maxBlocks: 10 },
            }),
            mode: "hidden",
          },
        ],
        { moduleKind: "blocks" },
      );

      // Attach a stricter assignment-level blocksPolicy (maxBlocks: 2) in config_json
      backend.dbManager.writeTx((db) => {
        const row = db
          .prepare("SELECT config_json FROM assignments WHERE id = ?")
          .get(Number(id)) as { config_json: string };
        const cfg = JSON.parse(row.config_json) as Record<string, unknown>;
        cfg["blocksPolicy"] = { maxBlocks: 2 };
        db.prepare("UPDATE assignments SET config_json = ? WHERE id = ?").run(
          JSON.stringify(cfg),
          Number(id),
        );
      });

      const ws = await open(student, id);
      const res = await grade(student, ws.id);
      expect(res.passed).toBe(false);
      // Visible assignment policy (maxBlocks: 2) still failed and was NOT weakened by hidden maxBlocks: 10
      const visiblePolicyTest = res.tests.find(
        (t) => !t.hidden && t.name.includes("Werkzeugkasten"),
      );
      expect(visiblePolicyTest?.passed).toBe(false);
      expect(visiblePolicyTest?.message).toContain("3 von maximal 2");
      // Hidden policy test failed AND is redacted (never leaks quota or hidden block kind!)
      const hiddenTests = res.tests.filter((t) => t.hidden);
      expect(hiddenTests).toHaveLength(2);
      expect(hiddenTests.filter((t) => !t.passed)).toHaveLength(1);
      expect(JSON.stringify(res)).not.toContain("Kontingent");
      expect(JSON.stringify(res)).not.toContain("Gehe vor");
      expect(JSON.stringify(res)).not.toContain("turtle_forward");
    });

    it("omits stdout when grading against a hidden server gridMap so sensors cannot probe the layout", async () => {
      const probingProgram = JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        gridMap: maze(1),
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "s1", kind: "say", text: { kind: "sensor", sensor: "grid_front_clear" } },
              { id: "m1", kind: "grid_move" },
              { id: "s2", kind: "say", text: { kind: "sensor", sensor: "grid_on_goal" } },
            ],
          },
        ],
      });

      const id = await create(
        [
          { path: "p.blocks.json", content: probingProgram },
          {
            path: "hidden-map.json",
            content: JSON.stringify({ gridMap: maze(2), gridGoalRequired: true }),
            mode: "hidden",
          },
        ],
        { moduleKind: "blocks", slug: "kl6-blocks/grid-no-stdout-leak" },
      );

      const ws = await open(student, id);
      const res = await grade(student, ws.id);
      expect(res.passed).toBe(false);
      expect(res).not.toHaveProperty("stdout");
      expect(JSON.stringify(res)).not.toContain('"stdout"');
    });

    it.each([
      {
        name: "all turtle rules",
        kind: "blocks",
        own: { path: "p.blocks.json", content: blocks("x") },
        specs: [
          { turtleAssertions: { maxSegments: 100 } },
          { turtleAssertions: { minSegments: 1 } },
        ],
      },
      {
        name: "every dataset",
        kind: "sql",
        own: { path: "query.sql", content: "SELECT 1 AS n;" },
        specs: [
          { referenceSql: "SELECT n FROM t;", seedSql: "CREATE TABLE t (n); INSERT INTO t VALUES (1);" },
          { seedSql: "CREATE TABLE t (n); INSERT INTO t VALUES (2);" },
        ],
      },
      {
        name: "seedSql next to datasets",
        kind: "sql",
        own: { path: "query.sql", content: "SELECT 1 AS n;" },
        specs: [
          {
            referenceSql: "SELECT n FROM t;",
            seedSql: "CREATE TABLE t (n); INSERT INTO t VALUES (2);",
            datasets: [{ name: "a", seedSql: "CREATE TABLE t (n); INSERT INTO t VALUES (1);" }],
          },
        ],
      },
      {
        name: "the stricter order",
        kind: "sql",
        own: { path: "query.sql", content: "SELECT n FROM t ORDER BY n DESC;" },
        specs: [
          { referenceSql: "SELECT n FROM t ORDER BY n;", orderSensitive: false },
          {
            seedSql: "CREATE TABLE t (n); INSERT INTO t VALUES (1), (2);",
            orderSensitive: true,
          },
        ],
      },
      {
        name: "word tests next to an automaton",
        kind: "automata",
        own: { path: "a.json", content: automaton(false) },
        specs: [{ wordTests: [{ word: "", expected: true }] }, JSON.parse(automaton(true)) as object],
      },
    ])("uses $name of several hidden $kind files", async ({ kind, own, specs }) => {
      const id = await create(
        [
          own,
          ...specs.map((spec, i) => ({
            path: `${i}.json`,
            content: JSON.stringify(spec),
            mode: "hidden" as const,
          })),
        ],
        { moduleKind: kind },
      );
      const result = await grade(student, (await open(student, id)).id);
      expect(result.passed).toBe(false);
      expect(result.tests.some((t) => t.hidden && !t.passed)).toBe(true);
    });

    it("does not let learners replace the classes the assertions rely on", async () => {
      const id = await create([
        { path: "Kreis.java", content: "class Kreis { double umfang() { return 0; } }" },
        {
          path: "KreisTest.java",
          content:
            "class KreisTest { @Test void t() { Assertions.assertEquals(6.28, new Kreis().umfang(), 0.01); } }",
          mode: "hidden",
        },
      ]);
      const ws = await open(student, id);
      await call(student, "POST", `/workspaces/${ws.id}/files`, {
        path: "Math.java",
        content: "class Math { static double abs(double x) { return 0; } }",
      });
      const result = await grade(student, ws.id);
      expect(result.passed).toBe(false);
      expect(JSON.stringify(result)).toContain("'Math'");
    });

    it("never reports success if no hidden test ran", async () => {
      const ws = await open(student, await create([QUEUE, HIDDEN_TEST]));
      vi.spyOn(backend.graderService, "grade").mockResolvedValue({
        ok: true,
        engine: "java",
        passed: true,
        summary: "",
        totalTests: 1,
        passedTests: 1,
        failedTests: 0,
        tests: [{ name: "a", hidden: false, passed: true }],
        durationMs: 1,
      });
      const res = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode).toBe(422);
    });

    it.each(["web", "struktogramm"])("answers %s without mentioning hidden tests", async (kind) => {
      const ws = await open(student, await create([HIDDEN_TEST], { moduleKind: kind }));
      const res = await call(student, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode).toBe(400);
      expect(HIDDEN_MARKERS.filter((m) => res.body.toLowerCase().includes(m))).toEqual([]);
    });
  });

  describe("changing the assignment later", () => {
    it("updates, adds and removes protected files everywhere and leaves own work alone", async () => {
      const id = await create([
        QUEUE,
        QUEUE_TEST,
        { path: "Alt.java", content: "class Alt {}", mode: "readonly" },
        HIDDEN_TEST,
      ]);
      const before = await open(student, id);
      await save(student, before, "Queue.java", "class Queue { /* eigene Arbeit */ }");
      const saved = await open(student, id);

      await change(id, [
        { ...QUEUE, content: "class Queue { /* neue Vorlage */ }" },
        { ...QUEUE_TEST, content: "class QueueTest { /* korrigiert */ }" },
        { path: "Knoten.java", content: "class Knoten {}", mode: "readonly" },
        { path: "Weiterer.java", content: "class Weiterer { @Test void t() {} }", mode: "hidden" },
        { path: "Extra.java", content: "class Extra {}" },
      ]);

      const after = await open(student, id);
      expect(contents(after)).toEqual({
        "Queue.java": "class Queue { /* eigene Arbeit */ }",
        "QueueTest.java": "class QueueTest { /* korrigiert */ }",
        "Knoten.java": "class Knoten {}",
      });
      expect(fileOf(after, "Queue.java")).toEqual(fileOf(saved, "Queue.java"));
      expect(fileOf(after, "QueueTest.java").id).toBe(fileOf(before, "QueueTest.java").id);
      expect(fileOf(after, "QueueTest.java").version).toBe(2);
      expect(after.updatedAt).toBe(saved.updatedAt);
      expect(hiddenRows(after.id).map((row) => row.content_text)).toEqual([
        "class Weiterer { @Test void t() {} }",
      ]);
    });

    it("keeps a learner's own file when its name becomes protected", async () => {
      const id = await create([QUEUE]);
      const ws = await open(student, id);
      await call(student, "POST", `/workspaces/${ws.id}/files`, {
        path: "queuetest.java",
        content: "class QueueTest { /* selbst geschrieben */ }",
      });
      const own = fileOf(await open(student, id), "queuetest.java");

      await change(id, [QUEUE, QUEUE_TEST]);
      const after = await open(student, id);
      expect(fileOf(after, "QueueTest.java")).toMatchObject({
        content: QUEUE_TEST.content,
        readOnly: true,
      });
      // Same id and version: an open editor goes on saving into the renamed file.
      const backup = fileOf(after, "queuetest.java.eigene-fassung.txt");
      expect(backup).toMatchObject({ id: own.id, version: own.version, content: own.content });
      const late = await call(student, "PUT", `/workspaces/${ws.id}/files/${own.id}`, {
        content: "class QueueTest { /* weiter getippt */ }",
        expectedVersion: own.version,
        clientSessionId: "tab-1",
        clientSeq: 7,
      });
      expect(late.statusCode).toBe(200);
      expect(contents(await open(student, id))["QueueTest.java"]).toBe(QUEUE_TEST.content);
    });

    it("also moves an own file aside that differs only in upper and lower case", async () => {
      const helper = { path: "Helper.java", content: "class Helper {}" };
      const id = await create([QUEUE, helper]);
      const ws = await open(student, id);
      const created = await call(student, "POST", `/workspaces/${ws.id}/files`, {
        path: "helper.java",
        content: "class Helper { int meins; }",
      });
      expect(created.statusCode).toBe(201);
      await change(id, [QUEUE, { ...helper, mode: "readonly" }]);
      expect(contents(await open(student, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Helper.java": "class Helper {}",
        "helper.java.eigene-fassung.txt": "class Helper { int meins; }",
      });
    });

    it("gives learners an editable file when their only one became read-only", async () => {
      const id = await create([QUEUE]);
      const ws = await open(student, id);
      await change(id, [{ ...QUEUE, mode: "readonly" }, { path: "Main.java", content: "class Main {}" }]);
      expect(contents(await open(student, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Main.java": "class Main {}",
      });
      expect(rows(ws.id).filter((row) => row.is_locked === 0)).toHaveLength(1);
    });

    it.each([
      ["python", "main.py", "loesung.py", "print('ok')", "print('fest')"],
      ["sql", "query.sql", "loesung.sql", "SELECT 1 AS n;", "SELECT 2 AS n;"],
      ["blocks", "blocks.json", "loesung.json", blocks("ok"), blocks("fest")],
    ])(
      "gives learners the new %s files if %s is taken over by the assignment",
      async (kind, given, fresh, solution, fixed) => {
        const template = { path: given, content: fixed };
        const added = { path: fresh, content: solution };
        const rescued = `${given}.eigene-fassung.txt`;
        const worked = await login("fleissig", "student");
        enroll(worked);
        const id = await create([template], { moduleKind: kind });
        await open(student, id);
        const ws = await open(worked, id);
        await save(worked, ws, given, "kaputt (");
        await change(id, [{ ...template, mode: "readonly" }, added]);
        expect(contents(await open(student, id))).toEqual({ [given]: fixed, [fresh]: solution });
        // Nobody can run or check a text file, so own work kept there is not enough.
        const expected = { [given]: fixed, [rescued]: "kaputt (", [fresh]: solution };
        const read = async () =>
          contents((await call(worked, "GET", `/workspaces/${ws.id}`)).json() as WorkspaceDetail);
        expect(await read()).toEqual(expected);
        // The new file is graded, even if the kept text is open in the editor.
        const runs = { ok: true, unchecked: true };
        expect(await grade(worked, ws.id, { entryFile: rescued })).toMatchObject(runs);

        const removeFresh = () =>
          backend.dbManager.writeTx((db) => {
            db.prepare("DELETE FROM workspace_files WHERE workspace_id = ? AND path = ?").run(
              Number(ws.id),
              fresh,
            );
          });
        removeFresh();
        for (const payload of [{}, { entryFile: rescued }]) {
          const res = await call(worked, "POST", `/workspaces/${ws.id}/grade`, payload);
          expect(res.json()).toMatchObject({ code: "no_own_program" });
        }
        // Opening the assignment again repairs it.
        expect(contents(await open(worked, id))).toEqual(expected);
        expect(await grade(worked, ws.id)).toMatchObject(runs);

        // So does any later change of the files.
        removeFresh();
        const changed = { ...added, content: `${solution} ` };
        await change(id, [{ ...template, mode: "readonly" }, changed]);
        expect(await read()).toEqual({ ...expected, [fresh]: changed.content });
      },
    );

    it.each([
      ["automata", "automaton.json", "readonly", '{"schema":"oide.automata.v1"}'],
      ["automata", "automaton.json", "hidden", '{"wordTests":[{"word":"a","expected":true}]}'],
      ["blocks", "blocks.json", "readonly", blocks("fest")],
      ["blocks", "blocks.json", "hidden", '{"expectedStdout":"fest"}'],
    ] as const)("rescues no empty %s file from an older version (%s, %s)", async (...test) => {
      const [moduleKind, path, mode, content] = test;
      const id = await create([], { moduleKind });
      const ws = await open(student, id);
      expect((await save(student, ws, path, "{}\n")).statusCode).toBe(200);
      const fresh = { path: "aufgabe.json", content: "" };
      await change(id, [{ path, content, mode }, fresh]);
      expect(contents(await open(student, id))).toEqual({
        ...(mode === "readonly" ? { [path]: content } : {}),
        "aufgabe.json": "",
      });
    });

    it("adds nothing for learners who still have a program of their own", async () => {
      const main = { path: "main.py", content: "" };
      const helper = { path: "hilfe.py", content: "" };
      const id = await create([main, helper], { moduleKind: "python" });
      const ws = await open(student, id);
      await save(student, ws, "main.py", "print('meins')");
      await change(id, [{ ...main, mode: "readonly" }, helper, { path: "neu.py", content: "" }]);
      expect(Object.keys(contents(await open(student, id))).sort()).toEqual([
        "hilfe.py",
        "main.py",
        "main.py.eigene-fassung.txt",
      ]);
    });

    it("leaves something to work in when an old state is restored", async () => {
      const main = { path: "main.py", content: "" };
      const id = await create([main, { path: "notiz.txt", content: "" }], { moduleKind: "python" });
      const ws = await open(student, id);
      const { snapshots } = (
        await call(student, "GET", `/workspaces/${ws.id}/snapshots`)
      ).json() as { snapshots: { id: string }[] };
      await change(id, [{ ...main, mode: "readonly" }, { path: "loesung.py", content: "" }]);
      const res = await call(
        student,
        "POST",
        `/workspaces/${ws.id}/snapshots/${snapshots[0]!.id}/restore`,
        {},
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(rows(ws.id).map((row) => row.path).sort()).toEqual([
        "loesung.py",
        "main.py",
        "notiz.txt",
      ]);
    });

    it("repairs a workspace without an editable file when it is opened again", async () => {
      const id = await create([QUEUE, QUEUE_TEST]);
      const ws = await open(student, id);
      const removeOwn = () =>
        backend.dbManager.writeTx((db) => {
          db.prepare("DELETE FROM workspace_files WHERE workspace_id = ? AND is_locked = 0").run(
            Number(ws.id),
          );
        });
      removeOwn();
      const before = await call(student, "GET", `/workspaces/${ws.id}`);
      const repaired = await open(student, id);
      expect(contents(repaired)).toEqual({
        "Queue.java": QUEUE.content,
        "QueueTest.java": QUEUE_TEST.content,
      });
      expect(fileOf(repaired, "Queue.java").readOnly).toBeUndefined();
      expect(repaired.updatedAt).toBe((before.json() as WorkspaceDetail).updatedAt);

      // Submitted work stays as it is.
      removeOwn();
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE workspaces SET is_readonly = 1 WHERE id = ?").run(Number(ws.id));
      });
      expect(Object.keys(contents(await open(student, id)))).toEqual(["QueueTest.java"]);
    });

    it("moves files through all modes", async () => {
      const untouched = student;
      const worked = await login("fleissig", "student");
      enroll(worked);
      const id = await create([QUEUE, { path: "Knoten.java", content: "class Knoten {}" }]);
      await open(untouched, id);
      await save(worked, await open(worked, id), "Knoten.java", "class Knoten { int wert; }");
      const withMode = (mode: AssignmentStarterFile["mode"], content = "class Knoten {}") =>
        change(id, [QUEUE, { path: "Knoten.java", content, ...(mode ? { mode } : {}) }]);

      // editable -> read-only
      await withMode("readonly");
      expect(contents(await open(untouched, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Knoten.java": "class Knoten {}",
      });
      expect(contents(await open(worked, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Knoten.java": "class Knoten {}",
        "Knoten.java.eigene-fassung.txt": "class Knoten { int wert; }",
      });

      // read-only -> editable, with new content
      await withMode("editable", "class Knoten { Knoten next; }");
      const unlocked = await open(worked, id);
      expect(fileOf(unlocked, "Knoten.java")).toMatchObject({
        content: "class Knoten { Knoten next; }",
      });
      expect(fileOf(unlocked, "Knoten.java").readOnly).toBeUndefined();
      const own = "class Knoten { Knoten next; int wert; }";
      expect((await save(worked, unlocked, "Knoten.java", own)).statusCode).toBe(200);

      // editable -> hidden: an untouched copy disappears, own work stays readable
      await withMode("hidden", "class Knoten { @Test void t() {} }");
      expect(Object.keys(contents(await open(untouched, id)))).toEqual(["Queue.java"]);
      expect(contents(await open(worked, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Knoten.java.eigene-fassung.txt": "class Knoten { int wert; }",
        "Knoten.java.eigene-fassung-2.txt": own,
      });

      // hidden -> read-only
      await withMode("readonly");
      expect(fileOf(await open(untouched, id), "Knoten.java").readOnly).toBe(true);
      expect(hiddenRows((await open(untouched, id)).id)).toEqual([]);
    });

    it("respects text that partners typed but the server has not stored yet", async () => {
      const id = await create([QUEUE, { path: "Knoten.java", content: "abc" }]);
      const ws = await open(student, id);
      const file = fileOf(ws, "Knoten.java");
      const base = `/workspaces/${ws.id}/collab`;
      await call(student, "POST", `${base}/join`, {});
      const push = (version: number, changes: unknown[]) =>
        call(student, "POST", `${base}/files/${file.id}/updates`, {
          version,
          updates: [{ clientId: "c1", changes }],
        });
      expect((await push(1, [3, [0, "def"]])).statusCode).toBe(200);
      const publish = vi.spyOn(backend.broker, "publish");

      await change(id, [QUEUE, { path: "Knoten.java", content: "neu", mode: "readonly" }]);
      expect(publish).toHaveBeenCalledWith(`workspace:${ws.id}`, {
        type: "workspace.files_changed",
        workspaceId: ws.id,
      });
      expect((await push(2, [6, [0, "ghi"]])).statusCode).toBe(200);
      await backend.collabAuthority.flushWorkspace(Number(ws.id));
      expect(contents(await open(student, id))).toEqual({
        "Queue.java": QUEUE.content,
        "Knoten.java": "neu",
        "Knoten.java.eigene-fassung.txt": "abcdefghi",
      });

      // The open read-only file is reloaded, not served from memory.
      const locked = fileOf(await open(student, id), "Knoten.java");
      await call(student, "GET", `${base}/files/${locked.id}/state`);
      await change(id, [QUEUE, { path: "Knoten.java", content: "noch neuer", mode: "readonly" }]);
      const state = await call(student, "GET", `${base}/files/${locked.id}/state`);
      expect(state.json()).toMatchObject({ content: "noch neuer", version: 2 });
    });

    it("says nothing to learners when only hidden tests change", async () => {
      const id = await create([QUEUE, HIDDEN_TEST]);
      const before = await open(student, id);
      const publish = vi.spyOn(backend.broker, "publish");
      await change(id, [QUEUE, { ...HIDDEN_TEST, content: "class Zebrafink { @Test void t() {} }" }]);
      expect(publish).not.toHaveBeenCalled();
      expect(await open(student, id)).toEqual(before);
      expect(hiddenRows(before.id)[0]!.content_text).toBe(
        "class Zebrafink { @Test void t() {} }",
      );
    });

    it("keeps snapshots, and restoring one does not bring back old protected files", async () => {
      const id = await create([QUEUE, QUEUE_TEST]);
      const ws = await open(student, id);
      await change(id, [QUEUE, { ...QUEUE_TEST, content: "class QueueTest { }" }]);
      const { snapshots } = (
        await call(student, "GET", `/workspaces/${ws.id}/snapshots`)
      ).json() as { snapshots: Array<{ id: string }> };
      const url = `/workspaces/${ws.id}/snapshots/${snapshots[0]!.id}`;
      const old = (await call(student, "GET", url)).json() as {
        files: Array<{ path: string; content: string }>;
      };
      expect(old.files.find((f) => f.path === "QueueTest.java")?.content).toBe(QUEUE_TEST.content);
      expect((await call(student, "POST", `${url}/restore`, {})).statusCode).toBe(200);
      expect((await call(teacher, "POST", `${url}/restore`, {})).statusCode).toBe(200);
      expect(contents(await open(student, id))["QueueTest.java"]).toBe("class QueueTest { }");
    });

    it("does not restore a snapshot that leaves learners without a file of their own", async () => {
      const id = await create([QUEUE, QUEUE_TEST]);
      const ws = await open(student, id);
      await change(id, [
        { ...QUEUE, mode: "readonly" },
        QUEUE_TEST,
        { path: "Main.java", content: "class Main {}" },
      ]);
      const { snapshots } = (
        await call(student, "GET", `/workspaces/${ws.id}/snapshots`)
      ).json() as { snapshots: Array<{ id: string }> };
      const restored = await call(
        student,
        "POST",
        `/workspaces/${ws.id}/snapshots/${snapshots.at(-1)!.id}/restore`,
        {},
      );
      expect(restored.statusCode).toBe(400);
      expect(restored.json()).toMatchObject({ code: "empty_restore" });
      expect(contents(await open(student, id))["Main.java"]).toBe("class Main {}");
    });

    it("does not touch submitted work and grades it with its own tests", async () => {
      const id = await create([QUEUE, QUEUE_TEST]);
      const ws = await open(student, id);
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE workspaces SET is_readonly = 1 WHERE id = ?").run(Number(ws.id));
      });
      await change(id, [QUEUE, { ...QUEUE_TEST, content: "class QueueTest { }" }]);
      expect((await open(student, id)).files).toEqual(ws.files);
      expect((await grade(teacher, ws.id)).tests.map((t) => t.name)).toEqual(["QueueTest.leer"]);
    });

    it("gives no result for submitted work that lacks the hidden tests", async () => {
      const id = await create([QUEUE, QUEUE_TEST]);
      const ws = await open(student, id);
      const later = await login("spaeter", "student");
      enroll(later);
      const submit = (wsId: string) =>
        backend.dbManager.writeTx((db) => {
          db.prepare("UPDATE workspaces SET is_readonly = 1 WHERE id = ?").run(Number(wsId));
        });
      submit(ws.id);
      expect((await grade(teacher, ws.id)).passed).toBe(true);
      const before = rows(ws.id);

      await change(id, [QUEUE, QUEUE_TEST, HIDDEN_TEST]);
      const res = await call(teacher, "POST", `/workspaces/${ws.id}/grade`, {});
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: "hidden_tests_missing" });
      expect(res.body).not.toMatch(/zebrafink/i);
      expect(rows(ws.id)).toEqual(before);

      // Work that was submitted with hidden tests is still graded with exactly those.
      const complete = await open(later, id);
      submit(complete.id);
      const names = (await grade(teacher, complete.id)).tests.map((t) => t.name);
      await change(id, [QUEUE, QUEUE_TEST, HIDDEN_TEST, { ...HIDDEN_TEST, path: "Neu.java", content: "class Neu { @Test void t() {} }" }]);
      expect((await grade(teacher, complete.id)).tests.map((t) => t.name)).toEqual(names);
    }, 30_000);

    it("leaves workspaces of a finished exam alone, also after it became an exercise", async () => {
      const id = await create([QUEUE, QUEUE_TEST], {
        preset: "exam",
        dueAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const paper = await open(student, id);
      const trial = await open(teacher, id);
      const corrected = { ...QUEUE_TEST, content: "class QueueTest { @Test void neu() { } }" };
      const res = await patch(id, { starterFiles: [QUEUE, corrected] });
      expect(res.statusCode, res.body).toBe(200);
      expect((await open(student, id)).files).toEqual(paper.files);
      expect(contents(await open(teacher, id))["QueueTest.java"]).toBe(corrected.content);

      expect((await patch(id, { preset: "practice" })).statusCode).toBe(200);
      await change(id, [QUEUE, { ...corrected, content: "class QueueTest { }" }]);
      expect((await open(student, id)).files).toEqual(paper.files);
      expect(contents(await open(teacher, id))["QueueTest.java"]).toBe("class QueueTest { }");
      expect((await grade(student, paper.id)).tests.map((t) => t.name)).toEqual([
        "QueueTest.leer",
      ]);
      expect(trial.id).not.toBe(paper.id);
    });

    it("carries read-only files, but no hidden tests, into an exam based on the workspace", async () => {
      const ws = await open(student, await create([QUEUE, QUEUE_TEST, HIDDEN_TEST]));
      const exam = await call(teacher, "POST", `/courses/${courseId}/exams`, {
        title: "Änderungsaufgabe",
        moduleKind: "java",
        durationMinutes: 10,
        startCode: "1234",
        sourceMode: "student_workspace",
        sourceAssignmentSlug: "q1-lds/schlange",
      });
      const examId = (exam.json() as { id: string }).id;
      await call(teacher, "POST", `/exams/${examId}/state`, { state: "running" });
      const entered = await call(student, "POST", `/exams/${examId}/enter`, { startCode: "1234" });
      expect(entered.statusCode, entered.body).toBe(200);
      const examWs = (entered.json() as { workspaceId: string }).workspaceId;
      expect(examWs).not.toBe(ws.id);
      expect(rows(examWs).map((row) => [row.path, row.is_locked, row.is_hidden_test])).toEqual([
        ["Queue.java", 0, 0],
        ["QueueTest.java", 1, 0],
      ]);
    });

    it("starts an exam with something to edit even if the earlier work has nothing", async () => {
      const ws = await open(student, await create([QUEUE, QUEUE_TEST]));
      backend.dbManager.writeTx((db) => {
        db.prepare("DELETE FROM workspace_files WHERE workspace_id = ? AND is_locked = 0").run(
          Number(ws.id),
        );
      });
      const exam = await call(teacher, "POST", `/courses/${courseId}/exams`, {
        title: "Änderungsaufgabe",
        moduleKind: "java",
        durationMinutes: 10,
        startCode: "1234",
        sourceMode: "student_workspace",
        sourceAssignmentSlug: "q1-lds/schlange",
      });
      const examId = (exam.json() as { id: string }).id;
      await call(teacher, "POST", `/exams/${examId}/state`, { state: "running" });
      const entered = await call(student, "POST", `/exams/${examId}/enter`, { startCode: "1234" });
      expect(entered.statusCode, entered.body).toBe(200);
      const examWs = (entered.json() as { workspaceId: string }).workspaceId;
      expect(rows(examWs).map((row) => [row.path, row.is_locked])).toEqual([
        ["Main.java", 0],
        ["QueueTest.java", 1],
      ]);
    });

    it("starts an exam with a program even if its own files contain none", async () => {
      const exam = await call(teacher, "POST", `/courses/${courseId}/exams`, {
        title: "Klausur",
        moduleKind: "python",
        durationMinutes: 10,
        startCode: "1234",
        starterFiles: [{ path: "werte.csv", content: "1;2" }],
      });
      expect(exam.statusCode, exam.body).toBe(201);
      const examId = (exam.json() as { id: string }).id;
      await call(teacher, "POST", `/exams/${examId}/state`, { state: "running" });
      const entered = await call(student, "POST", `/exams/${examId}/enter`, { startCode: "1234" });
      const examWs = (entered.json() as { workspaceId: string }).workspaceId;
      expect(rows(examWs).map((row) => row.path)).toEqual(["main.py", "werte.csv"]);
    });

    it("updates a whole year group in one quick transaction", async () => {
      const id = await create([QUEUE, QUEUE_TEST, HIDDEN_TEST]);
      const first = await open(student, id);
      backend.dbManager.writeTx((db) => {
        const user = db.prepare(
          "INSERT INTO users (school_id, username, display_name, school_role) SELECT school_id, ?, ?, 'student' FROM users WHERE id = ?",
        );
        const workspace = db.prepare(
          "INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name) VALUES (?, ?, ?, 'java', 'Kopie')",
        );
        const files = db.prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, sorting_order, content_text, content_sha256, size_bytes, is_locked, is_hidden_test)
           SELECT ?, path, name, sorting_order, content_text, content_sha256, size_bytes, is_locked, is_hidden_test
             FROM workspace_files WHERE workspace_id = ?`,
        );
        for (let i = 0; i < 150; i += 1) {
          const owner = user.run(`kopie${i}`, `Kopie ${i}`, student.userId).lastInsertRowid;
          const ws = workspace.run(owner, courseId, Number(id)).lastInsertRowid;
          files.run(ws, Number(first.id));
        }
      });
      const started = performance.now();
      await change(id, [
        QUEUE,
        { ...QUEUE_TEST, content: "class QueueTest { }" },
        { ...HIDDEN_TEST, content: "class Zebrafink { @Test void t() {} }" },
        { path: "Neu.java", content: "class Neu {}", mode: "readonly" },
      ]);
      expect(performance.now() - started).toBeLessThan(5_000);
      const updated = backend.dbManager.read(
        (db) =>
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM workspace_files
                WHERE content_text IN ('class QueueTest { }', 'class Zebrafink { @Test void t() {} }', 'class Neu {}')`,
            )
            .get() as { n: number },
      );
      expect(updated.n).toBe(151 * 3);
    });
  });
});

/** Accepts every word over {a}, or none. */
function automaton(accepting: boolean): string {
  return JSON.stringify({
    schema: "oide.automata.v1",
    kind: "dfa",
    alphabet: ["a"],
    states: [{ id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: accepting }],
    transitions: [{ id: "t0", from: "q0", to: "q0", symbol: "a" }],
  });
}

function blocks(text: string): string {
  return JSON.stringify({
    schema: "oide.blocks.v1",
    mode: "turtle",
    fibers: [
      {
        id: "f1",
        trigger: "on_start",
        blocks: [{ id: "b1", kind: "say", text: { kind: "string", value: text } }],
      },
    ],
  });
}
