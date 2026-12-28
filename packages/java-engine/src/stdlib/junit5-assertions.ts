/**
 * Pure-Java `Assertions` source for the JUnit 5 runner (`@oide/java-engine/stdlib`).
 *
 * Clean-room MIT implementation. Zero external dependencies.
 */

import { typeToString, WRAPPER_TYPES } from "../semantics/index.js";

/**
 * Added to `Assertions` for programs with `assertThrows`. The analyzer turns the call into these
 * two methods, because `X.class` is no value here. As in JUnit, `null` instead of the code counts
 * as code that throws a `NullPointerException`.
 */
const assertThrowsMethods = (throwable: string): string => `
  public static ${throwable} $thrownBy(Executable code) {
    try {
      code.execute();
    } catch (${throwable} thrown) {
      return thrown;
    }
    return null;
  }

  public static void $failThrows(String expected, ${throwable} actual, String message) {
    if (actual == null) {
      fail(fmt(message, "Expected " + expected + " to be thrown, but nothing was thrown."));
    }
    fail(fmt(message, "Unexpected exception type thrown, expected: <" + expected
      + "> but was: <" + OideInternal.className(actual).replace('$', '.') + ">"));
  }
`;

/** Source of `Executable` in a program with `assertThrows`. */
export const getExecutableSource = (throwable: string): string => `public interface Executable {
  void execute() throws ${throwable};
}
`;

export interface AssertionsOptions {
  /** Name of the class `Throwable` of Java in a program with `assertThrows`, otherwise `null`. */
  readonly throwable: string | null;
  /** The program compares values with `assertEquals` or `assertNotEquals`. */
  readonly comparesValues: boolean;
}

/** Only with the methods the program can call: most programs are no tests. */
export function getAssertionsSource({ throwable, comparesValues }: AssertionsOptions): string {
  const variants = comparesValues ? WRAPPER_VARIANTS : "";
  return withMethods(variants + (throwable === null ? "" : assertThrowsMethods(throwable)));
}

function withMethods(methods: string): string {
  return `${JUNIT_ASSERTIONS_SOURCE.slice(0, JUNIT_ASSERTIONS_SOURCE.lastIndexOf("}"))}${methods}}\n`;
}

/**
 * `assertEquals(5, list.get(0))`: without these variants Java could not choose between comparing
 * numbers and comparing objects. There are many of them, and every test program is checked with all:
 * so each one is short and calls a method whose name has no other variants.
 */
function wrapperVariants(simple: string, wrapper: string): string {
  const pairs = [[simple, wrapper], [wrapper, simple], [wrapper, wrapper]];
  return COMPARING_METHODS.flatMap((method) =>
    pairs.map(
      ([first, second]) => `
  public static void ${method}(${first} expected, ${second} actual) { $${method}(expected, actual, null); }
  public static void ${method}(${first} expected, ${second} actual, String message) { $${method}(expected, actual, message); }`,
    ),
  ).join("");
}

const COMPARING_METHODS = ["assertEquals", "assertNotEquals"];
const COMPARE_AS_OBJECTS = COMPARING_METHODS.map(
  (method) => `
  private static void $${method}(Object expected, Object actual, String message) { ${method}(expected, actual, message); }`,
).join("");

/** JUnit compares `boolean` values only as objects. With their full names the types are never classes of the program. */
const WRAPPER_VARIANTS = Object.entries(WRAPPER_TYPES)
  .filter(([simple]) => simple !== "boolean")
  .map(([simple, wrapper]) => wrapperVariants(simple, wrapper.name))
  .concat(COMPARE_AS_OBJECTS, "\n")
  .join("");

export const JUNIT_ASSERTIONS_SOURCE = `public class Assertions {
  private static String fmt(String msg, String detail) {
    if (msg != null && msg.length() > 0) {
      return msg + " ==> " + detail;
    }
    return detail;
  }

  private static String simpleClass(Object value) {
    return ${Object.values(WRAPPER_TYPES).map((type) => `value instanceof ${type.name} ? "${typeToString(type)}" : `).join("")}
      value instanceof String ? "String" : "";
  }

  public static void fail() {
    OideInternal.failAssertion("Assertion failed");
  }

  public static void fail(String message) {
    OideInternal.failAssertion(message != null ? message : "Assertion failed");
  }

  public static void assertTrue(boolean condition) {
    assertTrue(condition, null);
  }

  public static void assertTrue(boolean condition, String message) {
    if (!condition) {
      OideInternal.failAssertion(fmt(message, "expected: <true> but was: <false>"));
    }
  }

  public static void assertFalse(boolean condition) {
    assertFalse(condition, null);
  }

  public static void assertFalse(boolean condition, String message) {
    if (condition) {
      OideInternal.failAssertion(fmt(message, "expected: <false> but was: <true>"));
    }
  }

  public static void assertNull(Object actual) {
    assertNull(actual, null);
  }

  public static void assertNull(Object actual, String message) {
    if (actual != null) {
      OideInternal.failAssertion(fmt(message, "expected: <null> but was: <" + actual + ">"));
    }
  }

  public static void assertNotNull(Object actual) {
    assertNotNull(actual, null);
  }

  public static void assertNotNull(Object actual, String message) {
    if (actual == null) {
      OideInternal.failAssertion(fmt(message, "expected: not <null>"));
    }
  }

  public static void assertEquals(int expected, int actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(int expected, int actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(long expected, long actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(long expected, long actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(double expected, double actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(double expected, double actual, String message) {
    if (Double.isNaN(expected) && Double.isNaN(actual)) {
      return;
    }
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(double expected, double actual, double delta) {
    assertEquals(expected, actual, delta, null);
  }

  public static void assertEquals(double expected, double actual, double delta, String message) {
    if (delta < 0.0 || Double.isNaN(delta)) {
      OideInternal.failAssertion(fmt(message, "invalid negative or NaN delta: <" + delta + ">"));
    }
    if (Double.isNaN(expected) && Double.isNaN(actual)) {
      return;
    }
    if (expected == actual) {
      return;
    }
    if (Math.abs(expected - actual) > delta || Double.isNaN(expected) || Double.isNaN(actual)) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + "> (delta=" + delta + ")")
      );
    }
  }

  public static void assertEquals(char expected, char actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(char expected, char actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
      );
    }
  }

  public static void assertEquals(String expected, String actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(String expected, String actual, String message) {
    if (expected == null && actual == null) {
      return;
    }
    if (expected != null && actual != null && expected.equals(actual)) {
      return;
    }
    OideInternal.failAssertion(
      fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
    );
  }

  public static void assertEquals(Object expected, Object actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(Object expected, Object actual, String message) {
    if (expected == actual) {
      return;
    }
    if (expected != null && actual != null && expected.equals(actual)) {
      return;
    }
    String expectedText = "<" + expected + ">";
    String actualText = "<" + actual + ">";
    if (expected != null && actual != null && expectedText.equals(actualText)) {
      // A \`Long\` with the value 5 is not equal to an \`Integer\` with the value 5.
      expectedText = simpleClass(expected) + expectedText;
      actualText = simpleClass(actual) + actualText;
    }
    OideInternal.failAssertion(fmt(message, "expected: " + expectedText + " but was: " + actualText));
  }

  public static void assertNotEquals(int unexpected, int actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(int unexpected, int actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }

  public static void assertNotEquals(long unexpected, long actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(long unexpected, long actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }

  public static void assertNotEquals(double unexpected, double actual) {
    assertNotEquals((Object) unexpected, (Object) actual, null);
  }

  public static void assertNotEquals(double unexpected, double actual, String message) {
    assertNotEquals((Object) unexpected, (Object) actual, message);
  }

  public static void assertNotEquals(char unexpected, char actual) {
    assertNotEquals((Object) unexpected, (Object) actual, null);
  }

  public static void assertNotEquals(char unexpected, char actual, String message) {
    assertNotEquals((Object) unexpected, (Object) actual, message);
  }
  public static void assertNotEquals(Object unexpected, Object actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(Object unexpected, Object actual, String message) {
    boolean eq = (unexpected == actual)
      || (unexpected != null && actual != null && unexpected.equals(actual));
    if (eq) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
  }
}
`;
