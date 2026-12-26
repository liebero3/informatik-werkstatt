import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { AssignmentStarterFilesSchema } from "./workspace.js";
import { mapTaskFilesToAssignment, type TaskSourceFile } from "./task-files.js";

const file = (path: string): TaskSourceFile => ({ path, content: `content of ${path}` });

const tier = (dir: string, visibleToStudents: boolean) => ({
  name: dir,
  dir,
  visibleToStudents,
  weight: 1,
});

describe("mapTaskFilesToAssignment", () => {
  it("maps starter, visible and hidden test directories to the three file modes", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: {
          statement: "./statement.md",
          starterDir: "./starter",
          solutionDir: "./solution",
        },
        testing: {
          runner: "junit5",
          tiers: [tier("./tests/basis", true), tier("./tests/extra/", false)],
          misconceptionChecks: [{ dir: "./checks/off-by-one", mustFailTier: "basis" }],
        },
        exam: { mode: "test", durationMinutes: 45, variantBDir: "./variante-b" },
      },
      [
        file("oide.yaml"),
        file("statement.md"),
        file("starter/Queue.java"),
        file("starter/model/Node.java"),
        file("solution/Queue.java"),
        file("tests/basis/QueueTest.java"),
        file("tests/extra/QueueExtraTest.java"),
        file("checks/off-by-one/Queue.java"),
        file("variante-b/Queue.java"),
        file("notes.txt"),
      ],
    );

    expect(mapping.starterFiles).toEqual([
      { path: "Queue.java", content: "content of starter/Queue.java" },
      { path: "model/Node.java", content: "content of starter/model/Node.java" },
      {
        path: "QueueTest.java",
        content: "content of tests/basis/QueueTest.java",
        mode: "readonly",
      },
      {
        path: "QueueExtraTest.java",
        content: "content of tests/extra/QueueExtraTest.java",
        mode: "hidden",
      },
    ]);
    expect(Value.Check(AssignmentStarterFilesSchema, mapping.starterFiles)).toBe(true);
    expect(mapping.conflicts).toEqual([]);
    expect(mapping.withheld).toEqual([
      { path: "oide.yaml", reason: "manifest" },
      { path: "statement.md", reason: "statement" },
      { path: "solution/Queue.java", reason: "solution" },
      { path: "checks/off-by-one/Queue.java", reason: "misconception_check" },
      { path: "variante-b/Queue.java", reason: "exam_variant" },
      { path: "notes.txt", reason: "unlisted" },
    ]);
  });

  it("supports a visible tier in the task root without exposing manifest or solution", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: { starterDir: "./starter", solutionDir: "./solution" },
        testing: { runner: "sql-equivalence", tiers: [tier(".", true)] },
      },
      [
        file("./oide.yaml"),
        file("./schema.sql"),
        file("./solution/query.sql"),
        file("./starter/query.sql"),
      ],
    );
    expect(mapping.starterFiles.map(({ path, mode }) => [path, mode])).toEqual([
      ["schema.sql", "readonly"],
      ["query.sql", undefined],
    ]);
  });

  it("withholds a solution nested in the starter or a test directory", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: { starterDir: ".", solutionDir: "tests/solution" },
        testing: { runner: "junit5", tiers: [tier("tests", true)] },
      },
      [file("Main.java"), file("tests/MainTest.java"), file("tests/solution/Main.java")],
    );
    expect(mapping.starterFiles.map(({ path }) => path)).toEqual([
      "Main.java",
      "MainTest.java",
    ]);
    expect(mapping.withheld).toEqual([
      { path: "tests/solution/Main.java", reason: "solution" },
    ]);
  });

  it("lets the stricter mode win for one directory in two tiers and for equal target paths", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: { starterDir: "starter" },
        testing: {
          runner: "junit5",
          tiers: [tier("same", true), tier("same", false), tier("open", true)],
        },
      },
      [file("same/SecretTest.java"), file("starter/ATest.java"), file("open/ATest.java")],
    );
    expect(mapping.starterFiles).toEqual([
      {
        path: "SecretTest.java",
        content: "content of same/SecretTest.java",
        mode: "hidden",
      },
      { path: "ATest.java", content: "content of open/ATest.java", mode: "readonly" },
    ]);
    expect(mapping.conflicts).toEqual([
      {
        path: "ATest.java",
        keptSource: "open/ATest.java",
        droppedSource: "starter/ATest.java",
      },
    ]);
  });
});
