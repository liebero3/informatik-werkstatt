/**
 * Pure Java grading core shared between the non-SQLite worker (`worker-entry.ts`)
 * and the locked-down Java+SQL worker (`java-sql-worker-entry.ts`).
 *
 * Strictly ZERO `node:sqlite` imports so non-DB Java workers can continue running
 * with `--no-experimental-sqlite`.
 */

import {
  compileAndRunJavaWithStdlib,
  extractDeclaredTypeNames,
  JUNIT_RUNNER_CLASS_NAME,
  runJUnitTests,
  type ManagedJUnitDatabasePort,
  type RunJUnitOptions,
  type SourceFileInput,
} from "@oide/java-engine";
import {
  NO_TESTS_DE,
  redactHiddenTestResults,
  resultWithoutTests,
  type JavaGradeRequest,
  type UnifiedGradeResponse,
  type UnifiedGraderDiagnostic,
  type UnifiedGraderTestResult,
} from "./types.js";

const RESERVED_JAVA_HARNESS_TYPES: ReadonlySet<string> = new Set([
  "Assertions",
  "OideInternal",
  JUNIT_RUNNER_CLASS_NAME,
]);

/** NRW database stdlib types that protected Java+SQL tests rely on. */
const RESERVED_JAVA_DATABASE_TYPES: ReadonlySet<string> = new Set([
  "DatabaseConnector",
  "QueryResult",
]);

/** `Assertions` works with these; a class of the same name would decide what counts as equal. */
const JAVA_TYPES_BEHIND_ASSERTIONS: ReadonlySet<string> = new Set([
  "Object",
  "String",
  "Math",
  "System",
  "Number",
  "Integer",
  "Long",
  "Double",
  "Float",
  "Short",
  "Byte",
  "Boolean",
  "Character",
  "Throwable",
  "Error",
  "Exception",
  "RuntimeException",
  "AssertionError",
]);

function javaRejection(
  summary: string,
  message: string,
  startedAt: number,
): UnifiedGradeResponse {
  return {
    ok: true,
    engine: "java",
    passed: false,
    summary,
    totalTests: 1,
    passedTests: 0,
    failedTests: 1,
    tests: [
      {
        name: "Sicherheitsprüfung (Reservierte Klassen)",
        hidden: false,
        passed: false,
        status: "error",
        message,
      },
    ],
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

export interface GradeJavaCoreOptions {
  /**
   * Optional factory providing a fresh isolated `JavaDatabasePort` per `@Test`
   * method (or for a single `main()` execution). Only injected by the locked-down
   * Java+SQL grader worker (`java-sql-worker-entry.ts`).
   */
  readonly createDatabasePort?: () => ManagedJUnitDatabasePort;
}

export function gradeJavaCore(
  request: JavaGradeRequest,
  startedAt: number,
  coreOptions: GradeJavaCoreOptions = {},
): UnifiedGradeResponse {
  const ownFiles: SourceFileInput[] = [];
  const lockedFiles: SourceFileInput[] = [];
  const hiddenFiles: SourceFileInput[] = [];
  const visibleFiles: SourceFileInput[] = [];
  for (const f of request.files) {
    const src: SourceFileInput = {
      uri: f.path.startsWith("ws:///") ? f.path : `ws:///${f.path}`,
      source: f.content,
    };
    if (f.hidden === true) {
      hiddenFiles.push(src);
      continue;
    }
    visibleFiles.push(src);
    (f.locked === true ? lockedFiles : ownFiles).push(src);
  }

  // SECURITY INVARIANT: Block student shadowing of JUnit harness types (`Assertions`,
  // `OideInternal`, `$OideJUnitRunner`) or any class declared in protected files!
  for (const declared of extractDeclaredTypeNames(visibleFiles)) {
    if (RESERVED_JAVA_HARNESS_TYPES.has(declared)) {
      return javaRejection(
        `Unzulässige Klassendeklaration: '${declared}' ist für das Test-Framework reserviert.`,
        `Die Klasse '${declared}' darf nicht im Schülercode neu deklariert werden.`,
        startedAt,
      );
    }
  }
  const hasDatabasePort = coreOptions.createDatabasePort !== undefined;
  const ownClassNames = extractDeclaredTypeNames(ownFiles);
  if (hiddenFiles.length > 0 || lockedFiles.length > 0) {
    for (const declared of ownClassNames) {
      if (JAVA_TYPES_BEHIND_ASSERTIONS.has(declared)) {
        return javaRejection(
          `Die Klasse '${declared}' gehört zu Java.`,
          `Die Klasse '${declared}' gibt es in Java schon, und die Tests brauchen sie. Gib deiner Klasse einen anderen Namen.`,
          startedAt,
        );
      }
      if (hasDatabasePort && RESERVED_JAVA_DATABASE_TYPES.has(declared)) {
        return javaRejection(
          `Unzulässige Klassendeklaration: '${declared}' gehört zur Datenbank-Bibliothek.`,
          `Die Klasse '${declared}' wird für die Datenbanktests bereitgestellt und darf im Schülercode nicht neu deklariert werden.`,
          startedAt,
        );
      }
    }
  }
  for (const lockedFile of lockedFiles) {
    for (const declared of extractDeclaredTypeNames([lockedFile])) {
      if (ownClassNames.has(declared)) {
        const lockedPath = lockedFile.uri.replace(/^ws:\/\/\//, "");
        return javaRejection(
          `Die Klasse '${declared}' gibt es doppelt.`,
          `Die Klasse '${declared}' steht schon in der schreibgeschützten Datei „${lockedPath}“. Benenne deine Klasse um oder lösche deine Datei.`,
          startedAt,
        );
      }
    }
  }
  for (const declared of extractDeclaredTypeNames(hiddenFiles)) {
    if (ownClassNames.has(declared)) {
      return javaRejection(
        "Unzulässige Klassendeklaration kollidiert mit einem geschützten Test.",
        "Eine Klassendeklaration kollidiert mit einem geschützten Test.",
        startedAt,
      );
    }
  }

  const options: RunJUnitOptions = {
    ...(request.maxSteps !== undefined ? { stepBudget: request.maxSteps } : {}),
    ...(request.includeNrwStdlib !== undefined
      ? { includeNrwStdlib: request.includeNrwStdlib }
      : {}),
    ...(request.includeQ2Stdlib !== undefined
      ? { includeQ2Stdlib: request.includeQ2Stdlib }
      : {}),
    ...(request.includeDatabase !== undefined
      ? { includeDatabase: request.includeDatabase }
      : hasDatabasePort
        ? { includeDatabase: true }
        : {}),
    ...(request.includeNetwork !== undefined
      ? { includeNetwork: request.includeNetwork }
      : {}),
    ...(request.includeTurtle !== undefined
      ? { includeTurtle: request.includeTurtle }
      : {}),
    ...(coreOptions.createDatabasePort !== undefined
      ? { createDatabasePort: coreOptions.createDatabasePort }
      : {}),
  };

  // First without hidden tests: nothing in this report can refer to them.
  const report = runJUnitTests(visibleFiles, options);
  const diagnostics: UnifiedGraderDiagnostic[] = report.diagnostics.map((d) => ({
    severity:
      d.severity === "warning"
        ? "warning"
        : d.severity === "info" || d.severity === "hint"
          ? "info"
          : "error",
    message: d.headline,
    file: d.uri.replace(/^ws:\/\/\//, ""),
    line: d.lineCol.start.line,
    column: d.lineCol.start.column,
  }));

  if (!report.compiled) {
    return {
      ok: true,
      engine: "java",
      passed: false,
      summary: "Kompilierung fehlgeschlagen.",
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      tests: [],
      diagnostics,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  const rawTests: UnifiedGraderTestResult[] = report.cases.map((tc) => ({
    name: `${tc.className}.${tc.methodName}`,
    hidden: false,
    passed: tc.status === "passed",
    status: tc.status,
    ...(tc.message !== undefined ? { message: tc.message } : {}),
    durationMs: tc.durationMs,
  }));

  if (hiddenFiles.length > 0) {
    const hiddenReport = runJUnitTests([...visibleFiles, ...hiddenFiles], {
      ...options,
      testFileUris: new Set(hiddenFiles.map((f) => f.uri)),
    });
    if (hiddenReport.compiled && hiddenReport.cases.length === 0) {
      return {
        ok: false,
        engine: "java",
        passed: false,
        summary: "Ungültiger versteckter Test.",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        errorCode: "hidden_tests_invalid",
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }
    if (hiddenReport.compiled) {
      for (const tc of hiddenReport.cases) {
        rawTests.push({
          name: "Versteckter Test",
          hidden: true,
          passed: tc.status === "passed",
        });
      }
    } else {
      rawTests.push({ name: "Versteckter Test", hidden: true, passed: false });
      diagnostics.push({
        severity: "error",
        message:
          "Die versteckten Tests passen nicht zu deinem Programm. Prüfe, ob Klassen, Methoden und Parameter genau so heißen wie in der Aufgabe.",
      });
    }
  }

  if (rawTests.length === 0) {
    const hasStdoutExpectations =
      request.expectedStdout !== undefined ||
      (request.stdoutContains !== undefined && request.stdoutContains.length > 0);

    if (hasStdoutExpectations || hasDatabasePort) {
      const managed = coreOptions.createDatabasePort?.();
      try {
        const exec = compileAndRunJavaWithStdlib(visibleFiles, {
          ...(request.maxSteps !== undefined ? { stepBudget: request.maxSteps } : {}),
          ...(request.includeNrwStdlib !== undefined
            ? { includeNrwStdlib: request.includeNrwStdlib }
            : {}),
          ...(request.includeQ2Stdlib !== undefined
            ? { includeQ2Stdlib: request.includeQ2Stdlib }
            : {}),
          ...(request.includeDatabase !== undefined
            ? { includeDatabase: request.includeDatabase }
            : hasDatabasePort
              ? { includeDatabase: true }
              : {}),
          ...(request.includeNetwork !== undefined
            ? { includeNetwork: request.includeNetwork }
            : {}),
          ...(request.includeTurtle !== undefined
            ? { includeTurtle: request.includeTurtle }
            : {}),
          ...(managed !== undefined ? { databasePort: managed.port } : {}),
        });

        // If compilation succeeded in JUnit discovery above, a compilation failure here
        // means no `main()` entry point exists (e.g. a pure library class).
        if (!exec.compiled && !hasStdoutExpectations) {
          return resultWithoutTests("java", {
            summary: `Dein Programm lässt sich übersetzen. ${NO_TESTS_DE}`,
            diagnostics,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          });
        }

        const execPassed = exec.compiled && exec.exitStatus === "ok";
        const execErrorMsg = !exec.compiled
          ? exec.stderr || "Kein Einstiegspunkt (main) gefunden."
          : exec.trap !== undefined
            ? [exec.trap.kind, exec.trap.message].filter(Boolean).join(": ")
            : exec.exitStatus === "step_limit"
              ? "Maximale Schrittanzahl erreicht (Endlosschleife?)."
              : `Ausführung abgebrochen (${exec.exitStatus}).`;

        if (!hasStdoutExpectations) {
          return {
            ...resultWithoutTests("java", {
              summary: execPassed
                ? `Dein Programm läuft ohne Fehler. ${NO_TESTS_DE}`
                : "Dein Programm bricht mit einem Fehler ab.",
              diagnostics: execPassed
                ? diagnostics
                : [...diagnostics, { severity: "error", message: execErrorMsg }],
              durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            }),
            stdout: exec.stdout,
          };
        }

        const runTests: UnifiedGraderTestResult[] = [
          {
            name: "Java-Ausführung ohne Fehler",
            hidden: false,
            passed: execPassed,
            status: execPassed ? "passed" : "error",
            ...(execPassed ? {} : { message: execErrorMsg }),
          },
        ];

        if (request.expectedStdout !== undefined) {
          const passed = execPassed && exec.stdout.trim() === request.expectedStdout.trim();
          runTests.push({
            name: "Konsolenausgabe (stdout)",
            hidden: false,
            passed,
            status: passed ? "passed" : "failed",
            ...(passed
              ? {}
              : {
                  message: `Erwartete Ausgabe stimmt nicht überein (tatsächlich: ${JSON.stringify(exec.stdout.trim())}).`,
                }),
          });
        }

        for (const needle of request.stdoutContains ?? []) {
          const passed = execPassed && exec.stdout.includes(needle);
          runTests.push({
            name: `Ausgabe enthält "${needle}"`,
            hidden: false,
            passed,
            status: passed ? "passed" : "failed",
            ...(passed
              ? {}
              : { message: `Erwarteter Teilstring "${needle}" nicht gefunden.` }),
          });
        }

        const totalTests = runTests.length;
        const passedTests = runTests.filter((t) => t.passed).length;
        const failedTests = totalTests - passedTests;

        return {
          ok: true,
          engine: "java",
          passed: failedTests === 0,
          summary: `${passedTests} von ${totalTests} Prüfungen bestanden.`,
          totalTests,
          passedTests,
          failedTests,
          tests: runTests,
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
          stdout: exec.stdout,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
      } finally {
        try {
          managed?.dispose?.();
        } catch {
          // Ignore teardown errors
        }
      }
    }

    return resultWithoutTests("java", {
      summary: `Dein Programm lässt sich übersetzen. ${NO_TESTS_DE}`,
      diagnostics,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  }

  const tests = redactHiddenTestResults(rawTests);
  const totalTests = tests.length;
  const passedTests = tests.filter((t) => t.passed).length;
  const failedTests = totalTests - passedTests;

  return {
    ok: true,
    engine: "java",
    passed: failedTests === 0,
    summary: `${passedTests} von ${totalTests} Tests bestanden.`,
    totalTests,
    passedTests,
    failedTests,
    tests,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}
