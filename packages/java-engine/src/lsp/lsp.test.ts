import { describe, expect, it } from "vitest";
import { applyQuickFixToSource, JavaLanguageService } from "./index.js";

const URI = "ws:///Main.java";

describe("@oide/java-engine/lsp — JavaLanguageService", () => {
  const lsp = new JavaLanguageService();

  describe("Speculative Virtual Patching '.' Completion", () => {
    it("completes Queue<String> members with substituted String return type on `q.`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    q.
  }
}`;
      const offset = source.indexOf("q.") + 2;
      const items = lsp.getCompletions(URI, source, offset);
      const labels = items.map((i) => i.label);

      expect(labels).toContain("enqueue");
      expect(labels).toContain("dequeue");
      expect(labels).toContain("front");
      expect(labels).toContain("isEmpty");

      const frontItem = items.find((i) => i.label === "front");
      expect(frontItem?.detail).toContain("String front()");
      expect(frontItem?.documentationDe).toBeTruthy();

      const enqueueItem = items.find((i) => i.label === "enqueue");
      expect(enqueueItem?.detail).toContain("enqueue(String");
    });

    it("keeps the types of a list chosen by `c ? a : b` or `switch`", () => {
      for (const code of ["a.", "b.", "(args.length == 0 ? q : null)."]) {
        const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    var a = args.length == 0 ? q : null;
    var b = switch (args.length) { case 0 -> q; default -> null; };
    ${code}
  }
}`;
        const items = lsp.getCompletions(URI, source, source.lastIndexOf(code) + code.length);
        expect(items.find((i) => i.label === "front")?.detail, code).toContain("String front()");
      }
    });

    it("knows all members of a value that is a class and an interface at once", () => {
      const source = `interface Named { String named(int number); default void both(int number) { } }
interface Loud extends Other { default void loud() { } }
interface Other { default void other(int volume) { } }
class Animal { private int secret; int age; void sound() { } public void both(int number) { } }
class Hen extends Animal implements Named, Loud { public String named(int number) { return ""; } }
class Cow extends Animal implements Named, Loud { public String named(int number) { return ""; } }
public class Main {
  public static void main(String[] args) {
    var x = args.length > 0 ? new Hen() : new Cow();
    var all = args.length > 0 ? new Hen[1] : new Cow[1];
    x.named(1);
    x.other(1);
    x.
  }
}`;
      const labels = lsp.getCompletions(URI, source, source.lastIndexOf("x.") + 2).map((i) => i.label);
      expect(labels).toEqual(expect.arrayContaining(["age", "sound", "named", "loud", "other", "toString"]));
      expect(labels.filter((l) => l === "both")).toEqual(["both"]);
      expect(labels).not.toContain("secret");

      const complete = source.replace("    x.\n", "");
      expect(lsp.getHover(URI, complete, complete.indexOf("named(1)") + 1)?.signature).toContain("Named.String named(int number)");
      expect(lsp.getSignatureHelp(URI, complete, complete.indexOf("named(1)") + 6)?.signatures.map((s) => s.label)).toEqual(["String named(int number)"]);
      expect(lsp.getSignatureHelp(URI, complete, complete.indexOf("other(1)") + 6)?.signatures.map((s) => s.label)).toEqual(["void other(int volume)"]);
      expect(lsp.getInlayHints(URI, complete).filter((h) => h.kind === "type").map((h) => h.label)).toEqual([
        ": Animal & Named & Loud",
        ": (Animal & Named & Loud)[]",
      ]);
    });

    it("does not promise a String if `c ? a : b` can also be a queue of something else", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    Queue<Integer> r = new Queue<>();
    var a = args.length == 0 ? q : r;
    a.
  }
}`;
      const items = lsp.getCompletions(URI, source, source.lastIndexOf("a.") + 2);
      expect(items.find((i) => i.label === "front")?.detail).toBe("Comparable<? extends Comparable<?>> front()");
      expect(lsp.getInlayHints(URI, source.replace("a.\n", "\n")).map((h) => h.label)).toContain(": Queue<? extends Comparable<? extends Comparable<?>>>");
    });

    it("completes the variables of a static block", () => {
      const source = `public class Main {
  static int[] squares = new int[5];
  static {
    int half = 2;
    ha
  }
}`;
      const items = lsp.getCompletions(URI, source, source.indexOf("ha\n") + 2);
      expect(items.find((i) => i.label === "half")?.detail).toBe("int half");
    });

    it("only offers members that can be used at that place", () => {
      const source = `interface Shape {
  int SIDES = 4;
  static int count() { return 1; }
}
class Square implements Shape {
  private int size;
  int area() { return this.si; }
}
public class Main {
  public static void main(String[] args) {
    Square s = new Square();
    s.a;
    Square.S;
  }
}`;
      const labelsBehind = (code: string): string[] =>
        lsp.getCompletions(URI, source, source.indexOf(code) + code.indexOf(".") + 1).map((i) => i.label);
      expect(labelsBehind("this.si")).toEqual(expect.arrayContaining(["size", "area"]));
      expect(labelsBehind("s.a;")).toContain("area");
      expect(labelsBehind("s.a;")).not.toContain("size");
      expect(labelsBehind("Square.S")).toEqual(["SIDES"]);
    });

    it("ranks partial prefix completions on `q.en`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    q.en
  }
}`;
      const offset = source.indexOf("q.en") + 4;
      const items = lsp.getCompletions(URI, source, offset);
      expect(items.length).toBeGreaterThan(0);
      expect(items[0]!.label).toBe("enqueue");
    });

    it("completes Turtle methods on `t.`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    Turtle t = new Turtle();
    t.
  }
}`;
      const offset = source.indexOf("t.") + 2;
      const items = lsp.getCompletions(URI, source, offset);
      const labels = items.map((i) => i.label);

      expect(labels).toContain("forward");
      expect(labels).toContain("right");
      expect(labels).toContain("left");
      expect(labels).toContain("penUp");
      expect(labels).toContain("setColor");
    });

    it("completes System.out methods on `System.out.`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    System.out.
  }
}`;
      const offset = source.indexOf("System.out.") + "System.out.".length;
      const items = lsp.getCompletions(URI, source, offset);
      const labels = items.map((i) => i.label);

      expect(labels).toContain("println");
      expect(labels).toContain("print");
    });

    it("completes String methods on `s.` and array `.length` on `arr.`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    String s = "Hallo";
    s.
  }
}`;
      const offset = source.indexOf("s.") + 2;
      const items = lsp.getCompletions(URI, source, offset);
      const labels = items.map((i) => i.label);
      expect(labels).toContain("length");
      expect(labels).toContain("equals");
      expect(labels).toContain("substring");
      expect(labels).toContain("charAt");

      const arrSource = `public class Main {
  public static void main(String[] args) {
    int[] arr = new int[3];
    arr.
  }
}`;
      const arrOffset = arrSource.indexOf("arr.") + 4;
      const arrItems = lsp.getCompletions(URI, arrSource, arrOffset);
      expect(arrItems.some((i) => i.label === "length" && i.kind === "field")).toBe(true);
    });

    it("provides lexical scope completions for locals, classes, and keywords", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    int zaehler = 42;
    zaeh
  }
}`;
      const offset = source.indexOf("zaeh") + 4;
      const items = lsp.getCompletions(URI, source, offset);
      expect(items[0]?.label).toBe("zaehler");
      expect(items[0]?.kind).toBe("variable");
    });

    it("returns [] for completions inside string literals and comments", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    String msg = "hello";
    // qu
    /* block qu */
  }
}`;
      const insideString = source.indexOf('"hello"') + 6; // right after `hello` inside quotes
      expect(lsp.getCompletions(URI, source, insideString)).toEqual([]);

      const insideLineComment = source.indexOf("// qu") + "// qu".length;
      expect(lsp.getCompletions(URI, source, insideLineComment)).toEqual([]);

      const insideBlockComment = source.indexOf("/* block qu") + "/* block qu".length;
      expect(lsp.getCompletions(URI, source, insideBlockComment)).toEqual([]);
    });
  });

  it("never shows the inner name of an exception from Java next to an own class of that name", () => {
    const uri = "ws:///Main.java";
    const source = `class Exception { }
class Throwable { }
public class Main {
  static java.lang.Exception first(java.lang.Exception[] all, java.lang.Throwable cause) { all[0].initCause(cause); return all[0]; }
  public static void main(String[] args) {
    java.util.ArrayList<java.lang.Exception> list = new java.util.ArrayList<>();
    var e = new java.lang.Exception("a", null);
    list.add(e);
    Main.first(new java.lang.Exception[1], e.getCause());
  }
}`;
    const service = new JavaLanguageService();
    const shown: unknown[] = [service.getInlayHints(uri, source)];
    for (const { index } of source.matchAll(/\w+|\(/g)) {
      shown.push(service.getHover(uri, source, index), service.getDefinition(uri, source, index));
      shown.push(service.getSignatureHelp(uri, source, index + 1));
    }
    // Each of these analyzes the program anew.
    for (const place of ["list.add", "e.getCause", "Main.first"]) {
      shown.push(service.getCompletions(uri, source, source.indexOf(place) + place.lastIndexOf(".") + 1));
    }
    const text = JSON.stringify(shown);
    expect(text).not.toContain("$Java$");
    expect(text).toContain("ArrayList<java.lang.Exception> list");
    expect(text).toContain("java.lang.Throwable getCause()");
    expect(text).toContain("java.lang.Exception first(java.lang.Exception[] all, java.lang.Throwable cause)");
  });

  describe("Hover", () => {
    it("returns hover info for local variables, fields, method calls, and NRW classes", () => {
      const source = `public class Main {
  int punkte = 10;

  int verdoppeln(int x) {
    return x * 2;
  }

  public static void main(String[] args) {
    Queue<String> warte = new Queue<>();
    warte.enqueue("Jan");
    Main m = new Main();
    int erg = m.verdoppeln(m.punkte);
  }
}`;
      // Hover on NRW class `Queue`
      const queueOffset = source.indexOf("Queue<String>") + 2;
      const queueHover = lsp.getHover(URI, source, queueOffset);
      expect(queueHover?.typeName).toBe("Queue");
      expect(queueHover?.documentationDe).toContain("Warteschlange");

      // Hover on local variable `warte` in `warte.enqueue`
      const warteOffset = source.indexOf("warte.enqueue") + 2;
      const warteHover = lsp.getHover(URI, source, warteOffset);
      expect(warteHover?.typeName).toBe("Queue<String>");

      // Hover on method call `enqueue`
      const enqueueOffset = source.indexOf("enqueue") + 2;
      const enqueueHover = lsp.getHover(URI, source, enqueueOffset);
      expect(enqueueHover?.signature).toContain("enqueue(String");
      expect(enqueueHover?.documentationDe).toBeTruthy();

      // Hover on field access `punkte` in `m.punkte`
      const fieldOffset = source.indexOf("m.punkte") + 3;
      const fieldHover = lsp.getHover(URI, source, fieldOffset);
      expect(fieldHover?.typeName).toBe("int");
      expect(fieldHover?.signature).toContain("Main.punkte");
    });
  });

  describe("Go-to-Definition", () => {
    it("resolves local variable, field, and method declaration spans accurately", () => {
      const source = `public class Main {
  int score = 7;

  int helper(int v) {
    return v + score;
  }

  public static void main(String[] args) {
    Main app = new Main();
    int total = app.helper(app.score);
    System.out.println(total);
  }
}`;
      // Local var `total` in println(total)
      const totalUse = source.lastIndexOf("total") + 2;
      const totalDef = lsp.getDefinition(URI, source, totalUse);
      expect(totalDef?.kind).toBe("local");
      expect(totalDef?.name).toBe("total");
      expect(source.slice(totalDef!.span.from, totalDef!.span.to)).toBe("total");
      expect(totalDef!.span.from).toBe(source.indexOf("int total") + 4);

      // Field `score` in `app.score`
      const scoreUse = source.indexOf("app.score") + 5;
      const scoreDef = lsp.getDefinition(URI, source, scoreUse);
      expect(scoreDef?.kind).toBe("field");
      expect(scoreDef?.name).toBe("score");
      expect(scoreDef!.span.from).toBe(source.indexOf("int score") + 4);

      // Method `helper` in `app.helper(...)`
      const helperUse = source.indexOf("app.helper") + 5;
      const helperDef = lsp.getDefinition(URI, source, helperUse);
      expect(helperDef?.kind).toBe("method");
      expect(helperDef?.name).toBe("helper");
      expect(helperDef!.span.from).toBeLessThan(helperUse);
    });

    it("resolves class definitions across multiple files", () => {
      const helperUri = "ws:///Helper.java";
      const helperSource = `public class Helper {
  public static int add(int a, int b) {
    return a + b;
  }
}`;
      const mainSource = `public class Main {
  public static void main(String[] args) {
    int r = Helper.add(2, 3);
  }
}`;
      const addUse = mainSource.indexOf("Helper.add") + 8;
      const def = lsp.getDefinition(URI, mainSource, addUse, {
        extraFiles: [{ uri: helperUri, source: helperSource }],
      });
      expect(def?.uri).toBe(helperUri);
      expect(def?.kind).toBe("method");
      expect(def?.name).toBe("add");
    });
  });

  describe("Signature Help", () => {
    it("tracks activeParameter index 0, 1, and 2 inside multi-arg calls", () => {
      const source = `public class Main {
  static int calc(int alpha, double beta, String gamma) {
    return alpha;
  }
  public static void main(String[] args) {
    calc(1, 2.5, "ok");
  }
}`;
      const openParen = source.indexOf("calc(1") + "calc(".length;
      const afterFirstComma = source.indexOf("2.5");
      const afterSecondComma = source.indexOf('"ok"');

      const sig0 = lsp.getSignatureHelp(URI, source, openParen);
      expect(sig0?.activeParameter).toBe(0);
      expect(sig0?.signatures[0]?.parameters.map((p) => p.name)).toEqual([
        "alpha",
        "beta",
        "gamma",
      ]);

      const sig1 = lsp.getSignatureHelp(URI, source, afterFirstComma);
      expect(sig1?.activeParameter).toBe(1);

      const sig2 = lsp.getSignatureHelp(URI, source, afterSecondComma);
      expect(sig2?.activeParameter).toBe(2);
    });

    it("ignores commas inside comments and string literals in SignatureHelp", () => {
      const source = `public class Main {
  static void f(int a, int b) {}
  static void greet(String msg, int times) {}

  public static void main(String[] args) {
    f(1 /* , */, 2);
    greet("a, b", 5);
  }
}`;
      const fArg2Offset = source.indexOf("/* , */, 2") + "/* , */, ".length;
      const fSig = lsp.getSignatureHelp(URI, source, fArg2Offset);
      expect(fSig).not.toBeNull();
      expect(fSig!.activeParameter).toBe(1);
      expect(fSig!.signatures[0]?.parameters.map((p) => p.name)).toEqual(["a", "b"]);

      const insideGreetString = source.indexOf('"a, b"') + 4; // inside `"a, |b"`
      const greetSig = lsp.getSignatureHelp(URI, source, insideGreetString);
      expect(greetSig).not.toBeNull();
      expect(greetSig!.activeParameter).toBe(0);
      expect(greetSig!.signatures[0]?.label).toContain("greet(");
    });
  });

  describe("Quick Fixes", () => {
    it("replaces String `==` and `!=` (J005) with `.equals(...)` / `!.equals(...)`", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    String a = "hi";
    String b = "hi";
    boolean eq = a == b;
    boolean ne = a != b;
  }
}`;
      const diags = lsp.getDiagnostics(URI, source);
      const j005Diags = diags.filter((d) => d.code === "J005");
      expect(j005Diags.length).toBe(2);

      const fixes = lsp.getQuickFixes(URI, source, j005Diags);
      expect(fixes.length).toBe(2);

      const eqFix = fixes.find((f) => f.title.includes("a.equals(b)") && !f.title.includes("!"));
      expect(eqFix).toBeDefined();
      const patchedEq = applyQuickFixToSource(source, URI, eqFix!);
      expect(patchedEq).toContain("boolean eq = a.equals(b);");

      const neFix = fixes.find((f) => f.title.includes("!a.equals(b)"));
      expect(neFix).toBeDefined();
      const patchedNe = applyQuickFixToSource(source, URI, neFix!);
      expect(patchedNe).toContain("boolean ne = !a.equals(b);");
    });

    it("suggests Levenshtein typo quick fix (`Meintest du '...'?`) for J202", () => {
      const source = `public class Main {
  public static void main(String[] args) {
    int counter = 1;
    System.out.println(countre);
  }
}`;
      const diags = lsp.getDiagnostics(URI, source);
      const unresolved = diags.filter((d) => d.code === "J202");
      expect(unresolved.length).toBeGreaterThanOrEqual(1);

      const fixes = lsp.getQuickFixes(URI, source, unresolved);
      const typoFix = fixes.find((f) => f.title === "Meintest du 'counter'?");
      expect(typoFix).toBeDefined();

      const patched = applyQuickFixToSource(source, URI, typoFix!);
      expect(patched).toContain("System.out.println(counter);");
    });
  });

  describe("Expressions that are no statement", () => {
    const inMain = (line: string) =>
      `public class Main {\n  public static void main(String[] args) {\n    Queue<String> q = new Queue<>();\n    ${line}\n  }\n}`;

    it("does not offer `print` for `println` and the other way round", () => {
      for (const line of ['System.out.println "a");', "System.out.println;", 'System.out.print "a");']) {
        const source = inMain(line);
        const diags = lsp.getDiagnostics(URI, source);
        expect(diags.map((d) => d.headline), line).toEqual(["Das ist keine Anweisung."]);
        expect(lsp.getQuickFixes(URI, source, diags), line).toEqual([]);
      }
    });

    it("still completes members and types in an unfinished line", () => {
      for (const line of ["q.fr", "q.fr;", "q."]) {
        const source = inMain(line);
        const offset = source.indexOf(line) + line.replace(";", "").length;
        const labels = lsp.getCompletions(URI, source, offset).map((i) => i.label);
        expect(labels, line).toContain("front");
      }
      const source = inMain("q;");
      expect(JSON.stringify(lsp.getHover(URI, source, source.indexOf("q;")))).toContain("Queue<String>");
    });
  });

  describe("Text methods, Character and Math.random", () => {
    const inMain = (body: string): string => `public class Main {
  public static void main(String[] args) {
    String s = "Baum";
    ${body}
  }
}`;
    const after = (source: string, marker: string): number =>
      source.indexOf(marker) + marker.length;

    it.each([
      ["s.", ["split", "equalsIgnoreCase", "lastIndexOf", "toCharArray", "repeat", "isBlank"]],
      ["Character.", ["isDigit", "isLetter", "toUpperCase", "getNumericValue"]],
      ["String.", ["format", "join", "valueOf"]],
      ["Math.", ["random"]],
      ["System.out.", ["printf"]],
    ])("completes `%s`", (receiver, expected) => {
      const source = inMain(receiver);
      const items = lsp.getCompletions(URI, source, after(source, `    ${receiver}`));
      expect(items.map((item) => item.label)).toEqual(expect.arrayContaining(expected));
      for (const name of expected) {
        expect(items.find((item) => item.label === name)?.documentationDe).toBeTruthy();
      }
    });

    it("explains a method on hover with its Java signature", () => {
      const source = inMain(`String[] t = s.split(",");`);
      const hover = lsp.getHover(URI, source, source.indexOf("split") + 1);
      expect(hover?.signature).toContain("String[] String.split(String");
      expect(hover?.documentationDe).toBeTruthy();
    });

    it("shows what the T of a class stands for in its inner classes", () => {
      const chain = `class Chain<T> { class Node { T value; Node next; T get() { return value; } void set(T value, Node next) { } } Node first; }
class Names extends Chain<String> { void run() { first.value = "x"; } }`;
      const source = `${chain}\n${inMain(`Chain<String> c = new Chain<>(); var node = c.first; c.first.value = "x"; node.next.get(); node.set("x", node); `)}`;
      const signatureOf = (place: string, word: string): string | undefined =>
        lsp.getHover(URI, source, source.lastIndexOf(place) + place.indexOf(word))?.signature;
      expect(signatureOf("var node", "node")).toBe("Chain<String>.Node node");
      expect(signatureOf(`c.first.value = "x"`, "value")).toBe("String Node.value");
      expect(signatureOf(`c.first.value = "x"`, "first")).toBe("Chain<String>.Node Chain.first");
      expect(signatureOf(`run() { first.value`, "value")).toBe("String Node.value");
      expect(signatureOf("next.get()", "get")).toBe("Node.String get()");
      expect(signatureOf("node.set(", "set")).toBe("Node.void set(String value, Chain<String>.Node next)");

      const open = source.replace("c.first.value = ", "c.first. ");
      const items = lsp.getCompletions(URI, open, open.indexOf("c.first. ") + "c.first.".length);
      expect(items.map((item) => item.detail)).toEqual(expect.arrayContaining(["String value", "Chain<String>.Node next", "String get()"]));
    });

    it("keeps the last parameter active for a variable number of values", () => {
      const source = inMain(`String t = String.format("%d %d %d", 1, 2, 3);`);
      const help = lsp.getSignatureHelp(URI, source, source.indexOf(", 3") + 2);
      const signature = help?.signatures[help.activeSignature];
      expect(signature?.label).toContain("format(");
      expect(help?.activeParameter).toBe(signature!.parameters.length - 1);
    });

    it.each([
      [`System.out.prinf("%d", 1);`, "printf"],
      [`System.out.prnt("a");`, "print"],
      [`System.out.printn("a");`, "println"],
    ])("suggests the closest name for %s", (body, expected) => {
      const source = inMain(body);
      const fixes = lsp.getQuickFixes(URI, source, lsp.getDiagnostics(URI, source));
      expect(fixes.map((fix) => fix.title)).toEqual([`Meintest du '${expected}'?`]);
    });

    it("offers a spelling fix for a typo but none for a method only Java has", () => {
      const typo = inMain(`boolean b = s.equalsIgnorCase("baum");`);
      const typoFixes = lsp.getQuickFixes(URI, typo, lsp.getDiagnostics(URI, typo));
      expect(typoFixes.map((fix) => fix.title)).toContain("Meintest du 'equalsIgnoreCase'?");

      const missing = inMain(`boolean b = s.matches("a");`);
      const diagnostics = lsp.getDiagnostics(URI, missing);
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain("J205");
      const fixes = lsp.getQuickFixes(URI, missing, diagnostics);
      expect(fixes.filter((fix) => fix.title.startsWith("Meintest du"))).toEqual([]);
    });
  });

  describe("Lists, wrapper classes and own generic methods", () => {
    const inMain = (body: string): string => `public class Main {
  static int sum(int... values) { return values.length; }
  static <T extends Comparable<T>> T largest(ArrayList<T> list) { return list.get(0); }
  public static void main(String[] args) {
    HashMap<String, Double> prices = new HashMap<>();
    ArrayList<Integer> list = new ArrayList<>();
    Integer number = 5;
    ${body}
  }
}`;
    const details = (receiver: string): string[] => {
      const source = inMain(receiver);
      return lsp.getCompletions(URI, source, source.indexOf(`    ${receiver}\n`) + 4 + receiver.length).map((i) => i.detail ?? "");
    };

    it.each([
      ["prices.", "Double get(Object key)"],
      ["prices.", "Set<String> keySet()"],
      ["prices.", "Set<Entry<String, Double>> entrySet()"],
      ["prices.keySet().", "Iterator<String> iterator()"],
      ["prices.entrySet().iterator().next().", "Double getValue()"],
      ["list.iterator().", "Integer next()"],
      ["(number > 3 ? list : null).", "Integer get(int"],
      ["(switch (1) { case 1 -> list; default -> null; }).", "Integer get(int"],
      ["number.", "int compareTo(Integer"],
      ["largest(list).", "int intValue()"],
      ["Double.", "double parseDouble(String"],
    ])("completes `%s` with `%s`", (receiver, expected) => {
      expect(details(receiver).filter((d) => d.includes(expected))).toHaveLength(1);
    });

    it("shows any number of values in the signature and keeps that parameter active", () => {
      const source = inMain(`sum(1, 2, 3);`);
      const help = lsp.getSignatureHelp(URI, source, source.indexOf("2, 3") + 4);
      expect(help?.signatures[0]?.label).toContain("sum(int... values)");
      expect(help?.activeParameter).toBe(0);
    });

    it.each(["Number", "Byte", "Short", "Long", "Character", "Boolean"])("offers nothing of Java for an own class %s", (name) => {
      const at = (expression: string): string => `public class Main { void f() { ${expression} } } class ${name} { int ownField = 1; }`;
      const source = at(`new ${name}().`);
      const labels = lsp.getCompletions(URI, source, source.indexOf(`).`, source.indexOf("new ")) + 2).map((item) => item.label);
      expect([...labels].sort()).toEqual(["equals", "hashCode", "ownField", "toString"]);
      for (const method of ["intValue", "compareTo", "charValue", "booleanValue"]) {
        const call = at(`new ${name}().${method}(1);`);
        expect(lsp.getSignatureHelp(URI, call, call.indexOf("1)"))).toBeNull();
      }
      const declaration = at(`${name} x = null;`);
      expect(lsp.getHover(URI, declaration, declaration.indexOf(`${name} x`) + 1)?.signature).toContain(`class ${name}`);
    });

    it.each([
      ['Double.valueOf("1.5");', "valueOf", "Double Double.valueOf(String)"],
      ["Integer.valueOf(5);", "valueOf", "Integer Integer.valueOf(int)"],
      ["Integer.compare(1, 2);", "compare", "int Integer.compare(int, int)"],
      ["number.compareTo(5);", "compareTo", "int Integer.compareTo(Integer)"],
      ["Double.toString(1.5);", "toString", "String Double.toString(double)"],
      ["number.intValue();", "intValue", "int Number.intValue()"],
    ])("explains `%s` with the names of Java", (body, name, signature) => {
      const source = inMain(body);
      expect(lsp.getHover(URI, source, source.indexOf(`.${name}`) + 2)?.signature).toBe(signature);
    });

    it.each([
      ["Integer.max(1, 2);", "max", "int Integer.max(int, int)"],
      ["Long.min(1L, 2L);", "min", "long Long.min(long, long)"],
      ["Double.max(1.5, 2);", "max", "double Double.max(double, double)"],
      ["Math.max(1, 2);", "max", "int Math.max(int, int)"],
    ])("names the class in front of `%s`", (body, name, signature) => {
      const source = inMain(body);
      const hover = lsp.getHover(URI, source, source.indexOf(`.${name}`) + 2);
      expect(hover?.signature).toBe(signature);
      expect(hover?.documentationDe).toBeTruthy();
    });

    it.each([
      ["Integer", "sum", "BinaryOperator<Integer>", "int Integer.sum(int, int)"],
      ["Integer", "max", "BinaryOperator<Integer>", "int Integer.max(int, int)"],
      ["Double", "min", "DoubleBinaryOperator", "double Double.min(double, double)"],
      ["Integer", "compare", "Comparator<Integer>", "int Integer.compare(int, int)"],
      ["Long", "compareTo", "Comparator<Long>", "int Long.compareTo(Long)"],
      ["Integer", "valueOf", "Function<String, Integer>", "Integer Integer.valueOf(String)"],
      ["Integer", "parseInt", "Function<String, Integer>", "int Integer.parseInt(String)"],
      ["Integer", "intValue", "Function<Integer, Integer>", "int Number.intValue()"],
      ["Double", "toString", "DoubleFunction<String>", "String Double.toString(double)"],
      ["Math", "max", "BinaryOperator<Integer>", "int Math.max(int, int)"],
      ["String", "indexOf", "BiFunction<String, String, Integer>", "int String.indexOf(String)"],
    ])("explains `%s::%s` for a %s with the names of Java", (cls, name, type, signature) => {
      const source = `import java.util.*; import java.util.function.*; public class Main { void f() { ${type} f = ${cls}::${name}; } }`;
      const hover = lsp.getHover(URI, source, source.indexOf("::") + 3);
      expect(hover?.signature).toBe(signature);
      expect(hover?.documentationDe !== undefined).toBe(name !== "toString");
    });

    // Every method the editor offers behind `Name::`, looked at in code that really calls it.
    it.each(["Byte", "Short", "Integer", "Long", "Double", "Boolean", "Character", "String", "Math"])("shows no internal name for a method of %s", (cls) => {
      const imports = "import java.util.*; import java.util.function.*;";
      const open = `${imports} public class Main { void f() { Object f = ${cls}::; } }`;
      const offered = lsp.getCompletions(URI, open, open.indexOf("::") + 2).filter((item) => item.kind === "method");
      expect(offered.length).toBeGreaterThan(5);
      let found = 0;
      for (const { label, detail } of offered) {
        const [, returnType, list] = /^(\S+) \w+\((.*)\)$/.exec(detail)!;
        const params = list === "" ? [] : list!.split(", ").map((param) => param.split(" ")[0]);
        for (const types of [params, [cls, ...params]]) {
          const wanted = types.map((type, i) => `${type!.replace("...", "[]")} p${i}`).join(", ");
          const source = `${imports} interface Use { ${returnType} go(${wanted}); } public class Main { void f() { Use f = ${cls}::${label}; } }`;
          const hover = lsp.getHover(URI, source, source.indexOf("::") + 3);
          if (hover === null) continue;
          found++;
          expect(hover.signature).toMatch(new RegExp(`^\\S+ (?:${cls}|Number|Object|Comparable)\\.${label}\\(`));
        }
      }
      expect(found).toBeGreaterThanOrEqual(offered.length / 2);
    }, 120_000);

    it("does not describe own classes with the texts of the library", () => {
      for (const name of ["Long", "Number", "Scanner"]) {
        const source = `public class Main { void f() { ${name} x = null; new ${name}(); } } class ${name} { }`;
        for (const place of [`${name} x`, `${name}()`, `${name} { }`]) {
          const hover = lsp.getHover(URI, source, source.indexOf(place) + 1);
          expect(hover?.signature, place).toBe(`class ${name}`);
          expect(hover?.documentationDe, place).toBeUndefined();
        }
        const item = lsp.getCompletions(URI, source, source.indexOf(`${name} x`)).find((i) => i.label === name);
        expect(item?.documentationDe).toBeUndefined();
      }
    });

    it("shows interfaces of the library with their package next to own classes with the same name", () => {
      const source = `import java.util.*; public class Main { void f(HashMap<String, Integer> m, ArrayList<String> l) {
        for (var e : m.entrySet()) e.getKey(); l.iterator().hasNext(); } } class Entry { } class Iterator { }`;
      const plain = source.replace("class Entry { } class Iterator { }", "");
      for (const [method, signature] of [["getKey", "Entry.String getKey()"], ["hasNext", "Iterator.boolean hasNext()"]] as const) {
        const packageName = method === "getKey" ? "java.util.Map" : "java.util";
        const hover = lsp.getHover(URI, source, source.indexOf(method) + 1);
        expect(hover?.signature).toBe(`${packageName}.${signature}`);
        expect(hover).toEqual({ ...lsp.getHover(URI, plain, plain.indexOf(method) + 1), signature: hover?.signature });
        expect(lsp.getHover(URI, plain, plain.indexOf(method) + 1)?.signature).toBe(signature);
        expect(hover?.documentationDe).toBeTruthy();
      }
    });

    it.each(["Number", "Byte", "Short", "Integer", "Long", "Double", "Character", "Boolean"])("explains the type %s", (name) => {
      const source = inMain(`${name} x = null;`);
      const hover = lsp.getHover(URI, source, source.indexOf(`${name} x`) + 1);
      expect(hover?.signature).toBe(`class ${name}`);
      expect(hover?.documentationDe).toBeTruthy();
    });

    it("names the element type of a loop over a list", () => {
      const source = inMain(`for (var entry : prices.entrySet()) { System.out.println(entry); }`);
      const hover = lsp.getHover(URI, source, source.indexOf("println(entry") + 9);
      expect(hover?.signature).toContain("Entry<String, Double> entry");
    });
  });

  describe("Lambda expressions and method references", () => {
    const PRELUDE = `import java.util.*;
import java.util.function.*;
class Person {
  String name;
  String getName() { return name; }
  static int count(Person p) { return 1; }
}
public class Main {
  int add(int n) { return n; }
  public static void main(String[] args) {
    ArrayList<Person> list = new ArrayList<>();
    HashMap<String, Integer> map = new HashMap<>();
    Main main = new Main();
    int outside = 3;
    `;
    /** The program with `line` in it and the place of `|`. */
    const at = (line: string): [string, string, number] => {
      const source = `${PRELUDE}${line}\n  }\n}\n`;
      const offset = source.indexOf("|", PRELUDE.length);
      return [URI, source.slice(0, offset) + source.slice(offset + 1), offset];
    };
    const items = (line: string) => lsp.getCompletions(...at(line));
    const labels = (line: string): string[] => items(line).map((i) => i.label);

    it.each([
      ["list.|", ["forEach", "removeIf", "replaceAll", "sort"]],
      ["map.|", ["computeIfAbsent", "forEach", "merge"]],
      ["Comparator.|", ["comparing", "comparingInt", "naturalOrder", "reverseOrder"]],
      ["Function<String, Integer> f = String::length; f.|", ["apply", "andThen", "compose"]],
    ])("completes `%s` with an explanation", (line, expected) => {
      const found = items(line);
      for (const name of expected) {
        expect(found.find((i) => i.label === name)?.documentationDe, name).toBeTruthy();
      }
      expect(found.filter((i) => i.label.includes("$"))).toEqual([]);
    });

    it.each([
      ["list.forEach(p -> p.|", "getName"],
      ["list.forEach(p -> p.|);", "getName"],
      ["list.forEach(p -> { p.| });", "getName"],
      ["list.sort((a, b) -> a.|);", "getName"],
      ["list.sort(Comparator.comparing(p -> p.|));", "getName"],
      ["map.forEach((word, n) -> n.|);", "intValue"],
      ["Predicate<Person> f = p -> p.name.is|", "isEmpty"],
    ])("knows the type of the parameter in `%s`", (line, expected) => {
      expect(labels(line)).toContain(expected);
    });

    it("offers parameters and variables of a lambda expression only inside it", () => {
      const inside = labels("list.forEach(p -> { int inner = 1; | });");
      expect(inside).toEqual(expect.arrayContaining(["p", "inner", "outside"]));
      const behind = labels("list.forEach(p -> { int inner = 1; }); |");
      expect(behind).toContain("outside");
      expect(behind).not.toContain("p");
      expect(behind).not.toContain("inner");
    });

    it("offers methods without parentheses behind `::`", () => {
      const inserted = (line: string) => items(line).map((i) => i.insertText);
      expect(inserted("Supplier<Person> f = Person::|;")).toEqual(expect.arrayContaining(["getName", "count", "new"]));
      expect(inserted("IntUnaryOperator f = main::|;")).toContain("add");
      expect(inserted("IntUnaryOperator f = main::|;")).not.toContain("new");
      expect(inserted("IntFunction<int[]> f = int[]::|;")).toEqual(["new"]);
      expect(inserted("Consumer<String> f = System.out::|;")).toContain("println");
    });

    it.each([
      ["list.forEach(|p -> System.out.println(p));", "Person p", "parameter"],
      ["list.forEach(p -> System.out.println(|p));", "Person p", "parameter"],
      ["list.forEach(p -> System.out.println(|outside));", "int outside", "local"],
      ["ArrayList<? extends Person> some = list; some.forEach(p -> System.out.println(|p));", "Person p", "parameter"],
      ["list.sort(Comparator.comparing(Person::|getName));", "String getName()", "method"],
      ["IntUnaryOperator f = main::|add;", "int add(int n)", "method"],
      ["IntUnaryOperator f = |main::add;", "Main main", "local"],
      ["|Function<String, Integer> f = String::length;", "interface Function<T, R>", "class"],
      ["list.|forEach(System.out::println);", "forEach(Consumer<? super Person> action)", "method"],
    ])("explains and finds `%s`", (line, signature, kind) => {
      expect(lsp.getHover(...at(line))?.signature).toContain(signature);
      expect(lsp.getDefinition(...at(line))?.kind).toBe(kind);
    });

    it.each([
      ["Übung::|", ["getGröße", "öffne", "new"]],
      ["Übung::getGrö|", ["getGröße"]],
      ["Schüler::|", ["ändere", "new"]],
      ["Schüler<String>::|", ["ändere", "new"]],
      ["Map.Entry::|", ["getKey", "comparingByValue"]],
      ["Map.Entry<String, Integer>::|", ["getKey", "comparingByValue"]],
      ["java.lang.String::|", ["length", "valueOf", "new"]],
      ["java.util.ArrayList<String>::|", ["size", "new"]],
      ["Übung[]::|", ["new"]],
    ])("knows the class in front of `%s`", (line, expected) => {
      const [uri, source, offset] = at(`Object f = ${line};`);
      const own = "class Übung { int größe; int getGröße() { return größe; } static void öffne() { } }\nclass Schüler<T> { T ändere() { return null; } }\n";
      const found = lsp.getCompletions(uri, source + own, offset).map((i) => i.label);
      expect(found).toEqual(expect.arrayContaining(expected));
      // The methods of `Map` are not those of `Map.Entry`.
      expect(found).not.toContain("put");
    });

    it.each([
      ["list.sort(|)", "sort(Comparator<? super Person> c)", 0],
      ['map.merge("a", 1, |)', "merge(String key, Integer value, BiFunction<", 2],
      ["BiFunction<Integer, String, Person> f = null; f.apply(1, |)", "Person apply(Integer t, String u)", 1],
      ["list.forEach(p -> main.add(|))", "int add(int n)", 0],
    ])("shows the signature in `%s`", (line, label, parameter) => {
      const help = lsp.getSignatureHelp(...at(line));
      expect(help?.signatures[help.activeSignature]?.label).toContain(label);
      expect(help?.activeParameter).toBe(parameter);
    });
  });

  it("copes with unfinished code", () => {
    const program = `class Pair<A, B> { A a; B b; }
class Same<T> extends Pair<T, T> { }
class Main {
  void main(String[] args) {
    HashMap<String, Integer> m = new HashMap<>();
    HashMap<String, Integer> n = new HashMap<String, Integer>();
    var x = args.length > 0 ? m : n;
    Pair<String, Integer> p = null;
    var y = switch (args.length) { case 1 -> p; case 2 -> new Same<String>(); default -> new Pair<Object, String>(); };
  }
}`;
    // While `HashMap<String, Integer>` is being typed, the second type is missing.
    const lists = [...program.matchAll(/<(\w+), \w+>/g)].map(({ 0: list, 1: first, index }) => {
      return [`${program.slice(0, index)}<${first}>${program.slice(index + list.length)}`, index + 1 + first!.length] as const;
    });
    const beginnings = [...program.matchAll(/\w+|[^\s\w]/g)]
      .filter((_, i) => i % 10 === 0)
      .map(({ 0: token, index }) => [program.slice(0, index + token.length), index + token.length] as const);
    for (const [source, offset] of [...lists, ...beginnings]) {
      const diagnostics = lsp.getDiagnostics(URI, source);
      expect(diagnostics, source).not.toEqual([]);
      expect(() => lsp.getQuickFixes(URI, source, diagnostics), source).not.toThrow();
      expect(() => lsp.getCompletions(URI, source, offset), source).not.toThrow();
      expect(() => lsp.getSignatureHelp(URI, source, offset), source).not.toThrow();
      expect(() => lsp.getHover(URI, source, offset - 1), source).not.toThrow();
      expect(() => lsp.getInlayHints(URI, source), source).not.toThrow();
    }
  }, 30_000);

  describe("Inlay Hints", () => {
    it("emits inferred type hints for `var` and parameter-name hints for multi-arg calls", () => {
      const source = `public class Main {
  static void drawArc(int radius, int angle) {}

  public static void main(String[] args) {
    var q = new Queue<String>();
    var sum = 10 + 20;
    drawArc(50, 90);
  }
}`;
      const hints = lsp.getInlayHints(URI, source);
      const typeHints = hints.filter((h) => h.kind === "type");
      const paramHints = hints.filter((h) => h.kind === "parameter");

      expect(typeHints.some((h) => h.label === ": Queue<String>")).toBe(true);
      expect(typeHints.some((h) => h.label === ": int")).toBe(true);
      expect(paramHints.map((h) => h.label)).toEqual(["radius:", "angle:"]);
    });
  });
});
