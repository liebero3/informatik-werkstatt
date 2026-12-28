import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isJavaOracleAvailable, WarmJavaOracle } from "../../../../tools/java-oracle/oracle-client.js";
import { analyzeProgram } from "../semantics/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";

/**
 * Puts every kind of expression into every place an expression can stand in. The workshop either
 * gives the same result as Java or it reports the line; nothing may be skipped or crash.
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const EXPRESSIONS: readonly string[] = [
  "5", "0101", "0x1_0", "5L", "2.5", "'c'", '"text"', '"""\n  a\\n"\n  """', "true", "null", "this", "super", "System.out", "System.in",
  "x", "l", "d", "c", "b", "s", "a", "ob", "w", "color", "FIXED", "f", "S", "this.f", "super.g", "o.v", "Item.T",
  "a.length", "Math.PI", "Integer.MAX_VALUE", "Color.RED", "a[1]", "aa[1][0]", "m()", "nothing()", "super.name()",
  "s.charAt(0)", "new int[2]", "new int[] {1}", "new Item()", "(int) d", "(char) 65", "(Object) s", "(int) five", "-x", "-5", "!b", "~x",
  "x++", "++x", "x + 1", "60 + 5", "b && x > 0", "x < 2", "s + 1", "x = 3", "x += 2", "a[0] = 4", "s = null",
  "b ? 1 : 2", "b ? 'z' : 65", "b ? s : null", "ob instanceof String", "color.ordinal()", "box.v", "Color",
  'new RuntimeException("no")',
  "switch (x) { case 1 -> 7; default -> 8; }", "switch (x) { case 1 -> 'a'; default -> 65; }",
  'switch (x) { case 1 -> "one"; default -> s; }', "switch (x) { case 1 -> w; default -> 3; }",
];

/** Objects for numbers, generic calls and any number of values. */
const OBJECTS_AND_CALLS: readonly string[] = [
  "by", "sh", "BY", "L", "C", "B", "(byte) x", "by++", "W[0]", "w + 1", "list", "list.get(0)",
  "someText()", "someChar()", "same(5)", "same('c')", "Place.<Object>same(5)", "nothingYet()", "number()", "larger(3, w)", "firstOf()", "firstOf(1, 'a')",
  "arrayOf(1, 2)", "sumOf(1, 2, 3)", "b ? w : 2.5", "b ? same(1) : 2.5", "!b ? null : L",
  "switch (x) { case 1 -> C; default -> 2L; }", "switch (x) { case 1 -> same(1); default -> 'a'; }",
  "someFlag()", "comparable()", "Place.<String>nothingYet()", "b ? someText() : nothingYet()", "b ? number() : 5",
  "switch (x) { case 1 -> someChar(); default -> nothingYet(); }",
];

/** Lambda expressions and method references; they only mean something where a function is expected. */
const FUNCTIONS: readonly string[] = [
  "() -> 1", "() -> { }", "() -> x", "() -> { return w; }", "() -> { throw new IllegalStateException(); }", "() -> v -> v", "() -> same(5)",
  "v -> v", "v -> 1", "v -> { }", "v -> x", "v -> v.toString()", "v -> v.length()", "(Object v) -> v", "(String v) -> v.length()", "(var v) -> v",
  "(int v) -> v + 1", "v -> v + 1", "(v, u) -> 0", "(v, u) -> u.compareTo(v)", "x -> x",
  "String::length", "Object::toString", "String::valueOf", "Item::new", "Box::new", "Box<Object>::new", "int[]::new", "this::m", "super::name",
  "s::length", "Place::show", "Place::same", "Place::<Object>same", "Place::nothingYet", "Integer::compareTo", "Integer::sum", "System.out::println",
  "(Supplier<Object>) () -> 1", "(Function<Object, Object>) v -> v", "(Runnable) this::m", "supplier", "function", "function.apply(4)", "supplier.get()",
  "b ? () -> 1 : null", "b ? v -> v : String::valueOf", "switch (x) { case 1 -> v -> v; default -> Place::same; }",
  "Comparator.naturalOrder()", "Comparator.comparing(String::valueOf)", "Comparator.comparing(v -> -v)", "Function.identity()",
];

/** The rest of the class behind a method, for places that are not inside of one. */
const outside = (code: string): string => `} ${code} int last() { return 0;`;

/** `@` is the place of the expression, `STATE` shows all variables. */
const POSITIONS: Record<string, readonly string[]> = {
  "the left side": [
    "@ = 1; return STATE;", '@ = "new"; return STATE;', "@ = null; return STATE;", "@ += 2; return STATE;",
    "@ ^= true; return STATE;", "@++; return STATE;", "--@; return STATE;", "int q = (@ = 5) + 1; return q + STATE;",
  ],
  "a statement": [
    "@; return STATE;", "L: { @; } return STATE;", "for (@; x < 9; x += 5) { } return STATE;",
    "for (int i = 0; i < 2; @) i++; return STATE;", "switch (x) { case 1 -> @; default -> { } } return STATE;",
  ],
  "an argument": [
    'System.out.print(@); return "";', 'return "" + Math.abs(@);', "return String.valueOf(@);", 'return "" + ofInt(@);',
    'return "" + ofDouble(@);', 'return "" + ofChar(@);', "return show(ofObject(@));", "return show(@);",
    "return show(new Box<Object>(@).v);", "return String.format(\"%s\", @);",
    "return show(same(@));", "return show(firstOf(@));", 'return show(firstOf(@, "z"));', 'return "" + sumOf(4, @);',
    'return "" + arrayOf(@).length;', "return show(larger(@, @));", "return show(larger(@, 4));", 'list.add(@); return "" + list;',
    "return objects.add(@) + show(objects.get(2));", "return show(new Box<>(@).v);", 'return "" + w.equals(@) + w.compareTo(@);',
  ],
  "an argument of a library method": [
    'return "" + "a5C".indexOf(@);', 'return "" + "a2c".contains(@);', 'return "abc".substring(@);', 'return show(Integer.valueOf(@));',
    'return "" + Double.valueOf(@);', 'return "" + Character.isDigit(@);', 'return "" + Math.sqrt(@) + Math.max(@, 3);',
    'return String.join(",", @) + String.join(",", @, "z");', 'return String.format(@);', 'return String.format("%s %s", 1, @);',
    'return new StringBuilder("q").append(@).toString();', 'return new String(@);',
  ],
  "a receiver": [
    "return @.toString();", 'return "" + @.length();', 'return "" + @.length;', 'return "" + @.v;', '@.println("p"); return "";',
    'return "" + @[0];',
  ],
  "an operand": [
    'return "" + (@ + 1);', 'return "" + (1 + @);', 'return @ + "s";', 'return "s" + @;', 'return "" + 7 % @;',
    'return "" + (@ == @);', 'return "" + (@ == null);', 'return "" + !@;', 'return "" + -@;', 'return "" + (@ < 3);',
    'return "" + (@ && b);', 'return "" + (b || @);', 'return "" + (@ & 3);', 'return "" + (1L << @);',
    'return "" + (int) (@);', 'return "" + (char) (@);', "return show((Object) @);", "return (String) @;",
    'return "" + (@ instanceof String);', 'return b ? show(b ? @ : null) : "";', "return show(!b ? 1 : @);", "return show(b ? 'z' : @);",
  ],
  "a condition": [
    'if (@) return "yes"; return "no";', 'while (@) { x += 4; break; } return STATE;', "do { x += 5; } while (@ && x < 20); return STATE;",
    'for (; @; ) { x += 4; break; } return STATE;', 'return @ ? "yes" : "no";',
  ],
  "an index": ['return "" + a[@];', 'return "" + new int[@].length;'],
  "a value that is stored or returned": [
    "int q = @; return show(q);", "long q = @; return show(q);", "double q = @; return show(q);", "char q = @; return show(q);",
    "boolean q = @; return show(q);", "String q = @; return show(q);", "Object q = @; return show(q);", "var q = @; return show(q);",
    "Integer q = @; return show(q);", "byte q = @; return show(q);", "Byte q = @; return show(q);",
    "Long q = @; return show(q);", "Number q = @; return show(q);", "Comparable<Integer> q = @; return show(q);",
    "ArrayList<Integer> q = @; return show(q);", "ArrayList<Object> q = arrayListOf(@); return show(q.get(0));",
    'for (int q : @) { x += q; } return STATE;', 'for (Object q : @) { x++; } return STATE;',
    'int[] q = {@}; return "" + q[0];', "Object[] q = {@}; return show(q[0]);",
    'for (var q : @) return show(q); return "";', "o.any = @; return show(o.any);", "return @;",
  ],
  "a throw or try statement": [
    "throw @;", "try { throw @; } catch (IllegalStateException | Error q) { return STATE; } catch (Throwable q) { return show(q); }",
    'try { return show(@); } finally { x += 3; System.out.print("finally " + x); }',
    'try { s = "in" + @ + " "; } catch (Exception q) { return "caught"; } finally { d++; } return STATE;',
    "try { return show(1 / a[2]); } catch (ArithmeticException q) { return show(@); }",
    "try { x /= 0; } catch (ArithmeticException q) { throw @; } finally { return STATE; }",
  ],
  "a value for a function": [
    "Runnable q = @; q.run(); return STATE;", "Supplier<Object> q = @; return show(q.get());", "Supplier<Integer> q = @; return show(q.get());",
    'Function<Object, Object> q = @; return show(q.apply("in"));', 'Function<String, Integer> q = @; return show(q.apply("in"));',
    "Function<Integer, ?> q = @; return show(q.apply(3));", "IntFunction<Object> q = @; return show(q.apply(2));",
    "UnaryOperator<Integer> q = @; return show(q.apply(4));", 'Consumer<String> q = @; q.accept("in"); return STATE;',
    "Comparator<Integer> q = @; return show(q.compare(1, 2));", "o.any = (Supplier<Object>) @; return STATE;",
    'return show(((Function<Object, Object>) @).apply("in"));', "return show(((Supplier<?>) (@)).get());", "Runnable[] q = {@}; q[0].run(); return STATE;",
    "Supplier<Object> q = b ? @ : null; return show(q.get());", 'Function<Object, Object> q = switch (x) { case 1 -> @; default -> null; }; return show(q.apply("in"));',
    "Supplier<Object> q; q = @; return show(q.get());",
  ],
  "an argument for a function": [
    "return called(@);", "return calledWith(@);", "return show(resultOf(@));", 'return show(resultFor("in", @));', "return show(resultFor(4, @));",
    "return show(new Box<Supplier<Object>>(@).v.get());", "return show(same((Supplier<Object>) @).get());",
    'objects.forEach(@); return "" + objects;', 'list.forEach(@); return "" + list;', 'list.replaceAll(@); return "" + list;', 'list.sort(@); return "" + list;',
    'list.sort(Comparator.comparing(@)); return "" + list;', 'list.sort(Comparator.comparing(@).reversed()); return "" + list;',
    "return show(function.andThen(@).apply(6));",
  ],
  "the body of a lambda expression": [
    "Runnable q = () -> @; q.run(); return STATE;", "Supplier<Object> q = () -> @; return show(q.get());", "Supplier<Object> q = () -> { return @; }; return show(q.get());",
    "Supplier<Integer> q = () -> @; return show(q.get());", "IntSupplier q = () -> @; return show(q.getAsInt());", "Supplier<String> q = () -> @; return show(q.get());",
    'Function<Object, Object> q = u -> @; return show(q.apply("in"));', "Supplier<Supplier<Object>> q = () -> @; return show(q.get().get());",
    "Runnable q = () -> { @; }; q.run(); return STATE;", "Runnable q = () -> { if (@) S++; }; q.run(); return show(S);", "return called(() -> @);",
    "return show(resultOf(() -> @));", "Supplier<Object> q = () -> { throw @; }; return show(q.get());", "Supplier<Object> q = () -> { var u = @; return u; }; return show(q.get());",
    "Supplier<Object> q = () -> b ? @ : null; return show(q.get());",
  ],
  "a switch": [
    'switch (@) { default: return "d"; }', 'switch (@) { case 1: return "one"; default: return "d"; }',
    'switch (@) { case "text": return "t"; default: return "d"; }', 'switch (@) { case RED: return "r"; default: return "d"; }',
    'switch (x) { case @: return "here"; default: return "d"; }', 'switch (s) { case @: return "here"; default: return "d"; }',
    "return show(switch (x) { case 1 -> @; default -> 3; });", "var q = switch (x) { case 1 -> 'a'; default -> @; }; return show(q);",
    "Object q = switch (x) { default: yield @; }; return show(q);",
  ],
};

/**
 * Where an object or the result of a call goes to a place of a known type; `#` stands for that type.
 * Here the workshop also has to compile everything Java compiles.
 */
const TYPED_PLACES: readonly string[] = [
  `return show(value); ${outside("# value = @;")}`,
  `return show(give()); ${outside("# give() { return @; }")}`,
  `return show(take(1, @)); ${outside("Object take(int first, # value) { return value; }")}`,
  `return show(takeAll(@)); ${outside("Object takeAll(#... values) { return values[0]; }")}`,
  `value = @; return show(value); ${outside("# value;")}`,
  `values[1] = @; return show(values[1]); ${outside("#[] values = new #[2];")}`,
  "#[] q = {@}; return show(q[0]);", "return show(new #[][] {{@}}[0][0]);", "# q = b ? @ : @; return show(q);",
  "# q = switch (x) { case 1: yield @; default: yield @; }; return show(q);",
];
const PLACE_TYPES = ["int", "long", "double", "char", "boolean", "String", "Integer", "Character", "Number", "Comparable<Integer>", "Object"];
const KNOWN_TYPE = "a place of a known type";
const otherPlaces = Object.values(POSITIONS).flat();
POSITIONS[KNOWN_TYPE] = TYPED_PLACES.flatMap((place) =>
  PLACE_TYPES.filter((type) => !type.includes("<") || !place.includes("#[]")).map((type) => place.replaceAll("#", type)),
).filter((place) => !otherPlaces.includes(place));

/** Every compound assignment to a variable of every type; an operand of each type is enough here. */
const COMPOUND_ASSIGNMENT = "a compound assignment";
const OPERANDS = ["5", "5L", "2.5", "'c'", "true", '"text"', "w", "ob", "null", "o", "color", "nothing()", "by", "BY", "L", "C"];
const COMPOUND_POSITIONS = ["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>", ">>>"].flatMap((operator) => [
  ...["x", "l", "d", "c", "b", "s", "w", "ob", "color", "a[1]", "this.f", "o.v", "Item.T", "box.v", "by", "BY", "L", "W[0]"].map(
    (variable) => `${variable} ${operator}= @; return STATE;`,
  ),
  ...["Integer", "long", "double", "char", "String", "Object"].map(
    (type) => `${type}[] q = {${type === "String" ? '"q"' : type === "char" ? "'q'" : "9"}}; q[0] ${operator}= @; return show(q[0]);`,
  ),
  `return show(x ${operator}= @);`,
  `return show(w ${operator}= @);`,
]);
const ALL_POSITIONS: typeof POSITIONS = { ...POSITIONS, [COMPOUND_ASSIGNMENT]: COMPOUND_POSITIONS };

const VARIABLES = `int x = 1; long l = 7L; double d = 2.5; char c = 'c'; boolean b = true; String s = "text";
int[] a = {1, 2, 0}; int[][] aa = {{1}, {2}}; Item o = new Item(); Object ob = "obj"; Integer w = 9;
Box<String> box = new Box<>("inside"); Color color = Color.RED; final int FIXED = 65; Object five = 5;`.replaceAll("\n", " ");

const STATE = `x + " " + l + d + c + b + s + a[0] + a[1] + aa[1][0] + o.v + ob + w + f + S + super.g + Item.T + by + BY + W[0]`;

const DECLARATIONS = `import java.util.ArrayList;
import java.util.Comparator;
import java.util.function.*;
class Box<T> { T v; Box(T v) { this.v = v; } }
enum Color { RED, BLUE }
class Item { int v = 6; static int T; Object any; public String toString() { return "item" + v; } }
class Super { int g = 4; String name() { return "super"; } }
class Place extends Super {
  int f = 3;
  static int S;
  byte by = 11; short sh = 12; Byte BY = 13; Long L = 15L; Character C = 'C'; Boolean B = true; Integer[] W = {16, 1000};
  ArrayList<Integer> list = arrayListOf(4, 9); ArrayList<Object> objects = arrayListOf(9, "z");
  Supplier<Object> supplier = () -> "supplied"; Function<Object, Object> function = v -> "for " + v;
  Place() { S = 2; Item.T = 8; }
  int m() { return 1; }
  void nothing() { }
  public String toString() { return "place"; }
  static int ofInt(int v) { return v; }
  static double ofDouble(double v) { return v; }
  static char ofChar(char v) { return v; }
  static Object ofObject(Object v) { return v; }
  static String show(int v) { return "int " + v; }
  static String show(long v) { return "long " + v; }
  static String show(double v) { return "double " + v; }
  static String show(char v) { return "char " + v; }
  static String show(boolean v) { return "boolean " + v; }
  static String show(Object v) { return v instanceof Integer ? "Integer " + v : v instanceof int[] ? "array" : "Object " + v; }
  static <T> T same(T v) { return v; }
  static <T> T nothingYet() { return null; }
  static <T extends Number> T number() { return null; }
  static <T extends String> T someText() { return (T) "2"; }
  static <T extends Character> T someChar() { return (T) (Character) 'C'; }
  static <T extends Boolean> T someFlag() { return (T) (Boolean) true; }
  static <T extends Comparable<T>> T comparable() { return (T) (Integer) 3; }
  static <T extends Comparable<T>> T larger(T v, T w) { return v.compareTo(w) > 0 ? v : w; }
  static <T> T firstOf(T... v) { return v.length == 0 ? null : v[0]; }
  static <T> T[] arrayOf(T... v) { return v; }
  static <T> ArrayList<T> arrayListOf(T... v) { ArrayList<T> r = new ArrayList<>(); for (T one : v) r.add(one); return r; }
  static int sumOf(int... v) { int r = 0; for (int one : v) r += one; return r; }
  static String called(Runnable r) { r.run(); return "Runnable"; }
  static String called(Supplier<Object> r) { return "Supplier " + show(r.get()); }
  static String calledWith(Consumer<String> r) { r.accept("in"); return "Consumer"; }
  static String calledWith(Function<String, Object> r) { return "Function " + show(r.apply("in")); }
  static <T> T resultOf(Supplier<T> r) { return r.get(); }
  static <T, R> R resultFor(T v, Function<? super T, ? extends R> r) { return r.apply(v); }
  String run() { return ""; }
}
`;

interface Combination {
  readonly position: string;
  readonly expression: string;
}

const expressionsFor = (kind: string): readonly string[] =>
  kind === COMPOUND_ASSIGNMENT ? OPERANDS : kind === KNOWN_TYPE ? OBJECTS_AND_CALLS : [...EXPRESSIONS, ...OBJECTS_AND_CALLS, ...FUNCTIONS];

const combinationsAt = (position: string, expressions: readonly string[]): readonly Combination[] =>
  expressions
    .flatMap((e) => (expressions !== OPERANDS && EXPRESSIONS.includes(e) ? [e, `(${e})`] : [e]))
    .map((expression) => ({ position, expression }));

/** A class per combination, together with the combination each line belongs to. */
function programOf(combinations: readonly Combination[]): { source: string; combinationAt: Map<number, Combination> } {
  let source = DECLARATIONS;
  const combinationAt = new Map<number, Combination>();
  combinations.forEach((combination, i) => {
    const { position, expression } = combination;
    const statements = position.replaceAll("STATE", STATE).replaceAll("@", () => expression);
    const code = `class Place${i} extends Place { String run() { ${VARIABLES} ${statements} } }\n`;
    const line = source.split("\n").length;
    for (let k = 0; k < code.split("\n").length - 1; k++) combinationAt.set(line + k, combination);
    source += code;
  });
  source += `public class Main {
  static void run(Place p) {
    try { System.out.println(p.run() + "\\u0001"); } catch (Throwable e) { System.out.println("exception\\u0001"); }
  }
  public static void main(String[] args) {
${combinations.map((_, i) => `    try { run(new Place${i}()); } catch (Throwable e) { System.out.println("exception\\u0001"); }`).join("\n")}
  }
}
`;
  return { source, combinationAt };
}

const outputsIn = (stdout: string): string[] =>
  stdout.split("\u0001\n").slice(0, -1).map((text) => text.replace(/[[\w$.;/]+@[0-9a-f]+\]?/g, "an object"));

/**
 * What Java prints for each position and expression; a combination that is missing is one Java
 * refuses to compile. Parentheses are only mentioned where they make a difference. Java writes the
 * file: `OIDE_UPDATE_JAVA_ORACLE=1 pnpm test every-position`.
 */
type Expected = Record<string, Record<string, string | null>>;
const EXPECTED_FILE = join(dirname(fileURLToPath(import.meta.url)), "every-position.expected.json");
const IS_UPDATE = process.env.OIDE_UPDATE_JAVA_ORACLE === "1";
const expected: Expected = IS_UPDATE ? {} : JSON.parse(readFileSync(EXPECTED_FILE, "utf8"));

function expectedOutput({ position, expression }: Combination): string | null {
  const outputs = expected[position]!;
  const own = outputs[expression];
  return own !== undefined ? own : ((expression.startsWith("(") ? outputs[expression.slice(1, -1)] : null) ?? null);
}

const chunksOf = <T>(items: readonly T[], size: number): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** Runs what compiles and leaves out the lines with an error until nothing is left to complain about. */
async function runWhatCompiles(
  combinations: readonly Combination[],
  run: (source: string) => Promise<{ readonly errorLines: readonly number[]; readonly outputs: readonly string[] }>,
): Promise<Map<Combination, string>> {
  const results = new Map<Combination, string>();
  let rest = combinations;
  while (rest.length > 0) {
    const { source, combinationAt } = programOf(rest);
    const { errorLines, outputs } = await run(source);
    if (errorLines.length > 0) {
      const wrong = new Set(errorLines.map((line) => combinationAt.get(line)));
      expect(wrong, "an error outside of all combinations").not.toContain(undefined);
      rest = rest.filter((c) => !wrong.has(c));
      continue;
    }
    expect(outputs.length, source).toBeGreaterThan(0);
    outputs.forEach((output, i) => results.set(rest[i]!, output));
    rest = rest.slice(outputs.length);
  }
  return results;
}

const runInWorkshop = async (source: string) => {
  // The analyzer has to find every error: what only the compiler rejects is not marked in the editor.
  const file = { uri: "ws:///Main.java", source };
  const { diagnostics } = analyzeProgram([...getStdlibSources([file]), file]);
  const errorLines = diagnostics.filter((d) => d.severity === "error").map((d) => d.lineCol.start.line);
  if (errorLines.length > 0) return { errorLines, outputs: [] };
  const res = compileAndRunJavaWithStdlib(source, { stepBudget: 50_000_000 });
  expect(res.diagnostics.filter((d) => d.severity === "error").map((d) => [d.headline, source.slice(d.span.from, d.span.to)])).toEqual([]);
  expect(res.compiled, res.stderr).toBe(true);
  // `new int[Integer.MAX_VALUE]` needs too much memory; that ends the program and cannot be caught.
  return { errorLines, outputs: [...outputsIn(res.stdout), ...(res.exitStatus === "trap" ? ["exception"] : [])] };
};

describe("every expression in every position runs like in Java or is reported", () => {
  const oracle = isJavaOracleAvailable() ? new WarmJavaOracle() : null;
  let compiledInWorkshop = 0;

  const runInJava = async (source: string) => {
    const res = await oracle!.runCase({ files: [{ name: "Main.java", source }], release: "21", timeoutMs: 30_000 });
    const errorLines = res.diagnostics.map((d) => Number(/^line (\d+)/.exec(d)![1]));
    if (res.compiled) expect(res.exception).toBeNull();
    return { errorLines, outputs: outputsIn(res.stdout) };
  };

  beforeAll(() => oracle?.start());

  afterAll(async () => {
    await oracle?.stop();
    if (IS_UPDATE) writeFileSync(EXPECTED_FILE, `${JSON.stringify(expected, null, 1)}\n`);
  });

  for (const [kind, positions] of Object.entries(ALL_POSITIONS)) {
    const expressions = expressionsFor(kind);
    it(kind, async () => {
      if (IS_UPDATE) {
        for (const position of positions) {
          const results = await runWhatCompiles(combinationsAt(position, expressions), runInJava);
          const outputOf = new Map([...results].map(([c, output]) => [c.expression, output]));
          expected[position] = Object.fromEntries(
            expressions.flatMap((e) => {
              const plain = outputOf.get(e);
              const inParentheses = expressions === OPERANDS ? plain : outputOf.get(`(${e})`);
              return [
                ...(plain !== undefined ? [[e, plain]] : []),
                ...(EXPRESSIONS.includes(e) && plain !== inParentheses ? [[`(${e})`, inParentheses ?? null]] : []),
              ] as [string, string | null][];
            }),
          );
        }
      }
      const all = positions.flatMap((position) => combinationsAt(position, expressions));
      if (oracle !== null && !IS_UPDATE) {
        // Checks the file itself, but not again what Java refuses to compile.
        const valid = all.filter((c) => expectedOutput(c) !== null);
        // The method `main` of one program would get too large for Java.
        for (const chunk of chunksOf(valid, 2000)) {
          const inJava = await runWhatCompiles(chunk, runInJava);
          expect(chunk.filter((c) => inJava.get(c) !== expectedOutput(c))).toEqual([]);
        }
      }

      // The analyzer reports only one `System.out` or `System.in` per program, so these need many short programs.
      const isReportedLast = ({ expression }: Combination): boolean => expression.includes("System.");
      const chunks = [
        ...chunksOf(all.filter((c) => !isReportedLast(c)), 150),
        ...chunksOf(all.filter(isReportedLast), 5),
      ];
      const results: (readonly [Combination, string])[] = [];
      for (const chunk of chunks) results.push(...(await runWhatCompiles(chunk, runInWorkshop)));
      const wrong = results.filter(([c, output]) => output !== expectedOutput(c));
      expect(wrong.map(([c, output]) => ({ ...c, output, java: expectedOutput(c) ?? "does not compile" }))).toEqual([]);
      compiledInWorkshop += results.length;
      const compiled = new Set(results.map(([c]) => c));
      if (kind === KNOWN_TYPE) expect(all.filter((c) => expectedOutput(c) !== null && !compiled.has(c))).toEqual([]);
    });
  }

  it("does not simply reject everything", () => {
    expect(compiledInWorkshop).toBeGreaterThan(6000);
  });
});
