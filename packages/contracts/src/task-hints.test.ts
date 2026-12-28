import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { OideTaskYamlV1Schema } from "./oide-yaml.js";
import { canCheckSolution, isProgramFile } from "./starter-files.js";
import { mapTaskHintsToAssignment, TaskHintsSchema } from "./task-hints.js";

describe("mapTaskHintsToAssignment", () => {
  it("brings the hints of an oide.yaml into the stored form", () => {
    const hints = [
      { level: 3, unlockAfterFailedRuns: 2, title: "Muster", body: "`while`" },
      { level: 1, unlockAfterFailedRuns: 0, title: " Denkanstoß ", body: "Lies genau.\n" },
    ];
    const task = {
      apiVersion: "oide.dev/v1",
      kind: "Task",
      slug: "q1/schlange",
      title: "Schlange",
      module: "java",
      visibility: "private",
      materialScope: "oer",
      pedagogy: { layer: "core", preset: "practice" },
      files: { starterDir: "starter" },
      hints,
    };
    expect(Value.Check(OideTaskYamlV1Schema, task)).toBe(true);

    const mapped = mapTaskHintsToAssignment({ hints });
    expect(mapped).toEqual([
      { level: 1, title: "Denkanstoß", body: "Lies genau.\n" },
      { level: 2, unlockAfterFailedRuns: 2, title: "Muster", body: "`while`" },
    ]);
    expect(Value.Check(TaskHintsSchema, mapped)).toBe(true);
    // A second sync of the same file changes nothing.
    expect(JSON.stringify(mapTaskHintsToAssignment({ hints: mapped }))).toBe(
      JSON.stringify(mapped),
    );
  });

  it("maps a task without hints to none", () => {
    expect(mapTaskHintsToAssignment({})).toEqual([]);
  });
});

describe("isProgramFile", () => {
  it("does not take a robot level for a program", () => {
    expect(isProgramFile("blocks", "program.blocks.json")).toBe(true);
    expect(isProgramFile("blocks", "welten/Level.grid.json")).toBe(false);
  });
});

describe("canCheckSolution", () => {
  const junit = { path: "ATest.java", content: "class ATest { @Test void a() {} }" };

  it("needs a module with checks and a test", () => {
    const hidden = { path: "test.json", content: "{}", mode: "hidden" as const };
    expect(canCheckSolution("python", [hidden])).toBe(true);
    expect(canCheckSolution("python", [{ path: "main.py", content: "" }])).toBe(false);
    expect(canCheckSolution("web", [hidden])).toBe(false);
    expect(canCheckSolution("struktogramm", [hidden])).toBe(false);
  });

  it("knows readable JUnit classes", () => {
    expect(canCheckSolution("java", [{ ...junit, mode: "readonly" }])).toBe(true);
    expect(canCheckSolution("java", [{ ...junit, path: "notiz.txt" }])).toBe(false);
    expect(canCheckSolution("java", [{ path: "A.java", content: "class A {}" }])).toBe(false);
    expect(canCheckSolution("python", [junit])).toBe(false);
  });

  it("recognises every spelling of @Test, but not in comments and texts", () => {
    const check = (content: string) =>
      canCheckSolution("java", [{ path: "ATest.java", content, mode: "readonly" }]);
    for (const annotation of [
      "@org.junit.jupiter.api.Test",
      "@ org . junit . jupiter . api . Test",
      "@/* Pflicht */Test",
      "@Test()",
    ]) {
      expect(check(`class ATest { ${annotation} void a() {} }`), annotation).toBe(true);
    }
    for (const nothing of [
      "// @Test kommt noch",
      "/* @Test\n void a() {} */",
      'String s = "\\"@Test";',
      'String s = """\n \\""" @Test\n """;',
      "@TestFactory void a() {}",
    ]) {
      expect(check(`class ATest { ${nothing}\n }`), nothing).toBe(false);
    }
    expect(check('class ATest { String s = """\n \\""" """; @Test void a() {} }')).toBe(true);
  });

  it("keeps hints locked when a hidden test is of no use", () => {
    // „Prüfen“ then reports the test as invalid; that must not open everything.
    for (const kind of ["java", "python", "blocks", "automata", "sql"] as const) {
      expect(canCheckSolution(kind, [{ path: "x", content: "", mode: "hidden" }])).toBe(true);
    }
  });
});
