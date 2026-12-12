import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeCoursePull,
  executeCourseSync,
  planCourseSync,
} from "./course-sync.js";
import type { FetchLike } from "../mcp/stdio-server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createValidCourseFixture(): string {
  const root = makeTempDir("oide-sync-course-");
  const task1Dir = path.join(root, "blocks", "01-queue", "t1-einstieg");
  const task2Dir = path.join(root, "blocks", "01-queue", "t2-zaehlen");

  mkdirSync(path.join(task1Dir, "starter"), { recursive: true });
  mkdirSync(path.join(task2Dir, "starter"), { recursive: true });
  mkdirSync(path.join(task2Dir, "tests", "basis"), { recursive: true });

  writeFileSync(
    path.join(root, "oide-course.yaml"),
    [
      "apiVersion: oide.dev/v1",
      "kind: Course",
      "namespace: q1-lds",
      'slug: "2026-27/q1-inf-gk1"',
      'title: "Q1 Informatik GK1"',
      'schoolYear: "2026/27"',
      "gradeBand: sek2",
      "blocks:",
      "  - slug: block-01-queue",
      '    title: "Block 1: Queue"',
      "    tasks:",
      "      - path: blocks/01-queue/t1-einstieg",
      "      - path: blocks/01-queue/t2-zaehlen",
      "        continueFromSlug: q1-lds/b1-einstieg",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    path.join(task1Dir, "oide.yaml"),
    [
      "apiVersion: oide.dev/v1",
      "kind: Task",
      "slug: q1-lds/b1-einstieg",
      'title: "Einstieg Queue"',
      "module: java",
      "visibility: department",
      "materialScope: oer",
      'license: "CC-BY-SA-4.0"',
      "pedagogy:",
      "  layer: intro",
      "  preset: practice",
      "files:",
      "  starterDir: starter",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(task1Dir, "starter", "Main.java"),
    "public class Main {}\n",
    "utf8",
  );

  writeFileSync(
    path.join(task2Dir, "oide.yaml"),
    [
      "apiVersion: oide.dev/v1",
      "kind: Task",
      "slug: q1-lds/b1-zaehlen",
      'title: "Elemente zählen"',
      "module: java",
      "visibility: department",
      "materialScope: oer",
      'license: "CC-BY-SA-4.0"',
      "pedagogy:",
      "  layer: core",
      "  preset: practice",
      "files:",
      "  starterDir: starter",
      "testing:",
      "  runner: junit5",
      "  tiers:",
      "    - name: basis",
      "      dir: tests/basis",
      "      visibleToStudents: true",
      "      weight: 1",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(task2Dir, "starter", "QueueZaehler.java"),
    "public class QueueZaehler {}\n",
    "utf8",
  );
  writeFileSync(
    path.join(task2Dir, "tests", "basis", "QueueZaehlerTest.java"),
    "public class QueueZaehlerTest {}\n",
    "utf8",
  );

  return root;
}

describe("@oide/cli Course-as-Code sync & pull", () => {
  it("plans deterministic SHA-256 hashes for a valid course with 2 tasks", () => {
    const courseDir = createValidCourseFixture();
    const res1 = planCourseSync(courseDir);
    const res2 = planCourseSync(courseDir);

    expect(res1.ok).toBe(true);
    expect(res1.plan).toBeDefined();
    expect(res1.plan!.courseSlug).toBe("2026-27/q1-inf-gk1");
    expect(res1.plan!.tasks).toHaveLength(2);
    expect(res1.plan!.tasks[0]!.taskSlug).toBe("q1-lds/b1-einstieg");
    expect(res1.plan!.tasks[1]!.taskSlug).toBe("q1-lds/b1-zaehlen");
    expect(res1.plan!.tasks[1]!.continueFromSlug).toBe("q1-lds/b1-einstieg");
    expect(res1.plan!.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res1.plan!.planSha256).toBe(res2.plan!.planSha256);
  });

  it("rejects path traversal and symlinks escaping the course directory", () => {
    const courseDir = createValidCourseFixture();
    const outsideDir = makeTempDir("oide-outside-");
    const secretFile = path.join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET", "utf8");

    // 1. Symlink inside starter/ pointing outside courseDir
    symlinkSync(
      secretFile,
      path.join(courseDir, "blocks", "01-queue", "t1-einstieg", "starter", "leak.txt"),
    );

    const symlinkRes = planCourseSync(courseDir);
    expect(symlinkRes.ok).toBe(false);
    expect(
      symlinkRes.diagnostics.some((d) => d.code === "PATH_TRAVERSAL_FORBIDDEN"),
    ).toBe(true);

    // 2. Explicit `..` traversal in oide-course.yaml
    const traversalCourseDir = makeTempDir("oide-traversal-");
    writeFileSync(
      path.join(traversalCourseDir, "oide-course.yaml"),
      [
        "apiVersion: oide.dev/v1",
        "kind: Course",
        "namespace: q1-lds",
        'slug: "2026-27/q1-evil"',
        'title: "Evil"',
        'schoolYear: "2026/27"',
        "gradeBand: sek2",
        "blocks:",
        "  - slug: b1",
        '    title: "B1"',
        "    tasks:",
        "      - path: ../outside-task",
        "",
      ].join("\n"),
      "utf8",
    );

    const travRes = planCourseSync(traversalCourseDir);
    expect(travRes.ok).toBe(false);
    expect(
      travRes.diagnostics.some((d) => d.code === "PATH_TRAVERSAL_FORBIDDEN"),
    ).toBe(true);
  });

  it("performs --dry-run without HTTP calls and live sync with Bearer token without leaking credentials", async () => {
    const courseDir = createValidCourseFixture();
    let fetchCalls = 0;
    let capturedAuth: string | undefined;
    let capturedUrl: string | undefined;

    const mockFetch: FetchLike = async (url, init) => {
      fetchCalls += 1;
      capturedUrl = url;
      capturedAuth = init?.headers?.["Authorization"];
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => '{"ok":true}',
      };
    };

    const dryRes = await executeCourseSync(
      {
        courseDir,
        dryRun: true,
      },
      mockFetch,
    );
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.syncedTaskCount).toBe(2);
    expect(fetchCalls).toBe(0);

    const secretToken = "oidea2_superSecretTokenValue12345";
    const liveRes = await executeCourseSync(
      {
        courseDir,
        apiUrl: "https://ide.example.school/",
        agentToken: secretToken,
        dryRun: false,
      },
      mockFetch,
    );
    expect(liveRes.ok).toBe(true);
    expect(liveRes.dryRun).toBe(false);
    expect(liveRes.remoteStatus).toBe(200);
    expect(fetchCalls).toBe(1);
    expect(capturedUrl).toBe("https://ide.example.school/api/v2/agent/courses/sync");
    expect(capturedAuth).toBe(`Bearer ${secretToken}`);

    // Verify error redaction never leaks the raw token
    const failingFetch: FetchLike = async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => `Unauthorized for token ${secretToken}`,
    });
    const failedRes = await executeCourseSync(
      {
        courseDir,
        apiUrl: "https://ide.example.school",
        agentToken: secretToken,
      },
      failingFetch,
    );
    expect(failedRes.ok).toBe(false);
    expect(failedRes.errorMessage).not.toContain(secretToken);
    expect(failedRes.errorMessage).toContain("[REDACTED]");
  });

  it("writes valid files on executeCoursePull and atomically rejects hostile ../evil.txt responses", async () => {
    const outDir = makeTempDir("oide-pull-out-");
    const goodFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: [
          { path: "oide-course.yaml", content: "apiVersion: oide.dev/v1\n" },
          {
            path: "blocks/01/starter/Main.java",
            contentBase64: Buffer.from("class Main {}\n", "utf8").toString("base64"),
          },
        ],
      }),
      text: async () => "",
    });

    const pullOk = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir,
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      goodFetch,
    );
    expect(pullOk.ok).toBe(true);
    expect(pullOk.writtenFiles).toEqual([
      "oide-course.yaml",
      "blocks/01/starter/Main.java",
    ]);
    expect(readFileSync(path.join(outDir, "blocks/01/starter/Main.java"), "utf8")).toBe(
      "class Main {}\n",
    );

    // Hostile API response with ../evil.txt MUST be rejected BEFORE writing anything
    const hostileOut = makeTempDir("oide-pull-hostile-");
    const hostileFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: [
          { path: "safe.txt", content: "should not be written" },
          { path: "../evil.txt", content: "pwned" },
        ],
      }),
      text: async () => "",
    });

    const pullFail = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir: hostileOut,
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      hostileFetch,
    );
    expect(pullFail.ok).toBe(false);
    expect(pullFail.errorCode).toBe("PATH_TRAVERSAL_FORBIDDEN");
    expect(pullFail.writtenFiles).toEqual([]);
    expect(existsSync(path.join(hostileOut, "safe.txt"))).toBe(false);
    expect(existsSync(path.resolve(hostileOut, "../evil.txt"))).toBe(false);
  });
});
