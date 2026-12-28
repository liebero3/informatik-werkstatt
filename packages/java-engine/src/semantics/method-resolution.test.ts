import { afterEach, describe, expect, it, vi } from "vitest";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";
import { analyzeProgram } from "./index.js";
import { MethodResolver } from "./method-resolution.js";

/** How often checking `source` compares two methods, and how often it needs the classes for that. */
function countComparisons(source: string): { readonly pairs: number; readonly seen: number } {
  const pairs = vi.spyOn(MethodResolver.prototype, "canReplace");
  const seen = vi.spyOn(MethodResolver.prototype, "seenFrom");
  const file = { uri: "ws:///Main.java", source };
  const { diagnostics } = analyzeProgram([...getStdlibSources([file]), file]);
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const counts = { pairs: pairs.mock.calls.length, seen: seen.mock.calls.length };
  vi.restoreAllMocks();
  return counts;
}

const testWith = (calls: number): string => `
  import static org.junit.jupiter.api.Assertions.*;
  import org.junit.jupiter.api.Test;
  import java.util.ArrayList;
  class ListTest {
    @Test void values() {
      ArrayList<Integer> list = new ArrayList<>();
      list.add(5);
      ${"assertEquals(5, list.get(0)); assertEquals(1, list.size());".repeat(calls)}
    }
  }`;

describe("looking for the methods of a call", () => {
  afterEach(() => vi.restoreAllMocks());

  // `assertEquals` has more than fifty variants, and every test program calls it all over.
  it("compares the variants of a method once and not again for each call", () => {
    const few = countComparisons(testWith(1));
    expect(few.pairs).toBeGreaterThan(0);
    // `list.get()` looks for the declaration behind it; the variants of `assertEquals` would be thousands of pairs per call.
    expect(countComparisons(testWith(41)).pairs - few.pairs).toBeLessThanOrEqual(3 * 40);
  });

  it("tells variants like f(int) and f(String) apart without a look at the classes", () => {
    const types = ["int", "long", "double", "char", "boolean", "String", "Integer", "int[]", "String[]", "Object"];
    const variants = types.map((type) => `static void f(${type} a) { } static void f(${type} a, ${type} b) { }`).join(" ");
    const programWith = (methods: string): string => `public class Main { ${methods} public static void main(String[] args) { f(1); f("a", "b"); } }`;
    const plain = countComparisons(programWith("static void f(int a) { } static void f(String a, String b) { }"));
    expect(countComparisons(programWith(variants)).seen).toBe(plain.seen);
  });

  it("finds a private method only from inside of its class, whichever call comes first", () => {
    const inside = 'class Box { private void f(int a) { System.out.print("private "); } public void f(long a) { System.out.print("public "); } void g(Box b) { b.f(1); f(1); } }';
    const outside = "public class Main { public static void main(String[] args) { Box b = new Box(); b.f(1); b.g(b); b.f(2); } }";
    for (const source of [`${inside} ${outside}`, `${outside} ${inside}`]) {
      expect(compileAndRunJavaWithStdlib(source).stdout).toBe("public private private public ");
    }
  });

  it("keeps the methods of a Box<String> and a Box<Integer> apart", () => {
    const source = `
      import java.util.ArrayList;
      interface Source<T> { ArrayList<T> all(); }
      interface Words { ArrayList<String> all(); }
      interface Both<T> extends Source<T> { }
      class Box<T> implements Both<T> { ArrayList<T> all = new ArrayList<>(); public ArrayList<T> all() { return all; } void put(T t) { all.add(t); } void put(T t, int n) { all.add(t); } }
      public class Main { public static void main(String[] args) {
        Box<String> words = new Box<>(); Box<Integer> numbers = new Box<>();
        words.put("a"); numbers.put(7); words.put("b", 1); numbers.put(8, 1);
        Both<String> both = words; Both<Integer> bothNumbers = numbers;
        String word = words.all().get(0) + both.all().get(1).length();
        int number = numbers.all().get(0) + bothNumbers.all().get(1);
        System.out.print(word + number);
      } }`;
    expect(compileAndRunJavaWithStdlib(source).stdout).toBe("a115");
  });
});
