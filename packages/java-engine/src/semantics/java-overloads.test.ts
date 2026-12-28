import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveLocalJdk } from "../../../../tools/java-oracle/oracle-client.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { isJavaApiMethod, javaVariants } from "./java-api.js";

/**
 * Compares the workshop's Java library with the public methods of the JDK.
 *
 * `java-overloads.json` holds the signatures `javap -public` prints, so that the comparison also
 * runs without Java. `OIDE_UPDATE_JAVA_ORACLE=1` writes it again (needs JDK 25).
 */
const SIGNATURES_FILE = join(dirname(fileURLToPath(import.meta.url)), "java-overloads.json");

/** The classes learners can call methods on, with the types they inherit more methods from. */
const CLASSES: Readonly<Record<string, readonly string[]>> = {
  "java.lang.Object": [],
  "java.lang.String": [],
  "java.lang.Character": [],
  "java.lang.Byte": [],
  "java.lang.Short": [],
  "java.lang.Integer": [],
  "java.lang.Long": [],
  "java.lang.Double": [],
  "java.lang.Boolean": [],
  "java.lang.Number": [],
  "java.lang.Math": [],
  "java.lang.System": [],
  "java.lang.IO": [],
  "java.lang.StringBuilder": [],
  "java.io.PrintStream": [],
  "java.util.ArrayList": ["java.util.List", "java.util.Collection", "java.util.AbstractCollection"],
  "java.util.HashMap": ["java.util.Map", "java.util.AbstractMap"],
  "java.util.Map": [],
  "java.util.Map$Entry": [],
  "java.util.Collection": ["java.lang.Iterable"],
  "java.util.Set": ["java.util.Collection", "java.lang.Iterable"],
  "java.util.Iterator": [],
  "java.util.Scanner": [],
  "java.lang.Enum": [],
  "java.util.Stack": ["java.util.Vector", "java.util.List", "java.util.Collection"],
  "java.util.Queue": ["java.util.Collection", "java.lang.Iterable"],
  "java.util.List": ["java.util.Collection", "java.lang.Iterable"],
};

const simpleName = (className: string): string => className.slice(Math.max(className.lastIndexOf("."), className.lastIndexOf("$")) + 1);

/** `java.util.Map<? extends K, ? extends V>` becomes `Map`, the type variable `K` becomes `Object`. */
function simpleType(type: string): string {
  return type
    .replace(/(?:[a-z]\w*\.)+(?=[A-Z])/g, "")
    .replace("$", ".")
    .replace(/^[A-Z](?=$|\[|\.\.\.)/, "Object");
}

/** The methods in one class of the output of `javap`. */
function parseSignatures(listing: string, className: string, isInherited: boolean): string[] {
  const result: string[] = [];
  for (const line of listing.split("\n")) {
    let text = line;
    while (/<[^<>]*>/.test(text)) text = text.replace(/<[^<>]*>/g, "");
    const match = /^ {2}public (.*?)([\w.$]+)\((.*?)\)/.exec(text);
    if (match === null) continue;
    const [, modifiers, name, params] = match as unknown as [string, string, string, string];
    const isStatic = /\bstatic\b/.test(modifiers);
    const isConstructor = name === className;
    // The compiler generates this variant next to `compareTo(String)`; programs cannot call it.
    if (name === "compareTo" && params === "java.lang.Object") continue;
    if (isInherited && (isStatic || isConstructor)) continue;
    const list = params === "" ? [] : params.split(",").map((param) => simpleType(param.trim()));
    result.push(`${isStatic ? "static " : ""}${isConstructor ? "new" : name}(${list.join(", ")})`);
  }
  return result;
}

function readSignaturesFromJdk(javapBin: string): Record<string, string[]> {
  const allClasses = Object.entries(CLASSES).flatMap(([className, inherited]) => [className, ...inherited]);
  const output = execFileSync(javapBin, ["-public", ...allClasses], { encoding: "utf8" });
  // Every class ends with a line `}`, in the order of the arguments.
  const listings = output.split(/^}$/m);
  const listingOf = (className: string): string => listings[allClasses.indexOf(className)]!;
  return Object.fromEntries(
    Object.entries(CLASSES).map(([className, inherited]) => [
      simpleName(className),
      [
        ...new Set([
          ...parseSignatures(listingOf(className), className, false),
          ...inherited.flatMap((superType) => parseSignatures(listingOf(superType), superType, true)),
        ]),
      ].sort(),
    ]),
  );
}

const jdk = resolveLocalJdk();
const javapBin = jdk?.majorVersion === 25 ? jdk.javacBin.replace(/javac$/, "javap") : null;
if (process.env.OIDE_UPDATE_JAVA_ORACLE === "1") {
  if (javapBin === null) throw new Error("Updating the signatures needs JDK 25");
  writeFileSync(SIGNATURES_FILE, `${JSON.stringify(readSignaturesFromJdk(javapBin), null, 2)}\n`);
}
const signatures = JSON.parse(readFileSync(SIGNATURES_FILE, "utf8")) as Record<string, string[]>;

/** Variables of the types a method can be called with or on. */
const VARIABLES = `
    Object objekt = new Main();
    String text = "Baum";
    Byte kleineZahl = 5;
    Short kurzeZahl = 5;
    Integer zahl = 5;
    Long grosseZahl = null;
    Double kommazahl = null;
    Boolean wahrheit = true;
    Character zeichen = 'a';
    Number nummer = 5;
    StringBuilder puffer = new StringBuilder("Baum");
    ArrayList<String> texte = new ArrayList<String>();
    ArrayList<Object> liste = new ArrayList<Object>();
    HashMap<Object, Object> tabelle = new HashMap<Object, Object>();
    Map<Object, Object> zuordnung = tabelle;
    Collection<Object> sammlung = liste;
    Set<Object> menge = zuordnung.keySet();
    HashMap<String, String> woerter = new HashMap<String, String>();
    Collection<String> textsammlung = woerter.values();
    Set<String> textmenge = woerter.keySet();
    Iterable<String> textfolge = texte;
    Iterator<Object> durchlauf = liste.iterator();
    Map.Entry<Object, Object> eintrag = null;
    Scanner eingabe = new Scanner("Baum");
    Stack<Object> stapel = new Stack<Object>();
    Queue<Object> schlange = new Queue<Object>();
    List<Object> pruefungsliste = new List<Object>();
    Main eigenes = new Main();
    Zahlenliste zahlen = new Zahlenliste();
`;
const OWN_CLASSES = "class Zahlenliste extends ArrayList<Object> { } enum Farbe { ROT, BLAU }";

interface Receiver {
  /** The class whose methods the object has in Java. */
  readonly javaClass: string;
  /** `null` where the workshop has no such type. */
  readonly object: string | null;
}

const RECEIVERS: Readonly<Record<string, Receiver>> = {
  Object: { javaClass: "Object", object: "objekt" },
  String: { javaClass: "String", object: "text" },
  Character: { javaClass: "Character", object: "zeichen" },
  Byte: { javaClass: "Byte", object: "kleineZahl" },
  Short: { javaClass: "Short", object: "kurzeZahl" },
  Integer: { javaClass: "Integer", object: "zahl" },
  Long: { javaClass: "Long", object: "grosseZahl" },
  Double: { javaClass: "Double", object: "kommazahl" },
  Boolean: { javaClass: "Boolean", object: "wahrheit" },
  Number: { javaClass: "Number", object: "nummer" },
  Math: { javaClass: "Math", object: null },
  System: { javaClass: "System", object: null },
  IO: { javaClass: "IO", object: null },
  StringBuilder: { javaClass: "StringBuilder", object: "puffer" },
  ArrayList: { javaClass: "ArrayList", object: "liste" },
  HashMap: { javaClass: "HashMap", object: "tabelle" },
  Map: { javaClass: "Map", object: "zuordnung" },
  "Map.Entry": { javaClass: "Entry", object: "eintrag" },
  Collection: { javaClass: "Collection", object: "sammlung" },
  Set: { javaClass: "Set", object: "menge" },
  Iterator: { javaClass: "Iterator", object: "durchlauf" },
  Scanner: { javaClass: "Scanner", object: "eingabe" },
  Stack: { javaClass: "Stack", object: "stapel" },
  Queue: { javaClass: "Queue", object: "schlange" },
  List: { javaClass: "List", object: "pruefungsliste" },
  // The learner's own classes.
  Main: { javaClass: "Object", object: "eigenes" },
  Zahlenliste: { javaClass: "ArrayList", object: "zahlen" },
  Farbe: { javaClass: "Enum", object: "Farbe.ROT" },
};
/** `System.out` is an object of a class that programs do not name. */
const SYSTEM_OUT: Receiver = { javaClass: "PrintStream", object: "System.out" };
/** The exam classes share only the name with Java's; their own methods follow other rules. */
const EXAM_CLASSES = new Set(["Stack", "Queue", "List"]);
const EXAM_METHODS = new Set(["new", "append", "concat", "insert", "isEmpty", "next", "pop", "push", "remove"]);

/** Arguments per type. Other types get `(Type) null`, which is reported as a missing class. */
const ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  "byte": ["(byte) 1"],
  "short": ["(short) 1"],
  "int": ["1"],
  "long": ["1L"],
  "double": ["1.5"],
  "float": ["1.5f"],
  "boolean": ["true"],
  "char": ["'x'"],
  "Object": ["objekt"],
  "String": ["text"],
  "CharSequence": ["text", "puffer"],
  "StringBuilder": ["puffer"],
  "Byte": ["kleineZahl"],
  "Short": ["kurzeZahl"],
  "Integer": ["zahl"],
  "Long": ["grosseZahl"],
  "Double": ["kommazahl"],
  "Boolean": ["wahrheit"],
  "Character": ["zeichen"],
  "char[]": ["new char[2]"],
  "int[]": ["new int[2]"],
  "byte[]": ["new byte[2]"],
  "Object[]": ["new Object[2]"],
  "Object...": ["", "text", "1, text"],
  "CharSequence...": ["", "text", "text, text", "puffer"],
  "Collection": ["texte", "textsammlung", "textmenge"],
  "Iterable": ["texte", "textsammlung", "textmenge", "textfolge"],
  "Map": ["tabelle", "zuordnung"],
  "InputStream": ["System.in"],
  "PrintStream": ["System.out"],
  "Map.Entry": ["eintrag"],
  "Map.Entry...": [""],
  "Enum": ["Farbe.BLAU"],
  "MethodHandles.Lookup": ["null"],
};

/** Parameter types Java accepts each argument for, besides `Object`. */
const ACCEPTED_FOR: Readonly<Record<string, readonly string[]>> = {
  "(byte) 1": ["byte", "short", "int", "long", "float", "double", "Byte"],
  "(short) 1": ["short", "int", "long", "float", "double", "Short"],
  "kleineZahl": ["Byte", "byte", "short", "int", "long", "float", "double"],
  "kurzeZahl": ["Short", "short", "int", "long", "float", "double"],
  "1": ["int", "long", "float", "double", "Integer"],
  "1L": ["long", "float", "double", "Long"],
  "1.5": ["double", "Double"],
  "1.5f": ["float", "double"],
  "true": ["boolean", "Boolean"],
  "'x'": ["char", "int", "long", "float", "double", "Character"],
  "objekt": [],
  "text": ["String", "CharSequence"],
  "puffer": ["StringBuilder", "CharSequence"],
  "zahl": ["Integer", "int", "long", "float", "double"],
  "grosseZahl": ["Long", "long", "float", "double"],
  "kommazahl": ["Double", "double"],
  "wahrheit": ["Boolean", "boolean"],
  "zeichen": ["Character", "char", "int", "long", "float", "double"],
  "new char[2]": ["char[]"],
  "new int[2]": ["int[]"],
  "new byte[2]": ["byte[]"],
  "new Object[2]": ["Object[]"],
  "texte": ["Collection", "Iterable"],
  "textsammlung": ["Collection", "Iterable"],
  "textmenge": ["Collection", "Iterable"],
  "textfolge": ["Iterable"],
  "tabelle": ["Map"],
  "zuordnung": ["Map"],
  "eintrag": ["Map.Entry"],
  "Farbe.BLAU": ["Enum"],
  "System.in": ["InputStream"],
  "System.out": ["PrintStream"],
};
const isMissingType = (argument: string): boolean => /^\(\S+\) null$/.test(argument);

/** Arguments of a primitive type the workshop lacks, with that type. */
const PRIMITIVE_TYPE_MISSING: Readonly<Record<string, string>> = { "1.5f": "float" };

function accepts(param: string, argument: string): boolean {
  return (
    param === "Object" ||
    argument === "null" ||
    argument === `(${param}) null` ||
    (ACCEPTED_FOR[argument]?.includes(param) ?? false)
  );
}

function fits(params: readonly string[], args: readonly string[]): boolean {
  const last = params.at(-1);
  if (!last?.endsWith("...")) {
    return params.length === args.length && params.every((param, i) => accepts(param, args[i]!));
  }
  const fixed = params.slice(0, -1);
  const element = last.slice(0, -3);
  return (
    args.length >= fixed.length &&
    args.every((argument, i) => accepts(fixed[i] ?? element, argument))
  );
}

interface Overload {
  /** `new` for a constructor. */
  readonly name: string;
  readonly isStatic: boolean;
  readonly params: readonly string[];
}

/** The compiler adds these to every `enum` (JLS §8.9.3), so `javap` does not list them for `Enum`. */
const ENUM_METHODS = ["static valueOf(String)", "static values()"];

function overloadsOf(javaClass: string): Overload[] {
  const inherited =
    javaClass === "Object" ? [] : signatures.Object!.filter((signature) => !signature.startsWith("new("));
  if (javaClass === "Enum") inherited.push(...ENUM_METHODS);
  // `compareTo(E)`: only constants of the same enum are accepted.
  const own = signatures[javaClass]!.map((s) => (javaClass === "Enum" && s === "compareTo(Object)" ? "compareTo(Enum)" : s));
  return [...new Set([...own, ...inherited])].map((signature) => {
    const [, isStatic, name, params] = /^(static )?(\w+)\((.*)\)$/.exec(signature)!;
    return {
      name: name!,
      isStatic: isStatic !== undefined,
      params: params === "" ? [] : params!.split(", "),
    };
  });
}

/** Every way to write the arguments of a parameter list. */
function argumentLists(params: readonly string[]): string[][] {
  return params.reduce<string[][]>(
    (lists, param) =>
      lists.flatMap((list) =>
        (ARGUMENTS[param] ?? [`(${param}) null`]).map((argument) =>
          argument === "" ? list : [...list, ...argument.split(", ")],
        ),
      ),
    [[]],
  );
}

type Target = "class" | "object" | "new";

interface Call {
  readonly code: string;
  readonly target: Target;
  readonly name: string;
  readonly args: readonly string[];
  readonly overloads: readonly Overload[];
}

/** Each method with the arguments of all its variants and with arguments that fit less often. */
function callsOn(className: string, { javaClass, object }: Receiver, target: Target): Call[] {
  if (target === "object" && object === null) return [];
  const byName = Map.groupBy(overloadsOf(javaClass), ({ name }) => name);
  byName.set("gibtEsNicht", []);
  return [...byName].flatMap(([name, overloads]) => {
    if ((name === "new") !== (target === "new")) return [];
    const own = overloads.flatMap(({ params }) => argumentLists(params));
    const all = [...own, ...own.map((args) => [...args, "true"]), [], ["1"], ["'x'"], ["true"], ["text"], ["objekt"]];
    const distinct = new Map(all.map((args) => [args.join(", "), args]));
    return [...distinct].flatMap(([list, args]) => {
      const callee = target === "new" ? `new ${className}` : `${target === "class" ? className : object}.${name}`;
      return [{ code: `${callee}(${list})`, target, name, args, overloads }];
    });
  });
}

/** Analyzes all calls in one program, one per line, and returns the messages for each. */
function analyzeCalls(calls: readonly Call[]): (Call & { readonly messages: readonly string[] })[] {
  const before = `${OWN_CLASSES} public class Main { public static void main(String[] args) {${VARIABLES}`;
  const { diagnostics } = compileAndRunJavaWithStdlib(
    `${before}\n${calls.map(({ code }) => `${code};`).join("\n")}\n} }`,
  );
  const reports = calls.map((call) => ({ ...call, messages: [] as string[] }));
  const firstLine = before.split("\n").length + 1;
  for (const { code, headline, lineCol } of diagnostics) {
    const report = reports[lineCol.start.line - firstLine];
    if (report === undefined) throw new Error(`Message outside the calls: ${headline}`);
    // Arguments of a type the workshop lacks have a message of their own.
    const isAboutArgument = report.args.some(
      (argument) =>
        headline.startsWith("Die Werkstatt unterstützt ") &&
        ((isMissingType(argument) && headline.includes(`'${argument.slice(1, -6)}' nicht`)) ||
          headline.endsWith(` Typ '${PRIMITIVE_TYPE_MISSING[argument]}' nicht.`)),
    );
    if (!isAboutArgument) report.messages.push(`${code} ${headline}`);
  }
  return reports;
}

const MISSING_HERE = /^J205 /;
const WRONG_ARGUMENTS = /^J201 /;
const NO_STATIC_METHOD = /^J202 Unbekanntes Symbol: Statische Methode /;
const NO_METHOD = /^J202 Unbekanntes Symbol: Methode /;
/** Unlike those of classes, they cannot be called on an object. */
const STATIC_OF_INTERFACE = /^J202 '\w+' ist eine statische Methode des Interfaces /;
/** The call works. */
const NOTHING = /^$/;

/** The messages a call may get according to the signatures in Java. */
function expectedMessages(call: Call, isImplemented: (name: string, isStatic: boolean) => boolean): RegExp[] {
  const { name, args, overloads, target } = call;
  const statics = overloads.filter((overload) => overload.isStatic);
  const fitsOne = (list: readonly Overload[]): boolean => list.some(({ params }) => fits(params, args));
  // Of a method it does not have the workshop knows only the name.
  const wrong = (isKnownHere: boolean): RegExp[] =>
    isKnownHere ? [WRONG_ARGUMENTS] : [WRONG_ARGUMENTS, MISSING_HERE];

  if (overloads.length === 0) return [NO_METHOD];
  if (target === "new") return fitsOne(overloads) ? [NOTHING, MISSING_HERE] : wrong(isImplemented(name, false));
  if (target === "object") {
    if (fitsOne(overloads)) return [NOTHING, MISSING_HERE, ...(statics.length > 0 ? [STATIC_OF_INTERFACE] : [])];
    return wrong(isImplemented(name, false) || isImplemented(name, true));
  }
  if (fitsOne(statics)) return [NOTHING, MISSING_HERE];
  if (statics.length === 0) return [NO_STATIC_METHOD];
  // Java has variants of both kinds or only static ones: the arguments decide.
  if (fitsOne(overloads)) return [WRONG_ARGUMENTS, NO_STATIC_METHOD];
  return wrong(isImplemented(name, true));
}

describe("messages for calls of Java methods follow from their signatures", () => {
  const receivers = Object.entries({ ...RECEIVERS, "System.out": SYSTEM_OUT });
  const calls = receivers.flatMap(([className, receiver]) =>
    (["class", "object", "new"] as const)
      .filter((target) => target === "object" || className !== "System.out")
      // The learner's classes have constructors of their own; `Number` is abstract.
      .filter((target) => target !== "new" || (className === receiver.javaClass && className !== "Number"))
      .map((target) => ({ className, target, list: callsOn(className, receiver, target) })),
  );
  const all = calls.flatMap(({ className, list }) => list.map((call) => ({ ...call, className })));
  const reports = analyzeCalls(all).map((report, i) => ({ ...report, className: all[i]!.className }));
  const works = new Set(
    reports
      .filter(({ messages, args }) => messages.length === 0 && !args.some(isMissingType))
      .map(({ className, target, name }) => `${className} ${target === "class"} ${name}`),
  );

  it("covers methods that work and methods that do not", () => {
    expect(works.size).toBeGreaterThan(120);
    expect(reports.length).toBeGreaterThan(3 * works.size);
  });

  it.each(
    calls.filter(({ list }) => list.length > 0).map(({ className, target }) => [className, target] as const),
  )("%s: called on or with %s", (className, target) => {
    const unexpected = reports
      .filter((report) => report.className === className && report.target === target)
      .filter(({ name }) => !(EXAM_CLASSES.has(className) && target !== "class" && EXAM_METHODS.has(name)))
      .flatMap((report) => {
        const expected = expectedMessages(report, (name, isStatic) =>
          works.has(`${className} ${isStatic} ${name}`),
        );
        const mayBeSilent = report.args.some(isMissingType);
        const isExpected =
          report.messages.length === 0
            ? mayBeSilent || expected.includes(NOTHING)
            : report.messages.length === 1 && expected.some((pattern) => pattern.test(report.messages[0]!));
        return isExpected ? [] : [`${report.code}: ${report.messages.join(" | ") || "accepted"}`];
      });
    expect(unexpected).toEqual([]);
  });

  it.runIf(javapBin !== null)(
    "uses the signatures of the JDK",
    () => {
      expect(signatures).toEqual(readSignaturesFromJdk(javapBin!));
    },
    60_000,
  );
});

describe("collections as arguments: missing here or wrong in Java, too", () => {
  const VALUES = `ArrayList<String> texts = new ArrayList<>(); ArrayList<? extends String> someTexts = texts; ArrayList<Integer> numbers = new ArrayList<>();
    ArrayList<StringBuilder> builders = new ArrayList<>(); HashMap<String, Integer> ages = new HashMap<>(); Map<String, Integer> map = ages;
    Map<Integer, String> names = new HashMap<Integer, String>(); Collection raw = texts; Collection<String> words = names.values(); Iterable<String> all = words;`;
  const codesOf = (statement: string, classes: string, values: string): readonly string[] =>
    compileAndRunJavaWithStdlib(
      `import java.util.*; ${classes} public class Main { public static void main(String[] args) { ${values} ${statement} } }`,
    ).diagnostics.map(({ code }) => code);

  // What Java accepts is missing here, what `javac` rejects is a wrong type.
  it.each([
    ["J205", `String.join(",", ages.keySet());`],
    ["J205", `String.join(",", names.values());`],
    ["J205", `String.join(",", words);`],
    ["J205", `String.join(",", all);`],
    ["J205", `String.join(",", someTexts);`],
    ["J205", `String.join(",", builders);`],
    ["J205", `String.join(",", raw);`],
    ["J205", `String.join(",", new StringBuilder[1]);`],
    ["J205", `String.join(new StringBuilder("-"), words);`],
    ["J201", `String.join(",", numbers);`],
    ["J201", `String.join(",", ages.values());`],
    ["J201", `String.join(",", ages);`],
    ["J201", `String.join(",", words, "a");`],
    ["J201", `String.join(3, words);`],
    ["J205", `new ArrayList<>(ages.keySet());`],
    ["J205", `new ArrayList<>(words);`],
    ["J205", `new ArrayList<>(texts);`],
    ["J205", `new ArrayList<String>(words);`],
    ["J205", `new ArrayList<Object>(words);`],
    ["J205", `new ArrayList<String>(raw);`],
    ["J201", `new ArrayList<String>(numbers);`],
    ["J201", `new ArrayList<String>(ages.values());`],
    ["J201", `new ArrayList<>(all);`],
    ["J201", `new ArrayList<>(map);`],
    ["J205", `new HashMap<>(map);`],
    ["J205", `new HashMap<>(ages);`],
    ["J205", `new HashMap<Object, Number>(map);`],
    ["J201", `new HashMap<String, Integer>(names);`],
    ["J201", `new HashMap<>(words);`],
  ])("%s for %s", (code, statement) => {
    expect(codesOf(statement, "", VALUES)).toEqual([code]);
  });

  const LIBRARY = "HashMap<String, String> map = new HashMap<>(); ArrayList<String> list = new ArrayList<>();";
  it.each([
    ["J201", "class Collection<T> { }", `new ArrayList<>(new Collection<String>());`],
    ["J205", "class Collection<T> { }", `new ArrayList<>(map.keySet());`],
    ["J205", "class Collection<T> { }", `new ArrayList<>(list);`],
    ["J201", "class Map<K, V> { }", `new HashMap<>(new Map<String, String>());`],
    ["J205", "class Map<K, V> { }", `new HashMap<>(map);`],
    ["J201", "class Iterable<T> { }", `String.join(",", new Iterable<String>());`],
    ["J205", "class Iterable<T> { }", `String.join(",", map.keySet());`],
    ["J205", "class Words extends ArrayList<String> { Words(Collection<String> words) { super(words); } }", ""],
    ["J201", "class Words extends ArrayList<String> { Words(Collection<Integer> words) { super(words); } }", ""],
  ])("%s next to %s: %s", (code, classes, statement) => {
    expect(codesOf(statement, classes, LIBRARY)).toEqual([code]);
  });
});

describe("names in java-api.ts", () => {
  it.each(Object.keys(signatures).filter((className) => className !== "Boolean"))("%s", (className) => {
    for (const { name, isStatic } of overloadsOf(className)) {
      if (name === "new" || name === "values") continue;
      const owner = !isStatic && isJavaApiMethod("Object", name, "ofObjects") ? "Object" : className;
      expect(isJavaApiMethod(owner, name, isStatic ? "ofClass" : "ofObjects"), name).toBe(true);
    }
  });
});

describe("variants of the methods behind `::`", () => {
  /** The exam classes are not those of Java; the learner's own classes have what `Object` has. */
  const classes = Object.entries(signatures).filter(([name]) => !["Stack", "Queue", "List", "Object"].includes(name));

  it.each(classes)("knows how many parameters they take in %s", (className, methods) => {
    const variants = new Map<string, Set<string>>();
    const overloaded = new Set<string>();
    for (const signature of methods) {
      const [, isStatic, name, list] = /^(static )?(\w+)\((.*)\)$/.exec(signature)!;
      const params = list === "" ? [] : list!.split(", ");
      const isVarargs = list!.endsWith("...");
      const known = variants.get(name!) ?? new Set();
      if (variants.has(name!) || isVarargs) overloaded.add(name!);
      known.add(`${isStatic === undefined ? "" : "static "}${params.length - (isVarargs ? 1 : 0)}${isVarargs ? "+" : ""}`);
      variants.set(name!, known);
    }
    const found = [...variants.keys()].map((name) => [
      name,
      javaVariants(className, name).map((v) => `${v.isStatic ? "static " : ""}${v.count}${v.isVarargs ? "+" : ""}`).sort(),
    ]);
    expect(found).toEqual([...variants].map(([name, known]) => [name, overloaded.has(name) ? [...known].sort() : []]));
  });
});
