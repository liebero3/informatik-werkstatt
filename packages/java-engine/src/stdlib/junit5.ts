/**
 * Silent-Pass-Immune JUnit 5 Runner (`@oide/java-engine/stdlib`).
 *
 * - Built-in Pure-Java `Assertions` class compiled to bytecode (zero JS re-entrancy).
 * - ZERO `toString()` fallback in `assertEquals` — exact reference/value equality (`==` / `.equals()`).
 * - Strict `PER_METHOD` isolation: every `@Test` executes in a fresh VM on a fresh test instance,
 *   running `@BeforeEach` before and `@AfterEach` after.
 * - Unhandled runtime traps (`NullPointerException`, `ArithmeticException`, etc.) ALWAYS report
 *   `status: "error"` (never silent pass!).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { Diagnostic } from "../contracts/index.js";
import {
  compileAndRunJava,
  JUNIT_RUNNER_CLASS_NAME,
  type CompileAndRunOptions,
  type JavaDatabasePort,
} from "../compiler/index.js";
import { analyzeProgram, JUNIT_RUNNER_URI, type SourceFileInput } from "../semantics/index.js";
import { VmTrapKind, type VmTrap } from "../vm/index.js";
import { getStdlibSources, type StdlibInclusionOptions } from "./stdlib-sources.js";

export { JUNIT_ASSERTIONS_SOURCE } from "./junit5-assertions.js";

export type JUnitCaseStatus = "passed" | "failed" | "error";

export interface JUnitTestCaseResult {
  readonly className: string;
  readonly methodName: string;
  readonly status: JUnitCaseStatus;
  readonly message?: string;
  readonly durationMs: number;
}

export interface JUnitRunReport {
  readonly compiled: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly durationMs: number;
  readonly cases: readonly JUnitTestCaseResult[];
}

export interface ManagedJUnitDatabasePort {
  readonly port: JavaDatabasePort;
  readonly dispose?: () => void;
}

/**
 * Tests run to completion without a user at the console, so stdin can be pre-buffered or supplied
 * by `onReadLine`, but a run never suspends for interactive input.
 */
export interface RunJUnitOptions
  extends Omit<CompileAndRunOptions, "debug" | "interactiveInput" | "deltaRingCapacity" | "timeLimitMs">,
    Omit<StdlibInclusionOptions, "includeAssertions"> {
  /** Runs only test classes declared in these files; all files are compiled together. */
  readonly testFileUris?: ReadonlySet<string>;
  /**
   * Optional factory providing a fresh isolated `JavaDatabasePort` per `@Test` method
   * (enforcing `PER_METHOD` database isolation and guaranteed cleanup).
   */
  readonly createDatabasePort?: () => JavaDatabasePort | ManagedJUnitDatabasePort;
}

function isManagedJUnitDatabasePort(
  value: JavaDatabasePort | ManagedJUnitDatabasePort | undefined,
): value is ManagedJUnitDatabasePort {
  return value !== undefined && "port" in value && typeof value.port === "object" && value.port !== null;
}

/** A failed assertion means a wrong result; all other exceptions are errors of the program. */
function isFailedAssertion(trap: VmTrap): boolean {
  return trap.isFailedAssertion ?? trap.kind === VmTrapKind.AssertionFailedError;
}

function normalizeInputs(files: string | readonly SourceFileInput[]): readonly SourceFileInput[] {
  return typeof files === "string" ? [{ uri: "ws:///Tests.java", source: files }] : files;
}

interface DiscoveredTest {
  readonly className: string;
  readonly methodName: string;
  readonly isStatic: boolean;
  readonly paramCount: number;
  readonly beforeEach: readonly { readonly name: string; readonly isStatic: boolean }[];
  readonly afterEach: readonly { readonly name: string; readonly isStatic: boolean }[];
}

/** A function of its own, so that the large analysis of the program is gone while the tests run. */
function discoverTests(
  files: readonly SourceFileInput[],
  { compilationMode, testFileUris }: RunJUnitOptions,
): { readonly discovered: readonly DiscoveredTest[] | null; readonly diagnostics: readonly Diagnostic[] } {
  const { classes, diagnostics, hasErrors } = analyzeProgram(files, compilationMode !== undefined ? { compilationMode } : {});
  if (hasErrors) return { discovered: null, diagnostics };

  const discovered: DiscoveredTest[] = [];
  for (const cls of classes.values()) {
    if (cls.uri.startsWith("stdlib:///") || cls.isInterface) continue;
    if (testFileUris?.has(cls.uri) === false) continue;
    const beforeEach = cls.methods
      .filter((m) => m.annotations.includes("BeforeEach") && m.params.length === 0)
      .map((m) => ({ name: m.name, isStatic: m.isStatic }));
    const afterEach = cls.methods
      .filter((m) => m.annotations.includes("AfterEach") && m.params.length === 0)
      .map((m) => ({ name: m.name, isStatic: m.isStatic }));

    for (const m of cls.methods) {
      if (m.annotations.includes("Test")) {
        discovered.push({
          className: cls.name,
          methodName: m.name,
          isStatic: m.isStatic,
          paramCount: m.params.length,
          beforeEach,
          afterEach,
        });
      }
    }
  }
  return { discovered, diagnostics };
}

/**
 * Discover and execute all JUnit 5 `@Test` methods across `files` with strict `PER_METHOD`
 * isolation (`@BeforeEach` / `@AfterEach` lifecycle, fresh VM & instance per test).
 */
export function runJUnitTests(
  files: string | readonly SourceFileInput[],
  options: RunJUnitOptions = {},
): JUnitRunReport {
  const totalStart = Date.now();
  const userFiles = normalizeInputs(files);
  const stdlibFiles = getStdlibSources(userFiles, { ...options, includeAssertions: true });
  const combinedFiles: readonly SourceFileInput[] = [...stdlibFiles, ...userFiles];

  const { discovered, diagnostics } = discoverTests(combinedFiles, options);
  if (discovered === null) {
    return {
      compiled: false,
      diagnostics,
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: Date.now() - totalStart,
      cases: [],
    };
  }

  const cases: JUnitTestCaseResult[] = [];
  let passed = 0;
  let failed = 0;

  for (const tc of discovered) {
    const caseStart = Date.now();
    if (tc.paramCount > 0) {
      failed++;
      cases.push({
        className: tc.className,
        methodName: tc.methodName,
        status: "error",
        message: `@Test method '${tc.methodName}' must not declare parameters (found ${tc.paramCount})`,
        durationMs: Date.now() - caseStart,
      });
      continue;
    }
    const lines: string[] = [];
    lines.push(`public class ${JUNIT_RUNNER_CLASS_NAME} {`);
    lines.push("  public static void main(String[] args) {");
    lines.push(`    ${tc.className} $inst = new ${tc.className}();`);
    for (const b of tc.beforeEach) {
      lines.push(b.isStatic ? `    ${tc.className}.${b.name}();` : `    $inst.${b.name}();`);
    }
    lines.push(tc.isStatic ? `    ${tc.className}.${tc.methodName}();` : `    $inst.${tc.methodName}();`);
    for (const a of tc.afterEach) {
      lines.push(a.isStatic ? `    ${tc.className}.${a.name}();` : `    $inst.${a.name}();`);
    }
    lines.push("  }");
    lines.push("}");

    const runnerFile: SourceFileInput = {
      uri: JUNIT_RUNNER_URI,
      source: lines.join("\n"),
    };

    const createdDb = options.createDatabasePort?.();
    const testDatabasePort: JavaDatabasePort | undefined = isManagedJUnitDatabasePort(createdDb)
      ? createdDb.port
      : (createdDb ?? options.databasePort);

    let exec: ReturnType<typeof compileAndRunJava>;
    try {
      exec = compileAndRunJava([...combinedFiles, runnerFile], {
        ...(options.compilationMode !== undefined ? { compilationMode: options.compilationMode } : {}),
        ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
        ...(options.randomSeed !== undefined ? { randomSeed: options.randomSeed } : {}),
        ...(options.maxCallDepth !== undefined ? { maxCallDepth: options.maxCallDepth } : {}),
        ...(options.heap !== undefined ? { heap: options.heap } : {}),
        ...(options.turtlePort !== undefined ? { turtlePort: options.turtlePort } : {}),
        ...(testDatabasePort !== undefined ? { databasePort: testDatabasePort } : {}),
        ...(options.gridPort !== undefined ? { gridPort: options.gridPort } : {}),
        ...(options.pixelPort !== undefined ? { pixelPort: options.pixelPort } : {}),
        ...(options.plotPort !== undefined ? { plotPort: options.plotPort } : {}),
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(options.stdinLines !== undefined ? { stdinLines: options.stdinLines } : {}),
        ...(options.onReadLine !== undefined ? { onReadLine: options.onReadLine } : {}),
      });
    } finally {
      if (isManagedJUnitDatabasePort(createdDb)) {
        try {
          createdDb.dispose?.();
        } catch {
          // Ignore teardown errors
        }
      } else if (createdDb !== undefined && createdDb.close !== undefined) {
        try {
          createdDb.close();
        } catch {
          // Ignore teardown errors
        }
      }
    }

    const durationMs = Date.now() - caseStart;

    if (!exec.compiled) {
      failed++;
      cases.push({
        className: tc.className,
        methodName: tc.methodName,
        status: "error",
        message: exec.stderr || "Test runner compilation failed",
        durationMs,
      });
    } else if (exec.exitStatus === "ok") {
      passed++;
      cases.push({
        className: tc.className,
        methodName: tc.methodName,
        status: "passed",
        durationMs,
      });
    } else if (exec.exitStatus === "trap") {
      failed++;
      if (exec.trap !== undefined && isFailedAssertion(exec.trap)) {
        cases.push({
          className: tc.className,
          methodName: tc.methodName,
          status: "failed",
          message: exec.trap.message || exec.trap.kind,
          durationMs,
        });
      } else {
        cases.push({
          className: tc.className,
          methodName: tc.methodName,
          status: "error",
          message: exec.trap ? [exec.trap.kind, exec.trap.message].filter(Boolean).join(": ") : "Runtime trap",
          durationMs,
        });
      }
    } else {
      failed++;
      cases.push({
        className: tc.className,
        methodName: tc.methodName,
        status: "error",
        message:
          "Der Test wurde nach sehr vielen Schritten angehalten. Vielleicht enthält das Programm eine Endlosschleife.",
        durationMs,
      });
    }
  }

  return {
    compiled: true,
    diagnostics,
    total: cases.length,
    passed,
    failed,
    durationMs: Date.now() - totalStart,
    cases,
  };
}
