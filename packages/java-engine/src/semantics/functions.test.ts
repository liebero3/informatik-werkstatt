import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";

// Which programs are accepted and what they print is compared with real Java in
// `oracle-differential.test.ts`. This file covers how the messages explain what is wrong.

const CLASSES = `import java.util.*; import java.util.function.*;
interface Two { void a(); void b(); }
interface Same { <T> T f(T t); }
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

  it("may not be declared a second time", () => {
    expect(inMain("int x = 1;\nIntUnaryOperator f = x -> x;")[0]).toMatch(/^2: Doppelte Deklaration: Variable 'x' existiert bereits\./);
  });

  it("are fine if they get their only value later or are fields", () => {
    expect(inMain("int n; if (args.length > 0) n = 1; else n = 2; Runnable r = () -> System.out.println(n);")).toEqual([]);
    expect(errorsIn("public class Main { int n; Runnable r = () -> n++; }")).toEqual([]);
  });
});

describe("places a lambda expression does not fit into", () => {
  it.each([
    ["var v = () -> 1;", /^1: Ein Lambda-Ausdruck kann hier nicht stehen\. .*Speichere ihn in einer Variablen/],
    ["Object o = () -> 1;", /^1: Ein Lambda-Ausdruck passt nicht zum Typ 'Object'\. .*Interface mit genau einer Methode ohne Inhalt/],
    ["Shape s = a -> a;", /^1: Ein Lambda-Ausdruck passt nicht zum Typ 'Shape'\./],
    ["Two t = () -> { };", /^1: .* 'Two', weil es mehrere Methoden ohne Inhalt hat\. .* In 'Two' sind es: a\(\), b\(\)\./],
    ["Same s = x -> x;", /^1: .* 'Same'\. Die Methode 'f\(Object\)' hat einen eigenen Typparameter/],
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
  ])("%s", (statement, message) => {
    const errors = inMain(LIST + statement);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});

describe("method references that do not match", () => {
  it.each([
    ["Supplier<Point> s = Point::new;", /^1: Der Methodenverweis 'Point::new' passt hier nicht\. .* mit \(\) aufrufen lassen\./],
    ["Comparator<String> c = String::length;", /^1: Der Methodenverweis 'String::length' passt hier nicht\. .*'compare\(String, String\)'/],
    ["Function<Point, Integer> f = new Point(1)::zero;", /^1: 'new Point\(1\)::zero' ist eine statische Methode\. .*den Namen der Klasse/],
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
