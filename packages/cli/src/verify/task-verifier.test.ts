import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyCourseDir, verifyTaskDir } from "./task-verifier.js";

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
});
