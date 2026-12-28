import { describe, expect, it } from "vitest";
import { analyzeProgram } from "./analyzer.js";

describe("@oide/java-engine/semantics", () => {
  // javac also takes `c.RED` and `h.c.RED`, against JLS §14.11.1: they look like values but Java never reads them.
  it("only allows the name of the enum in front of a constant behind case", () => {
    const codesFor = (label: string): readonly string[] =>
      analyzeProgram([
        {
          uri: "ws:///Main.java",
          source: `
            enum Color { RED, BLUE }
            class Holder { Color c; }
            class Main { void f(Color c, Holder h) { switch (c) { case ${label}: break; case BLUE: } } }
          `,
        },
      ]).diagnostics.map((d) => d.code);
    for (const label of ["RED", "Color.RED", "(Color.RED)"]) expect(codesFor(label), label).toEqual([]);
    for (const label of ["c.RED", "h.c.RED", "Color.BLUE.RED"]) expect(codesFor(label), label).toEqual(["J223"]);
  });

  it("copes with unfinished code", () => {
    const programs = [
      `class Pair<A, B> { A a; B b; }
      class Same<T> extends Pair<T, T> { }
      class Main {
        void main(String[] args) {
          Pair<String, Integer> p = new Pair<>();
          Pair<String, Integer> q = new Pair<String, Integer>();
          var x = args.length > 0 ? p : q;
          var y = switch (args.length) { case 1 -> p; case 2 -> new Same<String>(); default -> new Pair<Object, String>(); };
        }
      }`,
      `sealed interface Shape permits Circle, Square { double area(); }
      record Circle(double r) implements Shape { Circle { if (r < 0) r = 0; } public double area() { return Math.PI * r * r; } }
      non-sealed class Square implements Shape { final int a[] = {1, 2}; public double area() { return a[0] * a[1]; } }
      enum Color { RED(1), BLUE(2); private final int n; Color(int n) { this.n = n; } }
      @Deprecated(since = "1") class Main {
        static <T> void main(final String... args) throws Exception {
          Object o = new int[2][];
          outer: for (int i = 0, j = 3; i < j; i++) { if (o instanceof final Shape s && s.area() > 1) continue outer; }
          switch (Color.RED) { case RED, BLUE: System.out.println(o); break; default: assert false : "x"; }
          int number = switch (Color.RED) { case RED -> 1; case Color.BLUE -> 2; };
          try { synchronized (o) { o.<String>hashCode(); } } catch (Exception | Error e) { } finally { o = null; }
        }
      }`,
    ];
    const analyze = (source: string): unknown => analyzeProgram([{ uri: "ws:///Main.java", source }]);
    for (const program of programs) {
      for (const { 0: token, index } of program.matchAll(/\w+|"\w*"|[^\s\w]/g)) {
        const before = program.slice(0, index);
        const behind = program.slice(index + token.length);
        for (const source of [before + token, before + behind]) {
          expect(() => analyze(source), source).not.toThrow();
        }
      }
      for (const { 0: list, index } of program.matchAll(/<[^<>;()]*>/g)) {
        for (const shorter of ["", "<>", list.replace(/,.*/, ">")]) {
          const source = program.slice(0, index) + shorter + program.slice(index + list.length);
          expect(() => analyze(source), source).not.toThrow();
        }
      }
    }
  }, 30_000);

  it("indexes multi-file classes, inheritance, and method overloads", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Animal.java",
        source: `
          class Animal {
            String name;
            Animal(String name) { this.name = name; }
            String speak() { return name; }
          }
        `,
      },
      {
        uri: "ws:///Main.java",
        source: `
          class Dog extends Animal {
            Dog(String name) { super(name); }
            String speak() { return "Woof " + name; }
          }
          public class Main {
            static int add(int a, int b) { return a + b; }
            static double add(double a, double b) { return a + b; }
            public static void main(String[] args) {
              Animal a = new Dog("Rex");
              var msg = a.speak();
              int s1 = add(1, 2);
              double s2 = add(1, 2.5);
              System.out.println(msg + " " + s1 + " " + s2);
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(false);
    expect(model.diagnostics).toHaveLength(0);
    expect(model.isSubtype("Dog", "Animal")).toBe(true);
    expect(model.isSubtype("Animal", "Dog")).toBe(false);
  });

  it("detects cyclic inheritance via 3-color DFS (J210)", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Cycle.java",
        source: `
          class A extends B {}
          class B extends A {}
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    expect(model.diagnostics.some((d) => d.code === "J210")).toBe(true);
  });

  it("detects duplicate declarations for classes, fields, methods, and locals (J203)", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Dup.java",
        source: `
          class Foo {
            int x;
            int x;
            void bar(int a) {}
            void bar(int b) {}
            void test() {
              int k = 1;
              int k = 2;
            }
          }
          class Foo {}
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    const dups = model.diagnostics.filter((d) => d.category === "DUPLICATE_DECLARATION");
    expect(dups.length).toBeGreaterThanOrEqual(4);
  });

  it("detects missing return on non-void methods (J401)", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Ret.java",
        source: `
          class Main {
            static int abs(int x) {
              if (x < 0) {
                return -x;
              }
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    expect(model.diagnostics.some((d) => d.code === "J401" && d.category === "MISSING_RETURN")).toBe(
      true,
    );
  });

  it("detects final variable mutation (J402)", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Final.java",
        source: `
          class Main {
            public static void main(String[] args) {
              final int limit = 10;
              limit = 20;
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    expect(model.diagnostics.some((d) => d.code === "J402" && d.category === "FINAL_MUTATION")).toBe(
      true,
    );
  });

  it("detects break and continue outside loops (J403)", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Loop.java",
        source: `
          class Main {
            public static void main(String[] args) {
              break;
              continue;
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    const errs = model.diagnostics.filter((d) => d.code === "J403");
    expect(errs).toHaveLength(2);
  });

  it("emits didactic J005 warning for == on String without blocking compilation", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///StrEq.java",
        source: `
          class Main {
            public static void main(String[] args) {
              String a = "hi";
              String b = "hi";
              if (a == b) {
                System.out.println("same");
              }
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(false);
    const j005 = model.diagnostics.find((d) => d.code === "J005");
    expect(j005).toBeDefined();
    expect(j005?.severity).toBe("warning");
    expect(j005?.category).toBe("DIDACTIC_HINT");
    expect(j005?.message).toContain(".equals(");
  });

  it("prevents cascading errors using poison ErrorType", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Poison.java",
        source: `
          class Main {
            public static void main(String[] args) {
              int y = unknownVar + 1;
              System.out.println(y);
            }
          }
        `,
      },
    ]);

    expect(model.hasErrors).toBe(true);
    expect(model.diagnostics).toHaveLength(1);
    expect(model.diagnostics[0]?.category).toBe("UNRESOLVED_SYMBOL");
  });

  it("analyzes JEP-512 compact_source files with void main() and IO.println()", () => {
    const model = analyzeProgram(
      [
        {
          uri: "ws:///Main.java",
          source: `
            int helper(int n) {
              return n * 2;
            }
            void main() {
              IO.println(helper(21));
            }
          `,
        },
      ],
      { compilationMode: "compact_source" },
    );

    expect(model.hasErrors).toBe(false);
    expect(model.classes.has("$CompactMain")).toBe(true);
  });

  it("rejects a package in a file with methods outside of all classes", () => {
    const model = analyzeProgram(
      [{ uri: "ws:///Main.java", source: "package a;\nvoid main() { IO.println(1); }" }],
      { compilationMode: "compact_source" },
    );
    expect(model.diagnostics.map((d) => d.headline)).toEqual(["'package' geht nur, wenn alles in einer Klasse steht."]);
  });
});
