import { hasJUnitTest } from "@oide/contracts";
import {
  evaluateWordTests,
  checkEquivalence,
  parseAutomatonDocument,
  type AutomatonDocument,
  type WordTestCase,
} from "@oide/edu-modules/automata";
import {
  isBlocksPolicyActive,
  validateBlocksPolicyConfig,
  type BlocksPolicyConfig,
} from "@oide/edu-modules/blocks/core";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";
import { splitSqlStatements, type SqlProfile } from "@oide/sql-engine/profile";
import { parseGridWorldV1 } from "@oide/stage/core";
import { INSTAHUB_SEED_SQL } from "../routes/sql.js";
import type { GraderEngine, PythonHiddenAssertion, TurtleAssertions } from "./types.js";

/**
 * Hidden tests of an assignment: JUnit classes for Java, `.json` files with settings for the other
 * modules.
 *
 * `readHiddenTests` is the only place that interprets them. Saving an assignment and grading use
 * the same result, so a test that was accepted is also the one that runs. Everything in every file
 * counts, the stricter value wins, and whatever checks nothing or contradicts itself is a problem:
 * the assignment is refused, and older ones are reported as invalid instead of passed.
 */
export interface HiddenTestFile {
  readonly path: string;
  readonly content: string;
}

/** The part of the grade request that comes from hidden tests. */
export interface HiddenTestsByEngine {
  /** The files themselves are the tests. */
  readonly java: Readonly<Record<string, never>>;
  readonly python: { readonly hiddenAssertions: readonly PythonHiddenAssertion[] };
  readonly blocks: {
    readonly hiddenExpectations: true;
    readonly expectedStdout?: string;
    readonly turtleAssertions?: TurtleAssertions;
    readonly gridGoalRequired?: boolean;
    readonly forbidCollisions?: true;
    /** Replaces the map in the program, which learners could have made easier. */
    readonly gridMap?: Record<string, unknown>;
    /** Evaluates the primary map and all `gridMap.variants` (including hidden variants). */
    readonly evaluateGridVariants?: true;
    /** Hidden task toolbox/quota/maxBlocks policy evaluated with `hidden: true` & redacted. */
    readonly hiddenBlocksPolicy?: BlocksPolicyConfig;
  };
  readonly automata: {
    readonly referenceDoc?: AutomatonDocument;
    readonly hiddenReference?: true;
    /** SECURITY INVARIANT: every entry is marked `hidden: true`. */
    readonly wordTests?: readonly WordTestCase[];
  };
  readonly sql: {
    readonly referenceSql: string;
    /** SECURITY INVARIANT: every entry is marked `hidden: true`, so its content never leaks. */
    readonly datasets: readonly SqlDatasetSpec[];
    readonly orderSensitive?: true;
    readonly profile?: SqlProfile;
  };
}

export type HiddenTestsResult<K extends GraderEngine> =
  | { readonly ok: true; readonly tests: HiddenTestsByEngine[K] }
  /**
   * `problemDe` is for teachers. It names files and settings, so it must not reach learners.
   */
  | { readonly ok: false; readonly problemDe: string };

class HiddenTestProblem extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isBoolean = (value: unknown): boolean => typeof value === "boolean";
const isText = (value: unknown): boolean => typeof value === "string";
const isNonBlankText = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "";
const isNonNegativeNumber = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const nonEmptyListOf =
  (isValid: (entry: unknown) => boolean) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.length > 0 && value.every(isValid);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `strict` also refuses unknown names, which are most likely typing errors. */
type Validator = (value: unknown, strict: boolean) => boolean;

const TURTLE_KEYS: Readonly<Record<keyof TurtleAssertions, (value: unknown) => boolean>> = {
  minSegments: isNonNegativeNumber,
  maxSegments: isNonNegativeNumber,
  exactSegments: isNonNegativeNumber,
  closedPolygon: isBoolean,
  minPathLength: isNonNegativeNumber,
  minVertices: isNonNegativeNumber,
};

/** An object with usable values, at least one of which can fail. */
const objectOf =
  (
    validators: Readonly<Record<string, Validator>>,
    canFail: (key: string, value: unknown) => boolean = () => true,
  ): Validator =>
  (value, strict) => {
    if (!isRecord(value)) {
      return false;
    }
    const known = Object.keys(value).filter((key) => Object.hasOwn(validators, key));
    return (
      (!strict || known.length === Object.keys(value).length) &&
      known.every((key) => validators[key]!(value[key], strict)) &&
      known.some((key) => canFail(key, value[key]))
    );
  };

/** Every drawing has at least 0 segments. */
const isTurtle = objectOf(TURTLE_KEYS, (key, value) => !(key.startsWith("min") && value === 0));

/** One entry for each `input()`. */
const isInputLines = nonEmptyListOf(
  (value) => typeof value === "string" && !/[\r\n]/.test(value),
);

const isPythonAssertion = objectOf(
  {
    stdinLines: isInputLines,
    expectedStdout: isNonBlankText,
    stdoutContains: isNonBlankText,
    turtleAssertions: isTurtle,
  },
  (key) => key !== "stdinLines",
);

function parseReference(value: unknown): AutomatonDocument | undefined {
  const parsed = parseAutomatonDocument(isRecord(value) ? JSON.stringify(value) : String(value));
  // Without a start state nothing equals the reference, not even itself.
  return parsed.ok && checkEquivalence(parsed.doc, parsed.doc).equivalent ? parsed.doc : undefined;
}

function isGridMap(value: unknown): boolean {
  try {
    return isRecord(value) && parseGridWorldV1(value) !== undefined;
  } catch {
    return false;
  }
}

const isBlocksPolicy: Validator = (value, strict) => {
  const result = validateBlocksPolicyConfig(value, { allowUnknownKeys: !strict });
  return result.ok && isBlocksPolicyActive(result.policy);
};

/** Only a query has a result to compare. */
function returnsRows(sql: unknown): boolean {
  const last = typeof sql === "string" ? splitSqlStatements(sql).at(-1) : undefined;
  return (
    last !== undefined &&
    /^(?:select|values|with)\b/i.test(
      last.sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, ""),
    )
  );
}

type JsonTestEngine = Exclude<GraderEngine, "java">;

const JSON_TEST_KEYS: Readonly<Record<JsonTestEngine, Readonly<Record<string, Validator>>>> = {
  python: {
    stdinLines: isInputLines,
    expectedStdout: isNonBlankText,
    stdoutContains: (value) => isNonBlankText(value) || nonEmptyListOf(isNonBlankText)(value),
    turtleAssertions: isTurtle,
    hiddenAssertions: (value, strict) =>
      nonEmptyListOf((entry) => isPythonAssertion(entry, strict))(value),
  },
  blocks: {
    expectedStdout: isNonBlankText,
    turtleAssertions: isTurtle,
    gridGoalRequired: isBoolean,
    forbidCollisions: isBoolean,
    gridMap: isGridMap,
    evaluateGridVariants: isBoolean,
    blocksPolicy: isBlocksPolicy,
  },
  automata: {
    referenceDoc: (value) => parseReference(value) !== undefined,
    wordTests: nonEmptyListOf(
      (entry) => isRecord(entry) && isText(entry["word"]) && isBoolean(entry["expected"]),
    ),
  },
  sql: {
    referenceSql: returnsRows,
    seedSql: isText,
    datasets: nonEmptyListOf(
      (entry) => isRecord(entry) && isNonBlankText(entry["name"]) && isText(entry["seedSql"]),
    ),
    orderSensitive: isBoolean,
    profile: (value) => value === "abitur-nrw" || value === "sqlite-standard",
  },
};

/** What a hidden test has to contain, for teachers. */
const CHECK_NAMES_DE: Readonly<Record<JsonTestEngine, string>> = {
  python: "„expectedStdout“, „stdoutContains“, „turtleAssertions“ oder „hiddenAssertions“",
  blocks:
    "„expectedStdout“, „turtleAssertions“, „gridGoalRequired“: true oder „forbidCollisions“: true",
  automata: "„referenceDoc“ oder „wordTests“",
  sql: "„referenceSql“",
};

/** All values of a setting, one per file; already validated. */
type ValuesOf = <T>(key: string) => readonly T[];

function readJsonFiles(
  engine: JsonTestEngine,
  files: readonly HiddenTestFile[],
  strict: boolean,
): ValuesOf {
  const validators = JSON_TEST_KEYS[engine];
  const values = new Map<string, unknown[]>();
  for (const { path, content } of files) {
    if (!path.toLowerCase().endsWith(".json")) {
      throw new HiddenTestProblem(
        `Der versteckte Test „${path}“ kann nicht geprüft werden. In diesem Modul sind versteckte Tests .json-Dateien, zum Beispiel mit ${CHECK_NAMES_DE[engine]}.`,
      );
    }
    const spec = parseJson(content);
    if (!isRecord(spec)) {
      throw new HiddenTestProblem(
        `Der versteckte Test „${path}“ ist kein gültiges JSON-Objekt. Prüfe Klammern, Kommas und Anführungszeichen.`,
      );
    }
    // An automaton saved from the editor is a reference as it is.
    const entries: readonly (readonly [string, unknown])[] =
      engine === "automata" && spec["schema"] === "oide.automata.v1"
        ? [
            ["referenceDoc", spec],
            ...Object.entries(spec).filter(([key]) => Object.hasOwn(validators, key)),
          ]
        : Object.entries(spec);
    for (const [key, value] of entries) {
      if (!Object.hasOwn(validators, key)) {
        if (strict) {
          throw new HiddenTestProblem(
            `Der versteckte Test „${path}“ enthält die unbekannte Angabe „${key}“. Möglich sind ${Object.keys(validators).join(", ")}.`,
          );
        }
        continue;
      }
      if (!validators[key]!(value, strict)) {
        throw new HiddenTestProblem(
          `Im versteckten Test „${path}“ ist der Wert von „${key}“ leer oder ungültig.`,
        );
      }
      values.set(key, [...(values.get(key) ?? []), value]);
    }
  }
  return <T>(key: string) => (values.get(key) ?? []) as readonly T[];
}

function contradiction(key: string): HiddenTestProblem {
  return new HiddenTestProblem(
    `Die versteckten Tests widersprechen sich bei „${key}“. Kein Programm könnte alle bestehen. Gib den Wert nur einmal an.`,
  );
}

function defined<T>(values: readonly (T | undefined)[]): readonly T[] {
  return values.filter((value) => value !== undefined);
}

/** The value all files agree on. */
function agreed<T>(key: string, values: readonly T[]): T | undefined {
  if (new Set(values.map((value) => JSON.stringify(value))).size > 1) {
    throw contradiction(key);
  }
  return values[0];
}

/** One set of rules that is met exactly if all of `rules` are met. */
function mergeTurtle(rules: readonly TurtleAssertions[]): TurtleAssertions | undefined {
  const key = "turtleAssertions";
  if (rules.length === 0) {
    return undefined;
  }
  const strictest = (name: keyof TurtleAssertions, pick: (...values: number[]) => number) => {
    const values = defined(rules.map((rule) => rule[name] as number | undefined));
    return values.length === 0 ? {} : { [name]: pick(...values) };
  };
  const exactSegments = agreed(key, defined(rules.map((rule) => rule.exactSegments)));
  const closedPolygon = agreed(key, defined(rules.map((rule) => rule.closedPolygon)));
  const merged: TurtleAssertions = {
    ...strictest("minSegments", Math.max),
    ...strictest("maxSegments", Math.min),
    ...strictest("minPathLength", Math.max),
    ...strictest("minVertices", Math.max),
    ...(exactSegments !== undefined ? { exactSegments } : {}),
    ...(closedPolygon !== undefined ? { closedPolygon } : {}),
  };
  const { minSegments = 0, maxSegments = Infinity } = merged;
  const lowest = exactSegments ?? minSegments;
  if (lowest < minSegments || lowest > maxSegments) {
    throw contradiction(key);
  }
  return merged;
}

function readPython(all: ValuesOf): HiddenTestsByEngine["python"] | undefined {
  // For every test case without input of its own.
  const stdinLines = agreed("stdinLines", all<readonly string[]>("stdinLines"));
  const hiddenAssertions = [
    ...all<readonly PythonHiddenAssertion[]>("hiddenAssertions").flat(),
    ...all<string>("expectedStdout").map((expectedStdout) => ({ expectedStdout })),
    ...all<string | readonly string[]>("stdoutContains")
      .flat()
      .map((stdoutContains) => ({ stdoutContains })),
    ...all<TurtleAssertions>("turtleAssertions").map((turtle) => ({ turtleAssertions: turtle })),
  ].map(
    (assertion: PythonHiddenAssertion): PythonHiddenAssertion =>
      stdinLines === undefined ? assertion : { stdinLines, ...assertion },
  );
  // A program that reads input fails every test case without any.
  if (new Set(hiddenAssertions.map((assertion) => assertion.stdinLines !== undefined)).size > 1) {
    throw new HiddenTestProblem(
      "Nur ein Teil der versteckten Tests hat Eingaben. Gib „stdinLines“ bei jedem Eintrag an oder einmal außerhalb von „hiddenAssertions“ für alle.",
    );
  }
  // Another input may lead to another output, but the same input may not.
  const byInput = Map.groupBy(hiddenAssertions, (assertion) =>
    JSON.stringify(assertion.stdinLines ?? []),
  );
  for (const assertions of byInput.values()) {
    const stdout = agreed(
      "expectedStdout",
      defined(assertions.map((assertion) => assertion.expectedStdout?.trim())),
    );
    const needles = defined(assertions.map((assertion) => assertion.stdoutContains?.trim()));
    if (stdout !== undefined && needles.some((needle) => !stdout.includes(needle))) {
      throw contradiction("stdoutContains");
    }
    mergeTurtle(defined(assertions.map((assertion) => assertion.turtleAssertions)));
  }
  return hiddenAssertions.length > 0 ? { hiddenAssertions } : undefined;
}

function readBlocks(all: ValuesOf): HiddenTestsByEngine["blocks"] | undefined {
  const expectedStdout = agreed(
    "expectedStdout",
    all<string>("expectedStdout").map((text) => text.trim()),
  );
  const turtleAssertions = mergeTurtle(all("turtleAssertions"));
  const gridMap = agreed("gridMap", all<Record<string, unknown>>("gridMap"));
  const hiddenBlocksPolicy = agreed(
    "blocksPolicy",
    defined(
      all("blocksPolicy").map((entry) => {
        const res = validateBlocksPolicyConfig(entry, { allowUnknownKeys: true });
        return res.ok ? res.policy : undefined;
      }),
    ),
  );
  const gridGoalValues = all<boolean>("gridGoalRequired");
  const gridGoalRequired = gridGoalValues.includes(true)
    ? true
    : gridGoalValues.includes(false)
      ? false
      : undefined;
  const forbidCollisions = all("forbidCollisions").includes(true);
  const hasGridVariants =
    gridMap !== undefined && Array.isArray(gridMap["variants"]) && gridMap["variants"].length > 0;
  const evalVariants = all<boolean>("evaluateGridVariants");
  const evaluateGridVariants =
    evalVariants.includes(true) ||
    (!evalVariants.includes(false) &&
      hasGridVariants &&
      (gridGoalRequired === true || forbidCollisions));
  if (
    (gridGoalRequired === true || forbidCollisions || evaluateGridVariants) &&
    gridMap === undefined
  ) {
    throw new HiddenTestProblem(
      "Zu „gridGoalRequired“, „forbidCollisions“ und „evaluateGridVariants“ gehört die Karte „gridMap“ im versteckten Test. Sonst zählt die Karte im Programm, und die können Lernende ändern.",
    );
  }
  if (evalVariants.includes(true) && gridGoalRequired === false && !forbidCollisions) {
    throw new HiddenTestProblem(
      "„evaluateGridVariants“ mit „gridGoalRequired“ = false braucht zusätzlich „forbidCollisions“.",
    );
  }
  const effectiveEvaluateGridVariants =
    evaluateGridVariants && (gridGoalRequired !== false || forbidCollisions);
  const checks = {
    ...(expectedStdout !== undefined ? { expectedStdout } : {}),
    ...(turtleAssertions !== undefined ? { turtleAssertions } : {}),
    ...(gridGoalRequired === true ? { gridGoalRequired: true } : {}),
    ...(forbidCollisions ? { forbidCollisions } : {}),
    ...(effectiveEvaluateGridVariants ? { evaluateGridVariants: true as const } : {}),
    ...(hiddenBlocksPolicy !== undefined ? { hiddenBlocksPolicy } : {}),
  };
  return Object.keys(checks).length > 0
    ? {
        hiddenExpectations: true,
        ...checks,
        ...(gridGoalRequired === false ? { gridGoalRequired: false } : {}),
        ...(gridMap !== undefined ? { gridMap } : {}),
      }
    : undefined;
}

function readAutomata(all: ValuesOf): HiddenTestsByEngine["automata"] | undefined {
  const referenceDoc = agreed("referenceDoc", defined(all("referenceDoc").map(parseReference)));
  const wordTests = all<readonly WordTestCase[]>("wordTests")
    .flat()
    .map(({ word, expected }) => ({ word, expected, hidden: true }));
  const expectedByWord = new Map(wordTests.map(({ word, expected }) => [word, expected]));
  if (
    wordTests.some(({ word, expected }) => expectedByWord.get(word) !== expected) ||
    (referenceDoc !== undefined &&
      evaluateWordTests(referenceDoc, wordTests).results.some((result) => !result.passed))
  ) {
    throw contradiction("wordTests");
  }
  return referenceDoc === undefined && wordTests.length === 0
    ? undefined
    : {
        ...(referenceDoc !== undefined ? { referenceDoc, hiddenReference: true } : {}),
        ...(wordTests.length > 0 ? { wordTests } : {}),
      };
}

function readSql(all: ValuesOf): HiddenTestsByEngine["sql"] | undefined {
  const referenceSql = agreed(
    "referenceSql",
    all<string>("referenceSql").map((sql) => sql.trim()),
  );
  const ownDatasets = [
    ...all<string>("seedSql").map((seedSql) => ({ name: "seedSql", seedSql })),
    ...all<readonly SqlDatasetSpec[]>("datasets").flat(),
  ];
  // Without tables of its own the test uses the database learners see in „Ausführen“.
  const datasets =
    ownDatasets.length > 0 ? ownDatasets : [{ name: "instahub", seedSql: INSTAHUB_SEED_SQL }];
  const profile = agreed("profile", all<SqlProfile>("profile"));
  return referenceSql === undefined
    ? undefined
    : {
        referenceSql,
        datasets: datasets.map(({ name, seedSql }) => ({ name, seedSql, hidden: true })),
        ...(all("orderSensitive").includes(true) ? { orderSensitive: true } : {}),
        ...(profile !== undefined ? { profile } : {}),
      };
}

/** Every reader returns undefined if nothing would be checked. */
const READERS: {
  readonly [K in JsonTestEngine]: (all: ValuesOf) => HiddenTestsByEngine[K] | undefined;
} = { python: readPython, blocks: readBlocks, automata: readAutomata, sql: readSql };

function assertJavaTests(files: readonly HiddenTestFile[]): void {
  const other = files.find((file) => !file.path.toLowerCase().endsWith(".java"));
  if (other !== undefined) {
    throw new HiddenTestProblem(
      `Der versteckte Test „${other.path}“ kann nicht geprüft werden. Für Java sind versteckte Tests JUnit-Klassen in .java-Dateien.`,
    );
  }
  if (!files.some((file) => hasJUnitTest(file.content))) {
    throw new HiddenTestProblem(
      `Der versteckte Test „${files[0]!.path}“ prüft nichts. Schreibe vor jede Testmethode „@Test“.`,
    );
  }
}

/** Interprets the hidden tests of an assignment (at least one file). */
export function readHiddenTests<K extends GraderEngine>(
  engine: K,
  files: readonly HiddenTestFile[],
  options: { readonly strict: boolean },
): HiddenTestsResult<K> {
  const read = (kind: GraderEngine): HiddenTestsByEngine[GraderEngine] => {
    if (kind === "java") {
      assertJavaTests(files);
      return {};
    }
    const tests = READERS[kind](readJsonFiles(kind, files, options.strict));
    if (tests === undefined) {
      throw new HiddenTestProblem(
        `Der versteckte Test „${files[0]!.path}“ prüft nichts. Es fehlt ${CHECK_NAMES_DE[kind]}.`,
      );
    }
    return tests;
  };
  try {
    return { ok: true, tests: read(engine) as HiddenTestsByEngine[K] };
  } catch (err: unknown) {
    if (err instanceof HiddenTestProblem) {
      return { ok: false, problemDe: err.message };
    }
    throw err;
  }
}
