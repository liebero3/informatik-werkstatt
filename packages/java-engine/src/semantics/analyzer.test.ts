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

  it("reports a syntax error without a second message about what follows from it", () => {
    const messages = (...lines: string[]): readonly string[] =>
      analyzeProgram([
        {
          uri: "ws:///Main.java",
          source: `class Main {
            interface Task { void run(); }
            interface Rule { int apply(int n); }
            static void start(Task t) { }
            static int g(int n) { return n; }
            enum Color { RED, BLUE }
            static void f(int x, Color c, Rule rule) {
              ${lines.join("\n")}
            }
          }`,
        },
      ]).diagnostics.map((d) => `${d.lineCol.start.line - 7}: ${d.headline}`);
    const noStatement = ["1: Das ist keine Anweisung."];
    for (const line of [
      "() -> x++;",
      "y -> 5;",
      "Main::g;",
      "x > 0 ? 1 : 2;",
      "x > 0 ? g(1) : g(true);",
      "start(() -> { x > 0 ? 1 : 2; });",
      "start(() -> { y -> 5; });",
    ]) {
      expect(messages(line), line).toEqual(noStatement);
    }
    expect(messages("start(() -> );")).toEqual(["1: Syntaxfehler: Java erwartet hier einen Ausdruck."]);
    expect(messages("rule = n - > n + 1;")).toEqual(["1: Syntaxfehler: Java erwartet hier einen Ausdruck."]);
    expect(messages("start(() -> { x++ });")).toEqual(["1: Hier fehlt ein Semikolon `;`."]);
    expect(messages("switch (c) {", "  case RED: x = 1; break;", "x = 2;", "int y = 3;")).toHaveLength(1);
    expect(messages("int y = 1;", "x < y", "y = 2;")).toEqual(["2: Das ist keine Anweisung."]);
    expect(messages("start(() -> {", "  g(x)", ");", "x = 2;")).toEqual(["2: Hier fehlt ein Semikolon `;`."]);
    // Another line has its own mistake.
    expect(messages("Main::g;", "int y = true;")).toHaveLength(2);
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

  it.each([
    ["Main.<String, Integer>one(null);", 3, "einen Typ"],
    ["Main.<int>one(5);", 3, "Integer"],
    ["Main.<byte>one(null);", 3, "Byte"],
    ["Main.<?>one(null);", 3, "kein '?'"],
    ["Main.<? extends String>one(null);", 3, "kein '?'"],
  ])("explains wrong type arguments of a call: %s", (call, line, hint) => {
    const model = analyzeProgram([
      {
        uri: "ws:///Main.java",
        source: `public class Main { static <T> void one(T x) { }
  public static void main(String[] args) {
    ${call}
  }
}`,
      },
    ]);
    expect(model.diagnostics).toHaveLength(1);
    expect(model.diagnostics[0]!.lineCol.start.line).toBe(line);
    expect(`${model.diagnostics[0]!.headline} ${model.diagnostics[0]!.message}`).toContain(hint);
  });

  it.each([
    [`"hi" instanceof Integer`, "'String' passt nicht zu erwartetem Typ 'Integer'"],
    ["texts instanceof ArrayList<Integer>", "'ArrayList<String>' passt nicht zu erwartetem Typ 'ArrayList<Integer>'"],
    ["object instanceof ArrayList<String>", "ArrayList<String>"],
    ["object instanceof int", "Integer"],
  ])("gives one message for a wrong instanceof: %s", (test, hint) => {
    const model = analyzeProgram([
      { uri: "ws:///ArrayList.java", source: "class ArrayList<T> { }" },
      { uri: "ws:///Main.java", source: `class Main { boolean f(Object object, ArrayList<String> texts) { return ${test}; } }` },
    ]);
    expect(model.diagnostics).toHaveLength(1);
    expect(`${model.diagnostics[0]!.headline} ${model.diagnostics[0]!.message}`).toContain(hint);
  });

  it("knows that null is an object of no type, even one that is unknown at run time", () => {
    const model = analyzeProgram([
      { uri: "ws:///Main.java", source: "class Box<T> { boolean f() { return null instanceof T || null instanceof Box<String>; } }" },
    ]);
    expect(model.diagnostics).toEqual([]);
  });

  it("tells a class with the name of a type parameter from it by the class around it", () => {
    const uses = "Mid.T t = new Mid.T(); Object o = t; if (o instanceof Mid.T) { } Mid.T[] many = { t }; return t.n;";
    const model = analyzeProgram([
      { uri: "ws:///Main.java", source: `class Box<T> { static class Mid { static class T { int n; } } static int f() { ${uses} } int g() { ${uses} } }` },
    ]);
    expect(model.diagnostics).toEqual([]);
  });

  it("names a library class like in Java next to an own class of that name", () => {
    const model = analyzeProgram([
      { uri: "ws:///Main.java", source: "class Comparable { } class Main { String f(boolean b) { return b ? 1 : 'c' + \"\"; } int g(boolean b) { Main m = b ? 1 : \"a\"; return 1; } }" },
    ]);
    expect(model.hasErrors).toBe(true);
    for (const d of model.diagnostics) expect(d.headline + d.message).not.toContain("$");
  });

  it("reports type parameters bounded by each other instead of following them forever", () => {
    const model = analyzeProgram([
      { uri: "ws:///Main.java", source: "class Main<T extends U, U extends T> { void f(U u) { u.g(); int i = u + 1; } }" },
    ]);
    expect(model.diagnostics.filter((d) => d.code === "J210")).not.toHaveLength(0);
  });

  it.each([
    ["class Box<T> { static T value; }", "J202 Der Typparameter 'T' lässt sich hier nicht verwenden."],
    ["class Box<T> { record Part(T value) { } }", "J202 Der Typparameter 'T' lässt sich hier nicht verwenden."],
    ["class Box<T> { class Node { } static void f() { Node n = null; } }", "J202 Die Klasse 'Node' lässt sich in statischem Code nicht verwenden."],
    ["class Box<T> { class Node { } Node[] n = new Node[3]; }", "(Node[]) new Box.Node[...]"],
    ["class Box<T> { class Node { boolean f(Object o) { return o instanceof Node; } } }", "Prüfe nur auf 'Box.Node'."],
    ["class Box<T> { class Node { } Node n; } class Use { void f(Box<String> a, Box<Integer> b) { a.n = b.n; } }", "'Box<Integer>.Node' passt nicht zu erwartetem Typ 'Box<String>.Node'."],
    ["class Box<T> { class Node { } void f(Box<String> b, Node n) { n = b.n; } Node n; }", "'Box<String>.Node' passt nicht zu erwartetem Typ 'Node'."],
    ["class Box<T> { class Node { } Node n; } class Use { void f(Box<?> a, Box<?> b) { a.n = b.n; } }", "Das '?' steht hier für einen bestimmten Typ, den Java nicht kennt."],
    ["class Box<T> { void put(T t) { } } class Use { void f(Box<?> b) { b.put(1); } }", "Sicher passt dazu nur 'null'."],
    ["class Box<T> { static class Node { } Box<String>.Node n; }", "J201 Vor '.Node' passen keine spitzen Klammern."],
    ["class Box<T> { static class Node { } Box<String>.Node n; }", "Schreibe 'Box.Node'."],
    ["class Box<T> { class Node<S> { } } class Use { Box.Node<String> n; }", "J201 'Box' braucht einen Typ in spitzen Klammern, hier steht keiner."],
    ["class Box<T> { class Node<S> { } } class Use { Box<String>.Node n; }", "J201 'Node' braucht einen Typ in spitzen Klammern, hier steht keiner."],
    ["class Box<T> { } class Use { Box<> b; }", "J201 'Box' braucht einen Typ in spitzen Klammern, hier steht keiner."],
    ["class Box<T> { class Node { } } class Use { Object o = new Box<>.Node(); }", "J201 'Box' braucht einen Typ in spitzen Klammern, hier steht keiner."],
    ["class Box<T> { } class Use { Box<Box<>> b; }", "J201 'Box' braucht einen Typ in spitzen Klammern, hier steht keiner."],
  ])("explains what belongs to the objects of a generic class: %s", (source, hint) => {
    const [first, ...others] = analyzeProgram([{ uri: "ws:///Box.java", source }]).diagnostics;
    expect(others).toEqual([]);
    expect(`${first!.code} ${first!.headline} ${first!.message}`).toContain(hint);
  });

  it("rejects a package in a file with methods outside of all classes", () => {
    const model = analyzeProgram(
      [{ uri: "ws:///Main.java", source: "package a;\nvoid main() { IO.println(1); }" }],
      { compilationMode: "compact_source" },
    );
    expect(model.diagnostics.map((d) => d.headline)).toEqual(["'package' geht nur, wenn alles in einer Klasse steht."]);
  });
});
