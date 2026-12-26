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
    for (const type of ["Character", "java.lang.Character"]) {
      const [first] = diagnosticsFor(`${type} c = 'a';`);
      expect(first).toMatchObject({
        code: "J205",
        headline: "Die Werkstatt unterstützt 'Character' nicht als Typ.",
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

  it("tells an instance method called on the class from a missing one", () => {
    expect(diagnosticsFor(`String t = Main.toString();`)).toMatchObject([
      { code: "J202", headline: expect.stringContaining("Statische Methode") },
    ]);
  });
});

describe("wrong number of arguments for a method the workshop has", () => {
  /** An expression for each receiver of the method tables. */
  const RECEIVERS: Readonly<Record<string, string>> = {
    "String object": "s",
    "Integer object": "zahl",
    "Object object": "new Main()",
  };
  /** Java has these variants, the workshop does not: J205 is right. */
  const JAVA_ONLY = new Set(["String object.indexOf/3", "Integer.parseInt/2", "Integer.toString/2", "Integer.valueOf/2"]);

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
        "Math", "Integer", "Double", "Character", "String", "System.out", "IO",
      ]),
    );
  });

  it.each(cases)("%s: %s with %d arguments", (receiver, name, count) => {
    // Texts where the method takes numbers and the other way round must not change the answer.
    for (const argument of ["1", "s", "'x'"]) {
      const args = Array.from({ length: count }, () => argument).join(", ");
      const call = `${RECEIVERS[receiver] ?? receiver}.${name}(${args})`;
      const diagnostics = diagnosticsFor(`Integer zahl = 5; ${call};`);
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
