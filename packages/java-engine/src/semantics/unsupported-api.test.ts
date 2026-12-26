import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { analyzeProgram } from "./analyzer.js";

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
    expect(diagnosticsFor(`java.util.Random r = null;`).length).toBeGreaterThan(0);
    expect(diagnosticsFor(`Random r = new Random();`)[0]).toMatchObject({
      code: "J205",
      headline: "Die Werkstatt unterstützt die Java-Klasse 'Random' nicht.",
    });
  });

  it("names the simple type to use instead of a wrapper class", () => {
    const [first] = diagnosticsFor(`Character c = 'a';`);
    expect(first).toMatchObject({
      code: "J205",
      headline: "Die Werkstatt unterstützt 'Character' nicht als Typ.",
    });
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

  it("still reports wrong arguments of supported methods as such", () => {
    const codes = diagnosticsFor(`boolean b = s.equalsIgnoreCase();`).map((d) => d.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(codes).not.toContain("J205");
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

  it("does not blame the character when something else is wrong", () => {
    const [first] = diagnosticsFor(`String[] t = s.split(',', true);`);
    expect(first?.headline).toContain("Typfehler");
  });
});
