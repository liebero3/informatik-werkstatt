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
} from "../compiler/index.js";
import { analyzeProgram, type SourceFileInput } from "../semantics/index.js";
import { VmTrapKind } from "../vm/index.js";
import { getDatabaseStdlibSources } from "./db-bridge.js";
import { getGridStdlibSources } from "./grid-bridge.js";
import { getNetStdlibSources } from "./net-bridge.js";
import { getNrwStdlibSources } from "./nrw-sources.js";
import { getPixelStdlibSource } from "./pixel-bridge.js";
import { getPlotStdlibSource } from "./plot-bridge.js";
import { getQ2StdlibSources } from "./q2-sources.js";
import { getScannerStdlibSources } from "./scanner-bridge.js";
import { extractDeclaredTypeNames } from "./source-scan.js";
import { getTurtleStdlibSource } from "./turtle-bridge.js";

export const JUNIT_ASSERTIONS_SOURCE = `public class Assertions {
  private static String fmt(String msg, String detail) {
    if (msg != null && msg.length() > 0) {
      return msg + " ==> " + detail;
    }
    return detail;
  }

  public static void fail() {
    OideInternal.failAssertion("Assertion failed");
  }

  public static void fail(String message) {
    OideInternal.failAssertion(message != null ? message : "Assertion failed");
  }

  public static void assertTrue(boolean condition) {
    assertTrue(condition, null);
  }

  public static void assertTrue(boolean condition, String message) {
    if (!condition) {
      OideInternal.failAssertion(fmt(message, "expected: <true> but was: <false>"));
    }
  }

  public static void assertFalse(boolean condition) {
    assertFalse(condition, null);
  }

  public static void assertFalse(boolean condition, String message) {
    if (condition) {
      OideInternal.failAssertion(fmt(message, "expected: <false> but was: <true>"));
    }
  }

  public static void assertNull(Object actual) {
    assertNull(actual, null);
  }

  public static void assertNull(Object actual, String message) {
    if (actual != null) {
      OideInternal.failAssertion(fmt(message, "expected: <null> but was: <" + actual + ">"));
    }
  }

  public static void assertNotNull(Object actual) {
    assertNotNull(actual, null);
  }

  public static void assertNotNull(Object actual, String message) {
    if (actual == null) {
      OideInternal.failAssertion(fmt(message, "expected: not <null>"));
    }
  }

  public static void assertEquals(int expected, int actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(int expected, int actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(long expected, long actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(long expected, long actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(double expected, double actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(double expected, double actual, String message) {
    if (Double.isNaN(expected) && Double.isNaN(actual)) {
      return;
    }
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(double expected, double actual, double delta) {
    assertEquals(expected, actual, delta, null);
  }

  public static void assertEquals(double expected, double actual, double delta, String message) {
    if (delta < 0.0 || Double.isNaN(delta)) {
      OideInternal.failAssertion(fmt(message, "invalid negative or NaN delta: <" + delta + ">"));
    }
    if (Double.isNaN(expected) && Double.isNaN(actual)) {
      return;
    }
    if (expected == actual) {
      return;
    }
    if (Math.abs(expected - actual) > delta || Double.isNaN(expected) || Double.isNaN(actual)) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + "> (delta=" + delta + ")")
      );
    }
  }

  public static void assertEquals(boolean expected, boolean actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(boolean expected, boolean actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(char expected, char actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(char expected, char actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(String expected, String actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(String expected, String actual, String message) {
    if (expected == null && actual == null) {
      return;
    }
    if (expected != null && actual != null && expected.equals(actual)) {
      return;
    }
    OideInternal.failAssertion(
      fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
    );
  }

  public static void assertEquals(Object expected, Object actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(Object expected, Object actual, String message) {
    if (expected == actual) {
      return;
    }
    if (expected != null && actual != null && expected.equals(actual)) {
      return;
    }
    OideInternal.failAssertion(
      fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
    );
  }

  public static void assertNotEquals(int unexpected, int actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(int unexpected, int actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }

  public static void assertNotEquals(long unexpected, long actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(long unexpected, long actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }

  public static void assertNotEquals(boolean unexpected, boolean actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(boolean unexpected, boolean actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }

  public static void assertNotEquals(Object unexpected, Object actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(Object unexpected, Object actual, String message) {
    boolean eq = (unexpected == actual)
      || (unexpected != null && actual != null && unexpected.equals(actual));
    if (eq) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }
}
`;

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

export interface RunJUnitOptions extends Omit<CompileAndRunOptions, "debug"> {
  /** Include NRW Abitur stdlib classes automatically (default: `true`). */
  readonly includeNrwStdlib?: boolean;
  /** Include Q2 collections & `StringBuilder` automatically (default: `true`). */
  readonly includeQ2Stdlib?: boolean;
  /** Include NRW Q2 `DatabaseConnector` & `QueryResult` automatically (default: `true`). */
  readonly includeDatabase?: boolean;
  /** Include NRW Q2 `Client` & `Server` automatically (default: `true`). */
  readonly includeNetwork?: boolean;
  /** Include `Turtle` class automatically (default: `true`). */
  readonly includeTurtle?: boolean;
  /** Include `GridWorld` & `GridRobot` classes automatically (default: `true`). */
  readonly includeGrid?: boolean;
  /** Include `PixelCanvas` class automatically (default: `true`). */
  readonly includePixel?: boolean;
  /** Include `Plot` class automatically (default: `true`). */
  readonly includePlot?: boolean;
  /** Include `Scanner` (default: true). */
  readonly includeScanner?: boolean;
}

function normalizeInputs(files: string | readonly SourceFileInput[]): readonly SourceFileInput[] {
  return typeof files === "string" ? [{ uri: "ws:///Tests.java", source: files }] : files;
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
  const declaredTypes = extractDeclaredTypeNames(userFiles);
  const stdlibFiles: SourceFileInput[] = [];

  if (options.includeNrwStdlib !== false) {
    stdlibFiles.push(...getNrwStdlibSources(userFiles));
  }
  if (options.includeQ2Stdlib !== false) {
    stdlibFiles.push(...getQ2StdlibSources(userFiles));
  }
  if (options.includeDatabase !== false) {
    stdlibFiles.push(...getDatabaseStdlibSources(userFiles));
  }
  if (options.includeNetwork !== false) {
    stdlibFiles.push(...getNetStdlibSources(userFiles));
  }
  if (options.includeTurtle !== false && !declaredTypes.has("Turtle")) {
    stdlibFiles.push(getTurtleStdlibSource());
  }
  if (options.includeGrid !== false) {
    stdlibFiles.push(...getGridStdlibSources(userFiles));
  }
  if (options.includePixel !== false && !declaredTypes.has("PixelCanvas")) {
    stdlibFiles.push(getPixelStdlibSource());
  }
  if (options.includePlot !== false && !declaredTypes.has("Plot")) {
    stdlibFiles.push(getPlotStdlibSource());
  }
  if (options.includeScanner !== false) {
    stdlibFiles.push(...getScannerStdlibSources(userFiles));
  }
  if (!declaredTypes.has("Assertions")) {
    stdlibFiles.push({ uri: "stdlib:///junit/Assertions.java", source: JUNIT_ASSERTIONS_SOURCE });
  }

  const combinedFiles: readonly SourceFileInput[] = [...stdlibFiles, ...userFiles];

  const model = analyzeProgram(
    combinedFiles,
    options.compilationMode !== undefined ? { compilationMode: options.compilationMode } : {},
  );

  if (model.hasErrors) {
    return {
      compiled: false,
      diagnostics: model.diagnostics,
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: Date.now() - totalStart,
      cases: [],
    };
  }

  interface DiscoveredTest {
    readonly className: string;
    readonly methodName: string;
    readonly isStatic: boolean;
    readonly paramCount: number;
    readonly beforeEach: readonly { readonly name: string; readonly isStatic: boolean }[];
    readonly afterEach: readonly { readonly name: string; readonly isStatic: boolean }[];
  }

  const discovered: DiscoveredTest[] = [];
  for (const cls of model.classes.values()) {
    if (cls.uri.startsWith("stdlib:///") || cls.isInterface) continue;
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
      uri: `stdlib:///junit/${JUNIT_RUNNER_CLASS_NAME}.java`,
      source: lines.join("\n"),
    };

    const exec = compileAndRunJava([...combinedFiles, runnerFile], {
      ...(options.compilationMode !== undefined ? { compilationMode: options.compilationMode } : {}),
      ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
      ...(options.maxCallDepth !== undefined ? { maxCallDepth: options.maxCallDepth } : {}),
      ...(options.heap !== undefined ? { heap: options.heap } : {}),
      ...(options.turtlePort !== undefined ? { turtlePort: options.turtlePort } : {}),
      ...(options.databasePort !== undefined ? { databasePort: options.databasePort } : {}),
      ...(options.gridPort !== undefined ? { gridPort: options.gridPort } : {}),
      ...(options.pixelPort !== undefined ? { pixelPort: options.pixelPort } : {}),
      ...(options.plotPort !== undefined ? { plotPort: options.plotPort } : {}),
    });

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
      if (exec.trap?.kind === VmTrapKind.AssertionFailedError) {
        cases.push({
          className: tc.className,
          methodName: tc.methodName,
          status: "failed",
          message: exec.trap.message,
          durationMs,
        });
      } else {
        cases.push({
          className: tc.className,
          methodName: tc.methodName,
          status: "error",
          message: exec.trap ? `${exec.trap.kind}: ${exec.trap.message}` : "Runtime trap",
          durationMs,
        });
      }
    } else {
      failed++;
      cases.push({
        className: tc.className,
        methodName: tc.methodName,
        status: "error",
        message: "Step limit exceeded (possible infinite loop)",
        durationMs,
      });
    }
  }

  return {
    compiled: true,
    diagnostics: model.diagnostics,
    total: cases.length,
    passed,
    failed,
    durationMs: Date.now() - totalStart,
    cases,
  };
}
