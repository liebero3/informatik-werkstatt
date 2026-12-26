import { describe, expect, it } from "vitest";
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
  }));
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
    expect(diagnosticsFor(body)).toEqual([
      { code: "J205", headline: `Die Werkstatt unterstützt die Java-Methode '${name}' nicht.` },
    ]);
  });

  it("reports classes that exist only in Java", () => {
    expect(diagnosticsFor(`java.util.Random r = null;`).length).toBeGreaterThan(0);
    expect(diagnosticsFor(`Random r = new Random();`)[0]).toEqual({
      code: "J205",
      headline: "Die Werkstatt unterstützt die Java-Klasse 'Random' nicht.",
    });
  });

  it("names the simple type to use instead of a wrapper class", () => {
    const [first] = diagnosticsFor(`Character c = 'a';`);
    expect(first).toEqual({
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
