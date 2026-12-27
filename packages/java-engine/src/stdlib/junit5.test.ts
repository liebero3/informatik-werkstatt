import { describe, expect, it } from "vitest";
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
