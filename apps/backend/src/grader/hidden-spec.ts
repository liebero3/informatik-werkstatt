import type { ModuleKind } from "@oide/contracts";
import { parseAutomatonDocument, type WordTestCase } from "@oide/edu-modules/automata";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";

/**
 * Hidden tests of an assignment: JUnit classes for Java, `.json` files with settings for the other
 * modules. A hidden test that checks nothing would count as passed, so it is refused when the
 * assignment is saved and reported as invalid when somebody grades with it.
 */
export interface HiddenTestFile {
  readonly path: string;
  readonly content: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.trim() !== "";
}

function isNonNegativeNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Settings from all hidden `.json` tests of an assignment. */
export class HiddenSpec {
  private readonly parts: readonly Record<string, unknown>[];

  constructor(hiddenFiles: readonly HiddenTestFile[]) {
    this.parts = hiddenFiles
      .filter((file) => file.path.toLowerCase().endsWith(".json"))
      .map((file) => parseJson(file.content))
      .filter(isRecord);
  }

  /** First value of this type; a second file cannot contradict it. */
  find<T>(key: string, isType: (value: unknown) => value is T): T | undefined {
    return this.parts.map((part) => part[key]).find(isType);
  }

  /** Every value of this type, one per file. */
  findAll<T>(key: string, isType: (value: unknown) => value is T): readonly T[] {
    return this.parts.map((part) => part[key]).filter(isType);
  }

  /** List entries of all files. */
  list(key: string): readonly Record<string, unknown>[] {
    return this.parts.flatMap((part) => {
      const value = part[key];
      return Array.isArray(value) ? value.filter(isRecord) : [];
    });
  }

  /** A file that is itself a document of this schema. */
  document(schema: string): Record<string, unknown> | undefined {
    return this.parts.find((part) => part["schema"] === schema);
  }
}

/**
 * SECURITY INVARIANT: EVERY dataset from an `is_hidden_test = 1` file is forcibly marked
 * `hidden: true` so table/column/row names can NEVER leak.
 */
export function readHiddenSqlDatasets(spec: HiddenSpec): readonly SqlDatasetSpec[] {
  return spec.list("datasets").flatMap(({ name, seedSql }) =>
    isString(name) && isString(seedSql) ? [{ name, seedSql, hidden: true }] : [],
  );
}

/** SECURITY INVARIANT: EVERY word test from a hidden file is forcibly marked `hidden: true`. */
export function readHiddenWordTests(spec: HiddenSpec): readonly WordTestCase[] {
  return spec.list("wordTests").flatMap(({ word, expected }) =>
    isString(word) && isBoolean(expected) ? [{ word, expected, hidden: true }] : [],
  );
}

/** `check` decides about passing, `setting` only changes how; undefined: not usable. */
type KeyRole = "check" | "setting" | undefined;
/** `strict` also refuses unknown names, which are most likely typing errors. */
type KeyReader = (value: unknown, strict: boolean) => KeyRole;

const checkIf =
  (isValid: (value: unknown) => boolean): KeyReader =>
  (value) =>
    isValid(value) ? "check" : undefined;

const settingIf =
  (isValid: (value: unknown) => boolean): KeyReader =>
  (value) =>
    isValid(value) ? "setting" : undefined;

/** `false` is a valid way to say that something is not checked. */
const flag: KeyReader = (value) =>
  value === true ? "check" : value === false ? "setting" : undefined;

const nonEmptyListOf =
  (isValid: (entry: unknown) => boolean) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.length > 0 && value.every(isValid);

/** An object whose keys are all usable and that checks something. */
const objectOf =
  (readers: Readonly<Record<string, KeyReader>>): KeyReader =>
  (value, strict) => {
    if (!isRecord(value)) {
      return undefined;
    }
    const roles = Object.entries(value).map(([key, entry]) =>
      Object.hasOwn(readers, key) ? readers[key]!(entry, strict) : strict ? undefined : "setting",
    );
    return !roles.includes(undefined) && roles.includes("check") ? "check" : undefined;
  };

const turtleAssertions = objectOf({
  minSegments: checkIf(isNonNegativeNumber),
  maxSegments: checkIf(isNonNegativeNumber),
  exactSegments: checkIf(isNonNegativeNumber),
  closedPolygon: checkIf(isBoolean),
  minPathLength: checkIf(isNonNegativeNumber),
  minVertices: checkIf(isNonNegativeNumber),
});

const pythonAssertion = objectOf({
  expectedStdout: checkIf(isString),
  stdoutContains: checkIf(isNonEmptyString),
  turtleAssertions,
});

function isAutomaton(value: unknown): boolean {
  return (
    (isString(value) || isRecord(value)) &&
    parseAutomatonDocument(isString(value) ? value : JSON.stringify(value)).ok
  );
}

type JsonTestKind = Exclude<ModuleKind, "java" | "web" | "struktogramm">;

const JSON_TEST_KEYS: Readonly<Record<JsonTestKind, Readonly<Record<string, KeyReader>>>> = {
  python: {
    expectedStdout: checkIf(isString),
    stdoutContains: checkIf(
      (value) => isNonEmptyString(value) || nonEmptyListOf(isNonEmptyString)(value),
    ),
    turtleAssertions,
    hiddenAssertions: (value, strict) =>
      nonEmptyListOf((entry) => pythonAssertion(entry, strict) === "check")(value)
        ? "check"
        : undefined,
  },
  blocks: {
    expectedStdout: checkIf(isString),
    turtleAssertions,
    gridGoalRequired: flag,
    forbidCollisions: flag,
    gridMap: settingIf(isRecord),
  },
  automata: {
    referenceDoc: checkIf(isAutomaton),
    wordTests: checkIf(
      nonEmptyListOf(
        (entry) => isRecord(entry) && isString(entry["word"]) && isBoolean(entry["expected"]),
      ),
    ),
  },
  sql: {
    referenceSql: checkIf(isNonEmptyString),
    seedSql: settingIf(isString),
    datasets: settingIf(
      nonEmptyListOf(
        (entry) =>
          isRecord(entry) && isNonEmptyString(entry["name"]) && isString(entry["seedSql"]),
      ),
    ),
    orderSensitive: settingIf(isBoolean),
    profile: settingIf((value) => value === "abitur-nrw" || value === "sqlite-standard"),
  },
};

/** What a hidden test has to contain, for teachers. */
const CHECK_NAMES_DE: Readonly<Record<JsonTestKind, string>> = {
  python: "„expectedStdout“, „stdoutContains“, „turtleAssertions“ oder „hiddenAssertions“",
  blocks:
    "„expectedStdout“, „turtleAssertions“, „gridGoalRequired“: true oder „forbidCollisions“: true",
  automata: "„referenceDoc“ oder „wordTests“",
  sql: "„referenceSql“ zusammen mit „seedSql“ oder „datasets“",
};

const JAVA_TEXT_AND_COMMENTS =
  /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/.*|\/\*[\s\S]*?\*\//g;

function hasJUnitTest({ content }: HiddenTestFile): boolean {
  return /@\s*(?:[\w.]+\.)?Test\b/.test(content.replace(JAVA_TEXT_AND_COMMENTS, " "));
}

function findJavaProblem(files: readonly HiddenTestFile[]): string | undefined {
  const other = files.find((file) => !file.path.toLowerCase().endsWith(".java"));
  if (other !== undefined) {
    return `Der versteckte Test „${other.path}“ kann nicht geprüft werden. Für Java sind versteckte Tests JUnit-Klassen in .java-Dateien.`;
  }
  return files.some(hasJUnitTest)
    ? undefined
    : `Der versteckte Test „${files[0]!.path}“ prüft nichts. Schreibe vor jede Testmethode „@Test“.`;
}

function findJsonProblem(
  kind: JsonTestKind,
  files: readonly HiddenTestFile[],
  strict: boolean,
): string | undefined {
  const readers = JSON_TEST_KEYS[kind];
  const used = new Set<string>();
  let hasCheck = false;
  for (const { path, content } of files) {
    if (!path.toLowerCase().endsWith(".json")) {
      return `Der versteckte Test „${path}“ kann nicht geprüft werden. In diesem Modul sind versteckte Tests .json-Dateien, zum Beispiel mit ${CHECK_NAMES_DE[kind]}.`;
    }
    const spec = parseJson(content);
    if (!isRecord(spec)) {
      return `Der versteckte Test „${path}“ ist kein gültiges JSON-Objekt. Prüfe Klammern, Kommas und Anführungszeichen.`;
    }
    if (kind === "automata" && spec["schema"] === "oide.automata.v1") {
      if (!isAutomaton(spec)) {
        return `Der versteckte Test „${path}“ enthält keinen gültigen Automaten.`;
      }
      hasCheck = true;
      continue;
    }
    for (const [key, value] of Object.entries(spec)) {
      if (!Object.hasOwn(readers, key)) {
        if (strict) {
          return `Der versteckte Test „${path}“ enthält die unbekannte Angabe „${key}“. Möglich sind ${Object.keys(readers).join(", ")}.`;
        }
        continue;
      }
      const role = readers[key]!(value, strict);
      if (role === undefined) {
        return `Im versteckten Test „${path}“ ist der Wert von „${key}“ leer oder ungültig.`;
      }
      used.add(key);
      hasCheck ||= role === "check";
    }
  }
  // Without tables there is nothing to compare the results on.
  const lacksData = kind === "sql" && !used.has("seedSql") && !used.has("datasets");
  return hasCheck && !lacksData
    ? undefined
    : `Der versteckte Test „${files[0]!.path}“ prüft nichts. Es fehlt ${CHECK_NAMES_DE[kind]}.`;
}

/**
 * Why the hidden tests of an assignment cannot be used, as a message for teachers; undefined if
 * they can. The settings may be spread over several files. The message names files and settings,
 * so it must not reach learners.
 */
export function findHiddenTestProblem(
  kind: ModuleKind,
  files: readonly HiddenTestFile[],
  options: { readonly strict: boolean },
): string | undefined {
  // Web pages and structograms are not graded automatically.
  if (files.length === 0 || kind === "web" || kind === "struktogramm") {
    return undefined;
  }
  return kind === "java"
    ? findJavaProblem(files)
    : findJsonProblem(kind, files, options.strict);
}
