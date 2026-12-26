import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveLocalJdk } from "../../../../tools/java-oracle/oracle-client.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";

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
  "java.lang.Integer": [],
  "java.lang.Long": [],
  "java.lang.Double": [],
  "java.lang.Boolean": [],
  "java.lang.Math": [],
  "java.lang.System": [],
  "java.lang.IO": [],
  "java.lang.StringBuilder": [],
  "java.io.PrintStream": [],
  "java.util.ArrayList": ["java.util.List", "java.util.Collection", "java.util.AbstractCollection"],
  "java.util.HashMap": ["java.util.Map", "java.util.AbstractMap"],
  "java.util.Scanner": [],
};

const simpleName = (className: string): string => className.slice(className.lastIndexOf(".") + 1);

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
    Integer zahl = 5;
    Long grosseZahl = null;
    Double kommazahl = null;
    StringBuilder puffer = new StringBuilder("Baum");
    ArrayList<String> texte = new ArrayList<String>();
    ArrayList<Object> liste = new ArrayList<Object>();
    HashMap<Object, Object> tabelle = new HashMap<Object, Object>();
    Scanner eingabe = new Scanner("Baum");
`;

/** An object of each class that has some here; `Character` and `Boolean` are no types here. */
const RECEIVERS: Readonly<Record<string, string>> = {
  Object: "objekt",
  String: "text",
  Integer: "zahl",
  Long: "grosseZahl",
  Double: "kommazahl",
  StringBuilder: "puffer",
  PrintStream: "System.out",
  ArrayList: "liste",
  HashMap: "tabelle",
  Scanner: "eingabe",
};

/** Arguments per parameter type. Other types get `(Type) null`, which is reported as a missing class. */
const ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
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
  "Integer": ["zahl"],
  "Long": ["grosseZahl"],
  "Double": ["kommazahl"],
  "char[]": ["new char[2]"],
  "int[]": ["new int[2]"],
  "byte[]": ["new byte[2]"],
  "Object[]": ["new Object[2]"],
  "Object...": ["", "text", "1, text"],
  "CharSequence...": ["", "text", "text, text", "puffer"],
  "Collection": ["liste"],
  "Iterable": ["texte"],
  "Map": ["tabelle"],
  "InputStream": ["System.in"],
  "PrintStream": ["System.out"],
  "MethodHandles.Lookup": ["null"],
};

/** Every way to write the arguments of a parameter list. */
function argumentLists(params: readonly string[]): string[] {
  return params
    .reduce<string[][]>(
      (lists, param) =>
        lists.flatMap((list) =>
          (ARGUMENTS[param] ?? [`(${param}) null`]).map((argument) => (argument === "" ? list : [...list, argument])),
        ),
      [[]],
    )
    .map((list) => list.join(", "));
}

type Target = "as declared" | "on the class" | "on an object";

/** Calls of every JDK method, also the wrong way round: object methods on the class and vice versa. */
function callsOfJdkMethods(target: Target) {
  return Object.entries(signatures).flatMap(([className, overloads]) =>
    overloads.flatMap((signature) => {
      const [, isStatic, name, params] = /^(static )?(\w+)\((.*)\)$/.exec(signature)!;
      const isConstructor = name === "new";
      if (target === "on the class" && (isStatic !== undefined || isConstructor)) return [];
      if (target === "on an object" && isStatic === undefined) return [];
      const usesClass = target === "as declared" ? isStatic !== undefined : target === "on the class";
      const receiver = usesClass ? className : RECEIVERS[className];
      if (receiver === undefined && !isConstructor) return [];
      const callee = isConstructor ? `new ${className}` : `${receiver}.${name}`;
      return argumentLists(params === "" ? [] : params!.split(", ")).map((list) => ({
        signature: `${className}: ${signature}`,
        call: `${callee}(${list})`,
      }));
    }),
  );
}

/** Analyzes all calls in one program, one per line, and returns the messages for each. */
function analyzeCalls(target: Target) {
  const calls = callsOfJdkMethods(target);
  const before = `public class Main { public static void main(String[] args) {${VARIABLES}`;
  const { diagnostics } = compileAndRunJavaWithStdlib(
    `${before}\n${calls.map(({ call }) => `${call};`).join("\n")}\n} }`,
  );
  const reports = calls.map((call) => ({ ...call, messages: [] as string[] }));
  const firstLine = before.split("\n").length + 1;
  for (const { code, headline, lineCol } of diagnostics) {
    const report = reports[lineCol.start.line - firstLine];
    if (report === undefined) throw new Error(`Message outside the calls: ${headline}`);
    report.messages.push(`${code} ${headline}`);
  }
  return reports;
}

describe("every public method of the JDK's classes", () => {
  it("works or is reported as missing here, never as a mistake of the learner", () => {
    const reports = analyzeCalls("as declared");
    expect(
      reports.filter(({ messages }) => messages.some((message) => !message.startsWith("J205 "))),
    ).toEqual([]);
    const supported = reports.filter(({ messages }) => messages.length === 0);
    expect(supported.length).toBeGreaterThan(180);
    expect(supported.length).toBeLessThan(reports.length / 2);
  });

  it("is called a static method that does not exist when called on the class instead of an object", () => {
    const isExpected = (className: string, name: string, message: string): boolean =>
      message.startsWith("J205 ") ||
      message.startsWith("J202 Unbekanntes Symbol: Statische Methode ") ||
      // `Integer.toString()`: Java has a static method of that name, which needs a value.
      (message.startsWith("J201 ") &&
        signatures[className]!.some((signature) => signature.startsWith(`static ${name}(`)));
    expect(
      analyzeCalls("on the class").filter(({ signature, messages }) => {
        const [, className, name] = /^(\w+): (\w+)/.exec(signature)!;
        return messages.length === 0 || !messages.every((message) => isExpected(className!, name!, message));
      }),
    ).toEqual([]);
  });

  it("is reported when a static method is called on an object, which only Java allows", () => {
    expect(
      analyzeCalls("on an object").filter(
        ({ messages }) => messages.length === 0 || messages.some((message) => !message.startsWith("J205 ")),
      ),
    ).toEqual([]);
  });

  it.runIf(javapBin !== null)(
    "is in the stored list",
    () => {
      expect(signatures).toEqual(readSignaturesFromJdk(javapBin!));
    },
    60_000,
  );
});
