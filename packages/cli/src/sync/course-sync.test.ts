import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_COURSE_SYNC_TASK_FILES,
  type CourseSyncRequest,
  type CourseSyncResponse,
} from "@oide/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../bin.js";
import {
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
  executeCourseSync,
  planCourseSync,
} from "./course-sync.js";
import { formatSyncReport } from "./report.js";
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

const TASK_1 = path.join("blocks", "01-queue", "t1-einstieg");
const TASK_2 = path.join("blocks", "01-queue", "t2-zaehlen");

function put(root: string, relPath: string, content: string | Buffer): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** Adds lines to the manifest of a task. */
function extendManifest(root: string, taskDir: string, lines: readonly string[]): void {
  appendFileSync(path.join(root, taskDir, "oide.yaml"), `${lines.join("\n")}\n`);
}

function answer(status: number, body: unknown): Awaited<ReturnType<FetchLike>> {
  return {
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const unchangedTask = (slug: string): CourseSyncResponse["tasks"][number] => ({
  slug,
  title: slug,
  action: "unchanged",
  changes: [],
  overwritten: [],
  visibility: "visible",
});

const remoteResult = (extra: Partial<CourseSyncResponse> = {}): CourseSyncResponse => ({
  courseSlug: "2026-27/q1-inf-gk1",
  courseTitle: "Q1 Informatik GK1",
  dryRun: false,
  course: "unchanged",
  orderChanged: false,
  tasks: [],
  missing: [],
  ...extra,
});

const REMOTE = { apiUrl: "https://ide.example.school", agentToken: "oidea2_validToken123456" };

describe("@oide/cli Course-as-Code sync", () => {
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
      return answer(200, remoteResult({ tasks: [unchangedTask("q1-lds/b1-einstieg"), unchangedTask("q1-lds/b1-zaehlen")] }));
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

  it("enforces file-count and single-file-byte limits", async () => {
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

    // 2. Too many files for one assignment, and too many files in the directory
    for (const [count, expected] of [
      [MAX_COURSE_SYNC_TASK_FILES + 1, `höchstens ${MAX_COURSE_SYNC_TASK_FILES} Dateien`],
      [MAX_SYNC_FILES + 1, `mehr als ${MAX_SYNC_FILES} Dateien`],
    ] as const) {
      const crowded = createValidCourseFixture();
      for (let i = 0; i < count; i += 1) {
        writeFileSync(path.join(crowded, TASK_1, "starter", `F${i}.java`), "");
      }
      const plan = planCourseSync(crowded);
      expect(plan.ok).toBe(false);
      expect(plan.diagnostics.map((d) => d.code)).toContain("FILE_COUNT_LIMIT_EXCEEDED");
      expect(plan.diagnostics.map((d) => d.message).join("\n")).toContain(expected);
    }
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

  it("never sends what learners must not get, and says so", async () => {
    const course = createValidCourseFixture();
    // Everything lies inside the starter directory.
    writeFileSync(
      path.join(course, TASK_1, "oide.yaml"),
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
        "  typicalMisconceptions:",
        '    - "GEHEIM: verwechselt front und dequeue"',
        "files:",
        "  statement: auftrag.md",
        "  starterDir: .",
        "  solutionDir: loesung",
        "testing:",
        "  runner: junit5",
        "  tiers:",
        "    - name: extra",
        "      dir: tests/extra",
        "      visibleToStudents: false",
        "      weight: 1",
        "  misconceptionChecks:",
        "    - dir: fehler",
        "      mustFailTier: extra",
        "hints:",
        "  - level: 1",
        '    title: "Tipp"',
        '    body: "Denke an null."',
        "",
      ].join("\n"),
    );
    const program = (value: number) =>
      `public class Main { static int eins() { return ${value}; } } // GEHEIM`;
    put(course, `${TASK_1}/auftrag.md`, "\uFEFFZähle die Elemente.");
    put(course, `${TASK_1}/loesung/Main.java`, program(1));
    put(course, `${TASK_1}/fehler/Main.java`, program(2));
    put(course, `${TASK_1}/.DS_Store`, Buffer.from([0xff, 0x00, 0xfe]));
    put(
      course,
      `${TASK_1}/tests/extra/MainTest.java`,
      "class MainTest { @Test void t() { Assertions.assertEquals(1, Main.eins()); } }",
    );

    const plan = planCourseSync(course);
    // The other task has no solution to run.
    expect(plan.diagnostics).toMatchObject([{ severity: "warning", filePath: TASK_2 }]);
    const [task] = plan.tasks!;
    expect(task!.files.map((f) => f.path)).toEqual([
      "starter/Main.java",
      "tests/extra/MainTest.java",
    ]);
    expect(task!.instructionsMarkdown).toBe("Zähle die Elemente.");
    expect(JSON.stringify(task)).not.toContain("GEHEIM");
    expect(task!.manifest.hints).toEqual([{ level: 1, title: "Tipp", body: "Denke an null." }]);
    expect(plan.plan!.tasks[0]!.files.map((f) => f.mode)).toEqual(["editable", "hidden"]);

    const text = formatSyncReport(await executeCourseSync({ courseDir: course, dryRun: true })).join(
      "\n",
    );
    expect(text).toContain("Musterlösung: loesung/Main.java");
    expect(text).toContain("Beispiele für Fehlvorstellungen: fehler/Main.java");
    expect(text).not.toContain("hints");
    expect(text).toContain("Nur auf diesem Rechner geprüft");
  });

  it("names files that would take each other's place and files the manifest does not mention", async () => {
    const course = createValidCourseFixture();
    put(course, `${TASK_2}/starter/QueueZaehlerTest.java`, "// Gerüst");
    put(course, `${TASK_2}/notizen.txt`, "nur für mich");
    const result = await executeCourseSync({ courseDir: course, dryRun: true });
    const text = formatSyncReport(result).join("\n");
    expect(text).toContain(
      "Nur tests/basis/QueueZaehlerTest.java wird übertragen",
    );
    expect(text).toContain("nicht in oide.yaml aufgeführt: notizen.txt");
    expect(planCourseSync(course).tasks![1]!.files.map((f) => f.path)).toEqual([
      "starter/QueueZaehler.java",
      "tests/basis/QueueZaehlerTest.java",
    ]);
  });

  it("refuses directories that would lose tests or hand out a solution", () => {
    const codes = (course: string) =>
      planCourseSync(course)
        .diagnostics.filter((d) => d.severity === "error")
        .map((d) => d.code);

    const misspelled = createValidCourseFixture();
    extendManifest(misspelled, TASK_1, ["testing:", "  runner: junit5", "  tiers:", "    - name: extra", "      dir: tests/extr", "      visibleToStudents: false", "      weight: 1"]);
    expect(codes(misspelled)).toEqual(["DECLARED_PATH_MISSING"]);

    // A linked solution would lose its protected name.
    const linked = createValidCourseFixture();
    put(linked, `${TASK_1}/starter/echt/Main.java`, "class Loesung {}");
    symlinkSync(path.join(linked, TASK_1, "starter/echt"), path.join(linked, TASK_1, "loesung"));
    expect(codes(linked)).toEqual(["SYMLINK_NOT_SUPPORTED"]);

    const binary = createValidCourseFixture();
    put(binary, `${TASK_1}/starter/bild.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    expect(codes(binary)).toEqual(["NOT_A_TEXT_FILE"]);

    const twice = createValidCourseFixture();
    writeFileSync(
      path.join(twice, TASK_2, "oide.yaml"),
      readFileSync(path.join(twice, TASK_2, "oide.yaml"), "utf8").replace("b1-zaehlen", "b1-einstieg"),
    );
    expect(codes(twice)).toContain("DUPLICATE_TASK_SLUG");
  });

  it("spells names with umlauts the same on every computer", () => {
    const [nfc, nfd] = ["NFC", "NFD"].map((form) => {
      const course = createValidCourseFixture();
      put(course, `${TASK_1}/starter/${"Größe".normalize(form)}.java`, "class Größe {}");
      return course;
    });
    expect(planCourseSync(nfc!).tasks).toEqual(planCourseSync(nfd!).tasks);

    put(nfc!, `${TASK_1}/starter/${"Größe".normalize("NFD")}.java`, "class Größe {}");
    // Only file systems that keep both names can get here (not macOS).
    const names = readdirSync(path.join(nfc!, TASK_1, "starter"));
    expect(planCourseSync(nfc!).ok).toBe(names.length === 2);
  });

  it("explains a course that is too large before sending it", async () => {
    const course = createValidCourseFixture();
    for (let i = 0; i < 9; i += 1) {
      put(course, `${TASK_1}/starter/D${i}.csv`, "a".repeat(MAX_SYNC_FILE_BYTES - i));
    }
    const result = await executeCourseSync({ courseDir: course, ...REMOTE }, async () => {
      throw new Error("must not be called");
    });
    expect(result.errorCode).toBe("TOTAL_SIZE_LIMIT_EXCEEDED");
    expect(result.errorMessage).toContain("möglich sind 8,0 MB");
    expect(result.errorMessage).toContain("starter/D0.csv");
  });

  it("explains a course that is too large because of statements or hints", async () => {
    const course = createValidCourseFixture();
    const manifest = readFileSync(path.join(course, TASK_1, "oide.yaml"), "utf8");
    // Without starter files; the hints of one task alone take up to 200 KB.
    const hints = Array.from({ length: 10 }, (_, i) => [
      `  - level: ${i + 1}`,
      '    title: "Tipp"',
      `    body: "${"a".repeat(20_000)}"`,
    ]).flat();
    const taskDirs = Array.from({ length: 45 }, (_, i) => `t${i}`);
    for (const [i, taskDir] of taskDirs.entries()) {
      put(
        course,
        `${taskDir}/oide.yaml`,
        [manifest.replace("q1-lds/b1-einstieg", `q1-lds/t${i}`), "hints:", ...hints].join("\n"),
      );
      mkdirSync(path.join(course, taskDir, "starter"));
    }
    const courseManifest = readFileSync(path.join(course, "oide-course.yaml"), "utf8");
    const header = courseManifest.slice(0, courseManifest.indexOf("      - path:"));
    writeFileSync(
      path.join(course, "oide-course.yaml"),
      `${header}${taskDirs.map((taskDir) => `      - path: ${taskDir}\n`).join("")}`,
    );
    const tooLarge = async () => {
      const result = await executeCourseSync({ courseDir: course, ...REMOTE });
      expect(result.errorCode, result.errorMessage).toBe("TOTAL_SIZE_LIMIT_EXCEEDED");
      return result.errorMessage;
    };
    expect(await tooLarge()).toBe("Der Kurs ist mit 8,6 MB zu groß, möglich sind 8,0 MB.");

    put(course, "t3/auftrag.md", "ä".repeat(90_000));
    put(
      course,
      "t3/oide.yaml",
      readFileSync(path.join(course, "t3/oide.yaml"), "utf8").replace(
        "files:\n",
        "files:\n  statement: auftrag.md\n",
      ),
    );
    expect(await tooLarge()).toContain("Die größte Datei ist „t3/auftrag.md“.");
  });

  it("asks the server for a trial run and passes the options on", async () => {
    const requests: CourseSyncRequest[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      requests.push(JSON.parse(init!.body!) as CourseSyncRequest);
      return answer(200, remoteResult({ dryRun: true, courseSlug: "lti/inf_q1" }));
    };
    const courseDir = createValidCourseFixture();
    const result = await executeCourseSync(
      { courseDir, ...REMOTE, dryRun: true, courseSlug: "lti/inf_q1", overwrite: true, archiveMissing: true },
      fetchImpl,
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    // Without `course`, the server neither creates the course nor renames it.
    expect(requests[0]).toMatchObject({
      courseSlug: "lti/inf_q1",
      dryRun: true,
      overwrite: true,
      archiveMissing: true,
    });
    expect(requests[0]!.course).toBeUndefined();
    expect(formatSyncReport(result)[0]).toContain("Es wurde nichts geändert");
  });

  it("leaves out tasks on request, but not if the slug is misspelled", async () => {
    const requests: CourseSyncRequest[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      requests.push(JSON.parse(init!.body!) as CourseSyncRequest);
      return answer(200, remoteResult());
    };
    const courseDir = createValidCourseFixture();
    const first = "q1-lds/b1-einstieg";
    const typo = await executeCourseSync({ courseDir, ...REMOTE, skip: [`${first}x`] }, fetchImpl);
    expect(typo.errorCode).toBe("UNKNOWN_SKIPPED_TASK");
    expect(requests).toEqual([]);

    const result = await executeCourseSync(
      { courseDir, ...REMOTE, skip: [first, first] },
      fetchImpl,
    );
    expect(requests[0]!.skip).toEqual([first]);
    expect(requests[0]!.tasks.map((t) => [t.position, t.manifest.slug])).toEqual([
      [2, "q1-lds/b1-zaehlen"],
    ]);
    expect(formatSyncReport(result)).toContain(`Ausgelassen: ${first}`);
  });

  it("does not take any 200 for success", async () => {
    const courseDir = createValidCourseFixture();
    for (const body of ["<html>Login</html>", { ok: true }, remoteResult()]) {
      const result = await executeCourseSync(
        { courseDir, ...REMOTE, dryRun: true },
        async () => answer(200, body),
      );
      expect(result).toMatchObject({ ok: false, errorCode: "INVALID_RESPONSE" });
    }
  });

  it("explains refusals and keeps control characters out of the terminal", async () => {
    const courseDir = createValidCourseFixture();
    const result = await executeCourseSync({ courseDir, ...REMOTE }, async () =>
      answer(409, {
        code: "course_sync_rejected",
        message: "Der Abgleich wurde abgelehnt.",
        details: {
          problems: [
            {
              slug: "q1-lds/b1-zaehlen",
              code: "assignment_changed_in_cockpit",
              message: `Geändert (Titel)\u001b[2J ${REMOTE.agentToken}`,
            },
          ],
        },
      }),
    );
    const text = formatSyncReport(result).join("\n");
    expect(text).toContain("Der Abgleich wurde abgelehnt. (HTTP 409)");
    expect(text).toContain("q1-lds/b1-zaehlen: Geändert (Titel)");
    expect(text).toContain("--overwrite");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain(REMOTE.agentToken);

    const missingRoute = await executeCourseSync({ courseDir, ...REMOTE }, async () =>
      answer(404, { code: "not_found", message: "Not found" }),
    );
    expect(missingRoute.errorMessage).toContain("antwortet keine Informatik-Werkstatt");
    const redirect = await executeCourseSync({ courseDir, ...REMOTE }, async () => answer(301, ""));
    expect(redirect.errorMessage).toContain("leitet auf eine andere Adresse um");
  });

  it("treats a misspelled option as an error and never repeats a token", async () => {
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not happen"));
    try {
      const dir = createValidCourseFixture();
      const env = { OIDE_API_URL: REMOTE.apiUrl, OIDE_AGENT_TOKEN: REMOTE.agentToken };
      expect(await runCli(["sync", "--dir", dir, "--dryrun"], env)).toBe(1);
      expect(await runCli(["sync", "--dir", dir, REMOTE.agentToken], env)).toBe(1);
      expect(await runCli(["pull"], env)).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        await runCli(["sync", "--dir", dir, "--api", "https://nutzer:geheim@ kaputt"], env),
      ).toBe(1);
      expect(await runCli(["sync", "--dir", dir, "--dry-run", "--json"], {})).toBe(0);
      expect(written.join("")).not.toMatch(/oidea2_valid|geheim|class Main/);
    } finally {
      [...spies, fetchSpy].forEach((spy) => spy.mockRestore());
    }
  });

  it("transfers runtime.blocks policy in sync manifest without flagging it as notTransferred (#152 M3)", () => {
    const course = makeTempDir("oide-sync-blocks-");
    const taskDir = path.join(course, "t1");
    mkdirSync(path.join(taskDir, "starter"), { recursive: true });
    writeFileSync(
      path.join(course, "oide-course.yaml"),
      [
        "apiVersion: oide.dev/v1",
        "kind: Course",
        "namespace: kl6-blocks",
        'slug: "2026-27/kl6-inf"',
        'title: "Kl. 6 Informatik"',
        'schoolYear: "2026/27"',
        "gradeBand: sek1_56",
        "blocks:",
        "  - slug: b1",
        '    title: "Blöcke"',
        "    tasks:",
        "      - path: t1",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(taskDir, "oide.yaml"),
      [
        "apiVersion: oide.dev/v1",
        "kind: Task",
        "slug: kl6-blocks/parsons-einstieg",
        'title: "Parsons Einstieg"',
        "module: blocks",
        "visibility: department",
        "materialScope: oer",
        'license: "MIT"',
        "pedagogy:",
        "  layer: intro",
        "  preset: practice",
        "runtime:",
        "  blocks:",
        "    toolboxProfile: grid-basic",
        "    maxBlocks: 6",
        "    blockQuotas:",
        "      grid_move: 2",
        "      repeat: 1",
        "    allowExtraBlocksToggle: false",
        "files:",
        "  starterDir: starter",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(taskDir, "starter", "program.blocks.json"),
      JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      }),
      "utf8",
    );

    const planned = planCourseSync(course);
    expect(planned.ok).toBe(true);
    expect(planned.plan!.tasks[0]!.notTransferred).toEqual([]);
    expect(planned.tasks![0]!.manifest.runtime).toEqual({
      blocks: {
        toolboxProfile: "grid-basic",
        maxBlocks: 6,
        blockQuotas: { grid_move: 2, repeat: 1 },
        allowExtraBlocksToggle: false,
      },
    });
  });
});
