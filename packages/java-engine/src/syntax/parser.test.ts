import { describe, expect, it } from "vitest";
import { anonymizeCstSource } from "./anonymize.js";
import { reconstructText, SyntaxKind, type SyntaxNode } from "./cst.js";
import { parseJava } from "./parser.js";

describe("Java 21 Lossless Green/Red CST Parser", () => {
  it("parses NRW-Abitur generic List & BinarySearchTree programs with 0 diagnostics", () => {
    const src = `package nrw.demo;

import java.util.Objects;

public class BinarySearchTree<T extends ComparableContent<T>> {
    private T content;
    private BinarySearchTree<T> left, right;

    public BinarySearchTree() {
        this.content = null;
    }

    public void insert(T item) {
        if (item == null) {
            return;
        }
        if (content == null) {
            content = item;
            left = new BinarySearchTree<>();
            right = new BinarySearchTree<>();
        } else if (item.isLess(content)) {
            left.insert(item);
        } else if (item.isGreater(content)) {
            right.insert(item);
        }
    }

    public List<List<T>> nestedGenerics(List<? extends T> items) {
        var result = new List<List<T>>();
        for (var x : items) {
            if (x instanceof String s) {
                System.out.println(s);
            }
        }
        return result;
    }
}
`;
    const res = parseJava(src, { uri: "ws:///BinarySearchTree.java" });
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);
    expect(res.root.kind).toBe(SyntaxKind.CompilationUnit);
    expect(res.root.id).toBe(0);
    expect(res.root.hasError).toBe(false);
  });

  it("parses Java 21 records, sealed classes, enums, switch expressions, lambdas, try-with-resources, and contextual identifiers", () => {
    const src = `public sealed interface Shape permits Circle, Rect {
    double area();
}

public record Circle(double radius) implements Shape {
    public double area() {
        return Math.PI * radius * radius;
    }
}

public final class Rect implements Shape {
    private final double w, h;
    public Rect(double w, double h) { this.w = w; this.h = h; }
    public double area() { return w * h; }
}

enum Color {
    RED(255), GREEN(128), BLUE(0);
    final int code;
    Color(int code) { this.code = code; }
}

class Demo {
    void run(Shape s, List<String> names) {
        int record = 0;
        int yield = 1;
        int var = 2;
        String label = switch (s) {
            case Circle c when c.radius() > 0 -> "circle";
            case Rect r -> {
                yield "rect";
            }
            default -> "other";
        };
        names.stream()
            .filter(x -> !x.isEmpty())
            .map(String::toUpperCase)
            .forEach((a) -> System.out.println(a));
        try (var reader = openReader()) {
            int n = (int) (3.5 + record + yield + var);
            System.out.println(label + n);
        } catch (IllegalArgumentException | IllegalStateException ex) {
            throw new RuntimeException(ex);
        } finally {
            System.out.println("done");
        }
    }
}
`;
    const res = parseJava(src, { uri: "ws:///Demo.java" });
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);
    expect(res.root.hasError).toBe(false);
  });

  it("parses JEP 512 compact source files in compact_source mode", () => {
    const src = `int counter = 0;

void main() {
    counter++;
    IO.println("ok: " + counter);
}
`;
    const res = parseJava(src, {
      uri: "ws:///Main.java",
      compilationMode: "compact_source",
    });
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);
    expect(res.root.children().map((c) => c.kind)).toEqual([
      SyntaxKind.FieldDecl,
      SyntaxKind.MethodDecl,
    ]);
  });

  it("recovers from broken student code with German J001/J002 diagnostics and lossless round-trip", () => {
    const missingSemi = `class A {
    void f() {
        int x = 1
        int y = 2;
    }
}`;
    const res1 = parseJava(missingSemi, { uri: "ws:///A.java" });
    expect(reconstructText(res1.root)).toBe(missingSemi);
    const j001 = res1.diagnostics.find((d) => d.code === "J001");
    expect(j001).toBeDefined();
    expect(j001!.headline).toContain("Semikolon");
    expect(j001!.quickFixes.length).toBeGreaterThan(0);

    const unclosedBrace = `class B {
    void g() {
        list.
`;
    const res2 = parseJava(unclosedBrace, { uri: "ws:///B.java" });
    expect(reconstructText(res2.root)).toBe(unclosedBrace);
    expect(res2.diagnostics.some((d) => d.code === "J002")).toBe(true);

    const unclosedStringAndComment = `class C {
    String s = "unterminated
    /* unterminated comment`;
    const res3 = parseJava(unclosedStringAndComment, { uri: "ws:///C.java" });
    expect(reconstructText(res3.root)).toBe(unclosedStringAndComment);
    expect(res3.diagnostics.some((d) => d.code === "J102")).toBe(true);
    expect(res3.diagnostics.some((d) => d.code === "J101")).toBe(true);
  });

  it("assigns deterministic pre-order IDs and accurate trimmed spans in Red-Tree", () => {
    const src = "  class Foo {\n    int x = 1;\n  }\n";
    const res = parseJava(src);
    const ids: number[] = [];
    function walk(node: typeof res.root): void {
      ids.push(node.id);
      for (const child of node.children()) {
        walk(child);
      }
    }
    walk(res.root);
    // Strictly sequential 0, 1, 2, ...
    expect(ids).toEqual(ids.map((_, i) => i));
    const classDecl = res.root.children()[0]!;
    expect(classDecl.kind).toBe(SyntaxKind.ClassDecl);
    expect(classDecl.text()).toBe("class Foo {\n    int x = 1;\n  }");
  });
});

describe("CST Identifier Anonymizer", () => {
  it("strips comments and deterministically renames user identifiers while preserving keywords", () => {
    const src = `// Autor: Max Mustermann
public class PatientenVerwaltung {
    /* Geheime Notiz */
    private int anzahlPatienten = 0;
    public int zaehlePatienten(int bonus) {
        var summe = anzahlPatienten + bonus;
        return summe;
    }
}
`;
    const anon = anonymizeCstSource(src);
    expect(anon).not.toContain("Max Mustermann");
    expect(anon).not.toContain("Geheime Notiz");
    expect(anon).not.toContain("PatientenVerwaltung");
    expect(anon).not.toContain("zaehlePatienten");
    expect(anon).not.toContain("anzahlPatienten");

    // Keywords and contextual `var` preserved
    expect(anon).toContain("public class C0");
    expect(anon).toContain("public int m0(int ");
    expect(anon).toContain("var ");
    expect(anon).toContain("return ");

    // Deterministic across runs
    expect(anonymizeCstSource(src)).toBe(anon);
  });

  it("prevents token merging when stripping block comments without surrounding whitespace", () => {
    const src = "class/*secret*/Foo{int/*name*/x=1;int f(){return/*p*/x;}}";
    const anon = anonymizeCstSource(src);
    expect(anon).not.toContain("secret");
    expect(anon).not.toContain("name");
    expect(anon).not.toContain("classC0");
    expect(anon).not.toContain("intv0");
    expect(anon).not.toContain("returnv0");
    expect(anon).toContain("class C0");
    expect(anon).toContain("int v0=1;");
    expect(anon).toContain("return v0;");
    // Result must still parse with 0 diagnostics
    expect(parseJava(anon).diagnostics).toEqual([]);
  });

  it("preserves contextual keywords by AST slot without flyweight collision on user variables", () => {
    const src = `class T {
    int f(Object o, int when) {
        return switch (o) {
            case String s when(s.isEmpty()) -> foo(when);
            default -> 0;
        };
    }
}`;
    const anon = anonymizeCstSource(src);
    // Keyword `when` in SwitchLabel is preserved, while variable `when` in parameter & call is anonymized
    expect(anon).toMatch(/case v\d+ v\d+ when\(/);
    expect(anon).not.toContain("(when)");
    expect(parseJava(anon).diagnostics).toEqual([]);
  });

  it("scrubs string and text-block literal PII deterministically while preserving standard library imports", () => {
    const src = `package de.schule.maxmustermann;
import java.util.List;
import nrw.BinarySearchTree;
class A {
    String student = "Max Mustermann";
    String again = "Max Mustermann";
    String note = """
        Geheime Klausurantwort von Max Mustermann
        """;
}`;
    const anon = anonymizeCstSource(src);
    expect(anon).not.toContain("Max Mustermann");
    expect(anon).not.toContain("Geheime Klausurantwort");
    expect(anon).not.toContain("maxmustermann");
    expect(anon).toContain('import java.util.List;');
    expect(anon).toContain('import nrw.BinarySearchTree;');
    expect(anon).toContain('"s0"');
    expect(anon).toContain('"""\ns1\n"""');
    expect(parseJava(anon).diagnostics).toEqual([]);
  });
});

describe("PR #11 Reviewer Regression Suite (JLS edge cases)", () => {
  it("parses deeply nested generics with >> and >>> with 0 diagnostics and exact AST kinds", () => {
    const src = `class G {
    void test(Object obj, List<List<List<String>>> xss) {
        Map<String, List<Map<Integer, String>>> m = null;
        List<List<String>> xs = null;
        Map.Entry<String, List<Integer>> e = null;
        A<B<C<D<E>>>> deep = null;
        for (List<List<String>> item : xss) {}
        var casted = (List<List<String>>) obj;
        obj.<List<String>>foo(xs);
        var ref = List<List<String>>::size;
    }
}`;
    const res = parseJava(src);
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);

    // Inspect exact statement kinds inside test() body
    const classBody = res.root.children()[0]!.children().find((c) => c.kind === SyntaxKind.ClassBody)!;
    const methodDecl = classBody.children().find((c) => c.kind === SyntaxKind.MethodDecl)!;
    const block = methodDecl.children().find((c) => c.kind === SyntaxKind.Block)!;
    const stmts = block.children();

    expect(stmts[0]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // Map<..., ...>>> m
    expect(stmts[1]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // List<List<String>> xs (NOT ExprStmt!)
    expect(stmts[2]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // Map.Entry<...> e
    expect(stmts[3]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // A<B<C<D<E>>>> deep
    expect(stmts[4]!.kind).toBe(SyntaxKind.EnhancedForStmt);  // for (List<List<String>> item : xss)
    expect(stmts[5]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // var casted = (List<List<String>>) obj
    expect(stmts[6]!.kind).toBe(SyntaxKind.ExprStmt);         // obj.<List<String>>foo(xs)
    expect(stmts[7]!.kind).toBe(SyntaxKind.LocalVarDeclStmt); // var ref = List<List<String>>::size

    // Verify CastExpr and MethodRefExpr nodes exist inside the AST
    const allKinds = new Set<number>();
    const stack = [block];
    while (stack.length > 0) {
      const n = stack.pop()!;
      allKinds.add(n.kind);
      for (const c of n.children()) stack.push(c);
    }
    expect(allKinds.has(SyntaxKind.CastExpr)).toBe(true);
    expect(allKinds.has(SyntaxKind.MethodRefExpr)).toBe(true);
  });

  it("goes on with the outer type behind >> and >>>", () => {
    const fields = ["Chain<Chain<String>>.Node a;", "List<List<String>>[] b;", "List<Chain<Chain<String>>.Node> c;", "A<B<C<D>>>[][] d;"];
    const { root, diagnostics } = parseJava(`class Main { ${fields.join(" ")} }`);
    expect(diagnostics).toEqual([]);
    const body = root.children()[0]!.children().find((c) => c.kind === SyntaxKind.ClassBody)!;
    const [node, array, inList, rows] = body.children().map((field) => field.children()[0]!);
    const argumentsOf = (type: typeof node): readonly string[] =>
      type!.children().find((c) => c.kind === SyntaxKind.TypeArgumentList)!.children().map((c) => c.text().trim());
    expect(node!.kind).toBe(SyntaxKind.TypeReference);
    expect(node!.tokens().map((t) => t.text)).toEqual(["Chain", ".", "Node"]);
    expect(array!.kind).toBe(SyntaxKind.ArrayType);
    expect(argumentsOf(array!.children()[0])[0]).toMatch(/^List<String>/);
    expect(argumentsOf(inList)).toHaveLength(1);
    expect(inList!.children()[0]!.children()[0]!.tokens().map((t) => t.text)).toEqual(["Chain", ".", "Node"]);
    expect(rows!.children()[0]!.kind).toBe(SyntaxKind.ArrayType);
  });

  it("goes on with the outer list behind >> and >>>", () => {
    const argumentsIn = (type: string): readonly string[] => {
      const { root, diagnostics } = parseJava(`class Main { ${type} a; }`);
      expect(diagnostics, type).toEqual([]);
      const field = root.children()[0]!.children().find((c) => c.kind === SyntaxKind.ClassBody)!.children()[0]!;
      return field.children()[0]!.children().find((c) => c.kind === SyntaxKind.TypeArgumentList)!.children().map((c) => c.text().trim());
    };
    for (const type of ["HashMap<ArrayList<ArrayList<Integer>>, String>", "HashMap<ArrayList<Map.Entry<String, Integer>>, String>", "Map<A<B<C<D>>>, String>"]) {
      const [first, second, ...others] = argumentsIn(type);
      expect([second, others], type).toEqual(["String", []]);
      expect(first).toMatch(/^(ArrayList|A)</);
    }
    expect(argumentsIn("Triple<A<B<C>>, A<B<C<D>>>, A<? extends B<C>>>")).toHaveLength(3);

    for (const params of ["A extends ArrayList<ArrayList<B>>, B extends Number", "A extends B<C<D<E>>>, F", "A extends B<C<D>> & E<C<D>>, F"]) {
      const { root, diagnostics } = parseJava(`class Main<${params}> { <${params}> void f() { } }`);
      expect(diagnostics, params).toEqual([]);
      const list = root.children()[0]!.children().find((c) => c.kind === SyntaxKind.TypeParameterList)!;
      expect(list.children().filter((c) => c.kind === SyntaxKind.TypeParameter), params).toHaveLength(2);
    }
  });

  it("does not leak pendingGtCount across declarations after an extra > in broken code", () => {
    const src = `class Leak {
    List<String>> a;
    List<Integer> b;
}`;
    const res = parseJava(src);
    expect(reconstructText(res.root)).toBe(src);
    // `List<Integer> b;` must still parse cleanly as a FieldDecl
    const classBody = res.root.children()[0]!.children().find((c) => c.kind === SyntaxKind.ClassBody)!;
    const fieldDecls = classBody.children().filter((c) => c.kind === SyntaxKind.FieldDecl);
    expect(fieldDecls.some((f) => f.text().includes("List<Integer> b;"))).toBe(true);
  });

  it("parses switch arrow labels with identifiers, multi-labels, parenthesized constants, and when guards", () => {
    const src = `class Sw {
    String f(Color c, int n, boolean flag) {
        String a = switch (c) {
            case RED -> "r";
            case GREEN, BLUE -> "gb";
            default -> "x";
        };
        String b = switch (n) {
            case (1) -> "a";
            default -> "b";
        };
        int d = switch (c) {
            case RED when flag -> 1;
            default -> 0;
        };
        return a + b + d;
    }
}`;
    const res = parseJava(src);
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);
  });

  it("parses yield statements (identifier, binary expr, parenthesized) without breaking yield variables", () => {
    const src = `class Y {
    int f(int x) {
        int yield = 1;
        yield = 2;
        return switch (x) {
            case 0 -> {
                int res = yield;
                yield res;
            }
            case 1 -> {
                int res = 1;
                yield res + 1;
            }
            default -> {
                yield(1);
            }
        };
    }
}`;
    const res = parseJava(src);
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);

    // Count YieldStmt nodes (must be 3: `yield res;`, `yield res + 1;`, `yield(1);`)
    let yieldCount = 0;
    const stack = [res.root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.kind === SyntaxKind.YieldStmt) yieldCount++;
      for (const c of n.children()) stack.push(c);
    }
    expect(yieldCount).toBe(3);
  });

  it("parses casts to lambda expressions including intersection casts", () => {
    const src = `class C {
    void f() {
        var r = (Runnable) () -> {};
        var fn = (Fn) x -> x + 1;
        var inter = (Serializable & Runnable) () -> {};
    }
}`;
    const res = parseJava(src);
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);

    let castCount = 0;
    let lambdaCount = 0;
    const stack = [res.root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.kind === SyntaxKind.CastExpr) castCount++;
      if (n.kind === SyntaxKind.LambdaExpr) lambdaCount++;
      for (const c of n.children()) stack.push(c);
    }
    expect(castCount).toBe(3);
    expect(lambdaCount).toBe(3);
  });

  it("parses a generic type in front of :: and still compares numbers", () => {
    const src = `class C {
    void f(int a, int b) {
        var k = Map.Entry<String, Integer>::getKey;
        var n = ArrayList<String>::new;
        var i = int[]::new;
        var l = ArrayList<?>[]::new;
        var m = Map.Entry<?, ?>[ ][]::new;
        boolean c = a < b;
    }
}`;
    const res = parseJava(src);
    expect(res.diagnostics).toEqual([]);
    expect(reconstructText(res.root)).toBe(src);
    const references: string[] = [];
    let comparisons = 0;
    const visit = (n: SyntaxNode): void => {
      if (n.kind === SyntaxKind.MethodRefExpr) references.push(n.text().trim());
      if (n.kind === SyntaxKind.BinaryExpr) comparisons++;
      for (const c of n.children()) visit(c);
    };
    visit(res.root);
    expect(references).toEqual(["Map.Entry<String, Integer>::getKey", "ArrayList<String>::new", "int[]::new", "ArrayList<?>[]::new", "Map.Entry<?, ?>[ ][]::new"]);
    expect(comparisons).toBe(1);
  });
});

describe("Error recovery: one correct message instead of a chain of wrong fixes", () => {
  function inMethod(...lines: string[]): string {
    return ["class A {", "    void f(int x, int[] a) {", ...lines.map((l) => `        ${l}`), "    }", "}", ""].join("\n");
  }

  function parse(src: string) {
    const res = parseJava(src);
    expect(reconstructText(res.root)).toBe(src);
    const ids = res.diagnostics.map((d) => d.id);
    expect(new Set(ids).size, `unique ids in:\n${src}`).toBe(ids.length);
    return res;
  }

  function codesAndLines(src: string): string[] {
    return parse(src).diagnostics.map((d) => `${d.code}:${d.lineCol.start.line}`);
  }

  /**
   * Applies the only offered fix again and again until no fix is left. The IDE shows a fix
   * only at a diagnostic it touches, so every fix has to touch its own one.
   */
  function applyFixes(src: string): string {
    let current = src;
    for (let i = 0; i < 10; i++) {
      const { diagnostics } = parse(current);
      for (const d of diagnostics) {
        for (const fix of d.quickFixes) {
          expect(fix.edits.some((e) => e.span.from <= d.span.to && e.span.to >= d.span.from)).toBe(true);
        }
      }
      const fixes = diagnostics.flatMap((d) => d.quickFixes);
      if (fixes.length === 0) return current;
      expect(fixes).toHaveLength(1);
      for (const edit of [...fixes[0]!.edits].sort((a, b) => b.span.from - a.span.from)) {
        current = current.slice(0, edit.span.from) + edit.newText + current.slice(edit.span.to);
      }
    }
    throw new Error(`Fixes do not come to an end:\n${current}`);
  }

  it("reports only the open quote, not what the literal has swallowed", () => {
    expect(codesAndLines(inMethod('String s = "Hallo;', "x = 2;"))).toEqual(["J102:3"]);
    expect(codesAndLines(inMethod('System.out.println("Hallo);', "x = 2;"))).toEqual(["J102:3"]);
    expect(codesAndLines(inMethod("char c = 'a;", "x = 2;"))).toEqual(["J103:3"]);
    // Swallowed braces make the structure of the rest unknown
    expect(codesAndLines(inMethod('if (s.equals("a)) {', "x = 2;", "}", "x = 3;"))).toEqual(["J102:3"]);
    expect(codesAndLines('class A {\n  void f() { g("a); }\n  void h() { }\n}\n')).toEqual(["J102:2"]);
    expect(codesAndLines("class A {\n  void f() {\n    g(); /* offen\n  }\n}\n")).toEqual(["J101:3"]);
    // Typographic quotes only offer their own replacement
    expect(codesAndLines(inMethod("System.out.println(„Hallo, wie geht es?“);", "x = 2;"))).toEqual(["J019:3", "J019:3"]);
  });

  it("reports only the open quote if the line has more than one literal", () => {
    for (const [line, code] of [
      ['System.out.println("Hallo + "Welt");', "J102"],
      ['String s = "Hallo + "Welt";', "J102"],
      ['g("a, "b", "c");', "J102"],
      ['System.out.println(Hallo Welt");', "J102"],
      ["char a = 'x, b = 'y';", "J103"],
      ['System.out.println("Hallo“ + "Welt");', "J102"],
      ['System.out.println("a {" + "b);', "J102"],
    ] as const) {
      expect(codesAndLines(inMethod(line, "x = 2;")), line).toEqual([`${code}:3`]);
    }
    // The open quote is not the last one of the line, so the braces behind it are in the wrong literal
    for (const line of ['if (s.equals("a) && t.equals("b")) {', 'if (s.equals("a) { String t = "b";']) {
      expect(codesAndLines(inMethod(line, "x = 2;", "}", "x = 3;")), line).toEqual(["J102:3"]);
    }
    expect(codesAndLines(inMethod('if (s.equals(„a")) { t = „b";', "x = 2;", "}"))).toEqual(["J019:3"]);
    // Text of an open string that looks like a block does not affect the method in front of it
    const next = 'class A {\n  void a() {\n    x = 1;\n\n  void b() {\n    g("a + "{");\n  }\n}\n';
    expect(codesAndLines(next)).toEqual(["J102:6", "J002:3"]);
  });

  it("keeps looking for errors behind a closed literal of the other kind", () => {
    expect(codesAndLines(inMethod(`if (x == '{') { String s = "Hallo;`, "}", "x = 1", "x = 2;"))).toEqual([
      "J102:3",
      "J001:5",
    ]);
  });

  it("recognizes the end of a line inside a comment", () => {
    const [diag, ...rest] = parse(inMethod("g(x /* eins", "zwei */ x = 4;")).diagnostics;
    expect(rest).toEqual([]);
    expect(diag!.message).toBe("Hier wird ein `)` erwartet.");
    expect(diag!.lineCol.end.line).toBe(3);
    expect(codesAndLines(inMethod("x = 1 /* eins", 'zwei */ String s = "Hallo;'))).toEqual(["J102:4", "J001:3"]);
  });

  it("reports a missing } although the line in front of it or behind it is damaged", () => {
    const a = "class A {\n  void a() {\n    x = 1;\n";
    expect(codesAndLines(`${a}  void b() { g("a);\n  }\n}\n`)).toEqual(["J102:4", "J002:3"]);
    expect(codesAndLines(`${a}    s = "a;\n  void b() {\n  }\n}\n`)).toEqual(["J102:4", "J002:4"]);
  });

  it("does not count braces inside typographic quotes", () => {
    for (const text of ["„Hallo { welt“", "„Hallo } welt“", "‚{‘", "“a” + “{”"]) {
      expect(new Set(codesAndLines(inMethod(`String s = ${text};`, "x = 2;"))), text).toEqual(new Set(["J019:3"]));
    }
    // An apostrophe does not end the double quotes
    for (const text of ["„It’s ok“", "„It’s { ok“", "„It’s } ok“", "‚a“ { ’"]) {
      expect(new Set(codesAndLines(inMethod(`String s = ${text};`, "x = 2;"))), text).toEqual(new Set(["J019:3"]));
    }
    expect(codesAndLines(inMethod("String s = „It’s ok“; if (x > 1) {", "x = 2", "}")).at(-1)).toBe("J001:4");
    // Methods in front of the text are not affected either
    for (const text of ["„Hallo { welt“", "„Hallo } welt“"]) {
      const b = `    static void b() {\n        String s = ${text};\n    }\n}\n`;
      const missing = parse(`class A {\n    static void a() {\n        int x = 1;\n\n${b}`).diagnostics;
      expect(missing.filter((d) => d.code !== "J019").map((d) => `${d.code}:${d.lineCol.start.line}`), text).toEqual(["J002:3"]);
      const surplus = parse(`class A {\n    static void a() {\n        private int x = 1;\n    }\n${b}`).diagnostics;
      expect(surplus.filter((d) => d.code !== "J019").map((d) => `${d.code}:${d.lineCol.start.line}`), text).toEqual(["J110:3"]);
    }
    // A brace behind the closing quote is real, so errors further down are still found
    expect(codesAndLines(inMethod("if (s.equals(„a“)) {", "x = 2", "}"))).toEqual(["J019:3", "J019:3", "J001:4"]);
    expect(codesAndLines("class A {\n  void f() {\n    g(„a“); }\n  void h() {\n    x = 2\n  }\n}\n")).toEqual([
      "J019:3",
      "J019:3",
      "J001:5",
    ]);
  });

  it("does not let an open literal or comment change the messages of methods in front of it", () => {
    for (const open of [
      "/* offen",
      "/* if (x) {",
      'String s = """\n        offen',
      'String s = """\n        {',
      'String s = "}" /* offen',
      'String s = """\n        {\n        """ /* offen',
      'String s = "hi }',
      'String s = "hi {',
      'g("a); }',
    ]) {
      const b = `  void b() {\n    ${open}\n  }\n}\n`;
      const linesBefore = (src: string) => codesAndLines(src).filter((l) => !/^J10[12]/.test(l));
      expect(linesBefore(`class A {\n  void a() {\n    private int x = 1;\n  }\n${b}`), open).toEqual(["J110:3"]);
      const missingEnd = `class A {\n  void a() {\n    x = 1;\n\n${b}`;
      // With an open `{` it is unclear whether a `{` or `}` is missing at all
      if (open.endsWith("{")) continue;
      if (!open.endsWith("}")) expect(linesBefore(missingEnd), open).toEqual(["J002:3"]);
      expect(linesBefore(`class A {\n  void a()\n    int x = 1;\n  }\n${b}`), open).toEqual(["J002:2"]);
    }
  });

  it("reports an error at the end of a line in front of a damaged one", () => {
    expect(codesAndLines(inMethod("x = 1", "„Hallo“;"))).toEqual(["J019:4", "J019:4", "J001:3"]);
    expect(codesAndLines(inMethod("g(x", '"Hallo;'))).toEqual(["J102:4", "J002:3"]);
    // A string that continues on the next line is one error, not two
    expect(codesAndLines(inMethod('g("a"', '    "b");'))).toEqual(["J002:3"]);
  });

  it("reports a missing > at the end of the line it belongs to", () => {
    for (const src of ["class A { List<String", "class A { <U", "class A {\n  void f() {\n    var m = new ArrayList<"]) {
      expect(parse(src).diagnostics.at(-1)!.message, src).toContain("`>`");
    }
    expect(codesAndLines("class A {\n  List<String\n  int x = 1;\n}\n")[0]).toBe("J002:2");
  });

  it("still reports independent errors on other lines", () => {
    expect(codesAndLines(inMethod('String s = "Hallo;', "x = 2", "x = 3;"))).toEqual(["J102:3", "J001:4"]);
  });

  it("reports only the missing } in front of the next method and inserts it on its own line", () => {
    const src = `public class Main {
    static void a() {
        int x = 1; // eins
{{}}
    /** Zwei. */
    static void b() {
        int y = 2;
    }

    public static void main(String[] args) {
        a();
    }
}
`;
    const broken = src.replace("{{}}", "");
    const [diag, ...rest] = parse(broken).diagnostics;
    expect(rest).toEqual([]);
    expect(diag!.code).toBe("J002");
    expect(diag!.lineCol.start.line).toBe(3);
    expect(diag!.message).toBe("Hier wird ein `}` erwartet, stattdessen wurde `static` gefunden.");
    expect(applyFixes(broken)).toBe(src.replace("{{}}", "    }\n"));
    const classBody = parse(broken).root.children()[0]!.children().at(-1)!;
    expect(classBody.children().map((c) => c.kind)).toEqual([
      SyntaxKind.MethodDecl,
      SyntaxKind.MethodDecl,
      SyntaxKind.MethodDecl,
    ]);
  });

  it("recognizes methods without modifiers and closes nested blocks one by one", () => {
    const src = "class A {\n    void a() {\n        if (true) {\n            g();\n\n    int b(int z) {\n        return z;\n    }\n}\n";
    expect(codesAndLines(src)).toEqual(["J002:4"]);
    expect(applyFixes(src)).toBe(
      "class A {\n    void a() {\n        if (true) {\n            g();\n        }\n    }\n\n    int b(int z) {\n        return z;\n    }\n}\n",
    );
  });

  it("accepts local records and does not end a method in front of them (JLS 14.3)", () => {
    for (const mode of ["standard", "compact_source"] as const) {
      const src = inMethod("record P(int a, int b) {}", "record Q<T>(T a) { int g() { return 1; } }", "x = 1;");
      expect(parseJava(src, { compilationMode: mode }).diagnostics).toEqual([]);
    }
    const src = "class A {\n    void a() {\n        g();\n        record P(int a, int b) {}\n        g();\n\n    void b() {\n    }\n}\n";
    expect(codesAndLines(src)).toEqual(["J002:5"]);
    expect(applyFixes(src)).toBe(src.replace("g();\n\n", "g();\n    }\n\n"));
    // A modifier that is only allowed in a class still makes it a misplaced member
    expect(codesAndLines(inMethod("private record P(int a) {}", "x = 1;"))).toEqual(["J110:3"]);
  });

  it("closes a method in front of an abstract method or a constructor without modifiers", () => {
    for (const member of [
      "abstract int f();",
      "A(int y) {\n    }",
      "A() {\n    }",
      "A(int y) throws E {\n    }",
      '@SuppressWarnings({"a", "b"})\n    void b() {\n    }',
    ]) {
      const src = `abstract class A {\n    void a() {\n        int x = 3;\n\n    ${member}\n}\n`;
      expect(codesAndLines(src), member).toEqual(["J002:3"]);
      expect(applyFixes(src), member).toBe(src.replace("3;\n", "3;\n    }\n"));
    }
    expect(codesAndLines(inMethod("A(int y) {", "}", "x = 1;"))).toEqual(["J110:3"]);
    expect(codesAndLines(inMethod("abstract int g();", "x = 1;"))).toEqual(["J110:3"]);
  });

  it("closes a method in front of a default method or a method with varargs", () => {
    const members = [
      "default void b() {",
      "default int b(int y) {",
      "int sum(int... nums) {",
      "A(final int... nums) {",
      "String join(String[]... parts) {",
    ];
    for (const member of members) {
      const src = `interface A {\n    default void a() {\n        int x = 3;\n\n    ${member}\n        g();\n    }\n}\n`;
      expect(codesAndLines(src), member).toEqual(["J002:3"]);
      expect(applyFixes(src), member).toBe(src.replace("3;\n", "3;\n    }\n"));
    }
    // `default` still belongs to a switch
    const src = "class A {\n    void a(int x) {\n        switch (x) {\n            case 1: g(); break;\n            default: h();\n        }\n\n    void b() {\n    }\n}\n";
    expect(codesAndLines(src)).toEqual(["J002:6"]);
    expect(codesAndLines(src.replace("default:", "default ->").replace("1: g(); break;", "1 -> g();"))).toEqual(["J002:6"]);
  });

  it("does not mistake calls for member declarations", () => {
    expect(codesAndLines(inMethod("x = switch (x) { default: yield g(); };"))).toEqual([]);
    for (const line of ["retrun g();", "While (x < 3) {", "A(x) {"]) {
      // At least one `}` is missing, but not in front of the line
      const src = `class A {\n    void f(int x) {\n        ${line}\n        x = 1;\n    }\n`;
      const headlines = parse(src).diagnostics.map((d) => d.headline);
      expect(headlines, line).not.toContain("Diese Deklaration darf nicht innerhalb einer Methode stehen.");
      expect(codesAndLines(src), line).not.toContain("J002:2");
    }
  });

  it("closes the block of an if in front of its else", () => {
    const lines = ["if (x > 1) {", "    x = 2;", "else if (x < 1) {", "    x = 3;", "} else {", "    x = 4;", "}"];
    const src = inMethod(...lines);
    expect(codesAndLines(src)).toEqual(["J002:4"]);
    expect(applyFixes(src)).toBe(inMethod(...lines.slice(0, 2), "}", ...lines.slice(2)));

    expect(applyFixes(inMethod("if (x > 1) { x = 2; else { x = 3; }"))).toBe(
      inMethod("if (x > 1) { x = 2; } else { x = 3; }"),
    );
    // The inner `else` belongs to the inner `if`
    expect(applyFixes(inMethod("if (x > 1) {", "    if (x > 2) x = 2; else x = 3;", "else {", "    x = 4;", "}"))).toBe(
      inMethod("if (x > 1) {", "    if (x > 2) x = 2; else x = 3;", "}", "else {", "    x = 4;", "}"),
    );
  });

  it("closes open bodies at the end of the file on their own, indented lines", () => {
    expect(applyFixes("class A {\n\tvoid f() {\n\t\tg();\n")).toBe("class A {\n\tvoid f() {\n\t\tg();\n\t}\n}\n");
    expect(applyFixes("class A {\n    void f() {\n    }")).toBe("class A {\n    void f() {\n    }\n}");
  });

  it("asks for a missing ) or ] before the } at the same place", () => {
    const start = "class A {\n    void f(int x, int[] a) {\n        ";
    for (const [line, fixed] of [["g(x", "g(x);"], ["int y = a[0", "int y = a[0];"], ["while (x > g(1", undefined]] as const) {
      const { diagnostics } = parse(start + line);
      expect(diagnostics.map((d) => d.code), line).toEqual(["J002"]);
      if (fixed !== undefined) expect(applyFixes(start + line), line).toBe(`${start}${fixed}\n    }\n}`);
    }
    const next = `${start}g(x\n\n    static void b() {\n    }\n}\n`;
    expect(applyFixes(next)).toBe(next.replace("g(x\n", "g(x);\n    }\n"));
  });

  it("reports a } missing in an array initializer only there", () => {
    const start = "class A {\n    void a() {\n        int[] arr = {1, 2, 3;\n";
    expect(codesAndLines(`${start}        private int x = 1;\n    }\n    void b() {\n    }\n}\n`)).toEqual(["J002:3", "J110:4"]);
    expect(codesAndLines(`${start}    }\n    void b()\n        int y = 2;\n    }\n}\n`)).toEqual(["J002:3", "J002:5"]);
    expect(applyFixes(`${start}    }\n}\n`)).toBe(`${start.replace("3;", "3};")}    }\n}\n`);
  });

  it("explains a method inside a method when no } is missing", () => {
    const src = inMethod("static int g(int a) {", "    return a;", "}", "x = g(1);");
    const { diagnostics } = parse(src);
    expect(diagnostics.map((d) => d.headline)).toEqual([
      "Diese Deklaration darf nicht innerhalb einer Methode stehen.",
    ]);
    expect(diagnostics[0]!.quickFixes).toEqual([]);
    expect(codesAndLines(inMethod("private int y = 1;", "y = 2;"))).toEqual(["J110:3"]);
  });

  it("reports a missing { or a surplus } once", () => {
    expect(codesAndLines("class A {\n  void a()\n    int x = 1;\n    x = 2;\n  }\n  void b() {\n  }\n}\n")).toEqual(["J002:2"]);
    expect(codesAndLines("class A\n  void a() {\n  }\n  void b() {\n  }\n}\n")).toEqual(["J002:1"]);
    expect(codesAndLines("class A {\n  void a() {\n  }\n  }\n  void b() {\n    g();\n  }\n}\n")).toEqual(["J110:5"]);
  });

  it("asks for the ; of a method that has no body", () => {
    for (const [head, member] of [
      ["abstract class A", "abstract void a()"],
      ["class A", "native void a()"],
      ["interface A", "void a()"],
    ]) {
      const rest = "  static void b() {\n    int x = 1;\n  }\n";
      expect(codesAndLines(`${head} {\n  ${member}\n${rest}  }\n}\n`), head).toEqual(["J001:2", "J110:7"]);
      expect(codesAndLines(`${head} {\n  ${member}\n${rest.replace("int", "/* } int")}}\n`), head).toEqual(["J101:4", "J001:2"]);
    }
    expect(codesAndLines("interface A {\n  default void a()\n    int x = 1;\n  }\n  void b();\n}\n")).toEqual(["J002:2"]);
    // An anonymous class inside an interface is a class again
    expect(
      codesAndLines("interface A {\n  A a = new A() {\n    void a()\n      int x = 1;\n    }\n  };\n  void b();\n}\n"),
    ).toEqual(["J002:3"]);
  });

  it("still reports a surplus } behind a class with a misspelled word in front of it", () => {
    const rest = "A {\n  void a() { }\n}\n}\nvoid b() { }\n";
    for (const start of ["pubic class", "pubic final class", "pubic interface", "pubic record", "pubic enum"]) {
      const body = start.endsWith("record") ? rest.replace("A", "A(int x)") : start.endsWith("enum") ? rest.replace("{", "{ X;") : rest;
      const src = `${start} ${start.endsWith("interface") ? body.replace("() { }", "();") : body}`;
      expect(codesAndLines(src), start).toEqual(["J110:1", "J110:4"]);
    }
  });

  it("still reports a surplus } if the first line lacks its ;", () => {
    const src = "import java.util.List\nvoid a() {}\nclass A {\n  void f() {}\n  }\n  void g() {}\n}\n";
    expect(codesAndLines(src)).toEqual(["J001:1", "J110:6"]);
  });

  it("reports surplus code behind the outer class although an inner class lacks its {", () => {
    const inner = "    void f() {\n    }\n  void g() {\n  }\n}\nfoo bar\n";
    expect(codesAndLines(`class A {\n  class I\n${inner}`)).toEqual(["J002:2", "J110:8"]);
    expect(codesAndLines("class A\n  void f() {\n  }\nfoo bar\n")).toEqual(["J002:1"]);
    expect(codesAndLines("class A {\n  enum E\n  void g() {\n  }\n}\nfoo bar\n")).toEqual(["J002:2", "J110:6"]);
  });

  it("does not take the next line for the value of a return or the label of a break", () => {
    for (const statement of ["return", "break", "continue"]) {
      for (const member of ["static void b() {", "void b() {", "String b() {", "int b(int y) {", "A(int y) {"]) {
        const src = `class A {\n    void a() {\n        ${statement}\n\n    ${member}\n    }\n}\n`;
        expect(codesAndLines(src), `${statement} ${member}`).toEqual(["J001:3"]);
        expect(applyFixes(src), `${statement} ${member}`).toBe(src.replace(`${statement}\n`, `${statement};\n    }\n`));
      }
      for (const next of ["if (x > 1) g();", "int y = 1;", "String s = null;", "static int g(int y) { return 1; }"]) {
        expect(codesAndLines(inMethod(statement, next))[0], `${statement} ${next}`).toBe("J001:3");
      }
      expect(codesAndLines(inMethod(`if (x > 1) { ${statement}`, "else { x = 1; }")), statement).toEqual(["J001:3"]);
      expect(codesAndLines(inMethod("switch (x) {", `case 1: ${statement}`, "case 2: g();", "}")), statement).toEqual(["J001:4"]);
    }
    expect(codesAndLines(inMethod("return", "    x;"))).toEqual([]);
    expect(codesAndLines(inMethod("return", "    switch (x) { default -> 1; };"))).toEqual([]);
    expect(codesAndLines(inMethod("break", "    outer;"))).toEqual([]);
    expect(codesAndLines(inMethod("break", "x = 1;"))).toEqual(["J001:3"]);
  });

  it("keeps the start of the next statement if an expression is missing in front of it", () => {
    for (const start of ["x =", "throw", "x = 1 +"]) {
      expect(codesAndLines(inMethod(start, "if (x > 1) { x = 2; }", "x = 3;")), start).toEqual(["J110:4"]);
      const src = `class A {\n    void a() {\n        ${start}\n\n    static void b() {\n    }\n}\n`;
      const { diagnostics } = parse(src);
      expect(diagnostics.map((d) => d.code), start).toEqual(["J110", "J002"]);
      expect(diagnostics[1]!.quickFixes[0]!.edits[0], start).toMatchObject({ newText: "\n    }" });
    }
  });

  it("keeps a declaration behind a missing expression in one piece", () => {
    for (const start of ["x =", "int y =", "x = 1 +", "throw", "g(x,"]) {
      for (const next of ["int z = 2;", 'String s = "a";', "final int z = 2;", "List<String> l = null;", "int[] b = a;"]) {
        const { diagnostics } = parse(inMethod(start, next, "x = 3;"));
        expect(diagnostics.map((d) => `${d.code}:${d.lineCol.start.line}`), `${start} ${next}`).toEqual(["J110:4"]);
        expect(diagnostics[0]!.quickFixes, `${start} ${next}`).toEqual([]);
      }
    }
    // The value on its own line is not the type of the line behind it
    for (const start of ["x =", "return"]) {
      const src = inMethod(start, "    y", "z = 2;");
      expect(applyFixes(src), start).toBe(src.replace("    y", "    y;"));
    }
  });

  it("does not let a missing expression swallow the next method or branch on the same line", () => {
    expect(applyFixes("class A { void a() { return static void b() { } }")).toBe(
      "class A { void a() { return; } static void b() { } }",
    );
    expect(applyFixes(inMethod("if (x > 1) { return else { x = 3; }"))).toBe(
      inMethod("if (x > 1) { return; } else { x = 3; }"),
    );
    expect(applyFixes(inMethod("if (x > 1) return else x = 3;"))).toBe(inMethod("if (x > 1) return; else x = 3;"));
    for (const label of ["case 2:", "default:"]) {
      expect(applyFixes(inMethod(`switch (x) { case 1: return ${label} g(); }`)), label).toBe(
        inMethod(`switch (x) { case 1: return; ${label} g(); }`),
      );
    }
    for (const start of ["int x =", "throw", "x = 1 +"]) {
      const { diagnostics } = parse(`class A { void a() { ${start} static void b() { } }`);
      expect(diagnostics.map((d) => d.code), start).toEqual(["J110", "J002"]);
      expect(diagnostics[1]!.quickFixes[0]!.edits[0]!.span.from, start).toBe(21 + start.length);
    }
  });

  it("closes a default method in front of an interface method without a body", () => {
    for (const member of ["int b();", "String b();", "String b(int y);", "List<String> b();", "int[] b() throws E;"]) {
      const src = `interface A {\n    default void a() {\n        int x = 3;\n\n    ${member}\n}\n`;
      expect(codesAndLines(src), member).toEqual(["J002:3"]);
      expect(applyFixes(src), member).toBe(src.replace("3;\n", "3;\n    }\n"));
    }
    // Statements that look similar do not end the method
    for (const line of ["retrun g();", "A();", "x = switch (x) { default: yield g(); };"]) {
      const src = `interface A {\n  default void a(int x) {\n    ${line}\n    x = 1;\n`;
      expect(codesAndLines(src), line).not.toContain("J002:2");
      expect(parse(`${src}  }\n}\n`).diagnostics.map((d) => d.headline), line).not.toContain(
        "Diese Deklaration darf nicht innerhalb einer Methode stehen.",
      );
    }
  });

  it("closes a method in front of a generic method or constructor", () => {
    for (const member of [
      "<U> List<U> b(List<U> l) {",
      "<U, V extends Comparable<V>> void b() {",
      "<U extends A & I<List<U>>> A(U u) {",
      "public <U> U b() {",
    ]) {
      const src = `class A {\n    void a() {\n        int x = 3;\n\n    ${member}\n    }\n}\n`;
      expect(codesAndLines(src), member).toEqual(["J002:3"]);
      expect(applyFixes(src), member).toBe(src.replace("3;\n", "3;\n    }\n"));
    }
  });

  it("asks for the ; of an interface method in front of a default method", () => {
    const src = "interface A {\n    void a()\n    default int b() {\n        return 1;\n    }\n}\n";
    expect(codesAndLines(src)).toEqual(["J001:2"]);
    expect(applyFixes(src)).toBe(src.replace("a()", "a();"));
    expect(codesAndLines("@interface A {\n  int a() default 1;\n  String b() default \"x\";\n}\n")).toEqual([]);
  });

  it("does not take a parameter list on its own line for a declaration", () => {
    expect(codesAndLines(inMethod("g(", "    int x);", "x = 2;"))).toEqual(["J002:4"]);
    expect(codesAndLines(inMethod("x =", "int b, c;"))).toEqual(["J110:4"]);
  });

  it("accepts valid programs wherever their lines are broken", () => {
    const src = `interface A {
      static int g(boolean p, boolean q) { return 1; }
      <U, V extends Comparable<V>> void gen(Map<U, V> m) throws E;
      static <T extends Comparable<? super T>> T largest(ArrayList<? extends T> list) {
        T max = list.get(0);
        for (T t : list) if (t.compareTo(max) > 0) max = t;
        for (Map.Entry<String, List<Integer>> e : m.entrySet()) { for (int i : e.getValue()) sum += i; }
        list.sort((a, b) -> b.compareTo(a)); list.forEach(x -> { if (x == null) return; f.accept(x); });
        Function<Integer, Function<Integer, Integer>> add = a -> b -> a + b; int c = add.apply(1).apply(2);
        list.sort(Comparator.comparing((T t) -> t.id()).thenComparing(Map.Entry<String, Integer>::getKey).reversed());
        Supplier<Runnable> s = () -> () -> { }; run((Runnable & Tag) () -> x++, String[]::new, a < b, (final int i) -> i);
        return A.<T>pick(max, list.isEmpty() ? null : max);
      }
      String s(int a);
      default int f(int x, int a, int b, int c, int[] d) {
        g(a < b, c > d[0]); g(a < b, c > x + 1); g(a < b, c > x, a); g(a < b, c > x && a > b);
        g(a < b, c > (x)); g(a < b, c > x);
        boolean[] arr = { a < b, c > x }; boolean[] more = new boolean[] { a < b, c > x, a > b };
        Map<String, List<int[]>> m = new HashMap<>(), n; final int y = (int) x, z = -a;
        Runnable r = () -> { }; Supplier<List<A>> t = ArrayList<A>::new; f = (int p, final A q) -> p; h = (p, q) -> { return p; };
        outer: for (int i = 0, j = 1; i < b; i++, j--) { if (i > 2) continue outer; else if (i > 3) break outer; else break; }
        for (final String e : m.keySet()) { synchronized (this) { assert a < b : "x" + e; } }
        do { x--; } while (x > 0);
        try (A q = o(); q) { throw new E(a < b, c > x); } catch (E | F e) { x = 1; } finally { x++; }
        record P(int a, int b) { P { } } enum F { X, Y(1) { void f() { } }; F(int... i) { } } class C extends B<A> implements I, J { C() { super(); } }
        switch (x) { case 1, 2: g(a < b, c > x); break; case 3: { return a; } default: x = 2; }
        int k = switch (o) { case String w when w.length() > 1 -> 1; case null, default -> { yield g(a < b, c > x); } };
        int l = switch (x) { default: yield g(a < b, c > x); }; l = switch (x) { case RED when b > 1 -> 1; default -> 0; };
        x = a > b ? c : o instanceof String q ? q.length() : int.class.hashCode() + new A() { void b() { } }.x + o.new I().y;
        A[] v = { new A(1), null }, w[] = { };
        return a < b ? x : g(a < b, c > x);
      }
    }`;
    const tokens = parse(src).tokens.map((t) => t.text);
    for (const separator of [" ", "\n"]) {
      const { diagnostics } = parse(tokens.join(separator));
      expect(diagnostics.map((d) => `${d.lineCol.start.line}: ${d.headline}`)).toEqual([]);
    }
    // Every place gets a line break once. Several distant ones at a time save parses.
    const distance = Math.ceil(tokens.length / 5);
    for (let i = 0; i < distance; i++) {
      const broken = tokens.map((t, k) => (k % distance === i ? "\n" : " ") + t).join("");
      expect(parse(broken).diagnostics, broken).toEqual([]);
    }
  });

  it("reads a name behind break only as a label if the statement ends there", () => {
    for (const statement of ["break", "continue"]) {
      expect(applyFixes(`class A { void a() { ${statement} String b() { return ""; } }`), statement).toBe(
        `class A { void a() { ${statement}; } String b() { return ""; } }`,
      );
      for (const [line, fixed] of [
        ["if (x > 0) break x = 1;", "if (x > 0) break; x = 1;"],
        ["switch (x) { case 1: break foo(); }", "switch (x) { case 1: break; foo(); }"],
        ["switch (x) { case 1: break outer case 2: }", "switch (x) { case 1: break outer; case 2: }"],
        ["while (x > 0) { break outer }", "while (x > 0) { break outer; }"],
      ] as const) {
        const use = (l: string) => inMethod(l.replace("break", statement));
        expect(applyFixes(use(line)), line).toBe(use(fixed));
      }
      expect(applyFixes(inMethod(`${statement} outer`, "x = 1;"))).toBe(inMethod(`${statement} outer;`, "x = 1;"));
    }
  });

  it("offers `else if` for a condition behind else", () => {
    const src = inMethod("if (x > 1) { x = 2; } else (x < 1) { x = 3; } else { x = 4; }");
    const { diagnostics } = parse(src);
    expect(diagnostics.map((d) => d.headline)).toEqual(["Nach `else` fehlt `if` vor der Bedingung."]);
    expect(applyFixes(src)).toBe(src.replace("else (", "else if ("));
    expect(applyFixes(inMethod("if (x > 1) x = 2; else x < 1 { x = 3; }"))).toBe(
      inMethod("if (x > 1) x = 2; else if (x < 1) { x = 3; }"),
    );
    expect(applyFixes(inMethod("if (x > 1) x = 2;", "else (x < 1)", "    x = 3;"))).toBe(
      inMethod("if (x > 1) x = 2;", "else if (x < 1)", "    x = 3;"),
    );
  });

  it("does not report an unexpected token a second time as a statement", () => {
    for (const line of ["int y = 1, 2;", "a. 2;", "a:: 2;", "new 2;", "int y 5;", "switch (x) { case 1 2; }"]) {
      expect(codesAndLines(inMethod(line, "x = 2;")), line).toHaveLength(1);
    }
    expect(codesAndLines(inMethod("int y = (1, 2);", "x = 2;"))).toEqual(["J002:3", "J110:3"]);
    // The next line is still checked
    expect(codesAndLines(inMethod("int y = 1, 2;", "x + 1;"))).toEqual(["J110:3", "J110:4"]);
  });

  it("does not offer a semicolon inside the header of a misplaced method", () => {
    for (const header of ["static int g(a) {", "static int g(int a {", "private int g(int a, b) {"]) {
      const { diagnostics } = parse(inMethod(header, "    return 1;", "}", "x = 1;"));
      expect(diagnostics[0]!.headline, header).toBe("Diese Deklaration darf nicht innerhalb einer Methode stehen.");
      expect(diagnostics.map((d) => d.code), header).not.toContain("J001");
      for (const edit of diagnostics.flatMap((d) => d.quickFixes.flatMap((f) => f.edits))) {
        expect(edit.newText, header).toBe(")");
      }
    }
  });

  it("reports a class without a name once", () => {
    expect(codesAndLines("class {\n  void a() {\n  }\n}\n")).toEqual(["J110:1"]);
    expect(codesAndLines("class A B {\n  static void a() {\n  }\n}\n")).toEqual(["J002:1"]);
  });

  it("reports a surplus } although the first line is damaged", () => {
    expect(codesAndLines("„Hallo“\nclass A {\n  void a() {\n  }\n  }\n  void b() {\n  }\n}\n")).toEqual([
      "J019:1",
      "J019:1",
      "J110:6",
    ]);
  });

  it("adds `if` and parentheses behind an else without a space", () => {
    for (const [cond, fixed] of [
      ["else!b { }", "else if (!b) { }"],
      ["else(x < 1) && (x < 2) { x = 3; }", "else if ((x < 1) && (x < 2)) { x = 3; }"],
      ["else(x < 1) { x = 3; }", "else if(x < 1) { x = 3; }"],
      ["else /* Rest */ x < 1 { x = 3; }", "else if /* Rest */ (x < 1) { x = 3; }"],
    ] as const) {
      expect(applyFixes(inMethod(`if (x > 1) { x = 2; } ${cond}`))).toBe(inMethod(`if (x > 1) { x = 2; } ${fixed}`));
    }
  });

  it("rejects expressions that are no statements (JLS 14.8)", () => {
    for (const stmt of ["x + 1;", "x;", "(x < 2);", "3;", "a[0 = 1];", "System.out.println;", 'System.out.println "a");',
      "() -> x++;", "y -> { x = y; };", "A::g;", "x > 0 ? 1 : 2;", "x > 0 ? f(1, a) : f(2, a);", "(Runnable) () -> x++;"]) {
      const { diagnostics } = parse(inMethod(stmt, "x = 2;"));
      expect(diagnostics.map((d) => d.headline), stmt).toEqual(["Das ist keine Anweisung."]);
      expect(diagnostics[0]!.quickFixes, stmt).toEqual([]);
    }
    expect(
      codesAndLines(inMethod("x++; --x; x += 1; f(1, a); new A(); o.new B(); super.g(); a[x = 1] = 2; a[a[0]]++;")),
    ).toEqual([]);
  });

  it("inserts missing ) and ] at the end of the line they belong to", () => {
    const call = inMethod("System.out.println(x // Ausgabe", "x = 4;");
    const [diag, ...rest] = parse(call).diagnostics;
    expect(rest).toEqual([]);
    expect(diag!.lineCol.start).toMatchObject({ line: 3, column: 29 });
    expect(diag!.message).toBe("Hier wird ein `)` erwartet.");
    expect(applyFixes(call)).toBe(inMethod("System.out.println(x); // Ausgabe", "x = 4;"));

    expect(applyFixes(inMethod("while (x > 2 {", "    x--;", "}"))).toBe(
      inMethod("while (x > 2) {", "    x--;", "}"),
    );
    expect(applyFixes(inMethod("while (x > 2", "{", "    x--;", "}"))).toBe(
      inMethod("while (x > 2)", "{", "    x--;", "}"),
    );
    expect(applyFixes(inMethod("int y = a[0", "x = 4;"))).toBe(inMethod("int y = a[0];", "x = 4;"));
    expect(applyFixes(inMethod("a[0 = 1;"))).toBe(inMethod("a[0] = 1;"));
    expect(applyFixes(inMethod("g(;"))).toBe(inMethod("g();"));
    expect(applyFixes("class A {\n    void f( {\n    }\n}\n")).toBe("class A {\n    void f() {\n    }\n}\n");
  });

  it("does not offer a semicolon in front of a surplus )", () => {
    const { diagnostics } = parse(inMethod('System.out.println("a"));', "x = 2;"));
    expect(diagnostics.map((d) => d.headline)).toEqual([
      "Zu dieser Klammer `)` gibt es keine öffnende Klammer.",
    ]);
  });

  it("words the messages in correct German", () => {
    expect(parse(inMethod("for(int i=0;i<3;i++{ }")).diagnostics.map((d) => d.message)).toEqual([
      "Hier wird ein `)` erwartet, stattdessen wurde `{` gefunden.",
    ]);
    expect(parse(inMethod("x = ;")).diagnostics.map((d) => d.message)).toEqual([
      "An dieser Stelle erwartet Java einen Ausdruck, gefunden wurde jedoch `;`.",
    ]);
  });

  it("reports one mistake in a lambda expression or a method reference once", () => {
    for (const [line, code, fixed] of [
      ["l.forEach(y -> g(y);", "J002", "l.forEach(y -> g(y));"],
      ["l.forEach((y -> g(y));", "J002", "l.forEach((y -> g(y)));"],
      ["l.forEach(y -> g(y))", "J001", "l.forEach(y -> g(y));"],
      ["l.forEach(y -> { g(y) });", "J001", "l.forEach(y -> { g(y); });"],
      ["l.forEach(y -> { g(y); );", "J002", "l.forEach(y -> { g(y); } );"],
      ["l.forEach(y -> { if (y > 1) { g(y); });", "J002", "l.forEach(y -> { if (y > 1) { g(y); } });"],
      ["l.forEach(y -> { g(y); };", "J002", "l.forEach(y -> { g(y); });"],
      ["Runnable r = () -> { g(x); }", "J001", "Runnable r = () -> { g(x); };"],
      ["l.forEach(y -> );", "J110", null],
      ["l.forEach(y -> ;", "J110", null],
      ["l.forEach(y -);", "J110", null],
      ["l.forEach(y - > g(y));", "J110", null],
      ["l.sort((a, b) - > g(a));", "J110", null],
      ["l.sort((int a, int b) - > { g(a); });", "J110", null],
      ["l.sort((String a, String b) - > g(a));", "J110", null],
      ["l.forEach((final String a) - > g(a));", "J110", null],
      ["Runnable r = () - > g(x);", "J110", null],
      ["l.sort(h(A::), 1);", "J110", null],
      ["F f = A::;", "J110", null],
    ] as const) {
      expect(codesAndLines(inMethod(line, "x = 2;")), line).toEqual([`${code}:3`]);
      if (fixed !== null) expect(applyFixes(inMethod(line, "x = 2;")), line).toBe(inMethod(fixed, "x = 2;"));
    }
    const open = inMethod("l.forEach(y -> {", "    g(y);", ");", "x = 2;");
    expect(applyFixes(open)).toBe(open.replace("g(y);\n", "g(y);\n        }\n"));
  });

  it("leaves the ) or ] behind a lambda block or switch alone if ; and } are missing in front of it", () => {
    for (const [line, codes, fixed] of [
      ["l.forEach(y -> { g(y) );", ["J001:3"], "l.forEach(y -> { g(y); } );"],
      ["l.forEach(y -> { int z = 1 );", ["J001:3"], "l.forEach(y -> { int z = 1; } );"],
      ["l.forEach(y -> { if (y > 1) { g(y) );", ["J001:3"], "l.forEach(y -> { if (y > 1) { g(y); } } );"],
      ["l.map(y -> { return y );", ["J001:3"], "l.map(y -> { return y; } );"],
      ["l.map(y -> { return );", ["J110:3"], null],
      ["l.forEach(y -> { y + 1 );", ["J110:3"], null],
      ["g(switch (x) { default -> 1 );", ["J001:3"], "g(switch (x) { default -> 1; } );"],
      ["x = (switch (x) { default -> 1 );", ["J001:3"], "x = (switch (x) { default -> 1; } );"],
      ["x = a[switch (x) { default -> 1 ];", ["J001:3"], "x = a[switch (x) { default -> 1; } ];"],
      ["x = a[switch (x) { default -> 1; ];", ["J002:3"], "x = a[switch (x) { default -> 1; } ];"],
      ["a = new int[switch (x) { default -> 1 ];", ["J001:3"], "a = new int[switch (x) { default -> 1; } ];"],
    ] as const) {
      const src = inMethod(line, "x = 2;");
      const reported = codesAndLines(src);
      expect(reported[0], line).toBe(codes[0]);
      expect(reported.filter((c) => !c.endsWith(":3")), line).toEqual([]);
      if (fixed !== null) expect(applyFixes(src), line).toBe(inMethod(fixed, "x = 2;"));
    }
    const lines = inMethod("l.forEach(y -> {", "    g(y)", ");", "x = 2;");
    expect(applyFixes(lines)).toBe(lines.replace("g(y)\n", "g(y);\n        }\n"));
    const nested = inMethod("l.forEach(y -> { l.forEach(z -> { g(z) ); });", "x = 2;");
    expect(applyFixes(nested)).toBe(nested.replace("g(z) );", "g(z); } );"));
    // These are surplus, even if a `}` is missing somewhere else
    for (const line of ["l.forEach(y -> { g(y)); });", "l.sort(y -> { g(y)); }, 1);", "l.forEach(y -> { l.forEach(z -> { g(z)); }); });"]) {
      const src = `class A {\n  void f() {\n    ${line}\n  }\n  void g() {\n    if (x) {\n      h();\n  }\n  void h() { }\n}\n`;
      expect(codesAndLines(src), line).toEqual(["J110:3", "J002:8"]);
    }
    expect(codesAndLines(inMethod("l.forEach(y -> { g(y)); });", "x = 2;"))).toEqual(["J110:3"]);
    expect(codesAndLines(inMethod("l.forEach(y -> { g(y)]; });", "x = 2;"))).toEqual(["J110:3"]);
  });

  describe("with a second mistake in another method", () => {
    const inBlocks: Record<string, (statement: string) => string> = {
      if: (statement) => `if (x > 0) { ${statement} }`,
      for: (statement) => `for (int i = 0; i < 3; i++) { g(4); ${statement} }`,
      while: (statement) => `while (g(x) > 0) { ${statement} g(5); }`,
      try: (statement) => `try { ${statement} } catch (E e) { g(2); }`,
      switch: (statement) => `switch (x) { case 1 -> { ${statement} } default -> g(3); }`,
      lambda: (statement) => `l.forEach(z -> { ${statement} });`,
      class: (statement) => `l.add(new R() { public void run() { ${statement} } });`,
    };
    const inBrackets: Record<string, (statement: string) => string> = {
      "an argument": (statement) => `l.forEach(y -> { ${statement} });`,
      "the first argument": (statement) => `l.sort(y -> { ${statement} }, a[0]);`,
      "nested calls": (statement) => `x = g(g(y -> { ${statement} return 1; }));`,
      "a condition": (statement) => `if (l.removeIf(y -> { ${statement} return true; })) { g(1); }`,
      "a switch in ()": (statement) => `x = (switch (x) { case 1 -> { ${statement} yield 1; } default -> 0; });`,
      "a switch in []": (statement) => `x = a[switch (x) { case 1 -> { ${statement} yield 1; } default -> 0; }];`,
      "an anonymous class": (statement) => `l.add(new R() { public void run() { ${statement} } });`,
    };
    const blocks = Object.keys(inBlocks);
    // No block, each block alone, each pair, and each block in a chain of three
    const nestings = [[], ...blocks.map((b) => [b]), ...blocks.flatMap((a) => blocks.map((b) => [a, b])), ...blocks.map((a, i) => [a, blocks[(i + 1) % 7]!, blocks[(i + 3) % 7]!])];
    const wrap = (statement: string, nesting: readonly string[]): string => nesting.reduce((code, block) => inBlocks[block]!(code), statement);
    /** `code` in line 6, in front of and behind it a method with a block that ends in line 3 or 10. */
    const inFile = (code: string, first = "}", last = "}"): string =>
      `class A {\n  void p() { if (x > 0) {\n    g(x); ${first} }\n  void f(int x, int[] a) {\n    x = 1;\n    ${code}\n    x = 2;\n  }\n  void q() { if (x > 0) {\n    g(x); ${last} }\n  void w() { }\n}\n`;

    it.each(Object.keys(inBrackets))("reports a surplus ) or ] in a block inside of %s once", (brackets) => {
      for (const nesting of nestings) {
        const code = (statement: string): string => inBrackets[brackets]!(wrap(statement, nesting));
        expect(codesAndLines(inFile(code("g(7);"))), nesting.join()).toEqual([]);
        for (const statement of ["g(7));", "g(7)];", "g(7););"]) {
          const at = `${statement} in ${nesting.join()}`;
          expect(codesAndLines(inFile(code(statement))), at).toEqual(["J110:6"]);
          expect(codesAndLines(inFile(code(statement), "}", "")), at).toEqual(["J110:6", "J002:10"]);
          expect(codesAndLines(inFile(code(statement), "", "}")), at).toEqual(["J002:3", "J110:6"]);
        }
      }
    });

    it.each(Object.keys(inBrackets))("reports missing ends of blocks inside of %s in the right place", (brackets) => {
      const code = inBrackets[brackets]!("g(7);");
      // Without the `}` in front of the last bracket or argument
      const broken = code.replace(/ \}(?=[,)\]](?! \{))/, "");
      expect(broken).not.toBe(code);
      expect(codesAndLines(inFile(broken))).toEqual(["J002:6"]);
      expect(codesAndLines(inFile(broken, "}", ""))).toEqual(["J002:6", "J002:10"]);
      expect(parse(applyFixes(inFile(broken))).diagnostics).toEqual([]);
    });
  });

  it("does not take a comparison and the next line for a declaration with a missing >", () => {
    for (const next of ["y = 2;", "y;", "y z = 2;"]) {
      expect(parse(inMethod("x < y", next)).diagnostics[0]!.headline, next).toBe("Das ist keine Anweisung.");
    }
    expect(codesAndLines(inMethod("x < y", "y = 2;"))).toEqual(["J110:3"]);
  });

  it("reports a wrong number of > in a declaration once", () => {
    for (const [line, headline] of [
      ["List<Integer l = b;", "Erwartetes Zeichen `>` fehlt."],
      ["List<List<Integer> l = b;", "Erwartetes Zeichen `>` fehlt."],
      ["Map<String, List<Integer> l;", "Erwartetes Zeichen `>` fehlt."],
      ["Map.Entry<String, Integer[] l = b;", "Erwartetes Zeichen `>` fehlt."],
      ["List<List<Integer>>> l = b;", "Syntaxfehler: Java erwartet hier weniger `>`."],
      ["List<List<? extends>>> l = b;", "Syntaxfehler: Java erwartet hier einen Typ."],
    ] as const) {
      expect(parse(inMethod(line, "x = 2;")).diagnostics.map((d) => d.headline), line).toEqual([headline]);
    }
    // These are only values
    for (const line of ["a < b;", "a < b >> c;", "a < b, c > d;", "x > y = 1;"]) {
      expect(parse(inMethod(line)).diagnostics.map((d) => d.headline), line).not.toContain("Erwartetes Zeichen `>` fehlt.");
    }
  });

  it("reports a catch without brackets once", () => {
    for (const line of ["try { g(x); } catch E e { x = 1; }", "try { g(x); } catch { x = 1; }", "try { g(x); } catch (E e { x = 1; }"]) {
      expect(codesAndLines(inMethod(line, "x = 2;")), line).toEqual(["J002:3"]);
    }
  });
});
