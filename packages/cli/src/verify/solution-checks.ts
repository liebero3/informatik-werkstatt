import path from "node:path";
import { DEFAULT_FILE_PATHS, isProgramFile, pathsCollide } from "@oide/contracts";
import type { OideTaskYamlV1 } from "@oide/contracts/oide-yaml";
import {
  parseAutomatonDocument,
  validateAutomatonDocument,
} from "@oide/edu-modules/automata";
import {
  evaluateBlocksPolicy,
  evaluateGridVariants,
  parseBlockProgram,
  runBlocksProgram,
  validateBlockProgram,
  validateBlocksPolicyConfig,
} from "@oide/edu-modules/blocks/core";
import { parsePython, PythonSyntaxError, runPython } from "@oide/edu-modules/python";
import { parseStruktogrammDocument } from "@oide/edu-modules/struktogramm/doc";
import { validateWebProjectDocument } from "@oide/edu-modules/web";
import { executeJavaRequest } from "@oide/edu-modules/workers/java-exec";
import {
  analyzeProgram,
  detectJavaCompilationMode,
  extractDeclaredTypeNames,
  getStdlibSources,
  JUNIT_RUNNER_CLASS_NAME,
  lexJava,
  runJUnitTests,
  typeToString,
  type Diagnostic as JavaDiagnostic,
  type JUnitTestCaseResult,
  type MethodSymbol,
  type SourceFileInput,
} from "@oide/java-engine";
import { gradeSqlEquivalence, splitSqlStatements, type SqlDatasetSpec } from "@oide/sql-engine";
import { error, warning, type VerifyDiagnostic } from "./task-loader.js";

export interface TaskSourceFile {
  /** Path relative to the task directory, used in diagnostics. */
  readonly path: string;
  /** Path in a workspace, i.e. relative to the declared starter, solution or tier directory. */
  readonly name: string;
  readonly content: string;
}

export interface TaskTestTier {
  readonly name: string;
  readonly dir: string;
  readonly visibleToStudents: boolean;
  readonly files: readonly TaskSourceFile[];
}

/** Deliberately wrong solution that the named test tier has to reject. */
export interface TaskMisconception {
  readonly dir: string;
  readonly mustFailTier: string;
  readonly files: readonly TaskSourceFile[];
}

export interface TaskContents {
  readonly manifest: OideTaskYamlV1;
  /** Editable files learners start with. */
  readonly starter: readonly TaskSourceFile[];
  /** Files of visible test tiers, which learners cannot change. */
  readonly readonlyFiles: readonly TaskSourceFile[];
  readonly hiddenFiles: readonly TaskSourceFile[];
  /** `undefined` if the task declares no `solutionDir`. */
  readonly solution: readonly TaskSourceFile[] | undefined;
  readonly tiers: readonly TaskTestTier[];
  readonly misconceptions: readonly TaskMisconception[];
  /** Database seeds for SQL tasks; `undefined` when none could be resolved. */
  readonly sqlDatasets: readonly SqlDatasetSpec[] | undefined;
}

function moduleFiles(
  module: OideTaskYamlV1["module"],
  files: readonly TaskSourceFile[],
): readonly TaskSourceFile[] {
  return files.filter((f) => isProgramFile(module, f.name));
}

function toJavaInput(file: TaskSourceFile): SourceFileInput {
  return { uri: `ws:///${file.path}`, source: file.content };
}

function javaCompileErrors(diagnostics: readonly JavaDiagnostic[]): VerifyDiagnostic[] {
  return diagnostics
    .filter((d) => d.severity === "error")
    .map((d) =>
      error(
        "SOLUTION_COMPILE_ERROR",
        `Zeile ${d.lineCol.start.line}: ${d.headline}`,
        d.uri.replace(/^ws:\/\/\//, ""),
      ),
    );
}

/**
 * Adds the Java files of `base` that `files` neither replaces by name nor redeclares. Files without
 * any type (compact source) are left out, because no other file can refer to them.
 */
function completeJavaProject(
  files: readonly TaskSourceFile[],
  base: readonly TaskSourceFile[],
): readonly TaskSourceFile[] {
  const names = new Set(files.map((f) => f.name));
  const types = extractDeclaredTypeNames(files.map(toJavaInput));
  const untouched = moduleFiles("java", base).filter((f) => {
    if (names.has(f.name)) return false;
    const declared = [...extractDeclaredTypeNames([toJavaInput(f)])];
    return declared.length > 0 && declared.every((name) => !types.has(name));
  });
  return [...files, ...untouched];
}

/**
 * What the server checks if learners change the files of `base` to `changed`: read-only files
 * replace their own ones of the same name (`loadGradeFiles` in the backend).
 */
function submit(
  contents: TaskContents,
  changed: readonly TaskSourceFile[],
  base: readonly TaskSourceFile[],
): readonly TaskSourceFile[] {
  const own = changed.filter(
    (f) => !contents.readonlyFiles.some((r) => pathsCollide(r.name, f.name)),
  );
  return completeJavaProject(own, base);
}

/** The server rejects submissions that declare a class of a protected file once more. */
function findClassConflicts(
  contents: TaskContents,
  submission: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  const protectedFiles = [...contents.readonlyFiles, ...contents.hiddenFiles];
  const ownerOf = new Map(
    moduleFiles("java", protectedFiles).flatMap((f) =>
      [...extractDeclaredTypeNames([toJavaInput(f)])].map((name) => [name, f.path] as const),
    ),
  );
  return submission.flatMap((f) =>
    [...extractDeclaredTypeNames([toJavaInput(f)])]
      .filter((name) => ownerOf.has(name))
      .map((name) =>
        error(
          "TEST_CLASS_CONFLICT",
          `Die Klasse „${name}“ steht schon in „${ownerOf.get(name)}“. Der Server lehnt solche Abgaben ab.`,
          f.path,
        ),
      ),
  );
}

type TierRun =
  | { readonly compiled: false; readonly diagnostics: readonly VerifyDiagnostic[] }
  | { readonly compiled: true; readonly cases: readonly JUnitTestCaseResult[] };

/** Runs the tests of one tier like the server: with all files, hidden ones only for hidden tests. */
function runJavaTier(
  contents: TaskContents,
  submission: readonly TaskSourceFile[],
  tier: TaskTestTier,
): TierRun {
  const files = [
    ...submission,
    ...moduleFiles("java", contents.readonlyFiles),
    ...(tier.visibleToStudents ? [] : moduleFiles("java", contents.hiddenFiles)),
  ];
  const report = runJUnitTests(files.map(toJavaInput), {
    testFileUris: new Set(tier.files.map((f) => toJavaInput(f).uri)),
  });
  return report.compiled
    ? { compiled: true, cases: report.cases }
    : { compiled: false, diagnostics: javaCompileErrors(report.diagnostics) };
}

/** Runs each wrong solution, completed by the correct one, against the tier that has to reject it. */
function checkJavaMisconceptions(
  contents: TaskContents,
  correct: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  return contents.misconceptions.flatMap(({ dir, mustFailTier, files }) => {
    const tier = contents.tiers.find((t) => t.name === mustFailTier);
    if (tier === undefined) {
      return []; // Already reported as unknown tier.
    }
    const wrong = moduleFiles("java", files);
    if (wrong.length === 0) {
      return [warning("TESTS_NOT_EXECUTED", "Die Fehlvorstellung enthält keine .java-Datei.", dir)];
    }
    const submission = submit(contents, wrong, correct);
    const conflicts = findClassConflicts(contents, submission);
    if (conflicts.length > 0) {
      return conflicts;
    }
    const run = runJavaTier(contents, submission, tier);
    if (!run.compiled) {
      const [first] = run.diagnostics;
      return [
        warning(
          "TESTS_NOT_EXECUTED",
          `Die Fehlvorstellung lässt sich nicht übersetzen, also hat kein Test sie abgelehnt: ${first?.message ?? ""}`,
          first?.filePath ?? dir,
        ),
      ];
    }
    return run.cases.some((c) => c.status !== "passed")
      ? []
      : [
          error(
            "MISCONCEPTION_NOT_DETECTED",
            `Die falsche Lösung besteht alle Tests der Stufe „${mustFailTier}“, sollte dort aber scheitern.`,
            dir,
          ),
        ];
  });
}

/** Runs all test tiers against the solution, then the wrong solutions. */
function checkJavaTests(
  contents: TaskContents,
  solution: readonly TaskSourceFile[],
  usesDatabase: boolean,
): VerifyDiagnostic[] {
  const submission = submit(contents, solution, contents.starter);
  const conflicts = findClassConflicts(contents, submission);
  if (conflicts.length > 0) {
    return conflicts;
  }
  const databaseHint = usesDatabase ? " (Die Tests laufen hier ohne Datenbankverbindung.)" : "";
  const failures: VerifyDiagnostic[] = [];
  for (const tier of contents.tiers) {
    const run = runJavaTier(contents, submission, tier);
    if (!run.compiled) {
      // The other tiers use the same files.
      return [...failures, ...run.diagnostics];
    }
    if (run.cases.length === 0) {
      failures.push(
        error("TESTS_MISSING", `Die Teststufe „${tier.name}“ enthält keine Methode mit @Test.`, tier.dir),
      );
    }
    for (const { className, methodName, status, message } of run.cases) {
      if (status !== "passed") {
        failures.push(
          error(
            "SOLUTION_TESTS_FAILED",
            `Die Musterlösung scheitert in der Stufe „${tier.name}“ an ${className}.${methodName}: ${message ?? status}${databaseHint}`,
            tier.dir,
          ),
        );
      }
    }
  }
  // Wrong solutions say nothing about tests that the correct solution does not pass either.
  return failures.length > 0 ? failures : checkJavaMisconceptions(contents, submission);
}

/** Whether `method` can start a program: `void main()` or `void main(String[] args)`. */
function isMainMethod({ name, returnType, params, bodyNode }: MethodSymbol): boolean {
  return (
    name === "main" &&
    bodyNode !== null &&
    typeToString(returnType) === "void" &&
    (params.length === 0 || (params.length === 1 && typeToString(params[0]!.type) === "String[]"))
  );
}

/**
 * Starts the program in `className`. The engine itself would take `Main` or the first class that
 * declares any `main`; only its generated runner class comes before those.
 */
function createJavaLauncher(className: string, main: MethodSymbol): SourceFileInput {
  const target = main.isStatic ? className : `new ${className}()`;
  const args = main.params.length === 0 ? "" : "args";
  return {
    uri: `stdlib:///verify/${JUNIT_RUNNER_CLASS_NAME}.java`,
    source:
      `public class ${JUNIT_RUNNER_CLASS_NAME} { ` +
      `public static void main(String[] args) { ${target}.main(${args}); } }`,
  };
}

function checkJava(
  contents: TaskContents,
  solution: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  // Learners keep the starter classes they do not touch, so a solution may leave them out.
  const project = completeJavaProject(solution, contents.starter);
  const inputs = project.map(toJavaInput);

  const mainClass = contents.manifest.runtime?.java?.mainClass?.split(".").at(-1);
  // A compact source file implicitly declares a class named after the file.
  const isCompactMain =
    project.length === 1 &&
    detectJavaCompilationMode(project[0]!.content) === "compact_source" &&
    path.posix.basename(project[0]!.name, ".java") === mainClass;
  if (
    mainClass !== undefined &&
    !isCompactMain &&
    !extractDeclaredTypeNames(inputs).has(mainClass)
  ) {
    return [
      error("ENTRY_FILE_MISSING", `Die Klasse „${mainClass}“ aus mainClass fehlt in der Musterlösung.`),
    ];
  }

  const usesDatabase = inputs.some((f) =>
    lexJava(f.source, { uri: f.uri }).tokens.some((t) => t.text === "DatabaseConnector"),
  );
  if (contents.manifest.testing?.runner === "junit5" && contents.tiers.length > 0) {
    return checkJavaTests(contents, solution, usesDatabase);
  }

  const compilationMode =
    inputs.length === 1 ? detectJavaCompilationMode(inputs[0]!.source) : "standard";
  const model = analyzeProgram([...getStdlibSources(inputs), ...inputs], { compilationMode });
  if (model.hasErrors) {
    return javaCompileErrors(model.diagnostics);
  }
  const mains = [...model.classes.values()].flatMap((cls) => {
    const main = cls.uri.startsWith("stdlib:///") ? undefined : cls.methods.find(isMainMethod);
    return main !== undefined ? [{ className: cls.name, main, uri: cls.uri }] : [];
  });
  if (mains.length === 0) {
    return [
      warning("SOLUTION_NOT_EXECUTED", "Die Musterlösung lässt sich übersetzen, hat aber weder JUnit-Tests noch eine main-Methode."),
    ];
  }
  if (usesDatabase) {
    return [
      warning("SOLUTION_NOT_EXECUTED", "Die Musterlösung lässt sich übersetzen, braucht zum Ausführen aber eine Datenbank."),
    ];
  }

  const start =
    mainClass === undefined || isCompactMain
      ? (mains.find((m) => m.className === "Main") ?? mains[0]!)
      : mains.find((m) => m.className === mainClass);
  if (start === undefined) {
    return [
      warning(
        "SOLUTION_NOT_EXECUTED",
        `Die Klasse „${mainClass}“ aus mainClass hat keine eigene main-Methode. Es wurde nichts ausgeführt.`,
      ),
    ];
  }
  const launcher =
    compilationMode === "standard" ? [createJavaLauncher(start.className, start.main)] : [];
  const [first, ...rest] = inputs;
  const response = executeJavaRequest({
    version: 1,
    requestId: 1,
    kind: "java:run",
    source: first!.source,
    uri: first!.uri,
    extraFiles: [...rest, ...launcher],
    compilationMode,
    interactiveInput: true,
  });
  if (response.kind !== "java:run:result") {
    const detail = response.kind === "error" ? response.message : "unerwartete Antwort der Laufzeit";
    return [error("SOLUTION_RUN_FAILED", `Die Musterlösung ließ sich nicht ausführen: ${detail}`)];
  }
  const run = response.result;
  if (run.exitStatus === "ok") {
    return [];
  }
  if (run.exitStatus === "awaiting_input") {
    return [
      warning("SOLUTION_NOT_EXECUTED", "Die Musterlösung lief nur bis zur ersten Eingabe."),
    ];
  }
  if (run.exitStatus === "compile_error") {
    // The solution itself compiled above, so only the call of its main method can be wrong.
    const reason = run.diagnostics.find((d) => d.severity === "error")?.headline ?? run.stderr;
    return [
      error(
        "SOLUTION_RUN_FAILED",
        `Die Klasse „${start.className}“ lässt sich nicht starten: ${reason}`,
        start.uri.replace(/^ws:\/\/\//, ""),
      ),
    ];
  }
  const detail =
    run.trap !== undefined ? `${run.trap.kind}: ${run.trap.message}` : run.stderr || run.exitStatus;
  return [error("SOLUTION_RUN_FAILED", `Die Musterlösung ist nicht normal zu Ende gelaufen: ${detail}`)];
}

function checkPython(
  contents: TaskContents,
  solution: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  const declaredEntry = contents.manifest.runtime?.python?.entryFile;
  const entryName = path.posix.normalize(declaredEntry ?? "main.py");
  const entry =
    solution.find((f) => f.name === entryName) ??
    (declaredEntry === undefined ? solution[0] : undefined);
  if (entry === undefined) {
    return [
      error("ENTRY_FILE_MISSING", `Die Datei „${entryName}“ aus entryFile fehlt in der Musterlösung.`),
    ];
  }

  const diagnostics: VerifyDiagnostic[] = [];
  for (const file of solution) {
    if (file === entry) continue; // Parsed as part of the run below.
    try {
      parsePython(file.content);
    } catch (err: unknown) {
      const detail =
        err instanceof PythonSyntaxError ? `Zeile ${err.line}: ${err.messageDe}` : String(err);
      diagnostics.push(error("SOLUTION_COMPILE_ERROR", detail, file.path));
    }
  }

  const run = runPython(entry.content, {
    trace: false,
    fileName: entry.name,
    interactiveInput: true,
  });
  if (run.terminatedReason === "awaiting_input") {
    diagnostics.push(
      warning(
        "SOLUTION_NOT_EXECUTED",
        "Die Musterlösung lief nur bis zur ersten Eingabe.",
        entry.path,
      ),
    );
  } else if (run.exitStatus !== "ok") {
    const first = run.diagnostics[0];
    diagnostics.push(
      error(
        run.exitStatus === "syntax_error" ? "SOLUTION_COMPILE_ERROR" : "SOLUTION_RUN_FAILED",
        first !== undefined ? `Zeile ${first.line}: ${first.messageDe}` : run.exitStatus,
        entry.path,
      ),
    );
  }
  return diagnostics;
}

function checkBlocksSolution(
  contents: TaskContents,
  solution: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  const blocksPolicy = contents.manifest.runtime?.blocks;
  const blocksPolicyValid =
    blocksPolicy !== undefined && validateBlocksPolicyConfig(blocksPolicy).ok;
  return solution.flatMap((file) => {
    if (!validateBlockProgram(file.content).valid) {
      return []; // Already reported by the document check.
    }
    const diagnostics: VerifyDiagnostic[] = [];
    const doc = parseBlockProgram(file.content);
    if (blocksPolicy !== undefined && blocksPolicyValid) {
      const policyResult = evaluateBlocksPolicy(doc, blocksPolicy);
      if (blocksPolicy.maxBlocks !== undefined && policyResult.blockCount > blocksPolicy.maxBlocks) {
        diagnostics.push(
          error(
            "MAX_BLOCKS_EXCEEDED",
            `Die Musterlösung braucht ${policyResult.blockCount} Blöcke, maxBlocks erlaubt nur ${blocksPolicy.maxBlocks}.`,
            file.path,
          ),
        );
      }
      const otherViolations = [
        ...new Set(
          policyResult.violations
            .filter((v) => v.code !== "max_blocks_exceeded")
            .map((v) => v.messageDe),
        ),
      ];
      for (const message of otherViolations) {
        diagnostics.push(error("BLOCKS_POLICY_VIOLATION", message, file.path));
      }
    }
    const run = runBlocksProgram(doc, { sourceFile: file.name });
    if (run.terminatedReason !== "completed" || run.error !== undefined) {
      diagnostics.push(
        error(
          "SOLUTION_RUN_FAILED",
          `Die Musterlösung ist nicht normal zu Ende gelaufen: ${run.error ?? run.terminatedReason}`,
          file.path,
        ),
      );
    } else if (
      doc.mode === "grid" &&
      doc.gridMap?.variants !== undefined &&
      doc.gridMap.variants.length > 0
    ) {
      const variants = evaluateGridVariants(doc, { includeHidden: true, sourceFile: file.name });
      for (const failed of variants.maps.filter((m) => !m.passed)) {
        diagnostics.push(
          error(
            "SOLUTION_RUN_FAILED",
            `Musterlösung scheitert auf Karte „${failed.title}“: ${failed.reasonDe ?? "Ziel nicht erreicht"}`,
            file.path,
          ),
        );
      }
    }
    return diagnostics;
  });
}

function checkAutomataSolution(solution: readonly TaskSourceFile[]): VerifyDiagnostic[] {
  return solution.flatMap((file) => {
    const parsed = parseAutomatonDocument(file.content);
    if (!parsed.ok) {
      return []; // Already reported by the document check.
    }
    const diagnostics = validateAutomatonDocument(parsed.doc, file.name).map((d) =>
      d.severity === "error"
        ? error("SOLUTION_DOCUMENT_INVALID", d.messageDe, file.path)
        : warning("SOLUTION_DOCUMENT_WARNING", d.messageDe, file.path),
    );
    if (!diagnostics.some((d) => d.severity === "error")) {
      diagnostics.push(
        warning(
          "SOLUTION_NOT_EXECUTED",
          "Der Automat ist gültig. Welche Wörter er akzeptiert, wurde nicht geprüft.",
          file.path,
        ),
      );
    }
    return diagnostics;
  });
}

function checkSql(
  contents: TaskContents,
  solution: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  const datasets = contents.sqlDatasets;
  if (datasets === undefined) {
    return [
      warning(
        "SOLUTION_NOT_EXECUTED",
        `Zur Datenbank „${contents.manifest.runtime?.sql?.databaseSlug ?? ""}“ gibt es keine seed.sql.`,
      ),
    ];
  }
  // Every file is a solution of its own and starts with a fresh copy of the database.
  const hint =
    solution.length > 1 ? " (Jede .sql-Datei muss für sich eine vollständige Lösung sein.)" : "";
  const failures = solution.flatMap((file) => {
    if (splitSqlStatements(file.content).length === 0) {
      return [error("SQL_SOLUTION_VERIFICATION_FAILED", "Die Musterlösung enthält keine SQL-Anweisung.", file.path)];
    }
    const report = gradeSqlEquivalence({
      referenceSql: file.content,
      studentSql: file.content,
      datasets,
      filePath: file.path,
    });
    if (report.passed) {
      return [];
    }
    const failed = report.datasets.find((d) => !d.passed);
    const detail =
      report.diagnostics.find((d) => d.severity === "error")?.messageDe ??
      (failed !== undefined ? `${failed.name}: ${failed.messageDe}` : "unbekannter Fehler");
    return [
      error(
        "SQL_SOLUTION_VERIFICATION_FAILED",
        `Die Musterlösung läuft nicht: ${detail}${hint}`,
        file.path,
      ),
    ];
  });
  return failures.length > 0
    ? failures
    : [
        warning(
          "SOLUTION_RESULT_NOT_CHECKED",
          "Die Musterlösung läuft. Ob sie die richtigen Zeilen liefert, wurde nicht geprüft.",
          contents.manifest.files.solutionDir,
        ),
      ];
}

/** Loads a course database seed on its own; returns what is wrong with it. */
export function checkSqlSeed(seedSql: string): string | undefined {
  const report = gradeSqlEquivalence({
    referenceSql: "SELECT 1",
    studentSql: "SELECT 1",
    datasets: [{ name: "seed", seedSql }],
  });
  return report.passed ? undefined : (report.datasets[0]?.messageDe ?? "Die Datei lässt sich nicht laden.");
}

/** Other `.json` files of a web page are its data. */
function isWebProject(name: string): boolean {
  return name.toLowerCase().endsWith("web.json");
}

/** Problems that keep a JSON document (blocks, automaton, ...) from opening at all. */
function documentProblems(
  module: OideTaskYamlV1["module"],
  { name, content }: TaskSourceFile,
): readonly string[] {
  switch (module) {
    case "blocks":
      return validateBlockProgram(content).issues.map((i) => `${i.path}: ${i.message}`);
    case "automata": {
      const parsed = parseAutomatonDocument(content);
      return parsed.ok ? [] : [parsed.error];
    }
    case "struktogramm": {
      const parsed = parseStruktogrammDocument(content);
      return parsed.ok ? [] : [parsed.error];
    }
    case "web":
      return isWebProject(name)
        ? validateWebProjectDocument(content).issues.map((i) => `${i.path}: ${i.message}`)
        : [];
    default:
      return [];
  }
}

/**
 * The server refuses a course with hidden tests it cannot evaluate. Only the kind of file is
 * checked here; what a `.json` test has to contain, only the server knows (`readHiddenTests`).
 */
function checkHiddenTestFiles(
  module: OideTaskYamlV1["module"],
  hiddenFiles: readonly TaskSourceFile[],
): VerifyDiagnostic[] {
  const extension = module === "java" ? ".java" : ".json";
  const unusable = hiddenFiles.filter((f) => !f.name.toLowerCase().endsWith(extension));
  return [
    ...unusable.map((f) =>
      error(
        "HIDDEN_TEST_UNSUPPORTED",
        `Versteckte Tests für „${module}“ sind ${extension}-Dateien. Der Server lehnt diese Datei ab.`,
        f.path,
      ),
    ),
    ...(module !== "java" && hiddenFiles.length > unusable.length
      ? [
          warning(
            "TESTS_NOT_EXECUTED",
            "Den Inhalt versteckter Tests prüft erst der Server, auch mit „oide sync --dry-run“ samt --api und --token.",
          ),
        ]
      : []),
  ];
}

/**
 * Checks that starter and solution documents can be opened and that the solution runs (and passes
 * the declared tests) on the engines the platform itself uses. Everything that is not executed is
 * reported as a warning, so a clean result means the solution really ran. SQL solutions are what
 * submissions are compared with, so their unchecked result is reported, too.
 */
export function checkTaskContents(contents: TaskContents): VerifyDiagnostic[] {
  const { manifest } = contents;
  const { module } = manifest;
  const diagnostics: VerifyDiagnostic[] = [];

  if (moduleFiles(module, contents.starter).length === 0) {
    diagnostics.push(
      warning(
        "STARTER_FILES_MISSING",
        `Lernende bekommen kein Programm, sondern nur die leere Vorlage „${DEFAULT_FILE_PATHS[module]}“.`,
        manifest.files.starterDir,
      ),
    );
  }
  for (const [code, files] of [
    ["STARTER_DOCUMENT_INVALID", contents.starter],
    ["SOLUTION_DOCUMENT_INVALID", contents.solution],
  ] as const) {
    for (const file of moduleFiles(module, files ?? [])) {
      diagnostics.push(
        ...documentProblems(module, file).map((p) => error(code, p, file.path)),
      );
    }
  }

  // Without grader for a module (web, struktogramm) the server does not look at hidden tests.
  if (module !== "web" && module !== "struktogramm") {
    diagnostics.push(...checkHiddenTestFiles(module, contents.hiddenFiles));
  }

  const entryHtml = manifest.runtime?.web?.entryHtml;
  if (module === "web") {
    const files = moduleFiles(module, [
      ...contents.starter,
      ...contents.readonlyFiles,
      ...(contents.solution ?? []),
    ]);
    // `*.web.json` projects name their entry page themselves.
    const found = files.some(
      (f) =>
        isWebProject(f.name) ||
        (entryHtml !== undefined
          ? f.name === path.posix.normalize(entryHtml)
          : /\.html?$/i.test(f.name)),
    );
    if (!found) {
      diagnostics.push(
        error(
          "ENTRY_FILE_MISSING",
          entryHtml !== undefined
            ? `Die Seite „${entryHtml}“ aus entryHtml gibt es nicht.`
            : "Weder Startdateien noch Musterlösung enthalten eine HTML-Seite.",
        ),
      );
    }
  }

  if (contents.solution === undefined) {
    diagnostics.push(
      warning("SOLUTION_NOT_EXECUTED", "Die Aufgabe hat keine Musterlösung (solutionDir). Es wurde nichts ausgeführt."),
    );
    return diagnostics;
  }

  const solution = moduleFiles(module, contents.solution);
  if (solution.length === 0) {
    diagnostics.push(
      error(
        "SOLUTION_FILES_MISSING",
        `Die Musterlösung enthält kein Programm wie „${DEFAULT_FILE_PATHS[module]}“.`,
        manifest.files.solutionDir,
      ),
    );
    return diagnostics;
  }

  switch (module) {
    case "java":
      diagnostics.push(...checkJava(contents, solution));
      break;
    case "python":
      diagnostics.push(...checkPython(contents, solution));
      break;
    case "blocks":
      diagnostics.push(...checkBlocksSolution(contents, solution));
      break;
    case "automata":
      diagnostics.push(...checkAutomataSolution(solution));
      break;
    case "sql":
      diagnostics.push(...checkSql(contents, solution));
      break;
    case "struktogramm":
    case "web":
      diagnostics.push(
        warning(
          "SOLUTION_NOT_EXECUTED",
          `Musterlösungen für „${module}“ kann der Befehl nicht ausführen.`,
          manifest.files.solutionDir,
        ),
      );
      break;
  }

  const runner = manifest.testing?.runner;
  const testsExecuted =
    (module === "java" && runner === "junit5") || (module === "sql" && runner === "sql-equivalence");
  if (runner !== undefined && !testsExecuted) {
    diagnostics.push(
      warning("TESTS_NOT_EXECUTED", `Tests mit „${runner}“ führt der Befehl nicht aus.`),
    );
  } else if (runner === "junit5" && manifest.testing?.tiers.length === 0) {
    diagnostics.push(
      warning("TESTS_NOT_EXECUTED", "Für „junit5“ ist keine Teststufe angegeben."),
    );
  } else if (module !== "java" && contents.misconceptions.length > 0) {
    diagnostics.push(
      warning("TESTS_NOT_EXECUTED", "Fehlvorstellungen (misconceptionChecks) werden nur mit JUnit-Tests geprüft."),
    );
  }
  return diagnostics;
}
