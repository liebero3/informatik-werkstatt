import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isJavaOracleAvailable, WarmJavaOracle } from "../../../../tools/java-oracle/oracle-client.js";
import { analyzeProgram } from "../semantics/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";

/**
 * Pairs of a method and one of the same name in a subclass, and of a generic type and another one
 * its values are checked for: which of them Java refuses, and which method a call runs
 * (JLS §4.8, §8.4.2, §8.4.5, §8.4.8, §15.20.2).
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** `R` stands for the return type, `T` for the type parameter of the class. */
const PLAIN = [
  "R f()", "R f(Object x)", "R f(String x)", "R f(Number x)", "R f(Comparable x)", "R f(Comparable<String> x)",
  "R f(ArrayList x)", "R f(ArrayList<String> x)", "R f(ArrayList<Integer> x)", "R f(ArrayList<?> x)",
  "R f(ArrayList<? extends Object> x)", "R f(ArrayList<? extends Number> x)", "R f(String[] x)",
  "R f(ArrayList x, ArrayList<Integer> y)", "R f(ArrayList<String> x, ArrayList<Integer> y)", "R f(ArrayList x, ArrayList y)",
  "<A> R f()", "<A> R f(String x)", "<A> R f(A x)", "<B> R f(B x)", "<A extends Number> R f(A x)",
  "<A extends Comparable<A>> R f(A x)", "<B extends Comparable<B>> R f(B x)", "<A> R f(ArrayList<A> x)",
  "<A extends Number> R f(ArrayList<A> x)", "<A> R f(ArrayList<? extends A> x)", "<A, B> R f(ArrayList<A> x, ArrayList<B> y)",
  "<B, A> R f(ArrayList<A> x, ArrayList<B> y)", "<A> R f(ArrayList<A> x, ArrayList<A> y)",
];
const WITH_T = [
  "R f(T x)", "R f(ArrayList<T> x)", "R f(T x, ArrayList<T> y)", "<A> R f(ArrayList<T> x, ArrayList<A> y)",
  "<A extends T> R f(A x)", "<A extends T> R f(ArrayList<A> x)", "<A extends Comparable<T>> R f(A x)",
];
const FOR_STRING = [
  "R f(String x, ArrayList<String> y)", "R f(String x, ArrayList<Integer> y)", "<A> R f(ArrayList<String> x, ArrayList<A> y)",
  "<A extends String> R f(A x)", "<A extends String> R f(ArrayList<A> x)", "<A extends Comparable<String>> R f(A x)",
];
const RETURN_TYPES = [
  "void", "int", "long", "Integer", "Object", "String", "Comparable<String>", "ArrayList", "ArrayList<String>",
  "ArrayList<Integer>", "ArrayList<?>", "Object[]", "String[]", "int[]",
];
const RETURN_TYPES_WITH_A = ["A", "ArrayList<A>", "A[]", "Object", "ArrayList", "String", "Object[]", "Comparable<A>"];

interface Method {
  readonly signature: string;
  readonly returnType: string;
}

interface Pairs {
  /** Behind the name of the class around the first method, and of the one around the second. */
  readonly classes: readonly [string, string];
  /** Behind the name of the superclass. */
  readonly superArgs: string;
  readonly inherited: readonly Method[];
  readonly own: readonly Method[];
}

const returning = (returnType: string) => (signature: string): Method => ({ signature, returnType });
const methods = (signatures: readonly string[]): readonly Method[] => signatures.map(returning("void"));
const PAIRS: Readonly<Record<string, Pairs>> = {
  "without type arguments": { classes: ["", ""], superArgs: "", inherited: methods(PLAIN), own: methods(PLAIN) },
  "Box<String>": { classes: ["<T>", ""], superArgs: "<String>", inherited: methods(WITH_T), own: methods([...PLAIN, ...FOR_STRING]) },
  "raw Box": { classes: ["<T>", ""], superArgs: "", inherited: methods(WITH_T), own: methods([...PLAIN, ...FOR_STRING]) },
  "Box<T>": { classes: ["<T>", "<T>"], superArgs: "<T>", inherited: methods(WITH_T), own: methods([...PLAIN, ...WITH_T]) },
  "Box<T extends Number>": {
    classes: ["<T>", "<T extends Number>"], superArgs: "<T>", inherited: methods(WITH_T), own: methods([...PLAIN, ...WITH_T]),
  },
  "return types": {
    classes: ["", ""], superArgs: "",
    inherited: RETURN_TYPES.map((type) => returning(type)("R f(String x)")),
    own: RETURN_TYPES.map((type) => returning(type)("R f(String x)")),
  },
  "return types with type parameters": {
    classes: ["", ""], superArgs: "",
    inherited: RETURN_TYPES_WITH_A.map((type) => returning(type)("<A> R f(A x)")),
    own: RETURN_TYPES_WITH_A.flatMap((type) => [
      returning(type)("<A> R f(A x)"),
      ...(/\bA\b/.test(type) ? [] : [returning(type)("R f(Object x)")]),
    ]),
  },
};

const GENERIC_CLASSES = `class Box<T> { }
class Label<T> extends Box<String> { }
class Pair<A, B> extends Box<A> { }
class Lists<A> extends Box<ArrayList<A>> { }
class Swapped<A, B> extends Pair<B, A> { }
class Text extends Box<String> { }
class Numbers<T extends Number> extends Box<T> { }
interface Named<T> { }
class NamedBox<T> extends Box<T> implements Named<T> { }
`;
const SOURCES = [
  "Object", "Box", "Box<String>", "Box<Integer>", "Box<?>", "Box<? extends Number>", "Box<? super Integer>", "Box<ArrayList<String>>",
  "Pair<String, Integer>", "Pair<String, ?>", "Label<String>", "Named<String>", "NamedBox<String>", "E", "F", "Collection<String>", "Box<String>[]",
];
const TARGETS = [
  "Box", "Box<String>", "Box<Integer>", "Box<?>", "Box<? extends Number>", "Box<? extends Object>", "Label", "Label<Integer>", "Label<?>",
  "Pair<String, Integer>", "Pair<String, ?>", "Pair<?, String>", "Lists<String>", "Lists<?>", "Swapped<Integer, String>", "Swapped<?, String>",
  "Text", "Numbers<Integer>", "Numbers<?>", "Named<String>", "Named<Integer>", "NamedBox<String>", "ArrayList<String>", "ArrayList<Integer>",
  "ArrayList<?>", "E", "F", "Box<String>[]", "Box<?>[]", "Object[]",
];

/** One line of a program: declarations of its own, and what `main` runs. */
interface Line {
  readonly declaration: string;
  readonly call: string;
}

/** Splits at commas outside of `<...>`. */
function countParameters(signature: string): number {
  const list = signature.slice(signature.indexOf("f(") + 2, -1).replace(/<[^()]*?>(?=[ [,])/g, "");
  return list === "" ? 0 : list.split(",").length;
}

function overridingLine({ classes, superArgs }: Pairs, inherited: Method, own: Method, i: number): Line {
  const [base, sub] = [`Base${i}`, `Sub${i}`];
  const heading = ({ signature, returnType }: Method): string => signature.replace("R f", `${returnType} f`);
  const body = ({ returnType }: Method, text: string): string => {
    const value = returnType === "void" ? "" : /^(int|long)$/.test(returnType) ? " return 0;" : " return null;";
    return ` { System.out.println("${text}");${value} }`;
  };
  // Classes, abstract classes and interfaces take turns.
  const declaration = [
    `class ${base}${classes[0]} { public ${heading(inherited)}${body(inherited, "inherited")} } class ${sub}${classes[1]} extends`,
    `abstract class ${base}${classes[0]} { public abstract ${heading(inherited)}; } class ${sub}${classes[1]} extends`,
    `interface ${base}${classes[0]} { ${heading(inherited)}; } class ${sub}${classes[1]} implements`,
  ][i % 3]!;
  const args = Array.from({ length: countParameters(inherited.signature) }, () => "null").join(", ");
  return {
    declaration: `${declaration} ${base}${superArgs} { public ${heading(own)}${body(own, "own")} }`,
    call: `{ ${base} object = new ${sub}(); object.f(${args}); }`,
  };
}

/** Name of a group -> for each row a letter per column: `x` if Java refuses it, otherwise `o` for the own and `i` for the inherited method. */
type Expected = Record<string, Record<string, string>>;
const EXPECTED_FILE = join(dirname(fileURLToPath(import.meta.url)), "overriding.expected.json");
const IS_UPDATE = process.env.OIDE_UPDATE_JAVA_ORACLE === "1";
const expected: Expected = IS_UPDATE ? {} : JSON.parse(readFileSync(EXPECTED_FILE, "utf8"));

type Run = (source: string) => Promise<{ readonly errorLines: readonly number[]; readonly stdout: string }>;

/** A letter per line, as in `Expected`. */
async function resultsOf(lines: readonly Line[], run: Run): Promise<string> {
  const programOf = (used: readonly Line[]): string =>
    `import java.util.*;\n${used.map((l) => l.declaration).join("\n")}\n${GENERIC_CLASSES}public class Main {\n  public static void main(String[] args) {\n${used
      .map(({ call }) => `    ${call}`)
      .join("\n")}\n  }\n}\n`;
  let letters = "";
  for (let from = 0; from < lines.length; from += 150) {
    const chunk = lines.slice(from, from + 150);
    const { errorLines } = await run(programOf(chunk));
    const wrong = new Set(errorLines.map((line) => line - 2));
    expect([...wrong].filter((i) => i < 0 || i >= chunk.length), "an error outside of all pairs").toEqual([]);
    const valid = await run(programOf(chunk.filter((_, i) => !wrong.has(i))));
    expect(valid.errorLines, programOf(chunk.filter((_, i) => !wrong.has(i)))).toEqual([]);
    const outputs = valid.stdout.trimEnd().split("\n");
    letters += chunk.map((_, i) => (wrong.has(i) ? "x" : outputs.shift()?.[0])).join("");
  }
  return letters;
}

describe("generic methods and types in subclasses are accepted or refused like in Java", () => {
  const oracle = isJavaOracleAvailable() ? new WarmJavaOracle() : null;

  const runInJava: Run = async (source) => {
    const res = await oracle!.runCase({ files: [{ name: "Main.java", source }], release: "21", timeoutMs: 30_000 });
    return { errorLines: res.diagnostics.map((d) => Number(/^line (\d+)/.exec(d)![1])), stdout: res.stdout };
  };
  const runInWorkshop: Run = async (source) => {
    const file = { uri: "ws:///Main.java", source };
    const { diagnostics } = analyzeProgram([...getStdlibSources([file]), file]);
    const errorLines = diagnostics.filter((d) => d.severity === "error").map((d) => d.lineCol.start.line);
    return { errorLines, stdout: errorLines.length > 0 ? "" : compileAndRunJavaWithStdlib(source, { stepBudget: 5_000_000 }).stdout };
  };

  beforeAll(() => oracle?.start());

  afterAll(async () => {
    await oracle?.stop();
    if (IS_UPDATE) writeFileSync(EXPECTED_FILE, `${JSON.stringify(expected, null, 1)}\n`);
  });

  const check = async (group: string, rows: ReadonlyMap<string, readonly Line[]>, columns: readonly string[]): Promise<void> => {
    const all = [...rows.values()].flat();
    const splitUp = (letters: string): Record<string, string> =>
      Object.fromEntries([...rows.keys()].map((row, i) => [row, letters.slice(i * columns.length, (i + 1) * columns.length)]));
    if (oracle !== null) {
      const inJava = splitUp(await resultsOf(all, runInJava));
      if (IS_UPDATE) expected[group] = inJava;
      expect(inJava).toEqual(expected[group]);
    }
    const inWorkshop = splitUp(await resultsOf(all, runInWorkshop));
    const wrong = [...rows.keys()].flatMap((row) =>
      columns.flatMap((column, i) => {
        const [java, workshop] = [expected[group]![row]![i], inWorkshop[row]![i]];
        return java === workshop ? [] : [{ row, column, java, workshop }];
      }),
    );
    expect(wrong).toEqual([]);
  };

  for (const [group, pairs] of Object.entries(PAIRS)) {
    it(`overriding: ${group}`, async () => {
      const label = ({ signature, returnType }: Method): string => signature.replace("R f", `${returnType} f`);
      let count = 0;
      const rows = new Map(
        pairs.inherited.map((inherited) => [
          label(inherited),
          pairs.own.map((own) => overridingLine(pairs, inherited, own, count++)),
        ]),
      );
      await check(group, rows, pairs.own.map(label));
    });
  }

  for (const [group, use] of Object.entries({ instanceof: "boolean is = x instanceof TARGET;", cast: "TARGET y = (TARGET) x;" })) {
    it(`${group} with type arguments`, async () => {
      let count = 0;
      const line = (source: string, target: string): Line => ({
        declaration: `class Use${count++} { static <E, F extends Box<String>> void use(${source} x) { ${use.replaceAll("TARGET", target)} } }`,
        call: 'System.out.println("ok");',
      });
      await check(group, new Map(SOURCES.map((source) => [source, TARGETS.map((target) => line(source, target))])), TARGETS);
    });
  }
});
