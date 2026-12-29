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
