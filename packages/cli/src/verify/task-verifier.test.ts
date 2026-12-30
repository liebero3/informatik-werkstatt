import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyCourseDir, verifyTaskDir } from "./task-verifier.js";
import { parseYamlSubset } from "./yaml-parser.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTaskFixture(
  dir: string,
  yamlContent: string,
  files: Readonly<Record<string, string>> = {},
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "oide.yaml"), yamlContent, "utf8");
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

const VALID_JAVA_TASK_YAML = `
apiVersion: oide.dev/v1
kind: Task
slug: q1-lds/b2-queue/warteschlange-drucker
title: Drucker-Warteschlange
module: java
visibility: department
materialScope: school_internal
pedagogy:
  layer: core
  preset: practice
  estimatedMinutes: 25
  competencies:
    - "Implementierung linearer Datenstrukturen"
files:
  starterDir: ./starter
  solutionDir: ./solution
  lockedRegions:
    mode: markers
embed:
  publish: false
`;

describe("@oide/cli task & course verifier (oide verify)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("passes a valid Java task with balanced lock markers", () => {
    const dir = makeTempDir("oide-verify-ok-");
    dirs.push(dir);
    writeTaskFixture(dir, VALID_JAVA_TASK_YAML, {
      "starter/Main.java": [
        "// @oide:locked-start",
        "public class Main {",
        "// @oide:locked-end",
        "  public static void main(String[] args) {}",
        "}",
      ].join("\n"),
      "solution/Main.java": "public class Main { public static void main(String[] args) {} }\n",
    });

    const result = verifyTaskDir(dir);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.manifest?.slug).toBe("q1-lds/b2-queue/warteschlange-drucker");
  });

  it("rejects exam_vault and layer: exam combined with embed.publish: true", () => {
    const dir = makeTempDir("oide-verify-exam-");
    dirs.push(dir);
    const badYaml = VALID_JAVA_TASK_YAML
      .replace("visibility: department", "visibility: exam_vault")
      .replace("layer: core", "layer: exam")
      .replace("publish: false", "publish: true");

    writeTaskFixture(dir, badYaml, {
      "starter/Main.java": "public class Main {}\n",
      "solution/Main.java": "public class Main {}\n",
    });

    const result = verifyTaskDir(dir);
    expect(result.ok).toBe(false);
    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_IN_EXAM_VAULT");
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_IN_EXAM_LAYER");
  });

  it("rejects unbalanced @oide:locked-start / @oide:locked-end markers", () => {
    const dir = makeTempDir("oide-verify-locks-");
    dirs.push(dir);
    writeTaskFixture(dir, VALID_JAVA_TASK_YAML, {
      "starter/Main.java": [
        "// @oide:locked-start",
        "public class Main {}",
        "// missing locked-end!",
      ].join("\n"),
      "solution/Main.java": "public class Main {}\n",
    });

    const result = verifyTaskDir(dir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain(
      "UNBALANCED_LOCK_MARKERS",
    );
  });

  it("rejects hardcoded oidea2_ / oides_ / oideb_ secrets in task files", () => {
    const dir = makeTempDir("oide-verify-secret-");
    dirs.push(dir);
    writeTaskFixture(dir, VALID_JAVA_TASK_YAML, {
      "starter/Main.java":
        '// leaked token: oidea2_1234567890ab_secretsecretsecretsecretsecretsecretsecret123\npublic class Main {}\n',
      "solution/Main.java": "public class Main {}\n",
    });

    const result = verifyTaskDir(dir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain(
      "SECRET_LEAK_DETECTED",
    );
  });

  it("runs in-process SQL verification via @oide/sql-engine for sql tasks", () => {
    const okDir = makeTempDir("oide-verify-sql-ok-");
    dirs.push(okDir);
    const sqlTaskYaml = `
apiVersion: oide.dev/v1
kind: Task
slug: q1-db/arztpraxis/patienten-liste
title: Patientenliste
module: sql
visibility: school
materialScope: school_internal
pedagogy:
  layer: core
  preset: practice
runtime:
  sql:
    databaseSlug: arztpraxis-db
    readOnly: true
files:
  starterDir: ./starter
  solutionDir: ./solution
`;
    writeTaskFixture(okDir, sqlTaskYaml, {
      "seed.sql":
        "CREATE TABLE patient (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO patient VALUES (1, 'Ada'), (2, 'Alan');",
      "starter/query.sql": "SELECT * FROM patient;",
      "solution/query.sql": "SELECT name FROM patient ORDER BY name ASC;",
    });

    const okResult = verifyTaskDir(okDir);
    expect(okResult.ok).toBe(true);

    // Invalid SQL solution fails in-process SQL verification.
    const badDir = makeTempDir("oide-verify-sql-bad-");
    dirs.push(badDir);
    writeTaskFixture(badDir, sqlTaskYaml, {
      "seed.sql": "CREATE TABLE patient (id INTEGER PRIMARY KEY, name TEXT);",
      "starter/query.sql": "SELECT * FROM patient;",
      "solution/query.sql": "SELECT * FROM nonexistent_table;",
    });
    const badResult = verifyTaskDir(badDir);
    expect(badResult.ok).toBe(false);
    expect(badResult.diagnostics.map((d) => d.code)).toContain(
      "SQL_SOLUTION_VERIFICATION_FAILED",
    );
  });

  it("rejects continueFromSlug DAG cycles in oide-course.yaml", () => {
    const courseDir = makeTempDir("oide-verify-course-cycle-");
    dirs.push(courseDir);

    writeTaskFixture(
      path.join(courseDir, "tasks/a"),
      VALID_JAVA_TASK_YAML.replace(
        "q1-lds/b2-queue/warteschlange-drucker",
        "q1-lds/b2-queue/task-a",
      ),
      {
        "starter/Main.java": "public class Main {}\n",
        "solution/Main.java": "public class Main {}\n",
      },
    );
    writeTaskFixture(
      path.join(courseDir, "tasks/b"),
      VALID_JAVA_TASK_YAML.replace(
        "q1-lds/b2-queue/warteschlange-drucker",
        "q1-lds/b2-queue/task-b",
      ),
      {
        "starter/Main.java": "public class Main {}\n",
        "solution/Main.java": "public class Main {}\n",
      },
    );

    const courseYaml = `
apiVersion: oide.dev/v1
kind: Course
namespace: q1-lds
slug: 2026-27/if-q1-gk1
title: Q1 Informatik
schoolYear: "2026/27"
gradeBand: sek2
blocks:
  - slug: block-01
    title: Block 1
    tasks:
      - path: ./tasks/a
        continueFromSlug: q1-lds/b2-queue/task-b
      - path: ./tasks/b
        continueFromSlug: q1-lds/b2-queue/task-a
`;
    writeFileSync(path.join(courseDir, "oide-course.yaml"), courseYaml, "utf8");

    const res = verifyCourseDir(courseDir);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.map((d) => d.code)).toContain("CONTINUE_FROM_CYCLE");
  });

  it("blocks prototype-polluting keys and excessive nesting depth in parseYamlSubset", () => {
    expect(() => parseYamlSubset("__proto__:\n  polluted: true\n")).toThrow(
      /Forbidden mapping key/,
    );
    expect(() => parseYamlSubset("constructor:\n  x: 1\n")).toThrow(
      /Forbidden mapping key/,
    );
    expect(() => parseYamlSubset("a: { prototype: 1 }\n")).toThrow(
      /Forbidden mapping key/,
    );
    expect(() => parseYamlSubset("- __proto__: evil\n")).toThrow(
      /Forbidden mapping key/,
    );
    expect(() =>
      parseYamlSubset('{"__proto__": {"polluted": true}}'),
    ).toThrow(/Forbidden mapping key/);

    // Verify Object.prototype was not polluted and maps have null prototype.
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    const safeObj = parseYamlSubset("a: 1\n") as Record<string, unknown>;
    expect(Object.getPrototypeOf(safeObj)).toBeNull();

    // Nesting depth > 64 throws cleanly.
    const deepYaml = Array.from(
      { length: 70 },
      (_, i) => `${"  ".repeat(i)}k${i}:`,
    ).join("\n");
    expect(() => parseYamlSubset(deepYaml)).toThrow(/Maximum YAML nesting depth/);
  });

  it("enforces strict path containment against .. traversal, absolute paths, and symlink escapes", () => {
    const outsideDir = makeTempDir("oide-outside-");
    const taskDir = makeTempDir("oide-verify-escape-");
    dirs.push(outsideDir, taskDir);
    writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");

    // 1. '..' traversal in starterDir & absolute path in solutionDir.
    const traversalYaml = VALID_JAVA_TASK_YAML
      .replace("starterDir: ./starter", "starterDir: ../outside")
      .replace("solutionDir: ./solution", `solutionDir: ${outsideDir}`);
    writeTaskFixture(taskDir, traversalYaml);

    const traversalRes = verifyTaskDir(taskDir);
    expect(traversalRes.ok).toBe(false);
    expect(
      traversalRes.diagnostics.filter((d) => d.code === "PATH_TRAVERSAL_FORBIDDEN")
        .length,
    ).toBeGreaterThanOrEqual(2);

    // 2. Symlink escaping task directory.
    const symlinkTaskDir = makeTempDir("oide-verify-symlink-");
    dirs.push(symlinkTaskDir);
    writeTaskFixture(symlinkTaskDir, VALID_JAVA_TASK_YAML, {
      "solution/Main.java": "public class Main {}\n",
    });
    symlinkSync(outsideDir, path.join(symlinkTaskDir, "starter"));

    const symlinkRes = verifyTaskDir(symlinkTaskDir);
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.diagnostics.map((d) => d.code)).toContain(
      "PATH_TRAVERSAL_FORBIDDEN",
    );
  });

  it("validates optional allowedModules in oide.yaml and rejects unknown modules (#162)", () => {
    const validDir = makeTempDir("oide-verify-allowed-ok-");
    dirs.push(validDir);
    writeTaskFixture(
      validDir,
      VALID_JAVA_TASK_YAML.replace("module: java", "module: java\nallowedModules: [java, sql]"),
      {
        "starter/Main.java": "public class Main {}\n",
        "solution/Main.java": "public class Main {}\n",
      },
    );
    const validRes = verifyTaskDir(validDir);
    expect(validRes.ok).toBe(true);
    expect(validRes.manifest?.allowedModules).toEqual(["java", "sql"]);

    const blockListDir = makeTempDir("oide-verify-allowed-block-");
    dirs.push(blockListDir);
    writeTaskFixture(
      blockListDir,
      VALID_JAVA_TASK_YAML.replace(
        "module: java",
        "module: java\nallowedModules:\n  - sql\n  - java",
      ),
      {
        "starter/Main.java": "public class Main {}\n",
        "solution/Main.java": "public class Main {}\n",
      },
    );
    const blockListRes = verifyTaskDir(blockListDir);
    expect(blockListRes.ok).toBe(true);
    expect(blockListRes.manifest?.allowedModules).toEqual(["sql", "java"]);

    const invalidDir = makeTempDir("oide-verify-allowed-bad-");
    dirs.push(invalidDir);
    writeTaskFixture(
      invalidDir,
      VALID_JAVA_TASK_YAML.replace("module: java", "module: java\nallowedModules: [java, cobol]"),
      {
        "starter/Main.java": "public class Main {}\n",
        "solution/Main.java": "public class Main {}\n",
      },
    );
    const invalidRes = verifyTaskDir(invalidDir);
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.diagnostics.map((d) => d.code)).toContain("SCHEMA_VALIDATION_ERROR");
  });
});
