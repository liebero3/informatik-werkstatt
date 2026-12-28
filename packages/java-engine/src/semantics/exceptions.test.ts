import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { isJavaThrowable } from "./java-throwables.js";

// Which programs are rejected is also compared with `javac` in `oracle-differential.test.ts`.

const CLASSES = `class KontoException extends Exception { }
class LeerException extends KontoException { }
class Bank { static int hole() throws KontoException { return 1; } }
`;
const FIRST_LINE = CLASSES.split("\n").length;

/** Errors as `line: headline message`; lines count from the first line of `code`. */
function errorsIn(code: string): string[] {
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source: CLASSES + code }]);
  return res.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.lineCol.start.line - FIRST_LINE + 1}: ${d.code} ${d.headline} ${d.message}`);
}

const inMain = (statements: string): string =>
  `public class Main {\n  public static void main(String[] args) {\n${statements}\n  }\n}\n`;

describe("checked exceptions", () => {
  it("have to be caught or declared, and the message says how", () => {
    expect(errorsIn(inMain("    int n = 1;\n    n = Bank.hole();"))).toEqual([
      "4: J501 Die Ausnahme 'KontoException' kann hier auftreten und muss behandelt werden. " +
        "Fange sie mit 'try' und 'catch' ab oder schreibe 'throws KontoException' in den Kopf der Methode 'main'.",
    ]);
    expect(errorsIn(inMain("    try { Bank.hole(); } catch (KontoException e) { }"))).toEqual([]);
  });

  it("cannot be declared for the initial value of a field", () => {
    const [error] = errorsIn("public class Main {\n  static int n = Bank.hole();\n  public static void main(String[] args) { }\n}");
    expect(error).toMatch(/^2: J501 .*Hier hilft 'throws' nicht\./);
  });

  it("cannot be caught where they never occur", () => {
    expect(errorsIn(inMain("    try {\n      args = null;\n    } catch (KontoException e) {\n    }"))[0]).toMatch(
      /^5: J502 Im 'try' kann keine 'KontoException' auftreten\./,
    );
  });

  it("may not be added by an overriding method", () => {
    const code = "class A { void f() { } }\nclass B extends A {\n  void f() throws KontoException { }\n}\n";
    expect(errorsIn(code + inMain(""))[0]).toMatch(/^3: J509 Die Methode 'f' darf hier keine 'KontoException' ankündigen\./);
  });

  it("may not be added by a static method that hides another one", () => {
    const code = "class A { static void f() { } }\nclass B extends A {\n  static void f() throws KontoException { }\n}\n";
    expect(errorsIn(code + inMain(""))).toEqual([
      "3: J509 Die Methode 'f' darf hier keine 'KontoException' ankündigen. Sie verdeckt die Methode aus 'A', " +
        "und die kündigt diese Ausnahme nicht an. Fange die Ausnahme in der Methode ab oder ergänze 'throws' auch in 'A'.",
    ]);
  });

  it("may not be added to toString() or by an inherited method", () => {
    const own = "class A {\n  public String toString() throws KontoException { return null; }\n}\n";
    expect(errorsIn(own + inMain(""))).toEqual([
      "2: J509 Die Methode 'toString' darf hier keine 'KontoException' ankündigen. " +
        "Sie überschreibt die Methode aus 'Object', und die kündigt diese Ausnahme nicht an. Fange die Ausnahme in der Methode ab.",
    ]);
    const inherited =
      "interface I { void f(); }\nclass A { public void f() throws KontoException { } }\nclass B extends A implements I { }\n";
    expect(errorsIn(inherited + inMain(""))).toEqual([
      "3: J509 Die Methode 'f' darf hier keine 'KontoException' ankündigen. " +
        "'B' erbt sie von 'A' und braucht sie für 'I'. Dort ist diese Ausnahme nicht angekündigt. " +
        "Überschreibe die Methode in 'B' und fange die Ausnahme dort ab.",
    ]);
  });
});

describe("catch clauses", () => {
  it("behind a clause that already catches everything they catch are reported", () => {
    const tryBank = (clauses: string): string => inMain(`    try { Bank.hole(); }\n${clauses}`);
    expect(errorsIn(tryBank("    catch (KontoException e) { }\n    catch (LeerException e) { }"))[0]).toMatch(
      /^5: J503 Die Ausnahme 'LeerException' wird schon weiter oben gefangen\./,
    );
    expect(errorsIn(tryBank("    catch (LeerException | KontoException e) { }"))[0]).toMatch(
      /^4: J504 'LeerException' und 'KontoException' dürfen nicht zusammen in einem 'catch' stehen\./,
    );
    expect(errorsIn(tryBank("    catch (LeerException e) { }\n    catch (KontoException e) { }"))).toEqual([]);
  });

  it("cannot name a type parameter", () => {
    const box = "class Box<T extends KontoException> {\n  void f() {\n    try { Bank.hole(); }\n    catch (T e) { }\n  }\n}\n";
    expect(errorsIn(box + inMain(""))).toEqual([
      "4: J505 'T' kann nicht gefangen werden. " +
        "'T' steht für eine Klasse, die Java beim Ausführen nicht mehr kennt. Fange eine bestimmte Klasse, zum Beispiel 'KontoException'.",
    ]);
  });

  it("are missing behind try", () => {
    expect(errorsIn(inMain("    try { args = null; }"))[0]).toMatch(/^3: J506 Zu diesem 'try' fehlt ein 'catch' oder 'finally'\./);
  });
});

describe("type parameters behind throws", () => {
  const box = "class Box<T extends Exception> { T problem; void open() throws T { if (problem != null) throw problem; } }\n";

  it("stand for the class between the angle brackets", () => {
    expect(errorsIn(box + inMain("    new Box<RuntimeException>().open();"))).toEqual([]);
    expect(errorsIn(box + inMain("    try { new Box<KontoException>().open(); } catch (KontoException e) { }"))).toEqual([]);
    expect(errorsIn(box + inMain("    new Box<KontoException>().open();"))[0]).toMatch(
      /^4: J501 Die Ausnahme 'KontoException' kann hier auftreten und muss behandelt werden\..* 'throws KontoException'/,
    );
  });

  it("are named in the message where they are not known yet", () => {
    expect(errorsIn("class Box<T extends Exception> { T problem; void open() { throw problem; } }\n" + inMain(""))[0]).toMatch(
      /^1: J501 Die Ausnahme 'T' kann hier auftreten und muss behandelt werden\..* 'throws T' in den Kopf der Methode 'open'\./,
    );
  });
});

describe("exception classes in generic classes", () => {
  it("have to be static", () => {
    expect(errorsIn("class Box<T> {\n  class Voll extends Exception { }\n}\n" + inMain(""))).toEqual([
      "2: J508 Die Ausnahmeklasse 'Voll' darf nicht zu einer Klasse mit Typparameter gehören. " +
        "Schreibe 'static' vor 'class Voll' oder verschiebe sie nach außen.",
    ]);
    expect(errorsIn("class Box<T> {\n  static class Voll extends Exception { }\n}\n" + inMain(""))).toEqual([]);
  });
});

describe("throw", () => {
  it("needs an exception", () => {
    expect(errorsIn(inMain('    throw "Fehler";'))[0]).toMatch(/^3: J505 'String' ist keine Ausnahme und kann nicht geworfen werden\./);
  });

  it("makes the code behind it unreachable", () => {
    expect(errorsIn(inMain("    throw new RuntimeException();\n    args = null;"))[0]).toMatch(
      /^4: J507 Diese Anweisung wird nie erreicht\./,
    );
  });

  it("ends a method that has to return a value", () => {
    const method = (body: string): string =>
      `public class Main {\n  static int f(int n) { ${body} }\n  public static void main(String[] args) { }\n}`;
    expect(errorsIn(method("if (n > 0) { return n; } throw new IllegalArgumentException();"))).toEqual([]);
    expect(errorsIn(method("if (n > 0) { throw new IllegalArgumentException(); }"))[0]).toMatch(/^2: J401 /);
  });
});

describe("what the workshop does not know", () => {
  it("is reported by name", () => {
    expect(errorsIn(inMain("    try { args = null; } catch (java.sql.SQLException e) { }"))[0]).toContain(
      "Die Werkstatt unterstützt die Java-Klasse 'SQLException' nicht.",
    );
    expect(errorsIn(inMain("    try { args = null; } catch (FooException e) { }"))[0]).toMatch(/^3: J202 .*'FooException'/);
    expect(errorsIn(inMain('    try (java.util.Scanner s = new java.util.Scanner("")) { }')).join()).toContain(
      "Die Werkstatt unterstützt 'try' mit runden Klammern nicht.",
    );
  });
});

describe("type parameters", () => {
  it("cannot be caught, and the message names a class that can", () => {
    const inBox = (parameter: string): string[] =>
      errorsIn(`class Box<${parameter}> {\n  void f() {\n    try { Bank.hole(); } catch (T e) { }\n  }\n}\n${inMain("")}`);
    expect(inBox("T extends KontoException")).toEqual([
      "3: J505 'T' kann nicht gefangen werden. 'T' steht für eine Klasse, die Java beim Ausführen nicht mehr kennt. " +
        "Fange eine bestimmte Klasse, zum Beispiel 'KontoException'.",
    ]);
    expect(inBox("T")[0]).toContain("zum Beispiel 'Exception'");
  });
});

describe("exception classes of Java", () => {
  it("include the usual ones", () => {
    for (const name of [
      "RuntimeException", "IllegalArgumentException", "IllegalStateException", "ArithmeticException",
      "NullPointerException", "ArrayIndexOutOfBoundsException", "IndexOutOfBoundsException",
      "NumberFormatException", "ClassCastException", "Exception", "Throwable", "Error", "IOException",
    ]) {
      expect(isJavaThrowable(name), name).toBe(true);
    }
  });

  it("give way to a class of the program with the same name", () => {
    const res = compileAndRunJavaWithStdlib(`class IllegalStateException extends Exception { int code = 7; }
public class Main {
  public static void main(String[] args) {
    try { throw new IllegalStateException(); } catch (IllegalStateException e) { System.out.println(e.code + " " + e); }
    try { new java.util.ArrayList<String>().get(0); } catch (RuntimeException e) { System.out.println(e.getMessage()); }
  }
}`);
    expect(res.stdout).toBe("7 IllegalStateException\nIndex 0 out of bounds for length 0\n");
  });

  it("are still there under their full name next to a class of the program with the same name", () => {
    const headlineOf = (statements: string, members = ""): string[] =>
      compileAndRunJavaWithStdlib(
        `class Error { } public class Main { ${members} public static void main(String[] args) { ${statements} } }`,
      )
        .diagnostics.filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.headline}`);

    for (const statement of [
      "try { args = null; } catch (java.lang.Error e) { }",
      "java.lang.Error[] all = { new java.lang.Error() }; Object o = (java.lang.Error) all[0];",
      "Object o = args; if (o instanceof java.lang.Error e) { throw e; }",
    ]) {
      expect(headlineOf(statement), statement).toEqual([]);
    }
    expect(headlineOf("", "static class Own extends java.lang.Error { } void f() throws java.lang.Error { }")).toEqual([]);
    expect(headlineOf("java.lang.Error e = new Error();")).toEqual([
      "J201 Typfehler: 'Error' passt nicht zu erwartetem Typ 'java.lang.Error'.",
    ]);
    expect(headlineOf("Error e = new java.lang.Error();")).toEqual([
      "J201 Typfehler: 'java.lang.Error' passt nicht zu erwartetem Typ 'Error'.",
    ]);
    expect(headlineOf("throw new java.util.Error();")).toEqual([
      "J202 Unbekanntes Symbol: Klasse 'java.util.Error' wurde nicht gefunden.",
    ]);
  });

  it("keep their messages next to a class of the program with the same name", () => {
    const res = compileAndRunJavaWithStdlib(`class Exception { }
class Boom { static int x = 1 / 0; }
public class Main {
  public static void main(String[] args) {
    try { args[0] = "" + Boom.x; } catch (ExceptionInInitializerError e) { }
    try { args[0] = "" + Boom.x; } catch (NoClassDefFoundError e) { System.out.println(e.getCause().getMessage()); }
  }
}`);
    expect(res.stdout).toBe('Exception java.lang.ArithmeticException: / by zero [in thread "main"]\n');
  });

  it("are named in full if the short name means a class of the program", () => {
    const [error] = compileAndRunJavaWithStdlib(
      "class Exception { } public class Main { public static void main(String[] args) { throw new java.lang.Exception(); } }",
    ).diagnostics;
    expect(error!.message).toContain("schreibe 'throws java.lang.Exception' in den Kopf der Methode 'main'");
  });
});
