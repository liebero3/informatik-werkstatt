import { describe, expect, it } from "vitest";
import { anonymizeCstSource } from "./anonymize.js";
import { reconstructText, SyntaxKind } from "./cst.js";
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
});
