import { describe, expect, it } from "vitest";
import { listImplementedJavaMethods } from "../semantics/analyzer.js";
import { JavaLanguageService } from "./index.js";

const URI = "ws:///Main.java";
const lsp = new JavaLanguageService();

/** An expression for each receiver of the analyzer's method tables. */
const RECEIVERS: Readonly<Record<string, string>> = {
  "String object": "s",
  "Number object": "nummer",
  "Byte object": "klein",
  "Short object": "kurz",
  "Integer object": "zahl",
  "Long object": "lang",
  "Double object": "komma",
  "Character object": "zeichen",
  "Boolean object": "wahr",
  "Object object": "new Main()",
};

const VALUES: Readonly<Record<string, string>> = {
  byte: "(byte) 1",
  short: "(short) 1",
  int: "1",
  long: "1L",
  double: "1.5",
  char: "'a'",
  boolean: "true",
  String: `"a"`,
  Object: `"a"`,
};

/** Every object has the methods of `Object`, whatever its class. */
const OBJECTS: Readonly<Record<string, string>> = {
  ...RECEIVERS,
  "StringBuilder object": "puffer",
  "ArrayList object": "liste",
  "enum constant": "Farbe.ROT",
};
const METHODS = listImplementedJavaMethods().flatMap((method) =>
  method.receiver === "Object object"
    ? Object.keys(OBJECTS).map((receiver) => ({ ...method, receiver }))
    : [method],
);

const program = (statement: string): string => `public class Main {
  public static void main(String[] args) {
    String s = "Baum"; Integer zahl = 5; Number nummer = 5; Long lang = 5L; Double komma = 1.5;
    Character zeichen = 'a'; Boolean wahr = true; Byte klein = 5; Short kurz = 5;
    StringBuilder puffer = new StringBuilder(); ArrayList<String> liste = new ArrayList<>();
    ${statement}
  }
}
enum Farbe { ROT }`;

/** The editor shows one of several variants that differ only in the kind of number. */
const simplify = (type: string): string =>
  ["byte", "short", "int", "long", "double", "char"].includes(type) ? "number" : type;

describe("editor help for the implemented Java methods", () => {
  it.each(
    METHODS.map((method) => [method.receiver, method.name, method] as const),
  )("%s: %s", (receiver, name, { overloads, minArgs, maxArgs }) => {
    const target = OBJECTS[receiver] ?? receiver;

    const unfinished = program(`${target}.`);
    const completions = lsp.getCompletions(URI, unfinished, unfinished.indexOf(`${target}.`) + target.length + 1);
    expect(completions.map((item) => item.label)).toContain(name);

    const call = program(`${target}.${name}();`);
    const help = lsp.getSignatureHelp(URI, call, call.indexOf(`.${name}(`) + name.length + 2);
    const shown = (help?.signatures ?? []).map((signature) =>
      signature.parameters.map((parameter) => parameter.typeName),
    );
    if (overloads === null) {
      const counts = shown.map((types) => (types.at(-1)?.endsWith("...") ? Infinity : types.length));
      expect(Math.max(...counts)).toBe(maxArgs);
      if (maxArgs === 1) expect(Math.min(...counts)).toBe(minArgs);
      return;
    }
    const variants = (list: readonly (readonly string[])[]): string[] =>
      [...new Set(list.map((types) => types.map(simplify).join(", ")))].sort();
    expect(variants(shown)).toEqual(variants(overloads));

    for (const types of overloads.filter((params) => params.length > 1)) {
      const values = types.map((type) => VALUES[type]!).join(", ");
      const source = program(`${target}.${name}(${values});`);
      const names = help!.signatures
        .find(
          (signature) =>
            signature.parameters.map((p) => simplify(p.typeName)).join() === types.map(simplify).join(),
        )!
        .parameters.map((parameter) => `${parameter.name}:`);
      expect(lsp.getInlayHints(URI, source).map((hint) => hint.label)).toEqual(names);
    }
  });

  it("offers nothing the workshop does not have", () => {
    for (const target of [
      "s", "nummer", "zahl", "lang", "komma", "zeichen", "wahr",
      "Math", "Integer", "Long", "Double", "Character", "Boolean", "String", "System.out", "IO",
    ]) {
      const source = program(`${target}.`);
      const receiver = Object.keys(RECEIVERS).find((key) => RECEIVERS[key] === target) ?? target;
      const known = new Set(
        listImplementedJavaMethods()
          .filter((method) => method.receiver === receiver || (target !== receiver && method.receiver === "Object object"))
          .map((method) => method.name),
      );
      const offered = lsp
        .getCompletions(URI, source, source.indexOf(`    ${target}.`) + 5 + target.length)
        .filter((item) => item.kind === "method")
        .map((item) => item.label);
      expect(offered.length).toBeGreaterThan(0);
      expect(offered.filter((name) => !known.has(name)), target).toEqual([]);
    }
  });
});
