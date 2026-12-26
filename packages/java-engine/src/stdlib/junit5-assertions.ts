/**
 * Pure-Java `Assertions` source for the JUnit 5 runner (`@oide/java-engine/stdlib`).
 *
 * Clean-room MIT implementation. Zero external dependencies.
 */

/**
 * Added to `Assertions` for programs with `assertThrows`. The analyzer turns the call into these
 * two methods, because `X.class` is no value here.
 */
const ASSERT_THROWS_METHODS = `
  public static Throwable $thrownBy(Executable code) {
    try {
      code.execute();
    } catch (Throwable thrown) {
      return thrown;
    }
    return null;
  }

  public static void $failThrows(String expected, Throwable actual, String message) {
    if (actual == null) {
      fail(fmt(message, "Expected " + expected + " to be thrown, but nothing was thrown."));
    }
    fail(fmt(message, "Unexpected exception type thrown, expected: <" + expected
      + "> but was: <" + OideInternal.className(actual) + ">"));
  }
`;

const EXECUTABLE_SOURCE = `
public interface Executable {
  void execute() throws Throwable;
}
`;

export function getAssertionsSource({ hasAssertThrows }: { readonly hasAssertThrows: boolean }): string {
  if (!hasAssertThrows) return JUNIT_ASSERTIONS_SOURCE;
  const end = JUNIT_ASSERTIONS_SOURCE.lastIndexOf("}");
  return `${JUNIT_ASSERTIONS_SOURCE.slice(0, end)}${ASSERT_THROWS_METHODS}}\n${EXECUTABLE_SOURCE}`;
}

export const JUNIT_ASSERTIONS_SOURCE = `public class Assertions {
  private static String fmt(String msg, String detail) {
    if (msg != null && msg.length() > 0) {
      return msg + " ==> " + detail;
    }
    return detail;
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

  public static void assertEquals(boolean expected, boolean actual) {
    assertEquals(expected, actual, null);
  }

  public static void assertEquals(boolean expected, boolean actual, String message) {
    if (expected != actual) {
      OideInternal.failAssertion(
        fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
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
    OideInternal.failAssertion(
      fmt(message, "expected: <" + expected + "> but was: <" + actual + ">")
    );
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

  public static void assertNotEquals(boolean unexpected, boolean actual) {
    assertNotEquals(unexpected, actual, null);
  }

  public static void assertNotEquals(boolean unexpected, boolean actual, String message) {
    if (unexpected == actual) {
      OideInternal.failAssertion(fmt(message, "expected: not equal but was: <" + actual + ">"));
    }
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
