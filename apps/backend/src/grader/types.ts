import type { AutomatonDocument, WordTestCase } from "@oide/edu-modules/automata";
import type { BlockProgramDocument } from "@oide/edu-modules/blocks/core";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";
import type { SqlProfile } from "@oide/sql-engine/profile";

const GRADER_ENGINES = ["java", "python", "blocks", "automata", "sql"] as const;

export type GraderEngine = (typeof GRADER_ENGINES)[number];

/** Web pages and structograms are not graded automatically. */
export function isGraderEngine(kind: string): kind is GraderEngine {
  return (GRADER_ENGINES as readonly string[]).includes(kind);
}

export type NonSqliteGraderEngine = Exclude<GraderEngine, "sql">;

export type UnifiedGraderErrorCode =
  | "timeout"
  | "oom"
  | "output_limit"
  | "payload_too_large"
  | "crashed"
  | "grader_busy"
  | "invalid_request"
  /** The hidden tests of the assignment check nothing. */
  | "hidden_tests_invalid";

export const MAX_GRADE_PAYLOAD_BYTES = 1 * 1024 * 1024; // 1 MiB

export interface TurtleAssertions {
  readonly minSegments?: number;
  readonly maxSegments?: number;
  readonly exactSegments?: number;
  readonly closedPolygon?: boolean;
  readonly minPathLength?: number;
  readonly minVertices?: number;
}

export interface JavaGraderSourceFile {
  readonly path: string;
  readonly content: string;
  readonly hidden?: boolean;
  /** Read-only file of the assignment; learners must not declare its classes again. */
  readonly locked?: boolean;
}

export interface JavaGradeRequest {
  readonly engine: "java";
  readonly files: readonly JavaGraderSourceFile[];
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly includeNrwStdlib?: boolean;
  readonly includeQ2Stdlib?: boolean;
  readonly includeDatabase?: boolean;
  readonly includeNetwork?: boolean;
  readonly includeTurtle?: boolean;
  /** Optional SQL schema DDL for NRW Q1/Q2 `DatabaseConnector` tasks. */
  readonly databaseSchemaSql?: string;
  /** Optional SQL seed DML/DDL for NRW Q1/Q2 `DatabaseConnector` tasks. */
  readonly databaseSeedSql?: string;
  /** When `true`, locks the SQLite database read-only after applying schema/seed. */
  readonly databaseReadOnly?: boolean;
  /** Optional expected stdout when grading a `main()` Java program without JUnit tests. */
  readonly expectedStdout?: string;
  /** Optional required stdout substrings when grading a `main()` Java program without JUnit tests. */
  readonly stdoutContains?: readonly string[];
}

export interface PythonHiddenAssertion {
  /** What `input()` reads, line by line. Without it the program gets no input. */
  readonly stdinLines?: readonly string[];
  readonly expectedStdout?: string;
  readonly stdoutContains?: string;
  readonly turtleAssertions?: TurtleAssertions;
}

export interface PythonGradeRequest {
  readonly engine: "python";
  /** Names the program in error messages: another file may be open in the editor. */
  readonly filePath?: string;
  readonly source: string;
  /** Visible project files by path for `GridWorld.load(...)`. Never contains hidden test files. */
  readonly files?: Readonly<Record<string, string>>;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly expectedStdout?: string;
  readonly stdoutContains?: readonly string[];
  readonly turtleAssertions?: TurtleAssertions;
  readonly hiddenAssertions?: readonly PythonHiddenAssertion[];
}

export interface BlocksGradeRequest {
  readonly engine: "blocks";
  readonly filePath?: string;
  readonly document: BlockProgramDocument | string;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly pressedKeys?: readonly string[];
  readonly expectedStdout?: string;
  readonly turtleAssertions?: TurtleAssertions;
  readonly gridGoalRequired?: boolean;
  readonly forbidCollisions?: boolean;
  /** Replaces the map in the program, which learners could have made easier. */
  readonly gridMap?: Record<string, unknown>;
  /** Expectations come from a hidden test: only report whether they are met. */
  readonly hiddenExpectations?: boolean;
}

export interface AutomataGradeRequest {
  readonly engine: "automata";
  readonly filePath?: string;
  readonly studentDoc: AutomatonDocument | string;
  readonly referenceDoc?: AutomatonDocument | string;
  readonly wordTests?: readonly WordTestCase[];
  readonly maxStates?: number;
  readonly timeoutMs?: number;
  /** The reference comes from a hidden test: no counterexample. */
  readonly hiddenReference?: boolean;
}

export interface SqlGradeRequest {
  readonly engine: "sql";
  readonly studentSql: string;
  readonly referenceSql?: string;
  readonly datasets?: readonly SqlDatasetSpec[];
  readonly seedSql?: string;
  readonly orderSensitive?: boolean;
  readonly columnAliasInsensitive?: boolean;
  readonly profile?: SqlProfile;
  readonly maxRows?: number;
  readonly timeoutMs?: number;
  readonly filePath?: string;
}

export type NonSqliteGradeRequest =
  | JavaGradeRequest
  | PythonGradeRequest
  | BlocksGradeRequest
  | AutomataGradeRequest;

export type UnifiedGradeRequest = NonSqliteGradeRequest | SqlGradeRequest;

export interface UnifiedGraderDiagnostic {
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface UnifiedGraderTestResult {
  readonly name: string;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly status?: "passed" | "failed" | "error";
  readonly message?: string;
  readonly durationMs?: number;
}

export interface UnifiedGradeResponse {
  readonly ok: boolean;
  readonly engine: GraderEngine;
  readonly passed: boolean;
  /**
   * Nobody can say whether the solution is right: there are no tests, no input for the program, or
   * no solution yet. `passed` is false then, but nothing failed either.
   */
  readonly unchecked?: true;
  /** German; learners read it if there are no test results. */
  readonly summary: string;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly tests: readonly UnifiedGraderTestResult[];
  readonly diagnostics?: readonly UnifiedGraderDiagnostic[];
  readonly stdout?: string;
  readonly counterexample?: string;
  readonly durationMs: number;
  readonly errorCode?: UnifiedGraderErrorCode;
  readonly errorMessage?: string;
}

/**
 * Result without a single test. An error in the program is worth reporting even then, but a program
 * that merely runs has neither passed nor failed.
 */
export function resultWithoutTests(
  engine: GraderEngine,
  outcome: {
    readonly summary: string;
    readonly diagnostics?: readonly UnifiedGraderDiagnostic[];
    readonly durationMs: number;
  },
): UnifiedGradeResponse {
  const { summary, diagnostics = [], durationMs } = outcome;
  const hasError = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return {
    ok: true,
    engine,
    passed: false,
    ...(hasError ? {} : { unchecked: true }),
    summary,
    totalTests: 0,
    passedTests: 0,
    failedTests: 0,
    tests: [],
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    durationMs,
  };
}

export const NO_TESTS_DE = "Hier sind keine Tests hinterlegt.";

/** Whether a Java grading request requires a live isolated SQLite database port. */
export function hasJavaDatabase(request: UnifiedGradeRequest): request is JavaGradeRequest {
  return (
    request.engine === "java" &&
    ((request.databaseSchemaSql !== undefined && request.databaseSchemaSql.trim().length > 0) ||
      (request.databaseSeedSql !== undefined && request.databaseSeedSql.trim().length > 0))
  );
}

/** Whether a request carries hidden tests, so internal error texts might quote them. */
export function usesHiddenTests(request: UnifiedGradeRequest): boolean {
  switch (request.engine) {
    case "java":
      return request.files.some((file) => file.hidden === true);
    case "python":
      return (request.hiddenAssertions?.length ?? 0) > 0;
    case "blocks":
      return request.hiddenExpectations === true;
    case "automata":
      return (
        request.hiddenReference === true ||
        (request.wordTests?.some((test) => test.hidden === true) ?? false)
      );
    case "sql":
      return request.datasets?.some((dataset) => dataset.hidden === true) ?? false;
  }
}

/**
 * Defense-in-depth redaction pass: guarantees that any `hidden: true` test result
 * NEVER leaks test names, inputs, expected/actual values, or assertion messages.
 */
export function redactHiddenTestResults(
  tests: readonly UnifiedGraderTestResult[],
): readonly UnifiedGraderTestResult[] {
  let hiddenCounter = 0;
  return tests.map((t): UnifiedGraderTestResult => {
    if (!t.hidden) {
      return t;
    }
    hiddenCounter += 1;
    return {
      name: `Versteckter Test #${hiddenCounter}`,
      hidden: true,
      passed: Boolean(t.passed),
    };
  });
}
