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
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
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

  it("rejects pre-existing dangling symlinks inside --out without creating outside target files, and rejects duplicate paths", async () => {
    const outDir = makeTempDir("oide-pull-dangling-");
    const outsideDir = makeTempDir("oide-pull-outside-");
    const outsideTarget = path.join(outsideDir, "escaped-create.txt");

    // Pre-existing DANGLING symlink inside outDir pointing to non-existent outsideTarget
    symlinkSync(outsideTarget, path.join(outDir, "pwn.txt"));

    const danglingFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: [{ path: "pwn.txt", content: "escaped!" }],
      }),
      text: async () => "",
    });

    const danglingRes = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir,
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      danglingFetch,
    );
    expect(danglingRes.ok).toBe(false);
    expect(danglingRes.errorCode).toBe("PATH_TRAVERSAL_FORBIDDEN");
    expect(existsSync(outsideTarget)).toBe(false);

    // Duplicate normalized destination paths must be rejected atomically
    const dupOut = makeTempDir("oide-pull-dup-");
    const dupFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: [
          { path: "starter/Main.java", content: "v1" },
          { path: "starter\\Main.java", content: "v2" },
        ],
      }),
      text: async () => "",
    });
    const dupRes = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir: dupOut,
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      dupFetch,
    );
    expect(dupRes.ok).toBe(false);
    expect(dupRes.errorCode).toBe("DUPLICATE_PULL_PATH");
    expect(existsSync(path.join(dupOut, "starter/Main.java"))).toBe(false);
  });

  it("enforces strict --api URL validation and redacts tokens BEFORE slicing at 200 chars", async () => {
    const courseDir = createValidCourseFixture();
    let fetchCalls = 0;
    const neverCalledFetch: FetchLike = async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    };

    for (const badUrl of [
      "file:///etc/passwd",
      "https://user:pass@example.com",
      "https://example.com/api?debug=1",
      "https://example.com/api#frag",
    ]) {
      const syncBad = await executeCourseSync(
        {
          courseDir,
          apiUrl: badUrl,
          agentToken: "oidea2_validToken123456",
          dryRun: false,
        },
        neverCalledFetch,
      );
      expect(syncBad.ok).toBe(false);
      expect(syncBad.errorCode).toBe("INVALID_API_URL");

      const pullBad = await executeCoursePull(
        {
          courseSlug: "2026-27/q1-inf-gk1",
          outDir: makeTempDir("oide-bad-url-"),
          apiUrl: badUrl,
          agentToken: "oidea2_validToken123456",
        },
        neverCalledFetch,
      );
      expect(pullBad.ok).toBe(false);
      expect(pullBad.errorCode).toBe("INVALID_API_URL");
    }
    expect(fetchCalls).toBe(0);

    // Token straddling the 200-char boundary must NEVER leak a partial prefix
    const boundaryToken = "oidea2_boundarySecret987654321";
    const straddlingBody = `${"E".repeat(190)}${boundaryToken} trailing`;
    const boundaryFetch: FetchLike = async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
      text: async () => straddlingBody,
    });

    const syncErr = await executeCourseSync(
      {
        courseDir,
        apiUrl: "https://ide.example.school",
        agentToken: boundaryToken,
      },
      boundaryFetch,
    );
    expect(syncErr.ok).toBe(false);
    expect(syncErr.errorMessage).not.toContain("oidea2_");
    expect(syncErr.errorMessage).not.toContain("boundarySecret");
    expect(syncErr.errorMessage).toContain("[REDACTED]");
  });

  it("enforces file-count and single-file-byte limits in both planCourseSync and executeCoursePull", async () => {
    // 1. Oversized single file in planCourseSync
    const bigCourse = createValidCourseFixture();
    writeFileSync(
      path.join(bigCourse, "blocks", "01-queue", "t1-einstieg", "starter", "huge.bin"),
      Buffer.alloc(MAX_SYNC_FILE_BYTES + 1, 0x41),
    );
    const bigPlan = planCourseSync(bigCourse);
    expect(bigPlan.ok).toBe(false);
    expect(
      bigPlan.diagnostics.some((d) => d.code === "FILE_SIZE_LIMIT_EXCEEDED"),
    ).toBe(true);

    // 2. Oversized file count in executeCoursePull
    const tooManyFilesFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: Array.from({ length: MAX_SYNC_FILES + 1 }, (_, i) => ({
          path: `f_${i}.txt`,
          content: "ok",
        })),
      }),
      text: async () => "",
    });
    const pullCountFail = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir: makeTempDir("oide-pull-many-"),
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      tooManyFilesFetch,
    );
    expect(pullCountFail.ok).toBe(false);
    expect(pullCountFail.errorCode).toBe("FILE_COUNT_LIMIT_EXCEEDED");

    // 3. Oversized single file in executeCoursePull
    const bigPullFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        courseSlug: "2026-27/q1-inf-gk1",
        files: [
          {
            path: "big.txt",
            content: "A".repeat(MAX_SYNC_FILE_BYTES + 10),
          },
        ],
      }),
      text: async () => "",
    });
    const pullBigFail = await executeCoursePull(
      {
        courseSlug: "2026-27/q1-inf-gk1",
        outDir: makeTempDir("oide-pull-big-"),
        apiUrl: "https://ide.example.school",
        agentToken: "oidea2_pullToken123456",
      },
      bigPullFetch,
    );
    expect(pullBigFail.ok).toBe(false);
    expect(pullBigFail.errorCode).toBe("FILE_SIZE_LIMIT_EXCEEDED");
  });

  it("rejects escaping oide-course.yaml manifest symlinks and internal directory symlink cycles", () => {
    // 1. Escaping oide-course.yaml symlink
    const outsideDir = makeTempDir("oide-outside-manifest-");
    const outsideManifest = path.join(outsideDir, "external-course.yaml");
    writeFileSync(outsideManifest, "apiVersion: oide.dev/v1\nkind: Course\n", "utf8");

    const courseWithEscapingManifest = makeTempDir("oide-symlink-manifest-");
    symlinkSync(outsideManifest, path.join(courseWithEscapingManifest, "oide-course.yaml"));

    const manifestRes = planCourseSync(courseWithEscapingManifest);
    expect(manifestRes.ok).toBe(false);
    expect(
      manifestRes.diagnostics.some((d) => d.code === "PATH_TRAVERSAL_FORBIDDEN"),
    ).toBe(true);

    // 2. Internal directory symlink cycle inside task directory
    const cycleCourse = createValidCourseFixture();
    const task1Dir = path.join(cycleCourse, "blocks", "01-queue", "t1-einstieg");
    symlinkSync(task1Dir, path.join(task1Dir, "starter", "self-loop"));

    const cycleRes = planCourseSync(cycleCourse);
    expect(cycleRes.ok).toBe(false);
    expect(
      cycleRes.diagnostics.some((d) => d.code === "SYMLINK_CYCLE_DETECTED"),
    ).toBe(true);
  });
});
