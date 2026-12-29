/**
 * Hardened Node 26 non-SQLite grader worker entrypoint.
 *
 * Spawned by `UnifiedGraderService` with:
 * - `--permission` + strict `--allow-fs-read` (ZERO `--allow-fs-write`)
 * - `--disallow-code-generation-from-strings`
 * - `--no-experimental-sqlite`
 * - Sanitized minimal `env` (ZERO inherited backend secrets)
 * - Parent-side `SIGKILL` wall-clock + `VmRSS` memory + stdout/stderr watchdogs
 *
 * Reads a single JSON `NonSqliteGradeRequest` from `stdin` (capped at 2 MiB),
 * reports the start with an empty line, executes the requested engine (`java`, `python`,
 * `blocks`, `automata`), redacts all `hidden: true` test details, writes one compact JSON
 * response to `stdout`, and exits cleanly.
 */

import {
  checkEquivalence,
  evaluateWordTests,
  openAutomatonDocument,
  parseAutomatonDocument,
  type AutomatonDocument,
} from "@oide/edu-modules/automata";
import { openBlockProgram, runBlocksProgram } from "@oide/edu-modules/blocks/core";
import { runPython, type PythonRunResult } from "@oide/edu-modules/python";
import { parseGridWorldV1 } from "@oide/stage/core";
import { HeadlessStage } from "@oide/stage/headless";
import { gradeJavaCore } from "./java-grader-core.js";
import {
  NO_TESTS_DE,
  redactHiddenTestResults,
  resultWithoutTests,
  type AutomataGradeRequest,
  type BlocksGradeRequest,
  type GraderEngine,
  type NonSqliteGradeRequest,
  type PythonGradeRequest,
  type PythonHiddenAssertion,
  type TurtleAssertions,
  type UnifiedGradeResponse,
  type UnifiedGraderDiagnostic,
  type UnifiedGraderTestResult,
} from "./types.js";

const MAX_STDIN_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Ring-3 defense-in-depth: seal `process.getBuiltinModule` before reading untrusted stdin.
 */
function sealBuiltinAccess(): void {
  try {
    Object.defineProperty(process, "getBuiltinModule", {
      value: () => undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    // Already sealed or non-configurable
  }
}

async function readBoundedStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of process.stdin) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(String(rawChunk), "utf8");
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`Grader stdin payload exceeded limit of ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function evaluateTurtleAssertions(
  stage: HeadlessStage,
  assertions: TurtleAssertions,
  hidden: boolean,
): UnifiedGraderTestResult[] {
  const results: UnifiedGraderTestResult[] = [];
  const segCount = stage.drawnSegments.length;

  if (assertions.minSegments !== undefined) {
    const passed = segCount >= assertions.minSegments;
    results.push({
      name: "Turtle: Mindestanzahl Segmente",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartet mindestens ${assertions.minSegments} Segmente, gezeichnet: ${segCount}.`,
          }),
    });
  }

  if (assertions.maxSegments !== undefined) {
    const passed = segCount <= assertions.maxSegments;
    results.push({
      name: "Turtle: Maximalanzahl Segmente",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartet höchstens ${assertions.maxSegments} Segmente, gezeichnet: ${segCount}.`,
          }),
    });
  }

  if (assertions.exactSegments !== undefined) {
    const passed = segCount === assertions.exactSegments;
    results.push({
      name: "Turtle: Exakte Segmentanzahl",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartet genau ${assertions.exactSegments} Segmente, gezeichnet: ${segCount}.`,
          }),
    });
  }

  if (assertions.closedPolygon !== undefined) {
    const isClosed = stage.isClosedPolygon();
    const passed = isClosed === assertions.closedPolygon;
    results.push({
      name: "Turtle: Geschlossenes Polygon",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: assertions.closedPolygon
              ? "Der gezeichnete Pfad bildet kein geschlossenes Polygon."
              : "Der gezeichnete Pfad sollte nicht geschlossen sein.",
          }),
    });
  }

  if (assertions.minPathLength !== undefined) {
    const pathLen = stage.totalPathLength;
    const passed = pathLen >= assertions.minPathLength;
    results.push({
      name: "Turtle: Mindest-Pfadlänge",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartet Pfadlänge >= ${assertions.minPathLength}, tatsächlich: ${pathLen.toFixed(1)}.`,
          }),
    });
  }

  if (assertions.minVertices !== undefined) {
    const vertices = stage.vertexCount;
    const passed = vertices >= assertions.minVertices;
    results.push({
      name: "Turtle: Mindestanzahl Eckpunkte",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartet mindestens ${assertions.minVertices} Eckpunkte, gefunden: ${vertices}.`,
          }),
    });
  }

  return results;
}

const RUNS_WITHOUT_TESTS_DE = `Dein Programm läuft ohne Fehler. ${NO_TESTS_DE}`;
const STOPS_WITH_ERROR_DE = "Dein Programm bricht mit einem Fehler ab.";

interface PythonOutcome {
  readonly run: Omit<PythonRunResult, "stagePackets">;
  readonly passed: boolean;
  /** The program stopped after asking for more input than there is. */
  readonly lacksInput: boolean;
}

interface PythonExecution extends PythonOutcome {
  readonly stage: HeadlessStage;
}

function executePython(
  request: PythonGradeRequest,
  stdinLines: readonly string[],
): PythonExecution {
  let askedForMore = false;
  const { stagePackets, ...run } = runPython(request.source, {
    trace: false,
    stdinLines,
    onReadLine: () => {
      askedForMore = true;
      return null;
    },
    ...(request.files !== undefined ? { files: request.files } : {}),
    ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
  });
  const passed = run.exitStatus === "ok";
  const stage = new HeadlessStage();
  if (passed) {
    // The drawing of an endless loop is not graded and would only fill the memory of the worker.
    for (const pkt of stagePackets) {
      stage.applyBatch(pkt);
    }
  }
  return { run, stage, passed, lacksInput: askedForMore && !passed };
}

function describePythonErrors(
  { filePath }: PythonGradeRequest,
  run: PythonOutcome["run"],
): UnifiedGraderDiagnostic[] {
  return run.diagnostics.map((d) => ({
    severity: d.severity === "warning" ? "warning" : "error",
    message: d.messageDe,
    ...(filePath !== undefined ? { file: filePath } : {}),
    line: d.line,
    column: d.col,
  }));
}

/**
 * SECURITY INVARIANT: a program can print the hidden input or put it into an error message. So this
 * says that something went wrong, but neither what nor where.
 */
function describeErrorsWithHiddenInput(
  request: PythonGradeRequest,
  outcomes: readonly PythonOutcome[],
): UnifiedGraderDiagnostic[] {
  const failed = outcomes.filter((outcome) => !outcome.passed);
  const syntaxError = failed.find(({ run }) => run.exitStatus === "syntax_error");
  if (syntaxError !== undefined) {
    return describePythonErrors(request, syntaxError.run);
  }
  return failed.length === 0
    ? []
    : [
        {
          severity: "error",
          message: failed.some((outcome) => outcome.lacksInput)
            ? "Dein Programm fragt nach mehr Eingaben, als der versteckte Test vorsieht."
            : "Dein Programm bricht bei einer versteckten Testeingabe mit einem Fehler ab oder hört nicht auf (Endlosschleife?). Probiere es mit „Ausführen“ und verschiedenen Eingaben aus.",
        },
      ];
}

function checkVisibleExpectations(
  request: PythonGradeRequest,
  { run, stage, passed: execPassed }: PythonExecution,
): UnifiedGraderTestResult[] {
  const results: UnifiedGraderTestResult[] = [];
  if (request.expectedStdout !== undefined) {
    const passed = execPassed && run.stdout.trim() === request.expectedStdout.trim();
    results.push({
      name: "Konsolenausgabe (stdout)",
      hidden: false,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed
        ? {}
        : {
            message: `Erwartete Ausgabe stimmt nicht überein (tatsächlich: ${JSON.stringify(run.stdout.trim())}).`,
          }),
    });
  }

  for (const needle of request.stdoutContains ?? []) {
    const passed = execPassed && run.stdout.includes(needle);
    results.push({
      name: `Ausgabe enthält "${needle}"`,
      hidden: false,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed ? {} : { message: `Erwarteter Teilstring "${needle}" nicht gefunden.` }),
    });
  }

  if (request.turtleAssertions !== undefined) {
    if (execPassed) {
      results.push(...evaluateTurtleAssertions(stage, request.turtleAssertions, false));
    } else {
      results.push({
        name: "Turtle-Prüfung",
        hidden: false,
        passed: false,
        status: "failed",
        message: "Programm wurde nicht fehlerfrei beendet.",
      });
    }
  }
  return results;
}

function checkHiddenAssertion(
  assertion: PythonHiddenAssertion,
  { run, stage, passed }: PythonExecution,
): UnifiedGraderTestResult[] {
  const { expectedStdout, stdoutContains, turtleAssertions } = assertion;
  const outcomes: boolean[] = [];
  if (expectedStdout !== undefined) {
    outcomes.push(run.stdout.trim() === expectedStdout.trim());
  }
  if (stdoutContains !== undefined) {
    outcomes.push(run.stdout.includes(stdoutContains));
  }
  if (turtleAssertions !== undefined) {
    const results = evaluateTurtleAssertions(stage, turtleAssertions, true);
    outcomes.push(results.length > 0 && results.every((result) => result.passed));
  }
  return outcomes.map((isMet) => ({
    name: "Versteckter Test",
    hidden: true,
    passed: passed && isMet,
  }));
}

function gradePython(request: PythonGradeRequest, startedAt: number): UnifiedGradeResponse {
  const assertions = request.hiddenAssertions ?? [];
  const hasHiddenInput = assertions.some((assertion) => assertion.stdinLines !== undefined);
  // Hidden tests replace visible expectations, so those never meet hidden input.
  const visible = hasHiddenInput ? undefined : executePython(request, []);
  // One run for each input, however many assertions share it. Its drawing may be large, so it is
  // checked at once and not kept: together the drawings would fill the memory of the worker.
  const outcomes: PythonOutcome[] = [];
  const resultsByAssertion = new Map<PythonHiddenAssertion, UnifiedGraderTestResult[]>();
  const byInput = Map.groupBy(assertions, ({ stdinLines = [] }) => JSON.stringify(stdinLines));
  for (const sameInput of byInput.values()) {
    const { stage, ...outcome } =
      visible ?? executePython(request, sameInput[0]?.stdinLines ?? []);
    for (const assertion of sameInput) {
      resultsByAssertion.set(assertion, checkHiddenAssertion(assertion, { ...outcome, stage }));
    }
    outcomes.push(outcome);
  }
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAt));
  const stdoutField = visible !== undefined ? { stdout: visible.run.stdout } : {};

  if (visible?.lacksInput === true) {
    return {
      ...resultWithoutTests("python", {
        summary:
          "Dein Programm fragt nach einer Eingabe. Dafür sind hier keine Testeingaben hinterlegt. Probiere es mit „Ausführen“ aus.",
        durationMs: elapsedMs(),
      }),
      ...stdoutField,
    };
  }

  const diagnostics =
    visible !== undefined
      ? describePythonErrors(request, visible.run)
      : describeErrorsWithHiddenInput(request, outcomes);
  const execPassed = visible?.passed ?? outcomes.every((outcome) => outcome.passed);
  const rawTests: UnifiedGraderTestResult[] = [
    {
      name: "Python-Ausführung ohne Fehler",
      hidden: false,
      passed: execPassed,
      status: execPassed ? "passed" : "error",
      ...(execPassed
        ? {}
        : {
            message:
              diagnostics[0]?.message ??
              `Ausführung abgebrochen (${visible?.run.exitStatus ?? "runtime_error"}).`,
          }),
    },
  ];

  if (visible !== undefined) {
    rawTests.push(...checkVisibleExpectations(request, visible));
  }
  rawTests.push(...assertions.flatMap((assertion) => resultsByAssertion.get(assertion) ?? []));

  if (rawTests.length === 1) {
    return {
      ...resultWithoutTests("python", {
        summary: execPassed ? RUNS_WITHOUT_TESTS_DE : STOPS_WITH_ERROR_DE,
        diagnostics,
        durationMs: elapsedMs(),
      }),
      ...stdoutField,
    };
  }

  const tests = redactHiddenTestResults(rawTests);
  const totalTests = tests.length;
  const passedTests = tests.filter((t) => t.passed).length;
  const failedTests = totalTests - passedTests;

  return {
    ok: true,
    engine: "python",
    passed: failedTests === 0,
    summary: `${passedTests} von ${totalTests} Prüfungen bestanden.`,
    totalTests,
    passedTests,
    failedTests,
    tests,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...stdoutField,
    durationMs: elapsedMs(),
  };
}

function gradeBlocks(request: BlocksGradeRequest, startedAt: number): UnifiedGradeResponse {
  let document = request.document;
  if (typeof document === "string") {
    // Reads the file like the editor does: an empty file is an empty program.
    const opened = openBlockProgram(document);
    if (opened.status === "unreadable") {
      return resultWithoutTests("blocks", {
        summary: "Dein Programm konnte nicht gelesen werden.",
        diagnostics: [{ severity: "error", message: opened.detail }],
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    }
    document = opened.doc;
  }
  if (request.gridMap !== undefined) {
    document = { ...document, gridMap: parseGridWorldV1(request.gridMap) };
  }
  const run = runBlocksProgram(document, {
    ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
    ...(request.pressedKeys !== undefined ? { pressedKeys: request.pressedKeys } : {}),
  });

  const stage = new HeadlessStage();
  for (const pkt of run.packets) {
    stage.applyBatch(pkt);
  }

  const execPassed = run.terminatedReason === "completed" && run.error === undefined;
  const execMessage =
    run.error ??
    (run.terminatedReason === "max_steps"
      ? "Maximale Schrittanzahl erreicht (Endlosschleife?)."
      : "Ausführung fehlgeschlagen.");
  const rawTests: UnifiedGraderTestResult[] = [
    {
      name: "Block-Programm erfolgreich beendet",
      hidden: false,
      passed: execPassed,
      status: execPassed ? "passed" : "error",
      ...(execPassed ? {} : { message: execMessage }),
    },
  ];

  const hidden = request.hiddenExpectations === true;
  if (request.turtleAssertions !== undefined) {
    if (execPassed) {
      rawTests.push(...evaluateTurtleAssertions(stage, request.turtleAssertions, hidden));
    } else {
      rawTests.push({
        name: "Turtle-Prüfung",
        hidden,
        passed: false,
        status: "failed",
        message: "Block-Programm wurde nicht fehlerfrei beendet.",
      });
    }
  }

  if (request.gridGoalRequired === true) {
    const onGoal = execPassed && run.gridState?.isOnGoal === true;
    rawTests.push({
      name: "Labyrinth: Ziel erreicht",
      hidden,
      passed: onGoal,
      status: onGoal ? "passed" : "failed",
      ...(onGoal ? {} : { message: "Der Roboter hat das Zielfeld noch nicht erreicht." }),
    });
  }

  if (request.forbidCollisions === true) {
    const collisions = run.gridState?.collisions ?? stage.collisions;
    // Without a robot nothing can collide, which does not solve a hidden maze.
    const hasRobot = !hidden || run.gridState !== undefined;
    const passed = execPassed && hasRobot && collisions === 0;
    rawTests.push({
      name: "Labyrinth: Keine Wandkollisionen",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed ? {} : { message: `${collisions} Kollision(en) erkannt.` }),
    });
  }

  if (request.expectedStdout !== undefined) {
    const actualOut = run.stdout.join("\n").trim();
    const passed = execPassed && actualOut === request.expectedStdout.trim();
    rawTests.push({
      name: "Ausgabe (Sage-Blöcke)",
      hidden,
      passed,
      status: passed ? "passed" : "failed",
      ...(passed ? {} : { message: `Erwartete Ausgabe stimmt nicht überein.` }),
    });
  }

  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  if (rawTests.length === 1) {
    return {
      ...resultWithoutTests("blocks", {
        summary: execPassed ? RUNS_WITHOUT_TESTS_DE : STOPS_WITH_ERROR_DE,
        diagnostics: execPassed ? [] : [{ severity: "error", message: execMessage }],
        durationMs,
      }),
      stdout: run.stdout.join("\n"),
    };
  }

  const tests = redactHiddenTestResults(rawTests);
  const totalTests = tests.length;
  const passedTests = tests.filter((t) => t.passed).length;
  const failedTests = totalTests - passedTests;

  return {
    ok: true,
    engine: "blocks",
    passed: totalTests > 0 && failedTests === 0,
    summary: `${passedTests} von ${totalTests} Prüfungen bestanden.`,
    totalTests,
    passedTests,
    failedTests,
    tests,
    stdout: run.stdout.join("\n"),
    durationMs,
  };
}

function resolveAutomatonDoc(
  input: AutomatonDocument | string,
): { readonly ok: true; readonly doc: AutomatonDocument } | { readonly ok: false; readonly error: string } {
  if (typeof input !== "string") {
    return { ok: true, doc: input };
  }
  const parsed = parseAutomatonDocument(input);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  return { ok: true, doc: parsed.doc };
}

function gradeAutomata(request: AutomataGradeRequest, startedAt: number): UnifiedGradeResponse {
  const withoutTests = (outcome: Omit<Parameters<typeof resultWithoutTests>[1], "durationMs">) =>
    resultWithoutTests("automata", {
      ...outcome,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  const studentParsed =
    typeof request.studentDoc === "string"
      ? openAutomatonDocument(request.studentDoc)
      : resolveAutomatonDoc(request.studentDoc);
  if (!studentParsed.ok) {
    return withoutTests({
      summary: "Dein Automat konnte nicht gelesen werden.",
      diagnostics: [{ severity: "error", message: studentParsed.error }],
    });
  }
  if (studentParsed.doc.states.length === 0) {
    return withoutTests({
      summary:
        "Du hast noch keinen eigenen Automaten gespeichert. Zeichne ihn und prüfe dann noch einmal.",
    });
  }

  const rawTests: UnifiedGraderTestResult[] = [];
  let counterexample: string | undefined;

  if (request.referenceDoc !== undefined) {
    const refParsed = resolveAutomatonDoc(request.referenceDoc);
    if (!refParsed.ok) {
      return {
        ok: false,
        engine: "automata",
        passed: false,
        summary: "Ungültiger Referenz-Automat.",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        tests: [],
        errorCode: "invalid_request",
        errorMessage: refParsed.error,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }

    const eq = checkEquivalence(
      studentParsed.doc,
      refParsed.doc,
      request.maxStates !== undefined ? { maxStates: request.maxStates } : undefined,
    );

    if (request.hiddenReference === true) {
      rawTests.push({ name: "Versteckter Test", hidden: true, passed: eq.equivalent });
    } else if (eq.equivalent) {
      rawTests.push({
        name: "Sprachäquivalenz (L(Schüler) = L(Referenz))",
        hidden: false,
        passed: true,
        status: "passed",
      });
    } else if ("counterexample" in eq) {
      counterexample = eq.counterexample;
      const wordLabel = eq.counterexample === "" ? "ε" : `"${eq.counterexample}"`;
      rawTests.push({
        name: "Sprachäquivalenz (L(Schüler) = L(Referenz))",
        hidden: false,
        passed: false,
        status: "failed",
        message: `Gegenbeispiel ${wordLabel}: Dein Automat ${eq.studentAccepts ? "akzeptiert" : "verwirft"}, Referenz ${eq.referenceAccepts ? "akzeptiert" : "verwirft"}.`,
      });
    } else {
      rawTests.push({
        name: "Sprachäquivalenz (L(Schüler) = L(Referenz))",
        hidden: false,
        passed: false,
        status: "error",
        message: eq.messageDe,
      });
    }
  }

  if (request.wordTests !== undefined && request.wordTests.length > 0) {
    const batch = evaluateWordTests(studentParsed.doc, request.wordTests);
    for (const r of batch.results) {
      if (r.hidden) {
        rawTests.push({
          name: "Versteckter Test",
          hidden: true,
          passed: r.passed,
        });
      } else {
        const wordLabel = r.word === "" ? "ε" : `"${r.word ?? ""}"`;
        rawTests.push({
          name: `Worttest ${wordLabel}`,
          hidden: false,
          passed: r.passed,
          status: r.passed ? "passed" : "failed",
          ...(r.passed ? {} : { message: r.messageDe }),
        });
      }
    }
  }

  if (rawTests.length === 0) {
    return withoutTests({ summary: NO_TESTS_DE });
  }

  const tests = redactHiddenTestResults(rawTests);
  const totalTests = tests.length;
  const passedTests = tests.filter((t) => t.passed).length;
  const failedTests = totalTests - passedTests;

  return {
    ok: true,
    engine: "automata",
    passed: failedTests === 0,
    summary: `${passedTests} von ${totalTests} Prüfungen bestanden.`,
    totalTests,
    passedTests,
    failedTests,
    tests,
    ...(counterexample !== undefined ? { counterexample } : {}),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

const KNOWN_ENGINES: ReadonlySet<string> = new Set<GraderEngine>([
  "java",
  "python",
  "blocks",
  "automata",
  "sql",
]);

async function main(): Promise<void> {
  sealBuiltinAccess();
  const startedAt = performance.now();
  let parsedEngine: GraderEngine = "java";

  try {
    const raw = await readBoundedStdin(MAX_STDIN_BYTES);
    const request = JSON.parse(raw) as NonSqliteGradeRequest;
    const rawEngine = (request as { engine?: unknown }).engine;
    if (typeof rawEngine === "string" && KNOWN_ENGINES.has(rawEngine)) {
      parsedEngine = rawEngine as GraderEngine;
    }

    // The first output starts the run limit of the parent (see `watchTimeLimits`), so it comes
    // before any code of learners is touched. The empty line does not disturb the JSON result.
    await new Promise<void>((resolve) => process.stdout.write("\n", () => resolve()));

    let response: UnifiedGradeResponse;
    switch (request.engine) {
      case "java":
        response = gradeJavaCore(request, startedAt);
        break;
      case "python":
        response = gradePython(request, startedAt);
        break;
      case "blocks":
        response = gradeBlocks(request, startedAt);
        break;
      case "automata":
        response = gradeAutomata(request, startedAt);
        break;
      default:
        response = {
          ok: false,
          engine: parsedEngine,
          passed: false,
          summary: "Unbekannte Grader-Engine.",
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          tests: [],
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          errorCode: "invalid_request",
          errorMessage: `Unsupported worker engine: ${String(rawEngine)}`,
        };
        break;
    }

    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const fallback: UnifiedGradeResponse = {
      ok: false,
      engine: parsedEngine,
      passed: false,
      summary: "Interner Fehler im Grader-Worker.",
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      tests: [],
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      errorCode: "crashed",
      errorMessage: msg,
    };
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
    process.exitCode = 1;
  }
}

void main();
