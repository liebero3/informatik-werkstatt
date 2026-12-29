import { describe, expect, it } from "vitest";
import { typeToString, WRAPPER_TYPES } from "../semantics/index.js";
import { runJUnitTests } from "./junit5.js";

describe("Silent-Pass-Immune JUnit 5 Runner (@oide/java-engine/stdlib)", () => {
  it("runs @Test, @BeforeEach, @AfterEach and supports org.junit.jupiter.api imports", () => {
    const source = `
      import org.junit.jupiter.api.Assertions;
      import org.junit.jupiter.api.BeforeEach;
      import org.junit.jupiter.api.AfterEach;
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class CalculatorTest {
        int base;
        int cleaned;

        @BeforeEach
        void setUp() {
          this.base = 10;
          this.cleaned = 0;
        }

        @AfterEach
        void tearDown() {
          this.cleaned = 1;
        }

        @Test
        void testPrimitivesAndStrings() {
          assertEquals(15, base + 5);
          assertEquals(10000000000L, 5000000000L * 2L);
          assertEquals(3.14, 3.14159, 0.01);
          assertEquals(true, base > 0);
          assertEquals("Hallo", "Hal" + "lo");
          assertNotEquals(99, base);
          assertTrue(base == 10);
          assertFalse(base == 20);
          assertNull(null);
          assertNotNull("ok");
        }

        @Test
        void testNrwListInsideJUnit() {
          List<String> list = new List<>();
          list.append("A");
          list.append("B");
          list.toFirst();
          Assertions.assertEquals("A", list.getContent());
          list.next();
          Assertions.assertEquals("B", list.getContent());
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(2);
    expect(report.passed).toBe(2);
    expect(report.failed).toBe(0);
    expect(report.cases.map((c) => c.status)).toEqual(["passed", "passed"]);
  });

  it("enforces strict PER_METHOD isolation (field mutations in testA do NOT leak into testB)", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class IsolationTest {
        int counter = 0;
        static int staticCounter = 0;

        @Test
        void testA() {
          counter += 42;
          staticCounter += 99;
          assertEquals(42, counter);
          assertEquals(99, staticCounter);
        }

        @Test
        void testB() {
          assertEquals(0, counter);
          assertEquals(0, staticCounter);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(2);
    expect(report.passed).toBe(2);
    expect(report.failed).toBe(0);
  });

  it("ANTI-SILENT-PASS: two distinct objects with identical toString() but no equals() override MUST FAIL assertEquals", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      class NoEqualsBox {
        int val;
        NoEqualsBox(int val) { this.val = val; }
        public String toString() { return "Box(" + val + ")"; }
      }

      class ValuePoint {
        int x;
        int y;
        ValuePoint(int x, int y) { this.x = x; this.y = y; }
        public boolean equals(Object other) {
          if (this == other) return true;
          if (!(other instanceof ValuePoint)) return false;
          ValuePoint p = (ValuePoint) other;
          return this.x == p.x && this.y == p.y;
        }
      }

      public class EqualityTest {
        @Test
        void distinctObjectsSameToStringMustFail() {
          NoEqualsBox a = new NoEqualsBox(42);
          NoEqualsBox b = new NoEqualsBox(42);
          assertEquals(a.toString(), b.toString());
          assertEquals(a, b);
        }

        @Test
        void overriddenEqualsMustPass() {
          ValuePoint p1 = new ValuePoint(3, 4);
          ValuePoint p2 = new ValuePoint(3, 4);
          assertEquals(p1, p2);
        }

        @Test
        void overriddenEqualsDifferentValuesMustFail() {
          ValuePoint p1 = new ValuePoint(3, 4);
          ValuePoint p2 = new ValuePoint(3, 5);
          assertEquals(p1, p2);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);

    const byName = new Map(report.cases.map((c) => [c.methodName, c]));
    expect(byName.get("distinctObjectsSameToStringMustFail")?.status).toBe("failed");
    expect(byName.get("overriddenEqualsMustPass")?.status).toBe("passed");
    expect(byName.get("overriddenEqualsDifferentValuesMustFail")?.status).toBe("failed");
  });

  it("ANTI-SILENT-PASS: assertEquals(1, 2) fails, fail() fails, and assertEquals('42', 42) does not silently pass", () => {
    const mismatchTypeReport = runJUnitTests(`
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class BadTypeTest {
        @Test
        void stringVsIntMustNotPass() {
          assertEquals("42", 42);
        }
      }
    `);
    // With JLS int->Object boxing, assertEquals("42", 42) resolves to assertEquals(Object, Object)
    // and MUST fail at runtime (never silently pass via toString()).
    expect(mismatchTypeReport.passed).toBe(0);
    expect(mismatchTypeReport.failed).toBe(1);
    expect(mismatchTypeReport.cases[0]?.status).toBe("failed");

    const valueFailReport = runJUnitTests(`
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class FailTest {
        @Test
        void oneVsTwoMustFail() {
          assertEquals(1, 2);
        }

        @Test
        void explicitFailMustFail() {
          fail("boom");
        }
      }
    `);
    expect(valueFailReport.compiled).toBe(true);
    expect(valueFailReport.total).toBe(2);
    expect(valueFailReport.passed).toBe(0);
    expect(valueFailReport.failed).toBe(2);
    expect(valueFailReport.cases[0]?.status).toBe("failed");
    expect(valueFailReport.cases[0]?.message).toContain("expected: <1> but was: <2>");
    expect(valueFailReport.cases[1]?.status).toBe("failed");
    expect(valueFailReport.cases[1]?.message).toContain("boom");
  });

  it.each(Object.entries(WRAPPER_TYPES).filter(([type]) => type !== "boolean"))(
    "compares %s with its class in both directions",
    (type, wrapper) => {
      const name = typeToString(wrapper);
      const report = runJUnitTests(`
        import org.junit.jupiter.api.Test;
        import static org.junit.jupiter.api.Assertions.*;

        public class PaareTest {
          ${type} a = 5, b = 6; ${name} A = a, B = b;
          @Test void gleich() {
            assertEquals(a, a); assertEquals(a, A); assertEquals(A, a); assertEquals(A, A); assertEquals(A, a, "Text");
            assertNotEquals(a, b); assertNotEquals(a, B); assertNotEquals(A, b); assertNotEquals(A, B); assertNotEquals(a, B, "Text");
          }
          @Test void einfach() { assertEquals(a, B); }
          @Test void objekt() { assertEquals(A, b, "Text"); }
          @Test void ungleich() { assertNotEquals(A, a); }
        }
      `);
      expect(report.cases.map((c) => c.status)).toEqual(["passed", "failed", "failed", "failed"]);
      expect(report.cases[2]?.message).toMatch(/^Text ==> expected: <\S+> but was: <\S+>$/);
    },
  );

  it("ANTI-SILENT-PASS: uncaught NullPointerException & ArithmeticException report status 'error'", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class CrashTest {
        @Test
        void npeMustError() {
          String s = null;
          int len = s.length();
          assertEquals(0, len);
        }

        @Test
        void divByZeroMustError() {
          int x = 10 / 0;
          assertEquals(0, x);
        }

        @Test
        void healthyTestStillPasses() {
          assertTrue(true);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);

    const byName = new Map(report.cases.map((c) => [c.methodName, c]));
    expect(byName.get("npeMustError")?.status).toBe("error");
    expect(byName.get("npeMustError")?.message).toContain("NullPointerException");
    expect(byName.get("divByZeroMustError")?.status).toBe("error");
    expect(byName.get("divByZeroMustError")?.message).toContain("ArithmeticException");
    expect(byName.get("healthyTestStillPasses")?.status).toBe("passed");
  });

  it("handles Object.equals / Object.toString on arrays without NPE (GET_HEAP_TAG dispatch)", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class ArrayObjectTest {
        @Test
        void arrayEqualsAndToStringWork() {
          int[] arr1 = {1, 2, 3};
          int[] arr2 = {1, 2, 3};
          Object obj1 = arr1;
          Object obj2 = arr2;
          assertTrue(obj1.toString().length() > 0);
          assertTrue(obj1.equals(arr1));
          assertFalse(obj1.equals(arr2));
          assertEquals(obj1, (Object) arr1);
          assertNotEquals(obj1, obj2);
        }

        @Test
        void distinctArraysFailAssertEquals() {
          int[] arr1 = {1};
          int[] arr2 = {1};
          assertEquals((Object) arr1, (Object) arr2);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);

    const byName = new Map(report.cases.map((c) => [c.methodName, c]));
    expect(byName.get("arrayEqualsAndToStringWork")?.status).toBe("passed");
    expect(byName.get("distinctArraysFailAssertEquals")?.status).toBe("failed");
  });

  it("enforces negative/NaN delta rejection before NaN==NaN check and supports Double.* constants", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class DoubleDeltaTest {
        @Test
        void nanEqualsNanWithZeroDeltaPasses() {
          assertEquals(Double.NaN, Double.NaN, 0.0);
          assertTrue(Double.isInfinite(Double.POSITIVE_INFINITY));
          assertTrue(Double.isInfinite(Double.NEGATIVE_INFINITY));
          assertTrue(Double.MAX_VALUE > Double.MIN_VALUE);
        }

        @Test
        void nanEqualsNanWithNegativeDeltaMustFail() {
          assertEquals(Double.NaN, Double.NaN, -1.0);
        }

        @Test
        void nanEqualsNanWithNanDeltaMustFail() {
          assertEquals(Double.NaN, Double.NaN, Double.NaN);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);

    const byName = new Map(report.cases.map((c) => [c.methodName, c]));
    expect(byName.get("nanEqualsNanWithZeroDeltaPasses")?.status).toBe("passed");
    expect(byName.get("nanEqualsNanWithNegativeDeltaMustFail")?.status).toBe("failed");
    expect(byName.get("nanEqualsNanWithNanDeltaMustFail")?.status).toBe("failed");
  });

  it("reports an error case (never silent skip) when a @Test method declares parameters", () => {
    const source = `
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class ParamTest {
        @Test
        void badParameterizedTest(int x) {
          assertEquals(1, x);
        }

        @Test
        void validTest() {
          assertTrue(true);
        }
      }
    `;

    const report = runJUnitTests(source);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.total).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);

    const byName = new Map(report.cases.map((c) => [c.methodName, c]));
    expect(byName.get("badParameterizedTest")?.status).toBe("error");
    expect(byName.get("badParameterizedTest")?.message).toContain("must not declare parameters");
    expect(byName.get("validTest")?.status).toBe("passed");
  });

  it("runs the test and not the learner's own main method", () => {
    const answer = { uri: "ws:///Answer.java", source: `public class Answer { static int value() { return 2; } }` };
    const main = {
      uri: "ws:///Main.java",
      source: `public class Main { public static void main(String[] args) { System.out.println("demo"); } }`,
    };
    const test = {
      uri: "ws:///AnswerTest.java",
      source: `public class AnswerTest { @Test void isOne() { Assertions.assertEquals(1, Answer.value()); } }`,
    };

    for (const files of [[answer, main, test], [answer, test, main]]) {
      const report = runJUnitTests(files);
      expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
      expect(report.passed).toBe(0);
      expect(report.cases.map((c) => c.status)).toEqual(["failed"]);
    }
  });

  it("compiles projects whose main program reads input with Scanner", () => {
    const report = runJUnitTests([
      {
        uri: "ws:///Main.java",
        source: `public class Main { public static void main(String[] args) { Scanner sc = new Scanner(System.in); System.out.println(sc.nextLine()); } }`,
      },
      { uri: "ws:///Answer.java", source: `public class Answer { static int value() { return 1; } }` },
      {
        uri: "ws:///AnswerTest.java",
        source: `public class AnswerTest { @Test void isOne() { Assertions.assertEquals(1, Answer.value()); } }`,
      },
    ]);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.passed).toBe(1);
  });

  it("passes the seed for Math.random on to every test", () => {
    const source = `
      public class RandomTest {
        @Test void drawsFirst() { Assertions.assertEquals("", "" + Math.random()); }
        @Test void drawsAgain() { Assertions.assertEquals("", "" + Math.random()); }
      }
    `;
    const drawn = (randomSeed: number) => runJUnitTests(source, { randomSeed }).cases.map((c) => c.message);
    const [first, again] = drawn(1);
    expect(first).toContain("0.");
    expect(again).toBe(first);
    expect(drawn(2)[0]).not.toBe(first);
  });

  it("feeds the given stdin to Scanner inside a test, fresh for every test", () => {
    const source = `
      public class InputTest {
        @Test void readsLine() { Assertions.assertEquals("Ask", new Scanner(System.in).nextLine()); }
        @Test void readsLineAgain() { Assertions.assertEquals("Ask", new Scanner(System.in).nextLine()); }
      }
    `;
    for (const options of [{ stdin: "Ask\n" }, { stdinLines: ["Ask"] }, { onReadLine: () => "Ask" }]) {
      const report = runJUnitTests(source, options);
      expect(report.cases.map((c) => c.status), JSON.stringify(report.cases)).toEqual(["passed", "passed"]);
    }
    expect(runJUnitTests(source).cases.map((c) => c.status)).toEqual(["error", "error"]);
  });

  it("runs only the test classes of the given files, compiled together with the others", () => {
    const files = [
      { uri: "ws:///Queue.java", source: "public class Queue { int size() { return 0; } }" },
      {
        uri: "ws:///OpenTest.java",
        source: "class OpenTest { @Test void open() { Assertions.assertEquals(0, new Queue().size()); } }",
      },
      {
        uri: "ws:///OtherTest.java",
        source: "class OtherTest { @Test void other() { Assertions.assertEquals(1, new Queue().size()); } }",
      },
    ];
    const names = (testFileUris?: ReadonlySet<string>) =>
      runJUnitTests(files, testFileUris === undefined ? {} : { testFileUris }).cases.map(
        (c) => `${c.methodName}:${c.status}`,
      );
    expect(names()).toEqual(["open:passed", "other:failed"]);
    expect(names(new Set(["ws:///OpenTest.java"]))).toEqual(["open:passed"]);
    expect(names(new Set())).toEqual([]);
  });

  it("runs tests whose annotations name their package", () => {
    const report = runJUnitTests(`class ATest {
  int n;
  @org.junit.jupiter.api.BeforeEach void init() { n = 1; }
  @org.junit.jupiter.api.Test void one() { Assertions.assertEquals(1, n); }
}`);
    expect(report.cases.map((c) => `${c.methodName}:${c.status}`)).toEqual(["one:passed"]);
  });

  it("does not offer a time limit, which tests do not have", () => {
    const source = `import org.junit.jupiter.api.*;
class T { @Test void ok() { Assertions.assertTrue(true); } }`;
    // @ts-expect-error -- a silently ignored `timeLimitMs` would look like a working limit
    expect(runJUnitTests(source, { timeLimitMs: 1000 }).passed).toBe(1);
  });
});

// Each test compiles several programs; leave room for a busy machine.
describe("exceptions in JUnit tests", { timeout: 30_000 }, () => {
  const CLASSES = `
    import org.junit.jupiter.api.Test;
    import org.junit.jupiter.api.function.Executable;
    import static org.junit.jupiter.api.Assertions.*;

    class Konto {
      private int stand = 10;
      void abheben(int betrag) {
        if (betrag > stand) throw new IllegalArgumentException("Zu wenig Geld");
        stand = stand - betrag;
      }
    }
    class Abheben implements Executable {
      private int betrag;
      Abheben(int betrag) { this.betrag = betrag; }
      public void execute() { new Konto().abheben(betrag); }
    }`;

  function outcomes(tests: string): Record<string, string> {
    const report = runJUnitTests([{ uri: "ws:///KontoTest.java", source: `${CLASSES}\nclass KontoTest {\n${tests}\n}\n` }]);
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    return Object.fromEntries(report.cases.map((c) => [c.methodName, `${c.status}: ${c.message ?? ""}`]));
  }

  it("assertThrows checks the class and returns the exception", () => {
    expect(
      outcomes(`
      @Test void gefangen() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, new Abheben(11));
        assertEquals("Zu wenig Geld", e.getMessage());
      }
      @Test void oberklasse() { assertThrows(RuntimeException.class, new Abheben(11)); }
      @Test void nichts() { assertThrows(IllegalArgumentException.class, new Abheben(5)); }
      @Test void nichtsMitText() { assertThrows(IllegalArgumentException.class, new Abheben(5), "Konto prüfen"); }
      @Test void andere() { assertThrows(IllegalStateException.class, new Abheben(11)); }
      @Test void genau() { assertThrowsExactly(RuntimeException.class, new Abheben(11)); }`),
    ).toEqual({
      gefangen: "passed: ",
      oberklasse: "passed: ",
      nichts: "failed: Expected java.lang.IllegalArgumentException to be thrown, but nothing was thrown.",
      nichtsMitText: "failed: Konto prüfen ==> Expected java.lang.IllegalArgumentException to be thrown, but nothing was thrown.",
      andere:
        "failed: Unexpected exception type thrown, expected: <java.lang.IllegalStateException> but was: <java.lang.IllegalArgumentException>",
      genau:
        "failed: Unexpected exception type thrown, expected: <java.lang.RuntimeException> but was: <java.lang.IllegalArgumentException>",
    });
  });

  it("assertThrows accepts lambda expressions and method references, also with checked exceptions", () => {
    expect(
      outcomes(`
      int stand = 1;
      void lesen() throws java.io.IOException { throw new java.io.IOException("kaputt"); }
      @Test void gefangen() {
        int betrag = 11;
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> new Abheben(betrag).execute());
        assertEquals("Zu wenig Geld", e.getMessage());
      }
      @Test void block() { assertThrows(ArithmeticException.class, () -> { stand = 5; stand = stand / 0; }); }
      @Test void geprueft() { assertEquals("kaputt", assertThrows(java.io.IOException.class, () -> lesen()).getMessage()); }
      @Test void verweis() { assertThrows(java.io.IOException.class, this::lesen); }
      @Test void variable() { Executable e = () -> lesen(); assertThrows(Exception.class, e); }
      @Test void nichts() { assertThrows(IllegalArgumentException.class, () -> stand++, "Text"); }
      @Test void andere() { assertThrows(IllegalStateException.class, this::lesen); }`),
    ).toEqual({
      gefangen: "passed: ",
      block: "passed: ",
      geprueft: "passed: ",
      verweis: "passed: ",
      variable: "passed: ",
      nichts: "failed: Text ==> Expected java.lang.IllegalArgumentException to be thrown, but nothing was thrown.",
      andere: "failed: Unexpected exception type thrown, expected: <java.lang.IllegalStateException> but was: <java.io.IOException>",
    });
  });

  it("assertThrows says what does not fit in a lambda expression", () => {
    const messageOf = (args: string): string =>
      runJUnitTests([
        { uri: "ws:///KontoTest.java", source: `${CLASSES}\nclass KontoTest { @Test void t() { assertThrows(RuntimeException.class, ${args}); } }` },
      ]).diagnostics.map((d) => d.headline).join();
    expect(messageOf("x -> { }")).toBe("Dieser Lambda-Ausdruck hat einen Parameter, nötig ist keiner.");
    expect(messageOf("() -> 5")).toBe("Dieser Lambda-Ausdruck darf keinen Wert liefern.");
    // Java has a variant that creates the message only when it needs it.
    expect(messageOf('() -> { }, () -> "Text"')).toBe(
      "Die Werkstatt unterstützt 'assertThrows' nicht mit diesen Angaben (Class, Lambda-Ausdruck, Lambda-Ausdruck).",
    );
  });

  it("shows only the error of the test for each name that needs the exception classes", () => {
    for (const statement of ["assertThrows(A.class, null);", "assertThrowsExactly(A.class, null);", "Executable e = null;"]) {
      const source = `import org.junit.jupiter.api.Test;
        import org.junit.jupiter.api.function.Executable;
        import static org.junit.jupiter.api.Assertions.*;
        class A { }
        class ATest { @Test void t() { ${statement} } }`.replace(statement.startsWith("Executable") ? "" : /.*function\.Executable;/, "");
      const { diagnostics } = runJUnitTests([{ uri: "ws:///ATest.java", source }]);
      const errors = diagnostics.filter((d) => d.severity === "error").map((d) => `${d.uri} ${d.code}`);
      expect(errors, statement).toEqual(statement.startsWith("Executable") ? [] : ["ws:///ATest.java J505"]);
    }
  });

  it("finds assertThrows by the rules of Java for names", () => {
    const errorsOf = (imports: string, members: string, statement: string): string[] => {
      const source = `${imports}
        import org.junit.jupiter.api.Test;
        import org.junit.jupiter.api.function.Executable;
        class E implements Executable { public void execute() { throw new IllegalStateException(); } }
        class ATest { ${members} @Test void t() { ${statement} } }`;
      const report = runJUnitTests([{ uri: "ws:///ATest.java", source }]);
      if (report.compiled) expect(report.cases.map((c) => c.status)).toEqual(["passed"]);
      return report.diagnostics.filter((d) => d.severity === "error").map((d) => d.code);
    };
    const args = "(IllegalStateException.class, new E());";
    const all = "import static org.junit.jupiter.api.Assertions.*;";
    const one = "import static org.junit.jupiter.api.Assertions.assertThrows;";
    const cls = "import org.junit.jupiter.api.Assertions;";
    const own = "void assertThrows(int x) { }";
    const nested = "static class Own extends RuntimeException implements Executable { public void execute() { throw this; } }";

    for (const [imports, members, statement] of [
      [all, "", `assertThrows${args}`],
      [one, "", `assertThrows${args}`],
      [cls, "", `Assertions.assertThrows${args}`],
      ["", "", `org.junit.jupiter.api.Assertions.assertThrows${args}`],
      ["", "", `org.junit.jupiter.api.Assertions.assertThrows(java.lang.IllegalStateException.class, new E());`],
      [all, nested, "assertThrows(ATest.Own.class, new Own());"],
      [all, nested, "assertThrows(Own.class, new Own());"],
      [all, "static class RuntimeException { }", "assertThrows(java.lang.RuntimeException.class, new E());"],
      // An own method hides only the short name.
      [cls, own, `Assertions.assertThrows${args}`],
      [all, own, `org.junit.jupiter.api.Assertions.assertThrows${args}`],
    ] as const) {
      expect(errorsOf(imports, members, statement), `${imports} ${members} ${statement}`).toEqual([]);
    }
    for (const [imports, members, statement] of [
      ["", "", `assertThrows${args}`],
      [cls, "", `assertThrows${args}`],
      [one, "", `assertThrowsExactly${args}`],
      [all, own, `assertThrows${args}`],
      [cls, "", `String Assertions = "a"; Assertions.assertThrows${args}`],
      [cls, 'String Assertions = "a";', `Assertions.assertThrows${args}`],
      [all, "", "assertThrows(fehlt().IllegalStateException.class, new E());"],
      [all, "", "assertThrows(this.IllegalStateException.class, new E());"],
      [all, "", "assertThrows(foo.bar.IllegalStateException.class, new E());"],
      [all, "", "assertThrows(new E().IllegalStateException.class, new E());"],
      [all, nested, "assertThrows(foo.ATest.Own.class, new E());"],
      [all, nested, "assertThrows(E.Own.class, new E());"],
      [all, nested, "assertThrows(ATest.E.class, new E());"],
      [all, nested, "assertThrows(ATest.IllegalStateException.class, new E());"],
      [all, "", "assertThrows(java.util.IllegalStateException.class, new E());"],
      [all, "static class RuntimeException { }", "assertThrows(RuntimeException.class, new E());"],
    ] as const) {
      expect(errorsOf(imports, members, statement), `${imports} ${members} ${statement}`).not.toEqual([]);
    }
  });

  it("a test class that extends Assertions inherits assertThrows, also beside an own one", () => {
    const report = runJUnitTests([
      {
        uri: "ws:///ATest.java",
        source: `import org.junit.jupiter.api.*;
          import org.junit.jupiter.api.function.Executable;
          class E implements Executable { public void execute() { throw new IllegalStateException(); } }
          class ATest extends Assertions {
            void assertThrows(int x) { }
            @Test void t() { assertEquals(1, 1); assertThrows(1); assertThrows(IllegalStateException.class, new E()); }
          }`,
      },
    ]);
    expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(report.cases.map((c) => c.status)).toEqual(["passed"]);
  });

  it("assertThrows takes the result of a generic method only as what it needs", () => {
    // Checked against Java 25 with the three variants of `assertThrows` that JUnit has.
    const members = (value: string): string => `
      static Object value = ${value};
      static class Fehler implements Executable { public void execute() { throw new IllegalStateException(); } }
      static class Zaehler implements Executable { int n = 3; public void execute() { n++; } }
      static boolean ja = true;
      static <T> T any() { return (T) value; }
      static <T> T same(T x) { return x; }
      static <T> T last(T a, T b) { return b; }
      static <T extends String> T text() { return (T) value; }
      static <T extends Number> T number() { return (T) value; }
      static <T extends Executable> T code() { return (T) value; }
      static <T extends Fehler> T error() { return (T) value; }`;
    const passes = "passed: ";
    const nothing = (text = ""): string => `failed: ${text}Expected java.lang.RuntimeException to be thrown, but nothing was thrown.`;
    const isNoCode = "ClassCastException";
    for (const [value, args, outcome] of [
      ['"hi"', "any()", isNoCode], ['"hi"', "text()", isNoCode], ["new Fehler()", "text()", isNoCode], ["5", "(any())", isNoCode],
      ["5", "KontoTest.<Fehler>any()", isNoCode], ["new Zaehler()", "error()", isNoCode], ['"hi"', "code()", isNoCode],
      ["5", "new Zaehler(), KontoTest.<String>any()", isNoCode],
      ["new Fehler()", "any()", passes], ["new Fehler()", "code()", passes], ["new Fehler()", "ja ? any() : new Zaehler()", passes],
      ["0", "same(new Fehler())", passes], ["0", "last(new Fehler(), new Zaehler())", nothing()],
      ["0", 'new Zaehler(), same("Text")', nothing("Text ==> ")], ['"m"', 'new Zaehler(), ja ? text() : "b"', nothing("m ==> ")],
    ] as const) {
      const call = `assertThrows(RuntimeException.class, ${args});`;
      const isCaught = outcome === isNoCode;
      const body = isCaught ? `try { ${call} } catch (ClassCastException e) { gefangen = true; } assertTrue(gefangen);` : call;
      // The exception must come from the place of the argument, not from the code that ran.
      const expected = isCaught ? { t: "passed: " } : { t: outcome };
      const source = `${members(value)} @Test void t() { boolean gefangen = false; ${body} }`;
      expect(outcomes(source), `${value}: ${args}`).toEqual(expected);
    }
    const errorsOf = (args: string): string[] =>
      runJUnitTests([
        { uri: "ws:///KontoTest.java", source: `${CLASSES}\nclass KontoTest { ${members("0")} @Test void t() { assertThrows(RuntimeException.class, ${args}); } }` },
      ]).diagnostics.map((d) => d.code);
    for (const args of ["any()", "text()", "code()", "same(null)", "null"]) expect(errorsOf(`new Zaehler(), ${args}`), args).toEqual(["J204"]);
    expect(errorsOf("new Zaehler(), number()")).toEqual(["J205"]);
    expect(errorsOf("new Zaehler(), 5")).toEqual(["J201"]);
    expect(errorsOf('ja ? "a" : new Fehler()')).toEqual(["J201"]);
  });

  it("assertThrows treats null as code that fails, like JUnit", () => {
    // Checked against JUnit 5.5.2.
    expect(
      outcomes(`
      @Test void passt() { assertThrows(NullPointerException.class, null); }
      @Test void passtNicht() { assertThrows(IllegalStateException.class, null); }`),
    ).toEqual({
      passt: "passed: ",
      passtNicht:
        "failed: Unexpected exception type thrown, expected: <java.lang.IllegalStateException> but was: <java.lang.NullPointerException>",
    });
  });

  it("assertThrows works next to an own class Throwable", () => {
    expect(
      outcomes(`
      class Throwable { int wert = 9; }
      @Test void eigene() { assertThrows(IllegalArgumentException.class, new Abheben(11)); assertEquals(9, new Throwable().wert); }`),
    ).toEqual({ eigene: "passed: " });
  });

  it("assertThrows belongs to Assertions and needs an exception class", () => {
    const errorsOf = (statement: string): string[] =>
      runJUnitTests([
        {
          uri: "ws:///KontoTest.java",
          source: `import static org.junit.jupiter.api.Assertions.*;
            class E implements Executable { public void execute() { throw new IllegalStateException(); } }
            class KontoTest { @Test void t() { String s = ""; ${statement} } }`,
        },
      ]).diagnostics.map((d) => d.headline);
    for (const receiver of ["", "Assertions.", "org.junit.jupiter.api.Assertions."]) {
      expect(errorsOf(`${receiver}assertThrows(IllegalStateException.class, new E());`)).toEqual([]);
    }
    expect(errorsOf("s.assertThrows(IllegalStateException.class, new E());")).toContain(
      "Unbekanntes Symbol: Methode 'String.assertThrows' wurde nicht gefunden.",
    );
    for (const type of ["int", "void", "String", "Exception[]"]) {
      expect(errorsOf(`assertThrows(${type}.class, new E());`)).toEqual([
        `'${type}' ist keine Ausnahme und kann nicht gefangen werden.`,
      ]);
    }
  });

  it("names the classes in the messages of assertThrows as JUnit does", () => {
    expect(
      outcomes(`
      static class Leer extends RuntimeException { }
      static class Wirft implements Executable { public void execute() { throw new Leer(); } }
      @Test void andere() { assertThrows(IllegalStateException.class, new Wirft()); }
      @Test void nichts() { assertThrows(Leer.class, new Abheben(5)); }`),
    ).toEqual({
      andere: "failed: Unexpected exception type thrown, expected: <java.lang.IllegalStateException> but was: <KontoTest.Leer>",
      nichts: "failed: Expected KontoTest.Leer to be thrown, but nothing was thrown.",
    });
  });

  it("assertThrows refuses a type parameter, also next to an own class of the same name", () => {
    for (const [ownClass, name] of [["", "T"], ["class T extends Exception { }", "T"], ["", "Exception"]] as const) {
      const { diagnostics } = runJUnitTests([
        {
          uri: "ws:///BoxTest.java",
          source: `import static org.junit.jupiter.api.Assertions.*;
            ${ownClass}
            class E implements Executable { public void execute() { } }
            class Box<${name} extends RuntimeException> { void pruefe() { assertThrows(${name}.class, new E()); } }`,
        },
      ]);
      expect(diagnostics.map((d) => `${d.code} ${d.headline}`)).toEqual([`J505 '${name}' kann nicht gefangen werden.`]);
    }
  });

  it("assertThrows refuses a class inside a type parameter", () => {
    const { diagnostics } = runJUnitTests([
      {
        uri: "ws:///BoxTest.java",
        source: `import static org.junit.jupiter.api.Assertions.*;
          class T { static class Sub extends RuntimeException { } }
          class E implements Executable { public void execute() { } }
          class Bag<S> { void pruefe() { assertThrows(T.Sub.class, new E()); } }
          class Box<T> { void pruefe() { assertThrows(T.Sub.class, new E()); } }`,
      },
    ]);
    expect(diagnostics.map((d) => `${d.lineCol.start.line} ${d.headline}`)).toEqual([
      "5 Hier muss eine Klasse stehen, 'T' ist aber ein Typparameter.",
    ]);
  });

  it("a type parameter or own class in front hides the Assertions of JUnit, for assertThrows as for all others", () => {
    const messages = (box: string, call: string): readonly string[] =>
      runJUnitTests([
        {
          uri: "ws:///BoxTest.java",
          source: `import org.junit.jupiter.api.Assertions;
            import org.junit.jupiter.api.function.Executable;
            class E implements Executable { public void execute() { } }
            class ${box} { void pruefe() { ${call}; } }`,
        },
      ]).diagnostics.map((d) => d.headline);
    for (const call of ["assertThrows(RuntimeException.class, new E())", "assertEquals(1, 1)"]) {
      expect(messages("Box<Assertions>", `Assertions.${call}`)).toEqual([
        "Hier muss eine Klasse stehen, 'Assertions' ist aber ein Typparameter.",
      ]);
      expect(messages("Box<org>", `org.junit.jupiter.api.Assertions.${call}`)).toEqual([
        "Hier muss eine Klasse stehen, 'org' ist aber ein Typparameter.",
      ]);
      expect(messages("org { } class Box", `org.junit.jupiter.api.Assertions.${call}`)).toEqual([
        "Unbekanntes Symbol: Feld 'org.junit' wurde nicht gefunden.",
      ]);
      expect(messages("Bag<Assertions, org> { } class Box", `Assertions.${call}`)).toEqual([]);
    }
  });

  it("a test fails with an AssertionError of Java and its subclasses; all other exceptions are errors", () => {
    expect(
      outcomes(`
      static class Mein extends AssertionError { Mein() { } Mein(String text) { super(text); } }
      static class Zwei extends Mein { }
      @Test void java() { throw new AssertionError("a"); }
      @Test void eigene() { throw new Mein("b"); }
      @Test void eigeneOhneText() { throw new Zwei(); }
      @Test void ausnahme() { throw new IllegalStateException("c"); }
      @Test void fehler() { throw new Error("d"); }
      @Test void ursache() { throw new RuntimeException("e", new AssertionError("f")); }
      @Test void junit() { assertEquals(1, 2); }`),
    ).toEqual({
      java: "failed: a",
      eigene: "failed: b",
      eigeneOhneText: "failed: Zwei",
      ausnahme: "error: IllegalStateException: c",
      fehler: "error: Error: d",
      ursache: "error: RuntimeException: e",
      junit: "failed: expected: <1> but was: <2>",
    });
    expect(
      outcomes(`
      static class AssertionError extends RuntimeException { AssertionError(String text) { super(text); } }
      static class AssertionFailedError extends RuntimeException { AssertionFailedError(String text) { super(text); } }
      @Test void eigene() { throw new AssertionError("a"); }
      @Test void eigene2() { throw new AssertionFailedError("b"); }
      @Test void java() { throw new java.lang.AssertionError("c"); }
      @Test void junit() { assertTrue(false); }`),
    ).toEqual({
      eigene: "error: AssertionError: a",
      eigene2: "error: AssertionFailedError: b",
      java: "failed: c",
      junit: "failed: expected: <true> but was: <false>",
    });
  });

  it("getMessage() of the exception that ends a test counts to its steps and fails only once", () => {
    const messageOf = (body: string) => {
      const report = runJUnitTests(
        [
          {
            uri: "ws:///KontoTest.java",
            source: `class E extends RuntimeException { public String getMessage() { ${body} } }
              class KontoTest { @Test void t() { throw new E(); } }`,
          },
        ],
        { stepBudget: 50_000 },
      );
      return report.cases[0]!.message;
    };
    expect(messageOf('return "leer";')).toBe("E: leer");
    expect(messageOf("throw this;")).toBe("E");
    expect(messageOf("while (true) { }")).toMatch(/^Der Test wurde nach sehr vielen Schritten angehalten\./);
  });

  it("a test can catch the exception itself", () => {
    expect(
      outcomes(`
      @Test void faengt() {
        try { new Konto().abheben(11); fail("Keine Ausnahme"); } catch (IllegalArgumentException e) { assertEquals("Zu wenig Geld", e.getMessage()); }
      }
      @Test void fehlt() {
        try { new Konto().abheben(5); fail("Keine Ausnahme"); } catch (IllegalArgumentException e) { }
      }
      @Test void unerwartet() { new Konto().abheben(11); }`),
    ).toEqual({
      faengt: "passed: ",
      fehlt: "failed: Keine Ausnahme",
      unerwartet: "error: IllegalArgumentException: Zu wenig Geld",
    });
  });

  it("a program cannot pass by swallowing an endless loop", () => {
    const { schleife } = outcomes(`
      @Test void schleife() { while (true) { try { while (true) { } } catch (Throwable t) { return; } finally { } } }`);
    expect(schleife).not.toMatch(/^passed/);
  });

  it("compares wrapper objects and numbers as JUnit does", () => {
    const { cases } = runJUnitTests(`
      import java.util.ArrayList;
      import java.util.HashMap;
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.*;

      public class WrapperTest {
        ArrayList<Integer> zahlen = new ArrayList<>();
        ArrayList<Double> noten = new ArrayList<>();
        HashMap<Character, Long> anzahl = new HashMap<>();
        WrapperTest() { zahlen.add(1000); noten.add(1.5); anzahl.put('a', 5000L); }

        @Test void gleich() {
          assertEquals(1000, zahlen.get(0));
          assertEquals(zahlen.get(0), 1000, "Zahl");
          assertEquals(Integer.valueOf(1000), zahlen.get(0));
          assertEquals(1.5, noten.get(0));
          assertEquals(1.4, noten.get(0), 0.11);
          assertEquals(1.4, noten.get(0), 0.11, "Note");
          assertEquals(5000L, anzahl.get('a'));
          assertEquals('a', Character.valueOf('a'));
          assertEquals(true, Boolean.valueOf(true));
          assertEquals(1, 1L);
          assertEquals(2, 2.0);
          assertNotEquals(7, zahlen.get(0));
          assertNotEquals(1.6, noten.get(0));
          assertNotEquals('a', 'b');
          assertTrue(Boolean.valueOf(true));
        }
        @Test void delta() { assertEquals(1.4, noten.get(0), 0.01); }
        @Test void nichts() { assertEquals(3, zahlen.size() > 5 ? zahlen.get(5) : null); }
        @Test void falscheZahl() { assertEquals(5, zahlen.get(0), "erste Zahl"); }
        @Test void falscherTyp() { Object lang = 5L; assertEquals(5, lang); }
        @Test void wahr() { assertEquals(true, false); }
      }
    `);
    expect(cases.map((c) => [c.methodName, c.message ?? c.status])).toEqual([
      ["gleich", "passed"],
      ["delta", "expected: <1.4> but was: <1.5> (delta=0.01)"],
      ["nichts", "expected: <3> but was: <null>"],
      ["falscheZahl", "erste Zahl ==> expected: <5> but was: <1000>"],
      ["falscherTyp", "expected: Integer<5> but was: Long<5>"],
      ["wahr", "expected: <true> but was: <false>"],
    ]);
  });
});
