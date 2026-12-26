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

  it("withholds every manifest name and paths that lead out of the task", () => {
    const mapping = mapTaskFilesToAssignment({ files: { starterDir: "." } }, [
      file("Main.java"),
      file("oide.json"),
      file("OIDE.YML"),
      file("../secret.txt"),
      file("sub/../../secret.txt"),
      file("sub\\..\\Other.java"),
      file("/etc/x"),
    ]);
    expect(mapping.starterFiles.map(({ path }) => path)).toEqual(["Main.java"]);
    expect(mapping.withheld.map(({ path, reason }) => [path, reason])).toEqual([
      ["oide.json", "manifest"],
      ["OIDE.YML", "manifest"],
      ["../secret.txt", "outside"],
      ["sub/../../secret.txt", "outside"],
      ["sub\\..\\Other.java", "outside"],
      ["/etc/x", "outside"],
    ]);
  });

  it("ignores directories that lead out of the task and withholds all if that hides a solution", () => {
    const files = [file("starter/Main.java"), file("tests/ATest.java")];
    const outsideTier = mapTaskFilesToAssignment(
      {
        files: { starterDir: "starter" },
        testing: { runner: "junit5", tiers: [tier("../tests", true)] },
      },
      files,
    );
    expect(outsideTier.starterFiles.map(({ path }) => path)).toEqual(["Main.java"]);
    const outsideSolution = mapTaskFilesToAssignment(
      { files: { starterDir: "starter", solutionDir: "../task/starter" } },
      files,
    );
    expect(outsideSolution.starterFiles).toEqual([]);
  });

  it("detects conflicts regardless of upper and lower case, and solutions as well", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: { starterDir: "starter", solutionDir: "Starter/Loesung" },
        testing: { runner: "junit5", tiers: [tier("open", true), tier("secret", false)] },
      },
      [
        file("starter/QueueTest.java"),
        file("starter/data/a.txt"),
        file("starter/loesung/Queue.java"),
        file("open/queuetest.java"),
        file("open/data"),
        file("secret/QUEUETEST.java"),
      ],
    );
    expect(mapping.starterFiles.map(({ path, mode }) => [path, mode])).toEqual([
      ["data", "readonly"],
      ["QUEUETEST.java", "hidden"],
    ]);
    expect(mapping.conflicts.map((c) => [c.keptSource, c.droppedSource])).toEqual([
      ["open/queuetest.java", "starter/QueueTest.java"],
      ["open/data", "starter/data/a.txt"],
      ["secret/QUEUETEST.java", "open/queuetest.java"],
    ]);
    expect(mapping.withheld).toEqual([
      { path: "starter/loesung/Queue.java", reason: "solution" },
    ]);
  });

  it("treats two Unicode spellings of a directory as the same directory", () => {
    const mapping = mapTaskFilesToAssignment(
      {
        files: { starterDir: "u\u0308" },
        testing: { runner: "junit5", tiers: [tier("\u00fc", false)] },
      },
      [file("\u00fc/SecretTest.java")],
    );
    expect(mapping.starterFiles.map(({ path, mode }) => [path, mode])).toEqual([
      ["SecretTest.java", "hidden"],
    ]);
  });

  it("withholds entries that name no file", () => {
    const mapping = mapTaskFilesToAssignment({ files: { starterDir: "." } }, [
      file("Main.java"),
      file("."),
      file(""),
      file(".//"),
    ]);
    expect(Value.Check(AssignmentStarterFilesSchema, mapping.starterFiles)).toBe(true);
    expect(mapping.starterFiles.map(({ path }) => path)).toEqual(["Main.java"]);
    expect(mapping.withheld.map(({ path, reason }) => [path, reason])).toEqual([
      [".", "unlisted"],
      ["", "unlisted"],
      [".//", "unlisted"],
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
