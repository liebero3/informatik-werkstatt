import { StagePrng } from "@oide/stage";
import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { VmTrapKind } from "../vm/index.js";
import { compileAndRunJava } from "./index.js";
import { compileJavaRegex, JavaRegexError, splitJavaString } from "./java-regex.js";

const main = (body: string): string => `public class Main {
  public static void main(String[] args) {
    ${body}
  }
}`;

function output(body: string, options: { randomSeed?: number } = {}): string {
  const res = compileAndRunJava(main(body), options);
  expect(res.diagnostics).toEqual([]);
  expect(res.trap ?? null).toBeNull();
  return res.stdout;
}

const DRAW_FIVE = `for (int i = 0; i < 5; i++) { System.out.println(Math.random()); }`;

describe("Math.random", () => {
  it("draws the same numbers as the random generator of the other languages", () => {
    const prng = new StagePrng(42);
    const expected = Array.from({ length: 5 }, () => prng.nextFloat());
    const drawn = output(DRAW_FIVE, { randomSeed: 42 }).trim().split("\n").map(Number);
    expect(drawn).toEqual(expected);
  });

  it("repeats the sequence for the same seed and changes it for another", () => {
    const first = output(DRAW_FIVE);
    expect(output(DRAW_FIVE)).toBe(first);
    expect(output(DRAW_FIVE, { randomSeed: 7 })).not.toBe(first);
  });

  it("draws the same numbers again after stepping back", () => {
    const res = compileAndRunJava(main(DRAW_FIVE), { debug: true, deltaRingCapacity: 16_384 });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;
    while (vm.stepBack());
    expect(vm.executedSteps).toBe(0);
    vm.runDebug();
    expect(res.runtime!.getStdout()).toBe(res.stdout + res.stdout);
  });
});

describe("Character.toString", () => {
  it("takes a character or its number", () => {
    expect(
      output(`System.out.println(Character.toString('a') + Character.toString('a' + 1) + Character.toString(0x1F600));`),
    ).toBe("ab😀\n");
  });

  it.each(["-1", "0x110000"])("stops for a number without a character: %s", (number) => {
    const res = compileAndRunJava(main(`System.out.println(Character.toString(${number}));`));
    expect(res.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
  });
});

describe("text methods with library and own classes", () => {
  it("joins an ArrayList<String>", () => {
    const res = compileAndRunJavaWithStdlib(`import java.util.ArrayList;
public class Main {
  public static void main(String[] args) {
    ArrayList<String> list = new ArrayList<>();
    System.out.println("[" + String.join(", ", list) + "]");
    list.add("Ahorn");
    list.add(null);
    list.add("Eiche");
    System.out.println(String.join(", ", list));
  }
}`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("[]\nAhorn, null, Eiche\n");
  });

  // The expected output comes from Java 25.
  it("joins own subclasses of ArrayList<String>", () => {
    const res = compileAndRunJavaWithStdlib(`import java.util.ArrayList;
interface Named { }
class Words extends ArrayList<String> { }
class Names extends Words implements Named { }
class Places extends Words implements Named { }
public class Main {
  static <T extends ArrayList<String>> String joined(T list) { return String.join("-", list); }
  static <T> T first(T a, T b) { return a; }
  static Words words(String... all) { Words w = new Words(); for (String s : all) w.add(s); return w; }
  public static void main(String[] args) {
    Words w = words("a", "b", null);
    Names n = new Names();
    n.add("x");
    n.add("y");
    System.out.println(String.join(", ", w) + String.join(", ", n) + String.join(", ", new Words()) + "|");
    System.out.println(joined(w) + joined(n) + String.join("+", first(n, new Places())));
    System.out.println(String.join("/", args.length == 0 ? w : new ArrayList<String>()) + String.join("/", words("c", "d")));
  }
}`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("a, b, nullx, y|\na-b-nullx-yx+y\na/b/nullc/d\n");
  });

  it("uses toString() of own classes in String.format and printf", () => {
    const res = compileAndRunJava(`class Knoten {
  int wert;
  Knoten(int wert) { this.wert = wert; }
  public String toString() { return "K" + wert; }
}
public class Main {
  public static void main(String[] args) {
    System.out.printf("%5s|%-5s|%S%n", new Knoten(1), new Knoten(2), new Knoten(3));
    System.out.println(String.format("%s", (Knoten) null));
  }
}`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("   K1|K2   |K3\nnull\n");
  });

  it("makes a String from a StringBuilder, but not from null", () => {
    const run = (value: string) =>
      compileAndRunJavaWithStdlib(main(`StringBuilder sb = ${value}; System.out.println(new String(sb));`));
    expect(run(`new StringBuilder("Baum")`).stdout).toBe("Baum\n");
    expect(run("null").trap?.kind).toBe(VmTrapKind.NullPointerException);
  });

  it("prints the characters of a char[]", () => {
    expect(
      output(`char[] c = "Baum".toCharArray(); c[0] = 'R'; System.out.println(c);
        System.out.println(new String(c) + String.valueOf(c));`),
    ).toBe("Raum\nRaumRaum\n");
  });
});

describe("regular expressions in split", () => {
  const split = (text: string, pattern: string): readonly string[] =>
    splitJavaString(text, pattern, compileJavaRegex(pattern), 0);

  it("stays fast for patterns that explode in backtracking engines", () => {
    const text = "a".repeat(20_000) + "!";
    for (const pattern of ["(a+)+b", "(a|a)*b", "(a*)*b", "(a|aa)+$"]) {
      expect(split(text, pattern)).toEqual([text]);
    }
  });

  it("stops with a clear message instead of hanging on very large inputs", () => {
    expect(() => split("x".repeat(200_000), ".*?y|x")).toThrow(JavaRegexError);
  });

  it.each([
    ["words", "Baum ist gruen, ".repeat(12_500), "[ ,]+", 37_500],
    ["alternatives", "Eiche und Ahorn; ".repeat(12_000), "\\s*(,|;|und|oder|\\.|!)\\s*", 24_000],
    ["mail addresses", "anna.b@schule.de; ".repeat(11_000), "\\s*[;,]\\s*|@[a-z]+\\.(de|com|org)", 21_999],
    ["counted repetition", "abcdefghij".repeat(20_000), "[a-e]{1,50}", 20_001],
  ])("still splits a text of 200 000 characters: %s", (_name, text, pattern, count) => {
    expect(split(text, pattern)).toHaveLength(count);
  });

  it("refuses patterns that would grow without bound", () => {
    expect(() => compileJavaRegex("((a{1000}){1000}){1000}")).toThrow(JavaRegexError);
  });

  it.each(["(?=a)", "(?<!a)", "(a)\\1", "a++", "(?i)a", "\\X"])(
    "names %s as unsupported",
    (pattern) => {
      let error: unknown;
      try {
        compileJavaRegex(pattern);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(JavaRegexError);
      expect((error as JavaRegexError).kind).toBe("UnsupportedOperationException");
      expect((error as JavaRegexError).message).toContain("Werkstatt");
    },
  );

  it("turns an invalid pattern into a Java exception the program can catch", () => {
    const res = compileAndRunJava(main(`String[] t = "a(b".split("(b");`));
    expect(res.trap?.kind).toBe(VmTrapKind.PatternSyntaxException);
  });
});
