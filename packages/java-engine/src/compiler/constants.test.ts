import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isJavaOracleAvailable, WarmJavaOracle } from "../../../../tools/java-oracle/oracle-client.js";
import { compileAndRunJava } from "./run.js";

/**
 * Uses constant expressions of every kind at every place where it matters that Java knows their
 * value while it compiles (JLS §15.29).
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type ConstantType = "int" | "char" | "long" | "double" | "boolean" | "String";

/** Different values on both sides, one of them negative where the type has negative numbers. */
const LEFT: Readonly<Record<ConstantType, string>> = {
  int: "7", char: "'g'", long: "-9L", double: "1.5", boolean: "true", String: '"a"',
};
const RIGHT: Readonly<Record<ConstantType, string>> = {
  int: "-3", char: "'A'", long: "5L", double: "0.1", boolean: "false", String: '"b"',
};
const WHOLE_NUMBERS = ["int", "char", "long"] as const;
const NUMBERS = [...WHOLE_NUMBERS, "double"] as const;
const TYPES: readonly ConstantType[] = [...NUMBERS, "boolean", "String"];

const promoted = (a: ConstantType, b: ConstantType): ConstantType =>
  a === "double" || b === "double" ? "double" : a === "long" || b === "long" ? "long" : "int";

function allExpressions(): ReadonlyMap<string, ConstantType> {
  const types = new Map<string, ConstantType>();
  const add = (type: ConstantType, ...expressions: readonly string[]): void => {
    for (const expression of expressions) types.set(expression, type);
  };
  for (const a of NUMBERS) {
    for (const b of NUMBERS) {
      for (const op of ["+", "-", "*", "/", "%"]) add(promoted(a, b), `${LEFT[a]} ${op} ${RIGHT[b]}`);
      for (const op of ["<", "<=", ">", ">=", "==", "!="]) add("boolean", `${LEFT[a]} ${op} ${RIGHT[b]}`);
    }
  }
  for (const a of WHOLE_NUMBERS) {
    for (const b of WHOLE_NUMBERS) {
      for (const op of ["&", "|", "^"]) add(promoted(a, b), `${LEFT[a]} ${op} ${RIGHT[b]}`);
      for (const op of ["<<", ">>", ">>>"]) {
        // The Java compiler does not treat this one as a constant.
        if (a !== "long" || b !== "long" || op !== ">>>") add(promoted(a, a), `${LEFT[a]} ${op} ${RIGHT[b]}`);
      }
    }
  }
  for (const op of ["&&", "||", "&", "|", "^", "==", "!="]) add("boolean", `true ${op} false`, `false ${op} (true ${op} true)`);
  for (const type of TYPES) {
    add("String", `"t" + ${RIGHT[type]}`, `${LEFT[type]} + "t"`);
    add(type, LEFT[type], `(${RIGHT[type]})`, `true ? ${LEFT[type]} : ${RIGHT[type]}`, `1 > 2 ? ${LEFT[type]} : ${RIGHT[type]}`);
    if (type !== "String" && type !== "boolean") {
      add(promoted(type, type), `-(${LEFT[type]})`, `+${LEFT[type]}`, `-(-(${RIGHT[type]}))`);
      for (const target of NUMBERS) add(target, `(${target}) ${LEFT[type]}`, `(${target}) (${RIGHT[type]} * 1000)`);
    }
  }
  add("boolean", '"a" == "a"', '"a" + 1 != "a1"', "!true", "!(1 > 2)");
  add("int", "~5", "~'a'", "0x7fffffff + 1", "-2147483648", "-2147483648 / -1", "10 / (1 + 1)", "10 / -2", "206 / 'g'", "10 % TWO", "10 / TWO");
  add("int", "Integer.MAX_VALUE", "Integer.MIN_VALUE - 1", "(int) 1e10", "(int) (0.0 / 0)", "(int) -0.5", "1 << 33", "TWO");
  add("char", "true ? 'a' : 66", "false ? 'a' : 66", "(char) 65", "(char) -1", "(char) 98.6", "LETTER");
  add("long", "~5L", "9223372036854775807L + 1", "-9223372036854775808L", "1L << 65", "-1L >>> 60", "(long) 1e30", "true ? 1 : 2L", "Long.MAX_VALUE");
  add(
    "double", "1.0 / 0", "-1.0 / 0", "0.0 / 0", "-0.0", "0.1 + 0.2", "1e7", "9999999.0", "0.001", "0.0009", "1e21", "4.9E-324", "2e-323",
    "1.7976931348623157E308", "2e23", "100.0", "5.5 % 2", "-5.5 % 2", "1 / 2 + 1 / 2.0", "false ? 1 : 2.0", "HALF", "Math.PI", "9007199254740993L * 1.0",
  );
  add(
    "String", '"a" + 1.5', '"a" + 1.0 / 0', '"a" + (10 / (1 + 1))', '"a" + 1 + 2', '1 + 2 + "a"', '"a" + (1 + 2)', "'a' + 'b' + \"c\"", '"" + \'a\' + 1',
    '"a" + true', '"a" + 1e10', '"a" + 1e-5', '"a" + -0.0', '"a" + 100L', '"a" + (char) 98', "(String) \"a\"", '"\\n" + \'\\t\'', 'true ? "x" + 1 : "y"',
    "TEXT + HALF", "Names.TEXT + TWO",
  );
  return types;
}

const EXPRESSIONS = allExpressions();

const DECLARATIONS = `
class Names {
  static { System.out.print("Names "); }
  static final int TWO = 2; static final char LETTER = 'L'; static final double HALF = 1 / 2.0; static final String TEXT = "te" + "xt";
}
class Base { Base() { System.out.print(text() + " | "); } String text() { return ""; } }
`;

/** Shows what `expression` gives at each place; a class that is initialized too early prints its name. */
function classesFor(expression: string, i: number): string {
  const type = EXPRESSIONS.get(expression)!;
  const canBeLabel = type === "int" || type === "char" || type === "String";
  const label = (constant: string): string => (canBeLabel ? constant : `((${constant}) == (${constant}) ? 1 : 2)`);
  const choice = (constant: string): string =>
    `switch (${canBeLabel ? "same" : "1"}) { case ${label(constant)}: System.out.print("hit | "); break; default: System.out.print("miss | "); }`;
  const own = expression.replace(/(?<![\w.])(?=(?:TWO|LETTER|HALF|TEXT)\b)/g, "Names.");
  return `
class K${i} {
  static { System.out.print("K "); }
  static final ${type} X = ${own};
  static final String S = "<" + (${own});
}
class B${i} extends Base { final ${type} X = ${own}; String text() { return "" + X; } }
class Run${i} {
  static void show(int v) { System.out.print("int " + v + " | "); }
  static void show(long v) { System.out.print("long " + v + " | "); }
  static void show(double v) { System.out.print("double " + v + " | "); }
  static void show(char v) { System.out.print("char " + v + " | "); }
  static void show(boolean v) { System.out.print("boolean " + v + " | "); }
  static void show(Object v) { System.out.print("Object " + v + " | "); }
  static void run(boolean yes) {
    final ${type} local = ${own};
    ${type} same = local;
    show(${own}); show(K${i}.X); show(local); show(new B${i}().X);
    show(("<" + (${own})) == K${i}.S); show(("<" + local) == K${i}.S); show(("<" + same) == K${i}.S); show("<" + K${i}.X == K${i}.S);
    ${choice(own)} ${choice(`K${i}.X`)} ${choice("local")}
    ${type === "boolean" || type === "String" ? "" : `show(yes ? 'a' : ${own}); show(yes ? 'a' : K${i}.X); show(yes ? 'a' : local); show(yes ? 'a' : same);`}
    show(new K${i}() != null);
  }
}`;
}

function programOf(expressions: readonly string[]): string {
  return `${DECLARATIONS}${expressions.map(classesFor).join("")}
public class Main {
  public static void main(String[] args) {
${expressions.map((_, i) => `    Run${i}.run(true); System.out.print("<next>");`).join("\n")}
  }
}
`;
}

/** What Java prints. Java writes the file: `OIDE_UPDATE_JAVA_ORACLE=1 pnpm test constants`. */
const EXPECTED_FILE = join(dirname(fileURLToPath(import.meta.url)), "constants.expected.json");
const IS_UPDATE = process.env.OIDE_UPDATE_JAVA_ORACLE === "1";
const expected: Record<string, string> = IS_UPDATE ? {} : JSON.parse(readFileSync(EXPECTED_FILE, "utf8"));

const CHUNK = 50;
const CHUNKS = Array.from({ length: Math.ceil(EXPRESSIONS.size / CHUNK) }, (_, i) =>
  [...EXPRESSIONS.keys()].slice(i * CHUNK, (i + 1) * CHUNK),
);

describe("constant expressions have the same value everywhere", () => {
  const oracle = isJavaOracleAvailable() ? new WarmJavaOracle() : null;
  beforeAll(() => oracle?.start());
  afterAll(async () => {
    await oracle?.stop();
    if (IS_UPDATE) writeFileSync(EXPECTED_FILE, `${JSON.stringify(expected, null, 1)}\n`);
  });

  for (const chunk of CHUNKS) {
    it(`${chunk[0]!} to ${chunk.at(-1)!}`, async () => {
      const source = programOf(chunk);
      if (oracle !== null) {
        const res = await oracle.runCase({ files: [{ name: "Main.java", source }], release: "21", timeoutMs: 30_000 });
        expect(res.diagnostics).toEqual([]);
        const outputs = res.stdout.split("<next>");
        if (IS_UPDATE) chunk.forEach((expression, i) => (expected[expression] = outputs[i]!));
        else expect(outputs.slice(0, -1)).toEqual(chunk.map((expression) => expected[expression]));
      }
      const res = compileAndRunJava(source);
      expect(res.diagnostics.filter((d) => d.severity === "error").map((d) => [d.headline, source.slice(d.span.from, d.span.to)])).toEqual([]);
      expect(res.stderr).toBe("");
      const outputs = res.stdout.split("<next>");
      const wrong = chunk.flatMap((expression, i) =>
        outputs[i] === expected[expression] ? [] : [{ expression, output: outputs[i], java: expected[expression] }],
      );
      expect(wrong).toEqual([]);
    });
  }
});
