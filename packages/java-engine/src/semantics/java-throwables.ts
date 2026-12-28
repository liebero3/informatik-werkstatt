/**
 * The exception classes of Java, written in Java (`@oide/java-engine/semantics`).
 *
 * They are only added to programs that use exceptions, so all others stay as small and fast as
 * they were. Names, superclasses and constructors follow the public Java API documentation.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import { qualifiedFunctionInterfaceName } from "./java-functions.js";
import { lexJava, TokenKind } from "../syntax/index.js";

export const THROWABLES_URI = "stdlib:///lang/Throwable.java";

/** Marks a library class whose name the learner uses for a class of their own. */
export const SHADOWED_PREFIX = "$Java$";

/** `n`: no argument, `s`: message, `c`: message and cause, `t`: cause. */
type ConstructorCode = "n" | "s" | "c" | "t";

interface ThrowableClass {
  readonly superClass: string;
  readonly package: string;
  readonly constructors: string;
  /** Further constructors as Java source. */
  readonly source?: string;
}

const INDEX_CONSTRUCTORS: Readonly<Record<string, string>> = {
  IndexOutOfBoundsException: "Index out of range: ",
  ArrayIndexOutOfBoundsException: "Array index out of range: ",
  StringIndexOutOfBoundsException: "String index out of range: ",
};

/**
 * One line per class: `Name < Superclass package constructors`. Subclasses directly follow their
 * superclass, which gives each family consecutive class ids (see `emitClassIdJumps`).
 */
const CLASS_TABLE = `
  Error < Throwable java.lang nsct
  AssertionError < Error java.lang nc
  AssertionFailedError < AssertionError org.opentest4j nsc
  LinkageError < Error java.lang nsc
  ExceptionInInitializerError < LinkageError java.lang -
  NoClassDefFoundError < LinkageError java.lang ns
  VirtualMachineError < Error java.lang nsct
  OutOfMemoryError < VirtualMachineError java.lang ns
  StackOverflowError < VirtualMachineError java.lang ns
  Exception < Throwable java.lang nsct
  CloneNotSupportedException < Exception java.lang ns
  InterruptedException < Exception java.lang ns
  TimeoutException < Exception java.util.concurrent ns
  IOException < Exception java.io nsct
  EOFException < IOException java.io ns
  FileNotFoundException < IOException java.io ns
  RuntimeException < Exception java.lang nsct
  ArithmeticException < RuntimeException java.lang ns
  ArrayStoreException < RuntimeException java.lang ns
  ClassCastException < RuntimeException java.lang ns
  ConcurrentModificationException < RuntimeException java.util nsct
  EmptyStackException < RuntimeException java.util n
  IllegalArgumentException < RuntimeException java.lang nsct
  NumberFormatException < IllegalArgumentException java.lang ns
  PatternSyntaxException < IllegalArgumentException java.util.regex s
  IllegalFormatException < IllegalArgumentException java.util s
  DuplicateFormatFlagsException < IllegalFormatException java.util s
  FormatFlagsConversionMismatchException < IllegalFormatException java.util s
  IllegalFormatArgumentIndexException < IllegalFormatException java.util s
  IllegalFormatCodePointException < IllegalFormatException java.util s
  IllegalFormatConversionException < IllegalFormatException java.util s
  IllegalFormatFlagsException < IllegalFormatException java.util s
  IllegalFormatPrecisionException < IllegalFormatException java.util s
  IllegalFormatWidthException < IllegalFormatException java.util s
  MissingFormatArgumentException < IllegalFormatException java.util s
  MissingFormatWidthException < IllegalFormatException java.util s
  UnknownFormatConversionException < IllegalFormatException java.util s
  IllegalStateException < RuntimeException java.lang nsct
  IndexOutOfBoundsException < RuntimeException java.lang ns
  ArrayIndexOutOfBoundsException < IndexOutOfBoundsException java.lang ns
  StringIndexOutOfBoundsException < IndexOutOfBoundsException java.lang ns
  NegativeArraySizeException < RuntimeException java.lang ns
  NoSuchElementException < RuntimeException java.util nsct
  InputMismatchException < NoSuchElementException java.util ns
  NullPointerException < RuntimeException java.lang ns
  SecurityException < RuntimeException java.lang nsct
  UncheckedIOException < RuntimeException java.io -
  UnsupportedOperationException < RuntimeException java.lang nsct
`;

const FURTHER_CONSTRUCTORS: Readonly<Record<string, string>> = {
  AssertionError: `
  public AssertionError(Object detail) {
    super("" + detail);
    if (detail instanceof Throwable) { initCause((Throwable) detail); }
  }
  public AssertionError(boolean detail) { super("" + detail); }
  public AssertionError(char detail) { super("" + detail); }
  public AssertionError(int detail) { super("" + detail); }
  public AssertionError(long detail) { super("" + detail); }
  public AssertionError(double detail) { super("" + detail); }`,
  ExceptionInInitializerError: `
  public ExceptionInInitializerError() { super(null, null); }
  public ExceptionInInitializerError(String message) { super(message, null); }
  public ExceptionInInitializerError(Throwable thrown) { super(null, thrown); }
  public Throwable getException() { return getCause(); }`,
  UncheckedIOException: `
  public UncheckedIOException(String message, IOException cause) { super(message, $required(cause)); }
  public UncheckedIOException(IOException cause) { super($required(cause)); }
  public IOException getCause() { return (IOException) super.getCause(); }
  private static IOException $required(IOException cause) {
    if (cause == null) { throw new NullPointerException(); }
    return cause;
  }`,
};

const CLASSES: ReadonlyMap<string, ThrowableClass> = new Map(
  CLASS_TABLE.trim()
    .split("\n")
    .map((line) => {
      const [name, , superClass, packageName, constructors] = line.trim().split(" ") as [
        string,
        string,
        string,
        string,
        string,
      ];
      const indexMessage = INDEX_CONSTRUCTORS[name];
      const source =
        indexMessage !== undefined
          ? `\n  public ${name}(int index) { super("${indexMessage}" + index); }`
          : FURTHER_CONSTRUCTORS[name];
      return [
        name,
        { superClass, package: packageName, constructors, ...(source !== undefined ? { source } : {}) },
      ] as const;
    }),
);

const CONSTRUCTORS: Readonly<Record<ConstructorCode, (name: string) => string>> = {
  n: (name) => `  public ${name}() { super(); }`,
  s: (name) => `  public ${name}(String message) { super(message); }`,
  c: (name) => `  public ${name}(String message, Throwable cause) { super(message, cause); }`,
  t: (name) => `  public ${name}(Throwable cause) { super(cause); }`,
};

const THROWABLE_SOURCE = `public class Throwable {
  private String $message;
  private Throwable $cause;
  private boolean $hasCause;
  private int $trace = OideInternal.captureTrace(this);
  private int $lastPrint;
  private static int $prints;

  public Throwable() { }
  public Throwable(String message) { $message = message; }
  public Throwable(String message, Throwable cause) {
    $message = message;
    $cause = cause;
    $hasCause = true;
  }
  public Throwable(Throwable cause) {
    if (cause != null) { $message = cause.toString(); }
    $cause = cause;
    $hasCause = true;
  }

  static Throwable $initializerError(Throwable thrown) {
    if (thrown instanceof Error) { return thrown; }
    return new ExceptionInInitializerError(thrown);
  }
  static void $classNotUsable(String className, Throwable thrown) {
    String text = "Exception " + OideInternal.className(thrown);
    if (thrown.$message != null) { text = text + ": " + thrown.$message; }
    Throwable cause = new ExceptionInInitializerError(text + " [in thread \\"main\\"]");
    cause.$trace = thrown.$trace;
    Error error = new NoClassDefFoundError("Could not initialize class " + className);
    error.initCause(cause);
    throw error;
  }

  public String getMessage() { return $message; }
  public String getLocalizedMessage() { return getMessage(); }
  public Throwable getCause() { return $cause; }

  public Throwable initCause(Throwable cause) {
    if ($hasCause) {
      throw new IllegalStateException("Can't overwrite cause with " + (cause == null ? "a null" : cause.toString()), this);
    }
    if (cause == this) { throw new IllegalArgumentException("Self-causation not permitted", this); }
    $cause = cause;
    $hasCause = true;
    return this;
  }

  public String toString() {
    String message = getLocalizedMessage();
    String name = OideInternal.className(this);
    return message == null ? name : name + ": " + message;
  }

  public void printStackTrace() {
    OideInternal.printTrace(toString(), this, null);
    Throwable printed = this;
    Throwable next = getCause();
    $prints++;
    int print = $prints;
    $lastPrint = print;
    while (next != null) {
      if (next.$lastPrint == print) {
        OideInternal.printTrace("Caused by: [CIRCULAR REFERENCE: " + next + "]", null, null);
        return;
      }
      next.$lastPrint = print;
      OideInternal.printTrace("Caused by: " + next, next, printed);
      printed = next;
      next = next.getCause();
    }
  }
}
`;

export function isJavaThrowable(name: string): boolean {
  return name === "Throwable" || CLASSES.has(name);
}

/** `IOException` -> `java.io.IOException`; `null` for classes that are not in this library. */
export function qualifiedThrowableName(className: string): string | null {
  const name = displayThrowableName(className);
  if (name === "Throwable") return "java.lang.Throwable";
  const cls = CLASSES.get(name);
  return cls === undefined ? null : `${cls.package}.${name}`;
}

/** Packages of the other library classes; those of the exams and of the stage have none. */
export const LIBRARY_PACKAGES: Readonly<Record<string, string>> = {
  ArrayList: "java.util",
  HashMap: "java.util",
  Iterator: "java.util",
  Collection: "java.util",
  Set: "java.util",
  Map: "java.util",
  Entry: "java.util.Map",
  Scanner: "java.util",
  InputStream: "java.io",
  Comparable: "java.lang",
  Iterable: "java.lang",
  Boolean: "java.lang",
  Byte: "java.lang",
  Character: "java.lang",
  Double: "java.lang",
  Integer: "java.lang",
  IO: "java.lang",
  Long: "java.lang",
  Math: "java.lang",
  Number: "java.lang",
  Object: "java.lang",
  Short: "java.lang",
  String: "java.lang",
  StringBuilder: "java.lang",
  System: "java.lang",
  Assertions: "org.junit.jupiter.api",
  Executable: "org.junit.jupiter.api.function",
};

/** `ArrayList` -> `java.util.ArrayList`; `null` for classes without a package. */
export function qualifiedLibraryName(className: string): string | null {
  const name = displayThrowableName(className);
  const packageName = LIBRARY_PACKAGES[name];
  if (packageName !== undefined) return `${packageName}.${name}`;
  return qualifiedFunctionInterfaceName(name) ?? qualifiedThrowableName(name);
}

/** Name of a library class as in Java, even if the learner has a class of the same name. */
export function displayThrowableName(className: string): string {
  return className.startsWith(SHADOWED_PREFIX) ? className.slice(SHADOWED_PREFIX.length) : className;
}

/** `text` with library classes that own classes hide under their full name: `java.lang.Exception`. */
export function withQualifiedNames(text: string): string {
  return text.replace(/\$Java\$([\w$]+)/g, (_, name: string) => qualifiedLibraryName(name) ?? name);
}

/** Name of the library class `name` in the class table of a program with these own classes. */
export function throwableClassName(name: string, ownClassNames: { has(name: string): boolean }): string {
  return ownClassNames.has(name) ? `${SHADOWED_PREFIX}${name}` : name;
}

/** Names from the JUnit library whose Java code uses `Throwable`. */
const JUNIT_NAMES: ReadonlySet<string> = new Set(["assertThrows", "assertThrowsExactly", "Executable"]);
const JUNIT_NAME = [...JUNIT_NAMES].join("|");
// Quick checks before the source is split into tokens.
const MAY_USE_ASSERT_THROWS = new RegExp(`\\b(?:${JUNIT_NAME})\\b`);
const MAY_USE_EXCEPTIONS = new RegExp(`\\b(?:try|throws?|\\w*(?:Exception|Error)|Throwable|${JUNIT_NAME})\\b`);

/** Whether this file uses the part of JUnit that catches exceptions. Comments and texts do not count. */
export function usesAssertThrows(source: string): boolean {
  if (!MAY_USE_ASSERT_THROWS.test(source)) return false;
  return lexJava(source).tokens.some(({ kind, text }) => kind === TokenKind.Identifier && JUNIT_NAMES.has(text));
}

/** Whether a program with this file needs the exception classes. Comments and texts do not count. */
export function usesExceptions(source: string): boolean {
  if (!MAY_USE_EXCEPTIONS.test(source)) return false;
  return lexJava(source).tokens.some(
    ({ kind, text }) =>
      kind === TokenKind.TryKeyword ||
      kind === TokenKind.ThrowKeyword ||
      kind === TokenKind.ThrowsKeyword ||
      (kind === TokenKind.Identifier && (isJavaThrowable(text) || JUNIT_NAMES.has(text))),
  );
}

/**
 * Library `source` in which the classes `names` keep their meaning although own classes have the
 * same names. Texts stay as they are: `[(this Collection)]` is what the program prints.
 */
export function withLibraryNames(
  source: string,
  names: readonly string[],
  ownClassNames: { has(name: string): boolean },
): string {
  const shadowed = names.filter((name) => ownClassNames.has(name));
  if (shadowed.length === 0) return source;
  const anyName = shadowed.map((name) => name.replaceAll("$", "\\$")).join("|");
  const textOrName = new RegExp(`"(?:[^"\\\\]|\\\\.)*"|(?<![\\w$])(?:${anyName})(?![\\w$])`, "g");
  return source.replace(textOrName, (found) => (found.startsWith('"') ? found : SHADOWED_PREFIX + found));
}

/** Java source of all exception classes. Own classes of the same name take precedence, as in Java. */
export function getThrowablesSource(ownClassNames: ReadonlySet<string>): string {
  const classes = [...CLASSES].map(([name, cls]) => {
    const constructors = [...cls.constructors]
      .filter((code) => code !== "-")
      .map((code) => CONSTRUCTORS[code as ConstructorCode](name));
    return `public class ${name} extends ${cls.superClass} {\n${constructors.join("\n")}${cls.source ?? ""}\n}\n`;
  });
  const source = THROWABLE_SOURCE + classes.join("");
  return withLibraryNames(source, [...CLASSES.keys(), "Throwable"], ownClassNames);
}
