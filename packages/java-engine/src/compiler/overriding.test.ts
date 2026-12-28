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
 * (JLS §4.8, §8.4.2, §8.4.5, §8.4.8, §15.12.4.4, §15.20.2).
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

/** With one parameter, first with and then without anything in angle brackets. */
const TYPED = [
  "f(ArrayList<String> x)", "f(ArrayList<Integer> x)", "f(ArrayList<?> x)", "f(Comparable<String> x)", "<A> f(A x)", "<A extends Number> f(A x)",
  "<A extends Comparable<A>> f(A x)", "<A> f(ArrayList<A> x)", "<A extends Number> f(ArrayList<A> x)", "<A extends ArrayList<String>> f(A x)",
];
const ERASED = ["f(ArrayList x)", "f(Comparable x)", "f(Object x)", "f(Number x)", "f(String x)"];

interface Calls {
  /** The interface around the second method, `{}` is the method. */
  readonly face: string;
  /** Behind the name of the superclass, its declaration and in `extends`. */
  readonly base: readonly [string, string];
  readonly inherited: readonly string[];
  readonly defaults: readonly string[];
}

/**
 * Not here: two methods that differ although Java cannot tell them apart at run time, like `f(T)` of a
 * `Box<String>` and `f(Object)`. The workshop refuses them (JLS §8.4.8.3), while javac lets them pass.
 */
const CALLS: Readonly<Record<string, Calls>> = {
  "typed method, erased default": { face: "interface Face {}", base: ["", ""], inherited: TYPED, defaults: ERASED },
  "erased method, typed default": { face: "interface Face {}", base: ["", ""], inherited: ERASED, defaults: [...TYPED, ...ERASED] },
  "typed method, erased default between": {
    face: "interface Upper<T> { default void f(T x) { System.out.println('u'); } } interface Face extends Upper<String> {}",
    base: ["", ""], inherited: ["<A> f(A x)", "f(Object x)", "f(String x)", "f(ArrayList x)"], defaults: ["f(String x)", "f(Object x)"],
  },
  "method of a Box<String>": {
    face: "interface Face {}", base: ["<T>", "<String>"], inherited: ["f(T x)", "f(ArrayList<T> x)", "<A extends T> f(A x)"], defaults: ["f(ArrayList x)", "f(Number x)", "f(String x)", "f(ArrayList<String> x)"],
  },
  "method of a raw Box": { face: "interface Face {}", base: ["<T>", ""], inherited: ["f(T x)", "f(ArrayList<T> x)"], defaults: [...ERASED, ...TYPED.slice(0, 2)] },
};

/** What is in front of `.f(...)`; the methods the calls name are not always the ones they run. */
const RECEIVERS = {
  "the class": { type: "Sub", isForDefault: false },
  "the class with a value for the default": { type: "Sub", isForDefault: true },
  "the superclass": { type: "Base", isForDefault: false },
  "the interface": { type: "Face", isForDefault: true },
  "the interface above": { type: "Upper<String>", isForDefault: true },
  "super": { type: "super", isForDefault: false },
} as const;

function valueFor(signature: string): string {
  if (signature.includes("ArrayList")) return signature.includes("<A extends ArrayList") ? "new ArrayList<String>()" : "new ArrayList()";
  if (signature.includes("Number")) return "(Number) 5";
  return /Object|<A> f\(A/.test(signature) ? '(Object) "text"' : '"text"';
}

/** `Sub` inherits a method from `Base` and a `default` one from `Face`. */
function callLine({ face, base }: Calls, inherited: string, own: string, receiver: keyof typeof RECEIVERS, i: number): Line {
  const method = (signature: string, modifier: string, text: string): string =>
    `${modifier} ${signature.replace("f(", "void f(")} { System.out.println("${text}"); }`;
  const { type, isForDefault } = RECEIVERS[receiver];
  const value = valueFor(isForDefault ? own : inherited);
  const isSuper = type === "super";
  const named = (text: string): string => text.replaceAll("'", '"').replace(/\b(Sub|Base|Face|Upper)\b/g, `$1${i}`);
  return {
    declaration: named(
      `class Base${base[0]} { ${method(inherited, "public", "i")} } ${face.replace("{}", `{ ${method(own, "default", "d")} }`)} ` +
        `class Sub extends Base${base[1]} implements Face { ${isSuper ? `void callSuper() { super.f(${value}); }` : ""} }`,
    ),
    call: named(isSuper ? "new Sub().callSuper();" : `{ ${type} object = new Sub(); object.f(${value}); }`),
  };
}

/** What two methods look like that a class inherits, without the return type. */
const INHERITED_PAIRS: readonly (readonly [string, string])[] = [
  ["f(ArrayList<String> x)", "f(ArrayList x)"], ["<A> f(A x)", "f(Object x)"],
  ["<A> f(ArrayList<A> x)", "f(ArrayList x)"], ["f(Comparable<String> x)", "f(Comparable x)"], ["<A extends Number> f(A x)", "f(Number x)"],
  ["f(String x)", "f(String x)"], ["<A> f(A x)", "<B> f(B x)"], ["<A> f(A x)", "f(String x)"], ["f(T x)", "f(String x)"],
  ["f(ArrayList<T> x)", "f(ArrayList x)"], ["f(ArrayList<T> x)", "f(ArrayList<String> x)"],
  ["f(ArrayList<String> x, ArrayList<String> y)", "f(ArrayList x, ArrayList y)"],
];
/** Neither can take the place of the other. Next to a method with a body in the superclass itself, javac lets them pass (JLS §8.4.8.3 does not). */
const CLASHING_PAIRS: typeof INHERITED_PAIRS = [
  ["f(ArrayList<Integer> x)", "f(ArrayList<String> x)"], ["f(ArrayList<String> x, ArrayList y)", "f(ArrayList x, ArrayList<String> y)"],
];
/** Not here: `ArrayList<String>` with `ArrayList<Integer>`, which javac lets pass in some places (JLS §8.4.8.3 does not). */
const INHERITED_TYPES: readonly (readonly [string, string])[] = [
  ["void", "void"], ["int", "String"], ["void", "int"], ["Object", "String"], ["String", "Object"], ["Integer", "String"],
  ["ArrayList<String>", "ArrayList"], ["ArrayList", "ArrayList<String>"], ["int", "long"], ["int", "Integer"], ["Object", "int"],
  ["Comparable<String>", "String"], ["Object[]", "String[]"],
];
/** Whether the two have a body, and whether the first one is in a class. */
const INHERITED_KINDS = {
  "abstract class, interface": { isInClass: true, hasBody: [false, false] },
  "abstract class, default": { isInClass: true, hasBody: [false, true] },
  "class, interface": { isInClass: true, hasBody: [true, false] },
  "class, default": { isInClass: true, hasBody: [true, true] },
  "interface, interface": { isInClass: false, hasBody: [false, false] },
  "interface, default": { isInClass: false, hasBody: [false, true] },
  "default, interface": { isInClass: false, hasBody: [true, false] },
  "default, default": { isInClass: false, hasBody: [true, true] },
} as const;

/** `Sub` inherits both methods and declares none; `between` puts a class between it and the first one. */
function inheritedLine(kind: keyof typeof INHERITED_KINDS, between: boolean, pair: readonly [string, string], types: readonly [string, string], i: number): Line {
  const { isInClass, hasBody } = INHERITED_KINDS[kind];
  const [first, second] = pair.map((signature, k) => {
    const text = signature.replace("f(", `${types[k]} f(`);
    const value = types[k] === "void" ? "" : /^(int|long)$/.test(types[k]!) ? "return 0; " : "return null; ";
    const modifier = k === 0 && isInClass ? `public ${hasBody[k] ? "" : "abstract "}` : hasBody[k] ? "default " : "";
    return `{ ${modifier}${text}${hasBody[k] ? ` { ${value}}` : ";"} }`;
  });
  const [params, args] = pair[0].includes("T") ? ["<T>", "<String>"] : ["", ""];
  const face = `interface Face${i} ${second}`;
  if (!isInClass) {
    const sub = between ? `abstract class Sub${i} implements Face${i}, Base${i}${args}` : `interface Sub${i} extends Base${i}${args}, Face${i}`;
    return { declaration: `interface Base${i}${params} ${first} ${face} ${sub} { }`, call: 'System.out.println("ok");' };
  }
  const middle = between ? `abstract class Middle${i} extends Base${i}${args} { } ` : "";
  return {
    declaration: `${hasBody[0] ? "" : "abstract "}class Base${i}${params} ${first} ${face} ${middle}abstract class Sub${i} extends ${between ? `Middle${i}` : `Base${i}${args}`} implements Face${i} { }`,
    call: 'System.out.println("ok");',
  };
}

/** Name of a group -> for each row a letter per column: `x` if Java refuses it, otherwise `o` for the own (or if there is no call), `i` for the inherited method, `d` and `u` for default ones. */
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
    // The errors are in the declarations or in `main`, which has a line for each of them, too.
    const beforeMain = chunk.length + GENERIC_CLASSES.split("\n").length + 1;
    const wrong = new Set(errorLines.map((line) => (line - 2 < chunk.length ? line - 2 : line - 2 - beforeMain)));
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

  for (const [group, calls] of Object.entries(CALLS)) {
    for (const receiver of Object.keys(RECEIVERS) as (keyof typeof RECEIVERS)[]) {
      if (receiver === "the interface above" && !calls.face.includes("Upper")) continue;
      it(`calls on ${receiver}: ${group}`, async () => {
        let count = 0;
        const rows = new Map(
          calls.inherited.map((inherited) => [
            inherited,
            calls.defaults.map((own) => callLine(calls, inherited, own, receiver, count++)),
          ]),
        );
        await check(`calls on ${receiver}: ${group}`, rows, calls.defaults);
      });
    }
  }

  for (const kind of Object.keys(INHERITED_KINDS) as (keyof typeof INHERITED_KINDS)[]) {
    for (const between of [false, true]) {
      const group = `two inherited methods: ${kind}${between ? ", one class further up" : ""}`;
      it(group, async () => {
        let count = 0;
        const isPassedByJavac = kind.startsWith("class") && !between;
        const pairs = [...INHERITED_PAIRS, ...(isPassedByJavac ? [] : CLASHING_PAIRS)].flatMap((pair) => [pair, ...(pair[0].includes("T") || pair[0] === pair[1] ? [] : [[pair[1], pair[0]] as const])]);
        const rows = new Map(
          pairs.map((pair) => [pair.join(" and "), INHERITED_TYPES.map((types) => inheritedLine(kind, between, pair, types, count++))]),
        );
        await check(group, rows, INHERITED_TYPES.map((types) => types.join(" and ")));
      });
    }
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
