import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { analyzeProgram, listImplementedJavaMethods } from "./analyzer.js";

function diagnosticsFor(body: string) {
  return analyzeProgram([
    {
      uri: "ws:///Main.java",
      source: `public class Main {
  public static void main(String[] args) {
    String s = "Baum";
    ${body}
  }
}`,
    },
  ]).diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    headline: diagnostic.headline,
    message: diagnostic.message,
  }));
}

function diagnosticsWithStdlib(body: string) {
  return compileAndRunJavaWithStdlib(
    `public class Main { public static void main(String[] args) { ${body} } }`,
  ).diagnostics;
}

describe("messages for Java API the workshop does not have", () => {
  it.each([
    [`String t = s.stripIndent();`, "String.stripIndent"],
    [`boolean b = s.matches("a+");`, "String.matches"],
    [`String t = String.copyValueOf(s.toCharArray());`, "String.copyValueOf"],
    [`boolean b = Character.isTitleCase('a');`, "Character.isTitleCase"],
    [`double d = Math.cbrt(8.0);`, "Math.cbrt"],
    [`long t = System.nanoTime();`, "System.nanoTime"],
  ])("%s", (body, name) => {
    expect(diagnosticsFor(body)).toMatchObject([
      { code: "J205", headline: `Die Werkstatt unterstützt die Java-Methode '${name}' nicht.` },
    ]);
  });

  it("reports classes that exist only in Java", () => {
    for (const body of [
      `Random r = new Random();`,
      `java.util.Random r = null;`,
      `Object r = new java.util.Random();`,
    ]) {
      expect(diagnosticsFor(body)[0]).toMatchObject({
        code: "J205",
        headline: "Die Werkstatt unterstützt die Java-Klasse 'Random' nicht.",
      });
    }
  });

  it("accepts supported classes with their full name, but does not mix them up with own ones", () => {
    expect(
      diagnosticsWithStdlib(
        `java.util.ArrayList<java.lang.Integer> l = new java.util.ArrayList<java.lang.Integer>(); l.add(1); java.lang.String t = "a";`,
      ),
    ).toEqual([]);
    expect(diagnosticsFor(`java.util.Randomm r = null;`)[0]?.code).toBe("J202");
    const own = analyzeProgram([
      {
        uri: "ws:///Main.java",
        source: `class Random { }
public class Main { public static void main(String[] args) { Random a = new Random(); java.util.Random b = null; } }`,
      },
    ]);
    expect(own.diagnostics.map((d) => d.code)).toEqual(["J205"]);
  });

  it("names the simple type to use instead of a wrapper class", () => {
    for (const type of ["Float", "java.lang.Float"]) {
      const [first] = diagnosticsFor(`${type} c = 1;`);
      expect(first).toMatchObject({
        code: "J205",
        headline: "Die Werkstatt unterstützt 'Float' nicht als Typ.",
      });
    }
  });

  it.each([
    [`boolean b = s.equalsIgnorCase("baum");`],
    [`String[] t = s.splitt(",");`],
    [`boolean b = Character.isDigitt('1');`],
    [`double d = Math.randomm();`],
  ])("keeps the spelling hint for a real typo: %s", (body) => {
    const codes = diagnosticsFor(body).map((diagnostic) => diagnostic.code);
    expect(codes).toContain("J202");
    expect(codes).not.toContain("J205");
  });

  it("lets own classes and methods win over names from the Java library", () => {
    const model = analyzeProgram([
      {
        uri: "ws:///Main.java",
        source: `class Random { int nextInt(int n) { return n; } }
public class Main {
  public static void main(String[] args) {
    Random r = new Random();
    System.out.println(r.nextInt(3));
  }
}`,
      },
    ]);
    expect(model.diagnostics).toEqual([]);
  });

  it.each([
    ["Main.toString()", "Main.toString"],
    ["Integer.intValue()", "Integer.intValue"],
    ["Math.toString()", "Math.toString"],
    [`Math.equals("a")`, "Math.equals"],
    ["System.toString()", "System.toString"],
    ["Double.hashCode()", "Double.hashCode"],
    ["String.length()", "String.length"],
    [`String.equals("a")`, "String.equals"],
    ["Math.getClass()", "Math.getClass"],
    ["Integer.doubleValue()", "Integer.doubleValue"],
    ["String.strip()", "String.strip"],
    [`String.contains("a")`, "String.contains"],
    ["Main.wait()", "Main.wait"],
  ])("tells an instance method called on the class from a missing one: %s", (call, name) => {
    expect(diagnosticsFor(`${call};`)).toMatchObject([
      { code: "J202", headline: expect.stringContaining(`Statische Methode '${name}'`) },
    ]);
  });

  it("does the same for library classes written in Java", () => {
    for (const [call, name] of [
      ["Stack.peek()", "Stack.peek"],
      ["ArrayList.subList(0, 1)", "ArrayList.subList"],
      [`HashMap.remove("a", "b")`, "HashMap.remove"],
    ]) {
      expect(diagnosticsWithStdlib(`${call};`)).toMatchObject([
        { code: "J202", headline: expect.stringContaining(`Statische Methode '${name}'`) },
      ]);
    }
  });

  it.each([`zahl.toString("bad")`, "zahl.parseInt(123)", "s.valueOf()", "s.format()", "s.join(1)"])(
    "reports arguments that fit neither the object's method nor the one of the class: %s",
    (call) => {
      expect(diagnosticsFor(`Integer zahl = 5; ${call};`).map((d) => d.code)).toEqual(["J201"]);
    },
  );

  it("reports a missing class when the library is not loaded, whatever the arguments", () => {
    for (const className of ["StringBuilder", "HashMap"]) {
      for (const args of ["", "16"]) {
        expect(diagnosticsFor(`Object o = new ${className}(${args});`)).toMatchObject([
          { code: "J205", headline: `Die Werkstatt unterstützt die Java-Klasse '${className}' nicht.` },
        ]);
      }
    }
  });

  it("knows what arrays inherit in Java", () => {
    for (const call of ["zahlen.clone()", "zahlen.toString()", "zahlen.equals(zahlen)"]) {
      expect(diagnosticsFor(`int[] zahlen = {1}; ${call};`).map((d) => d.code), call).toEqual(["J205"]);
    }
    expect(diagnosticsFor(`int[] zahlen = {1}; zahlen.length();`).map((d) => d.code)).toEqual(["J202"]);
  });

  it("does not mix up an own class Math with the one from Java", () => {
    const { diagnostics } = analyzeProgram([
      {
        uri: "ws:///Main.java",
        source: `class Math { }
public class Main { public static void main(String[] args) { Math.abs(5); new Math().abs(5); } }`,
      },
    ]);
    expect(diagnostics.map((d) => d.headline)).toEqual(
      Array.from({ length: 2 }, () => "Unbekanntes Symbol: Methode 'Math.abs' wurde nicht gefunden."),
    );
  });

  it.each([
    [`int n = text.parseInt("5");`, "Integer", "parseInt"],
    [`String t = s.format("a");`, "String", "format"],
    [`String t = s.valueOf(5);`, "String", "valueOf"],
  ])("tells a method of the class called on an object from a typo: %s", (body, className, method) => {
    expect(diagnosticsFor(`Integer text = 5; ${body}`)).toMatchObject([
      { code: "J205", headline: `Rufe '${method}' hier über die Klasse auf: ${className}.${method}(...)` },
    ]);
  });
});

describe("full Java names next to an own class of the same name", () => {
  const inMain = (body: string): string =>
    `public class Main { public static void main(String[] args) { Object o = null; ${body} } }`;
  /** Every place a type can stand in; `$T` is the type. */
  const PLACES: Readonly<Record<string, string>> = {
    "field": `class U { $T r; }`,
    "static field": `class U { static $T r; }`,
    "array field": `class U { $T[] r; }`,
    "parameter": `class U { void f($T r) { } }`,
    "constructor parameter": `class U { U($T r) { } }`,
    "return type": `class U { $T f() { return null; } }`,
    "return type in an interface": `interface U { $T f(); }`,
    "record component": `record U($T r) { }`,
    "enum constructor": `enum U { A(null); U($T r) { } }`,
    "nested class": `class U { class V { $T r; } }`,
    "bound of a type parameter": `class U<X extends $T> { }`,
    "type argument of a field": `class U { Box<$T> r; }`,
    "type argument of a local variable": inMain(`Box<$T> r = null;`),
    "type argument of new": inMain(`Object r = new Box<$T>();`),
    "type argument of extends": `class U extends Box<$T> { }`,
    "local variable": inMain(`$T r = null;`),
    "for loop": inMain(`for ($T r = null; ; ) { break; }`),
    "new": inMain(`Object r = new $T();`),
    "new array": inMain(`Object r = new $T[2];`),
    "instanceof": inMain(`boolean b = o instanceof $T;`),
    "cast": inMain(`Object r = ($T) o;`),
    "extends": `class U extends $T { }`,
  };
  const INTERFACE_PLACES: Readonly<Record<string, string>> = {
    "implements": `class U implements $T { }`,
    "extends of an interface": `interface U extends $T { }`,
    "implements of a record": `record U(int a) implements $T { }`,
    "implements of an enum": `enum U implements $T { A }`,
  };
  const cases = [
    ...Object.entries(PLACES).map(([place, code]) => [place, code, "Random", "class Random { }", "java.util.Random"] as const),
    ...Object.entries(INTERFACE_PLACES).map(
      ([place, code]) => [place, code, "Runnable", "interface Runnable { }", "java.lang.Runnable"] as const,
    ),
  ];

  /** The own class before and after the code that uses the type, in one file and in two. */
  function diagnosticsInEveryOrder(code: string, ownClass: string) {
    const box = "class Box<T> { }";
    return [[`${ownClass} ${code}`], [`${code} ${ownClass}`], [ownClass, code], [code, ownClass]].map((sources) =>
      analyzeProgram(
        [...sources, box].map((source, index) => ({ uri: `ws:///File${index}.java`, source })),
      ).diagnostics.map(({ code: number, headline }) => ({ number, headline })),
    );
  }

  it.each(cases)("%s", (_place, code, simpleName, ownClass, fullName) => {
    const missing = [
      { number: "J205", headline: `Die Werkstatt unterstützt die Java-Klasse '${fullName}' nicht.` },
    ];
    expect(diagnosticsInEveryOrder(code.replaceAll("$T", fullName), ownClass)).toEqual([
      missing, missing, missing, missing,
    ]);
    // The short name always means the own class.
    expect(diagnosticsInEveryOrder(code.replaceAll("$T", simpleName), ownClass)).toEqual([[], [], [], []]);
  });

  it("does not take a java.util.Random for an own Random", () => {
    const code = `public class Main { static void f(java.util.Random r) { }
  public static void main(String[] args) { f(new Random()); } }`;
    for (const found of diagnosticsInEveryOrder(code, "class Random { }")) {
      expect(found.map((d) => d.number)).toEqual(["J205"]);
    }
  });

  it("still names the simple type for java.lang.Float", () => {
    for (const code of [inMain(`java.lang.Float r = null;`), `class U { java.lang.Float r; }`]) {
      for (const found of diagnosticsInEveryOrder(code, "class Float { }")) {
        expect(found).toEqual([
          { number: "J205", headline: "Die Werkstatt unterstützt 'java.lang.Float' nicht als Typ." },
        ]);
      }
    }
  });
});

describe("own classes named like a library class", () => {
  const reports = (ownClass: string, body: string) =>
    compileAndRunJavaWithStdlib(
      `${ownClass} public class Main { public static void main(String[] args) { ${body} } }`,
    ).diagnostics.map((d) => d.code);

  it.each([
    [`String t = new String(new $T());`],
    [`String t = String.join(",", new $T());`],
    [`String t = String.join(new $T(), "a");`],
    [`boolean b = "a".contains(new $T());`],
    [`String t = "a".replace("a", new $T());`],
    [`int n = Integer.parseInt(new $T(), 0, 1, 10);`],
  ])("are no texts: %s", (body) => {
    for (const name of ["StringBuilder", "CharSequence", "ArrayList"]) {
      expect(reports(`class ${name} { }`, body.replace("$T", name)), name).toEqual(["J201"]);
    }
  });

  it("are not the class of System.out", () => {
    const own = "class PrintStream { void malen() { } void println(int n) { } }";
    expect(reports(own, "System.out.malen();")).toEqual(["J202"]);
    expect(reports(own, "PrintStream p = System.out;")).toEqual(["J201"]);
    expect(reports(own, "System.out.flush();")).toEqual(["J205"]);
    expect(reports(own, `System.out.println("a"); new PrintStream().println(5);`)).toEqual([]);
  });
});

describe("methods called without an object", () => {
  const diagnosticsInClass = (method: string, superClass = "") =>
    compileAndRunJavaWithStdlib(
      `class Baum${superClass} { ${method} } public class Main { public static void main(String[] a) { } }`,
    ).diagnostics.map((d) => `${d.code} ${d.headline}`);

  it("runs toString, equals and hashCode of the object itself", () => {
    const res = compileAndRunJavaWithStdlib(`class Baum {
  String beschreibung() { return toString() + equals(this) + equals(null) + (hashCode() == this.hashCode()); }
}
class Eiche extends Baum { public String toString() { return "Eiche "; } }
public class Main { public static void main(String[] args) { System.out.println(new Eiche().beschreibung()); } }`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("Eiche truefalsetrue\n");
  });

  it("tells inherited Java methods from typos", () => {
    expect(diagnosticsInClass("void f() { getClass(); }")).toEqual([
      "J205 Die Werkstatt unterstützt die Java-Methode 'getClass' nicht.",
    ]);
    expect(diagnosticsInClass("void f() { subList(0, 1); }", " extends ArrayList<String>")).toEqual([
      "J205 Die Werkstatt unterstützt die Java-Methode 'subList' nicht.",
    ]);
    expect(diagnosticsInClass("void f() { toString(5); }")).toEqual([expect.stringMatching(/^J201/)]);
    expect(diagnosticsInClass("void f() { toStrin(); }")).toEqual([
      "J202 Unbekanntes Symbol: Methode 'toStrin' wurde nicht gefunden.",
    ]);
    for (const name of ["toString", "getClass"]) {
      expect(diagnosticsInClass(`static void f() { ${name}(); }`)).toEqual([
        `J202 Unbekanntes Symbol: Instanzmethode in static-Kontext '${name}' wurde nicht gefunden.`,
      ]);
    }
  });
});

describe("wrong number of arguments for a method the workshop has", () => {
  /** An expression for each receiver of the method tables. */
  const RECEIVERS: Readonly<Record<string, string>> = {
    "String object": "s",
    "Number object": "nummer",
    "Byte object": "klein",
    "Short object": "kurz",
    "Integer object": "zahl",
    "Long object": "lang",
    "Double object": "komma",
    "Character object": "zeichen",
    "Boolean object": "wahr",
    "Object object": "new Main()",
  };
  /** Java has these variants, the workshop does not: J205 is right. */
  const JAVA_ONLY = new Set([
    "String object.indexOf/3",
    "Byte.parseByte/2", "Byte.valueOf/2", "Short.parseShort/2", "Short.valueOf/2",
    "Integer.parseInt/2", "Integer.toString/2", "Integer.valueOf/2",
    "Long.parseLong/2", "Long.toString/2", "Long.valueOf/2",
    "Double object.isNaN/1", "Double object.isInfinite/1",
  ]);

  const cases = listImplementedJavaMethods().flatMap(({ receiver, name, overloads, minArgs, maxArgs }) => {
    const counts = new Set(overloads?.map((params) => params.length) ?? []);
    const most = maxArgs === Infinity ? minArgs : maxArgs + 2;
    return Array.from({ length: most + 1 }, (_, count) => count)
      .filter((count) => (overloads === null ? count < minArgs || count > maxArgs : !counts.has(count)))
      .map((count) => [receiver, name, count] as const);
  });

  it("covers every receiver", () => {
    expect(new Set(cases.map(([receiver]) => receiver))).toEqual(
      new Set([
        ...Object.keys(RECEIVERS),
        "Math", "Byte", "Short", "Integer", "Long", "Double", "Character", "Boolean", "String", "System.out", "IO",
      ]),
    );
  });

  it.each(cases)("%s: %s with %d arguments", (receiver, name, count) => {
    // Texts where the method takes numbers and the other way round must not change the answer.
    for (const argument of ["1", "s", "'x'"]) {
      const args = Array.from({ length: count }, () => argument).join(", ");
      const call = `${RECEIVERS[receiver] ?? receiver}.${name}(${args})`;
      const diagnostics = diagnosticsFor(
        `Number nummer = 5; Byte klein = 5; Short kurz = 5; Integer zahl = 5; Long lang = 5L; Double komma = 1.5; Character zeichen = 'a'; Boolean wahr = true; ${call};`,
      );
      if (diagnostics.some((d) => d.code === "J205") && JAVA_ONLY.has(`${receiver}.${name}/${count}`)) {
        continue;
      }
      expect(diagnostics.map((d) => d.code), call).toEqual(["J201"]);
    }
  });

  it("says how many values print and valueOf take", () => {
    expect(diagnosticsFor(`System.out.println("x=", 5);`)[0]).toMatchObject({
      headline: "'System.out.println' nimmt höchstens einen Wert, hier stehen 2.",
      message: `Verbinde mehrere Werte mit + zu einem Text, zum Beispiel System.out.println("x = " + x).`,
    });
    expect(diagnosticsFor(`System.out.print();`)[0]?.headline).toBe(
      "'System.out.print' nimmt genau einen Wert, hier steht keiner.",
    );
    expect(diagnosticsFor(`char[] c = s.toCharArray(); String t = String.valueOf(c, 0, 1);`)[0]?.code).toBe("J205");
    expect(diagnosticsFor(`char[] c = s.toCharArray(); String t = new String(c, 0, 1);`)[0]?.code).toBe("J205");
  });
});

describe("variants of a method that only Java has", () => {
  it("does not round what Java would ask for a float", () => {
    const codesOf = (value: string): string[] =>
      analyzeProgram([{
        uri: "ws:///Main.java",
        source: `public class Main { static boolean ja;
          static <T> T any() { return null; } static <T extends Number> T number() { return null; }
          static <T extends Integer> T whole() { return null; } static <T extends Double> T real() { return null; }
          public static void main(String[] args) { Object o = Math.round(${value}); } }`,
      }]).diagnostics.map((d) => d.code);
    for (const value of ["any()", "(any())", "number()", "ja ? any() : 1", "ja ? 'c' : number()", "switch (1) { case 1 -> any(); default -> 5L; }"]) {
      expect(codesOf(value), value).toEqual(["J205"]);
    }
    for (const value of ["whole()", "real()", "ja ? any() : 1.5", "ja ? whole() : 'c'"]) expect(codesOf(value), value).toEqual([]);
  });

  it.each([
    [`b.append(new char[2]);`, "StringBuilder.append", "char[]"],
    [`b.insert(0, 5);`, "StringBuilder.insert", "int, int"],
    [`b.insert(0, 'x');`, "StringBuilder.insert", "int, char"],
    [`new StringBuilder(16);`, "new StringBuilder", "int"],
    [`boolean c = "Baum".contains(b);`, "String.contains", "StringBuilder"],
    [`String t = String.join(b, "a", "b");`, "String.join", "StringBuilder, String, String"],
    [`Object o = new Object();`, "new Object", ""],
    [`String t = Long.toString(5, 2);`, "Long.toString", "int, int"],
  ])("%s", (call, name, args) => {
    expect(diagnosticsWithStdlib(`StringBuilder b = new StringBuilder(); ${call}`)).toMatchObject([
      { code: "J205", headline: `Die Werkstatt unterstützt '${name}' nicht mit diesen Angaben (${args}).` },
    ]);
  });

  it("still reports arguments that Java does not accept either", () => {
    for (const call of [`b.insert("a", 5);`, `b.append();`, `b.insert(0, b.setzen());`, `b.reverse(1);`]) {
      const codes = diagnosticsWithStdlib(`StringBuilder b = new StringBuilder(); ${call}`).map((d) => d.code);
      expect(codes, call).toEqual([call.includes("setzen") ? "J202" : "J201"]);
    }
  });

  it("reports the unknown type of an argument once", () => {
    expect(diagnosticsWithStdlib(`Scanner k = new Scanner((File) null, "a");`)).toMatchObject([
      { code: "J205", headline: "Die Werkstatt unterstützt die Java-Klasse 'File' nicht." },
    ]);
  });

  it("knows them for an own class that extends the library class, but not for an own class of that name", () => {
    const program = (superClass: string, own: string) =>
      compileAndRunJavaWithStdlib(
        `${own} class Liste${superClass} { Liste() { super(4, 0.5); } }
public class Main { public static void main(String[] args) { new Liste().remove("a", "b"); } }`,
      ).diagnostics.map((d) => d.code);
    expect(program(" extends HashMap<String, String>", "")).toEqual(["J205", "J205"]);
    expect(program(" extends HashMap", "class HashMap { HashMap() { } void remove(String s) { } }")).toEqual([
      "J201",
      "J201",
    ]);
  });
});

describe("a bare null that fits several variants", () => {
  it.each([
    [`String t = String.join(", ", null);`],
    [`String t = new String(null);`],
    [`System.out.println(null);`],
    [`System.out.print(null);`],
  ])("%s", (body) => {
    const [first, ...others] = diagnosticsFor(body);
    expect(others).toEqual([]);
    expect(first?.code).toBe("J204");
    expect(first?.message).toContain("Schreibe den gemeinten Typ davor, zum Beispiel (String) null.");
  });
});

describe("Java collection methods on the NRW exam classes", () => {
  it.each([
    ["Stack<String> k = new Stack<>(); String t = k.peek();", "Stack", "peek", "top"],
    ["Queue<String> k = new Queue<>(); String t = k.peek();", "Queue", "peek", "front"],
    [`Queue<String> k = new Queue<>(); k.add("a");`, "Queue", "add", "enqueue"],
    [`List<String> k = new List<>(); k.add("a");`, "List", "add", "append"],
  ])("%s", (body, className, method, nrwMethod) => {
    const [first, ...others] = diagnosticsWithStdlib(body);
    expect(others).toEqual([]);
    expect(first).toMatchObject({
      code: "J205",
      headline: `Die Klasse '${className}' der Werkstatt hat keine Methode '${method}'. Sie heißt hier '${nrwMethod}'.`,
    });
  });

  it("says that a method without a counterpart is missing here", () => {
    expect(diagnosticsWithStdlib("List<String> k = new List<>(); int n = k.size();")).toMatchObject([
      { code: "J205", headline: "Die Werkstatt unterstützt die Java-Methode 'List.size' nicht." },
    ]);
  });

  it("keeps the spelling hint for typos and for the learner's own class", () => {
    expect(
      diagnosticsWithStdlib(`Stack<String> k = new Stack<>(); k.pus("a");`).map((d) => d.code),
    ).toEqual(["J202"]);
    const own = compileAndRunJavaWithStdlib([
      { uri: "ws:///Stack.java", source: "class Stack { int n; }" },
      {
        uri: "ws:///Main.java",
        source:
          "public class Main { public static void main(String[] a) { new Stack().peek(); } }",
      },
    ]);
    expect(own.diagnostics.map((d) => d.code)).toEqual(["J202"]);
  });
});

describe("a character where a text is needed", () => {
  it.each([
    [`String[] t = s.split(',');`, `","`],
    [`String[] t = s.split('.');`, `"\\\\."`],
    [`String[] t = s.split('"');`, `"\\""`],
    [`boolean b = s.contains('a');`, `"a"`],
    [`String[] t = s.split(',', 2);`, `","`],
  ])("%s", (body, replacement) => {
    const [first, ...others] = diagnosticsFor(body);
    expect(others).toEqual([]);
    expect(first?.code).toBe("J201");
    expect(first?.headline).toMatch(/^'String\.(split|contains)' braucht hier einen Text, kein einzelnes Zeichen/);
    expect(first?.message).toContain(`doppelten Anführungszeichen: ${replacement}`);
  });

  it("explains how to turn a character variable into a text", () => {
    const [first] = diagnosticsFor(`char c = ','; String[] t = s.split(c);`);
    expect(first?.message).toContain("String.valueOf(c)");
  });

  it("keeps a whole expression that only starts with a character", () => {
    const [first] = diagnosticsFor(`String[] t = s.split('a' == 'b' ? ',' : ';');`);
    expect(first?.message).toContain("String.valueOf('a' == 'b' ? ',' : ';')");
  });

  it("does not blame the character when something else is wrong", () => {
    const [first] = diagnosticsFor(`String[] t = s.split(',', true);`);
    expect(first?.headline).toContain("Typfehler");
  });
});
