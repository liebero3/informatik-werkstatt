import { describe, expect, it } from "vitest";
import { parseJava, SyntaxKind, type SyntaxNode } from "../syntax/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";
import { functionInterfaceNames, usesFunctions } from "./java-functions.js";
import { getLibraryInterfaces } from "./java-interfaces.js";

// Which programs are accepted and what they print is compared with real Java in
// `oracle-differential.test.ts`. This file covers how the messages explain what is wrong.

const CLASSES = `import java.util.*; import java.util.function.*;
interface Two { void a(); void b(); }
interface Same { <T> T f(T t); }
interface Pair<A, B extends A> { B other(A a); }
abstract class Shape { abstract int area(int a); }
class Point { final int x; Point(int x) { this.x = x; } int getX() { return x; } static int zero(Point p) { return 0; } }
`;
const FIRST_LINE = CLASSES.split("\n").length;

/** Errors as `line: headline message`; lines count from the first line of `code`. */
function errorsIn(code: string): string[] {
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source: CLASSES + code }]);
  return res.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.lineCol.start.line - FIRST_LINE + 1}: ${d.headline} ${d.message}`);
}

/** Errors in these statements; the first one stands in line 1. */
const inMain = (statements: string): string[] =>
  errorsIn(`public class Main { int field; public static void main(String[] args) { ${statements}\n} }`);

const FROM_OUTSIDE = (name: string, line: number): string =>
  `Der Lambda-Ausdruck kann '${name}' nicht verwenden, weil sich die Variable ändert. ` +
  `Ein Lambda-Ausdruck merkt sich den Wert von '${name}'. Deshalb darf '${name}' nur einmal einen Wert bekommen, ` +
  `hier geschieht das in Zeile ${FIRST_LINE - 1 + line} noch einmal. ` +
  "Kopiere den Wert vorher in eine neue Variable und verwende diese.";

describe("variables from outside a lambda expression", () => {
  it("have to stay as they are, and the message names both lines", () => {
    expect(inMain("int n = 1;\nRunnable r = () ->\n  System.out.println(n);\nn = 2;")).toEqual([`3: ${FROM_OUTSIDE("n", 4)}`]);
    expect(inMain("for (int i = 0; i < 3; i++) {\n  Runnable r = () -> System.out.println(i);\n}")).toEqual([
      `2: ${FROM_OUTSIDE("i", 1)}`,
    ]);
  });

  it("cannot be changed inside", () => {
    expect(inMain("int n = 0;\nRunnable r = () -> n++;")).toEqual([
      "2: Ein Lambda-Ausdruck darf die Variable 'n' von außen nicht ändern. 'n' gehört zur Methode außen herum. " +
        "Verwende ein Attribut oder ein Array mit einem Element, zum Beispiel int[] n = {0};",
    ]);
  });

  it("need a value first, which also rules out calling itself through a variable", () => {
    expect(inMain("Runnable r = () -> r.run();")[0]).toMatch(
      /^1: 'r' hat an dieser Stelle vielleicht noch keinen Wert\. .* Soll er sich selbst aufrufen, mache 'r' zu einem Attribut\.$/,
    );
    expect(errorsIn("public class Main {\n  final int n;\n  IntSupplier s = () -> n;\n  Main() { n = 1; }\n}")[0]).toMatch(
      /^3: Das Attribut 'n' hat an dieser Stelle vielleicht noch keinen Wert\./,
    );
  });

  it("can be fields further down only with `this` or the class in front", () => {
    const headline = "3: 'n' hat hier noch keinen Wert. Java setzt die Startwerte einer Klasse von oben nach unten. Schreibe 'n' weiter nach oben.";
    expect(errorsIn("public class Main {\n  IntSupplier s = () -> n;\n  int n = 1;\n}")[0]).toBe(
      `${headline.replace("3", "2")} In diesem Lambda-Ausdruck kannst du auch 'this.n' schreiben.`,
    );
    expect(errorsIn("public class Main {\n\n  static IntSupplier s = () -> n;\n  static int n = 1;\n}")[0]).toBe(
      `${headline} In diesem Lambda-Ausdruck kannst du auch 'Main.n' schreiben.`,
    );
    expect(errorsIn("public class Main {\n\n  int s = n;\n  int n = 1;\n}")[0]).toBe(headline);
  });

  it("may not be declared a second time", () => {
    expect(inMain("int x = 1;\nIntUnaryOperator f = x -> x;")[0]).toMatch(/^2: Doppelte Deklaration: Variable 'x' existiert bereits\./);
  });

  it("are fine if they get their only value later or are fields", () => {
    expect(inMain("int n; if (args.length > 0) n = 1; else n = 2; Runnable r = () -> System.out.println(n);")).toEqual([]);
    expect(errorsIn("public class Main { int n; Runnable r = () -> n++; }")).toEqual([]);
  });

  it.each([
    "end: { try { break end; } finally { n = 1; } }",
    "end: { try { throw new RuntimeException(); } catch (RuntimeException e) { break end; } finally { n = 1; } }",
    "do { try { continue; } finally { n = 1; } } while (false);",
    "int m = switch (args.length) { default -> { try { yield 1; } finally { n = 1; } } };",
  ])("get their value on every way through `finally`: %s", (jump) => {
    expect(inMain(`int n; ${jump} Runnable r = () -> System.out.println(n);`)).toEqual([]);
  });
});

describe("places a lambda expression does not fit into", () => {
  it.each([
    ["var v = () -> 1;", /^1: Ein Lambda-Ausdruck kann hier nicht stehen\. .*Speichere ihn in einer Variablen/],
    ["Object o = () -> 1;", /^1: Ein Lambda-Ausdruck passt nicht zum Typ 'Object'\. .*Interface mit genau einer Methode ohne Inhalt/],
    ["Shape s = a -> a;", /^1: Ein Lambda-Ausdruck passt nicht zum Typ 'Shape'\./],
    ["Two t = () -> { };", /^1: .* 'Two', weil es mehrere Methoden ohne Inhalt hat\. .* In 'Two' sind es: a\(\), b\(\)\./],
    ["Same s = x -> x;", /^1: .* 'Same'\. Die Methode 'f\(Object\)' hat einen eigenen Typparameter/],
    ["Pair<Shape, ?> p = s -> s;", /^1: Ein Lambda-Ausdruck passt nicht zum Typ 'Pair<Shape, \?>'\. .*Schreibe dort einen bestimmten Typ\./],
    ["Two t = Main::new;", /^1: Ein Methodenverweis passt nicht zum Interface 'Two'/],
  ])("%s", (statement, message) => {
    const errors = inMain(statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});

describe("lambda expressions that do not match the method of the interface", () => {
  const LIST = "ArrayList<String> l = new ArrayList<>();\n";

  it.each([
    ["l.forEach(s -> s + 1);", /^2: Dieser Lambda-Ausdruck darf keinen Wert liefern\. Er steht für die Methode 'accept\(String\)'/],
    ["l.forEach(() -> { });", /^2: Dieser Lambda-Ausdruck hat keinen Parameter, nötig ist einer\./],
    ["l.sort(s -> 1);", /^2: Dieser Lambda-Ausdruck hat einen Parameter, nötig sind 2\. .*'compare\(String, String\)'/],
    ["l.removeIf(s -> { s.length(); });", /^2: Dieser Lambda-Ausdruck muss einen Wert vom Typ 'boolean' liefern\./],
    ["l.removeIf(s -> s.length());", /^2: Typfehler: 'int' passt nicht zu erwartetem Typ 'boolean'\./],
    ["l.sort((a, b) -> a.compareTo(b) > 0);", /^2: Typfehler: 'boolean' passt nicht zu erwartetem Typ 'int'\./],
    ["l.sort(Comparator.comparing(s -> s.size()));", /^2: Unbekanntes Symbol: Methode 'String\.size' wurde nicht gefunden\./],
    ["IntBinaryOperator f = (int a, b) -> a;", /^2: Entweder haben alle Parameter eines Lambda-Ausdrucks einen Typ oder keiner\./],
    ["IntBinaryOperator f = (var a, b) -> a;", /^2: Entweder haben alle Parameter eines Lambda-Ausdrucks einen Typ oder keiner\. .*'var'/],
    ["Function<int[], Integer> f = (var a[]) -> 1;", /^2: 'var' kann nicht zusammen mit '\[\]' oder '\.\.\.' stehen\./],
    ["Consumer<?> c = (int x) -> { };", /^2: Typfehler: 'int' passt nicht zu erwartetem Typ 'Object'\./],
    ["BiFunction<int[], Integer, Integer> f = (int... a, Integer b) -> 1;", /^2: Ein Parameter mit '\.\.\.' muss der letzte sein\./],
    ["l.forEach((int x) -> { });", /^2: Typfehler: 'int' passt nicht zu erwartetem Typ 'String'\./],
  ])("%s", (statement, message) => {
    const errors = inMain(LIST + statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});

describe("functions for objects whose exact type is unknown", () => {
  const LISTS =
    "ArrayList<? extends Shape> some = new ArrayList<>(); ArrayList<? super Point> places = new ArrayList<Object>(); HashMap<String, ? extends Point> map = new HashMap<>();\n";

  it.each([
    ["some.replaceAll(s -> places.get(0));", /^2: Typfehler: 'Object' passt nicht zu erwartetem Typ '\? extends Shape'\./],
    ["some.replaceAll((Shape s) -> s);", /^2: Typfehler: 'Shape' passt nicht zu erwartetem Typ '\? extends Shape'\./],
    ["places.forEach((Point p) -> { });", /^2: Typfehler: 'Point' passt nicht zu erwartetem Typ 'Object'\./],
    ["places.forEach(p -> { Point q = p; });", /^2: Typfehler: 'Object' passt nicht zu erwartetem Typ 'Point'\./],
    ["Comparator<Point> c = (a, b) -> 0; places.sort(c);", /'\(Comparator<Point>\)' passt nicht zu erwartetem Typ '\(Comparator<\? super Object>\)'/],
    ['map.compute("a", (k, v) -> new Point(1));', /^2: Typfehler: 'Point' passt nicht zu erwartetem Typ '\? extends Point'\./],
  ])("%s", (statement, message) => {
    const errors = inMain(LISTS + statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});

it("messages about unknown types say what is unknown", () => {
  const code = `class Box<T> { T value; void copy(Box<T> other) { value = other.value; } }
public class Main { void f(Box<? extends Shape> box, Shape shape) {
box.copy(box);
box.value = shape; } }`;
  const unknown = "Das '?' steht hier für einen bestimmten Typ, den Java nicht kennt. Sicher passt dazu nur 'null'.";
  expect(errorsIn(code)).toEqual([
    `3: Typfehler: '(Box<? extends Shape>)' passt nicht zu erwartetem Typ '(Box<? extends Shape>)'. Hier wird ein Wert vom Typ '(Box<? extends Shape>)' erwartet, aber der Ausdruck hat den Typ '(Box<? extends Shape>)'. ${unknown}`,
    `4: Typfehler: 'Shape' passt nicht zu erwartetem Typ '? extends Shape'. Hier wird ein Wert vom Typ '? extends Shape' erwartet, aber der Ausdruck hat den Typ 'Shape'. ${unknown}`,
  ]);
});

describe("arrays of generic types", () => {
  it.each(["IntFunction<ArrayList<String>[]> f = ArrayList<String>[]::new;", "ArrayList<String>[] a = {null};", "ArrayList<String>[][] a = {{null}};"])(
    "%s",
    (statement) => {
      const errors = inMain(statement);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^1: Java kann kein Array mit Elementen vom Typ 'ArrayList<String>(?:\[\])?' erzeugen\./);
    },
  );
});

describe("method references that do not match", () => {
  it.each([
    ["BiFunction<Integer, Integer, int[]> f = int[]::new;", /^1: Der Methodenverweis 'int\[\]::new' passt hier nicht\./],
    ["Supplier<Point> s = Point::new;", /^1: Der Methodenverweis 'Point::new' passt hier nicht\. .* mit \(\) aufrufen lassen\./],
    ["Comparator<String> c = String::length;", /^1: Der Methodenverweis 'String::length' passt hier nicht\. .*'compare\(String, String\)'/],
    ["Function<Point, Integer> f = new Point(1)::zero;", /^1: 'new Point\(1\)::zero' ist eine statische Methode\. .*den Namen der Klasse/],
    ["Supplier<ArrayList<String>> s =\n  ArrayList::<String>new;", /^2: Zwischen '::' und 'new' kann hier kein Typ stehen\. .*: ArrayList<String>::new\.$/],
    ["Function<String, Integer> f =\n  String::<Nix>length;", /^2: Unbekanntes Symbol: Typ 'Nix' wurde nicht gefunden\./],
    ["Supplier<Point> s =\n  Point::<int>new;", /^2: Typfehler: In spitzen Klammern muss 'Integer' statt 'int' stehen\./],
    ["Supplier<Object> s =\n  HashMap<String>::new;", /^2: 'HashMap' braucht 2 Typen in spitzen Klammern, hier steht einer\./],
    ["Function<Integer, String> f = Integer::toString;", /^1: Der Methodenverweis 'Integer::toString' ist nicht eindeutig\./],
    ["Function<Point, Integer> f = Point::getY;", /^1: Unbekanntes Symbol: Methode 'Point\.getY' wurde nicht gefunden\./],
    ["Supplier<Shape> s = Shape::new;", /^1: Von 'Shape' kann kein Objekt mit 'new' erzeugt werden\. Die abstrakte Klasse 'Shape' ist unvollständig\./],
  ])("%s", (statement, message) => {
    const errors = inMain(statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});

describe("checked exceptions in functions", () => {
  const OPEN = "class Door { static void open() throws Exception { } }\n";

  it("have to be caught inside if the method of the interface does not announce them", () => {
    const main = (statement: string): string =>
      `${OPEN}public class Main { public static void main(String[] args) throws Exception {\n${statement}\n} }`;
    for (const statement of ["Runnable r = () -> Door.open();", "Runnable r = Door::open;", "Runnable r = () -> { throw new Exception(); };"]) {
      const errors = errorsIn(main(statement));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^3: .*'Exception'.*'run'/);
    }
    expect(errorsIn(main("Runnable r = () -> { try { Door.open(); } catch (Exception e) { } };"))).toEqual([]);
  });

  it("may leave the function if the method announces them", () => {
    expect(
      errorsIn(`${OPEN}interface Action { void run() throws Exception; }\npublic class Main { Action a = Door::open; Action b = () -> Door.open(); }`),
    ).toEqual([]);
  });

  it("do not concern the method around the function", () => {
    const code = `${OPEN}interface Action { void run() throws Exception; }\npublic class Main { void f() { try {\nAction a = () -> Door.open();\n} catch (InterruptedException e) { } } }`;
    expect(errorsIn(code)[0]).toMatch(/Im 'try' kann keine 'InterruptedException' auftreten\./);
  });
});

describe("streams", () => {
  it.each([
    ["new ArrayList<String>().stream().count();", "Java-Methode 'ArrayList.stream'"],
    ['int n = "abc".chars().sum();', "Java-Methode 'String.chars'"],
    ["IntStream.range(0, 3).forEach(i -> { });", "Java-Klasse 'IntStream'"],
  ])("%s", (statement, name) => {
    const errors = inMain(statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(new RegExp(`^1: Die Werkstatt unterstützt die ${name} nicht\\. Streams gibt es in der Werkstatt nicht\\. .*Schleife`));
  });
});

describe("own types with the names of the library", () => {
  it("take precedence, and the library still works", () => {
    const res = compileAndRunJavaWithStdlib(`import java.util.*;
interface Predicate { boolean ok(int a, int b); }
interface Function { void run(); }
public class Main {
  public static void main(String[] args) {
    Predicate p = (a, b) -> a > b;
    Function f = () -> System.out.println("own");
    f.run();
    ArrayList<Integer> l = new ArrayList<>();
    l.add(1);
    l.add(2);
    l.removeIf(x -> p.ok(x, 1));
    l.sort(Comparator.comparing(x -> -x));
    System.out.println(l);
  }
}`);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.stdout).toBe("own\n[1]\n");
  });
});

describe("names in messages", () => {
  it("are those of the type parameters as the library declares them", () => {
    expect(inMain("Comparator.comparing(x -> x);")).toEqual([expect.stringContaining("'U extends Comparable<? super U>'")]);
  });
});

describe("the parts of the library that work with functions", () => {
  // The workshop's own helpers, which programs cannot name, start with `$`.
  const names = functionInterfaceNames().filter((name) => !name.startsWith("$"));
  const functionTypes = new RegExp(`^[^{]*\\b(?:interface|class) (?:\\$|(?:${names.join("|")})\\b)`);
  /** Public methods of the collections for a program with this text. */
  const libraryMethods = (source: string): Set<string> => {
    const files = [{ uri: "ws:///Main.java", source: `class Main { ArrayList<String> l; HashMap<String, String> m; Map.Entry<String, String> e; ${source} }` }];
    const library = [...files, ...getStdlibSources(files)];
    const names = new Set<string>();
    const visit = (node: SyntaxNode): void => {
      const text = node.text().trim();
      if (functionTypes.test(text)) return;
      if (node.kind === SyntaxKind.MethodDecl && !text.startsWith("private")) names.add(/([\w$]+)\s*\(/.exec(text)![1]!);
      node.children().forEach(visit);
    };
    for (const text of [...library.slice(1).map((f) => f.source), getLibraryInterfaces(library, new Set()).source]) {
      visit(parseJava(text).root);
    }
    return names;
  };

  it("are there as soon as a program uses one of their methods", () => {
    const plain = libraryMethods("");
    const all = libraryMethods("Object o = () -> 1; Object sort;");
    const added = [...all].filter((name) => !plain.has(name));
    expect(added).toEqual(expect.arrayContaining(["comparingByKey", "forEach", "forEachRemaining", "merge", "removeIf", "sort"]));
    expect(added.filter((name) => !usesFunctions(`x.${name}(y)`))).toEqual([]);
  });
});
