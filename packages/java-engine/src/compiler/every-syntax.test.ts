import { describe, expect, it } from "vitest";
import { analyzeProgram } from "../semantics/index.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { parseJava, SyntaxKind, type SyntaxNode } from "../syntax/index.js";
import { compileToBytecode, UntranslatableProgramError } from "./compiler.js";

/**
 * No syntax may be skipped silently: a program with it either prints what Java prints, or it is
 * rejected with a message at the line marked with `// !`.
 */
type Program = {
  readonly statements?: string;
  readonly declarations?: string;
} & ({ readonly prints: string } | { readonly rejected: string });

function sourceOf({ statements = "", declarations = "" }: Program): string {
  return `${declarations}\npublic class Main {\n  public static void main(String[] args) {\n${statements}\n  }\n}\n`;
}

function expectOutcome(program: Program): void {
  const source = sourceOf(program);
  const res = compileAndRunJavaWithStdlib(source);
  if ("prints" in program) {
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.trap ?? null).toBeNull();
    expect(res.stdout.trimEnd().replaceAll("\n", " ")).toBe(program.prints);
    return;
  }
  const markedLine = source.split("\n").findIndex((l) => l.includes("// !")) + 1;
  expect(markedLine).toBeGreaterThan(0);
  expect(res.compiled).toBe(false);
  const messages = res.diagnostics.map((d) => `${d.lineCol.start.line}: ${d.headline}`);
  expect(messages).toContain(`${markedLine}: ${program.rejected}`);
}

const BOX = "class Box<T> { T v; Box(T v) { this.v = v; } T get() { return v; } }";
const notSupported = (feature: string): string => `Die Werkstatt unterstützt ${feature} nicht.`;

/** One program for each kind of node the parser can create. */
const PROGRAMS: Record<keyof typeof SyntaxKind, Program> = {
  CompilationUnit: { statements: "System.out.println(1);", prints: "1" },
  PackageDecl: { declarations: "package schule;", statements: "System.out.println(1);", prints: "1" },
  ImportDecl: {
    declarations: "import java.util.ArrayList;",
    statements: "ArrayList<String> l = new ArrayList<>(); l.add(\"a\"); System.out.println(l.size());",
    prints: "1",
  },
  QualifiedName: { declarations: "import java.util.*;", statements: "System.out.println(1);", prints: "1" },
  ClassDecl: { declarations: "class A { int f() { return 3; } }", statements: "System.out.println(new A().f());", prints: "3" },
  InterfaceDecl: {
    declarations: "interface I { default int f() { return 4; } }\nclass A implements I { }",
    statements: "I i = new A(); System.out.println(i.f());",
    prints: "4",
  },
  EnumDecl: { declarations: "enum E { X, Y }", statements: "System.out.println(E.Y.ordinal());", prints: "1" },
  RecordDecl: { declarations: "record P(int x) { }", statements: "System.out.println(new P(2));", prints: "P[x=2]" },
  RecordHeader: { declarations: "record P(int x, int y) { }", statements: "System.out.println(new P(2, 3).y());", prints: "3" },
  RecordComponent: { declarations: "record P(String s) { }", statements: "System.out.println(new P(\"a\").s());", prints: "a" },
  EnumBody: { declarations: "enum E { X; int f() { return 5; } }", statements: "System.out.println(E.X.f());", prints: "5" },
  EnumConstant: {
    declarations: "enum E { X(7); int w; E(int w) { this.w = w; } }",
    statements: "System.out.println(E.X.w);",
    prints: "7",
  },
  ClassBody: { declarations: "class A { int a = 1; int b = a + 1; }", statements: "System.out.println(new A().b);", prints: "2" },
  FieldDecl: {
    declarations: "class A { static int a = 1, b = 2; }",
    statements: "System.out.println(A.a + A.b);",
    prints: "3",
  },
  VariableDeclarator: { statements: "int a = 1, b[] = {5, 6}; System.out.println(a + b[1]);", prints: "7" },
  MethodDecl: { declarations: "class A { static int f(int x) { return x * 2; } }", statements: "System.out.println(A.f(4));", prints: "8" },
  ConstructorDecl: {
    declarations: "class A { int a; A() { this(6); } A(int a) { this.a = a; } }",
    statements: "System.out.println(new A().a);",
    prints: "6",
  },
  InitializerBlock: {
    declarations: "class A { static int s; int a; static { s = 5; } { a = s + 2; } }",
    statements: "System.out.println(A.s + \" \" + new A().a);",
    prints: "5 7",
  },
  ParameterList: { declarations: "class A { static int f(int a, int b) { return a - b; } }", statements: "System.out.println(A.f(5, 3));", prints: "2" },
  Parameter: { declarations: "class A { static int f(final int a[]) { return a[0]; } }", statements: "System.out.println(A.f(new int[] {9}));", prints: "9" },
  ThrowsClause: { declarations: "class A { static int f() throws RuntimeException { return 1; } }", statements: "System.out.println(A.f());", prints: "1" },
  ModifierList: {
    declarations: "abstract class A { protected static final int N = 4; }",
    statements: "A.N = 5; // !",
    rejected: "Konstante 'N' (final) darf nicht neu zugewiesen werden.",
  },
  Annotation: {
    declarations: "class A {\n@Override public String tostring() { return \"\"; } // !\n}",
    rejected: "Die Methode 'tostring()' überschreibt keine andere Methode.",
  },
  AnnotationArgumentList: {
    declarations: "class A { @SuppressWarnings(\"unused\") int f() { return 2; } }",
    statements: "System.out.println(new A().f());",
    prints: "2",
  },
  TypeParameterList: { declarations: BOX, statements: "Box<Integer> b = new Box<>(5); System.out.println(b.get() + 1);", prints: "6" },
  TypeParameter: {
    declarations: "class A { int f() { return 3; } }\nclass Box<T extends A> { T v; int g() { return v.f(); } }",
    statements: "Box<A> b = new Box<>(); b.v = new A(); System.out.println(b.g());",
    prints: "3",
  },
  TypeArgumentList: { declarations: BOX, statements: "Box<String> b = new Box<String>(\"x\"); System.out.println(b.get().length());", prints: "1" },
  TypeReference: { declarations: "class A {\nGibtsnicht g; // !\n}", rejected: "Unbekanntes Symbol: Typ 'Gibtsnicht' wurde nicht gefunden." },
  WildcardType: { declarations: BOX, statements: "Box<?> b = new Box<String>(\"x\"); System.out.println(b.get());", prints: "x" },
  ArrayType: { statements: "int[][] a = {{1}, {2, 3}}; System.out.println(a[1][1]);", prints: "3" },
  PrimitiveType: { statements: "long l = 1L << 40; char c = 'a'; double d = 1; boolean b = true; System.out.println(l + \" \" + c + d + b);", prints: "1099511627776 a1.0true" },
  Block: { statements: "{ int x = 1; System.out.println(x); } { int x = 2; System.out.println(x); }", prints: "1 2" },
  LocalVarDeclStmt: { statements: "var x = 5; final int y = x + 1; System.out.println(y);", prints: "6" },
  IfStmt: { statements: "if (args.length > 0) System.out.println(1); else System.out.println(2);", prints: "2" },
  WhileStmt: { statements: "int i = 0; while (i < 3) i++; System.out.println(i);", prints: "3" },
  DoWhileStmt: { statements: "int i = 9; do i++; while (i < 3); System.out.println(i);", prints: "10" },
  ForStmt: { statements: "int s = 0; for (int i = 0, j = 5; i < j; i++, j--) s += j; System.out.println(s);", prints: "12" },
  EnhancedForStmt: { statements: "int s = 0; for (int v : new int[] {1, 2}) s += v; System.out.println(s);", prints: "3" },
  SwitchStmt: { statements: "switch (2) { case 1: System.out.println(1); case 2: System.out.println(2); case 3: System.out.println(3); }", prints: "2 3" },
  SwitchBlock: { statements: "int x = 1; switch (x) { } System.out.println(x);", prints: "1" },
  SwitchRule: { statements: "switch (2) { case 2 -> System.out.println(2); default -> System.out.println(9); }", prints: "2" },
  SwitchLabel: { statements: "switch (3) { case 1, 3: System.out.println(\"a\"); break; default: System.out.println(\"b\"); }", prints: "a" },
  TryStmt: { statements: "try { System.out.println(1); } finally { System.out.println(2); }", prints: "1 2" },
  ResourceList: { statements: "try (Object o = null) { } // !", rejected: notSupported("'try' mit runden Klammern") },
  Resource: { statements: "try (var o = \"a\"; var p = \"b\") { } // !", rejected: notSupported("'try' mit runden Klammern") },
  CatchClause: { statements: "try { System.out.println(1); } catch (RuntimeException e) { System.out.println(2); }", prints: "1" },
  FinallyClause: {
    declarations: "class A { static int f() { try { return 1; } finally { System.out.println(\"finally\"); } } }",
    statements: "System.out.println(A.f());",
    prints: "finally 1",
  },
  ReturnStmt: { statements: "System.out.println(1); if (args.length == 0) return; System.out.println(2);", prints: "1" },
  ThrowStmt: {
    statements: 'try { throw new RuntimeException("x"); } catch (RuntimeException e) { System.out.println(e.getMessage()); }',
    prints: "x",
  },
  BreakStmt: { statements: "int n = 0; a: for (;;) { for (;;) { n++; break a; } } System.out.println(n);", prints: "1" },
  ContinueStmt: {
    statements: "int n = 0; a: for (int i = 0; i < 3; i++) { for (;;) { n++; continue a; } } System.out.println(n);",
    prints: "3",
  },
  AssertStmt: { statements: "assert args.length > 5; System.out.println(1);", prints: "1" },
  SynchronizedStmt: { statements: "synchronized (args) { System.out.println(1); }", prints: "1" },
  LabeledStmt: { statements: "a: { System.out.println(1); if (args.length == 0) break a; System.out.println(2); }", prints: "1" },
  ExprStmt: { statements: "int i = 0; i++; i += 2; System.out.println(i);", prints: "3" },
  EmptyStmt: { statements: ";; System.out.println(1);", prints: "1" },
  YieldStmt: { statements: "int x = 2; System.out.println(switch (x) { case 2: yield 20; default: yield 0; });", prints: "20" },
  BinaryExpr: { statements: "System.out.println((7 / 2 + 7 % 2) + \" \" + (5 & 3 | 8 ^ 2) + \" \" + (-17 >>> 28));", prints: "4 11 15" },
  AssignmentExpr: { statements: "int a; int b = a = 3; boolean c = false; c |= b > 2; System.out.println(a + b + \" \" + c);", prints: "6 true" },
  TernaryExpr: { statements: "System.out.println(args.length == 0 ? 1 : 2);", prints: "1" },
  UnaryExpr: { statements: "int i = 1; System.out.println(-i + \" \" + ~i + \" \" + ++i + \" \" + !true);", prints: "-1 -2 2 false" },
  PostfixExpr: { statements: "int i = 1; System.out.println(i++ + i-- + i);", prints: "4" },
  CastExpr: { statements: "System.out.println((int) 3.9 + (char) 98);", prints: "101" },
  InstanceofExpr: { statements: "Object o = new boolean[1]; System.out.println((o instanceof boolean[]) + \" \" + (o instanceof char[]));", prints: "true false" },
  TypePattern: { statements: "Object o = \"abc\"; if (o instanceof String s) System.out.println(s.length());", prints: "3" },
  ParenthesizedExpr: { statements: "System.out.println((1 + 2) * 3);", prints: "9" },
  CallExpr: { statements: "System.out.println(Math.max(3, 4));", prints: "4" },
  ArgumentList: { statements: "System.out.println(\"abcd\".substring(1, 3));", prints: "bc" },
  MemberAccessExpr: { declarations: "class A { A next; int v = 2; }", statements: "A a = new A(); a.next = new A(); a.next.v = 5; System.out.println(a.next.v);", prints: "5" },
  ArrayAccessExpr: { statements: "int[] a = {1, 2}; a[0] += a[1]; System.out.println(a[0]);", prints: "3" },
  NewExpr: { declarations: "class A { public String toString() { return \"A\"; } }", statements: "System.out.println(new A());", prints: "A" },
  ArrayCreationExpr: { statements: "int[][] a = new int[2][3]; System.out.println(a[1].length + a[1][2]);", prints: "3" },
  ArrayInitializer: { statements: "String[] a = {\"a\", \"b\"}; System.out.println(a[1]);", prints: "b" },
  LambdaExpr: {
    declarations: "interface Calculation { int of(int a, int b); }",
    statements: "int c = 3; Calculation f = (a, b) -> a * b + c; Runnable r = () -> { System.out.println(f.of(4, 5)); }; r.run();",
    prints: "23",
  },
  MethodRefExpr: {
    declarations: "interface Calculation { int of(int a, int b); }",
    statements: "Calculation f = Math::max; System.out.println(f.of(4, 5));",
    prints: "5",
  },
  SwitchExpr: { statements: "String s = switch (3) { case 1, 2 -> \"a\"; default -> { yield \"b\"; } }; System.out.println(s);", prints: "b" },
  LiteralExpr: { statements: "System.out.println(0x1F + 0b11 + 1_000 + \" \" + 2L + 1.5 + 'c' + true + null);", prints: "1034 21.5ctruenull" },
  IdentifierExpr: { statements: "int größe = 3; System.out.println(größe);", prints: "3" },
  ThisExpr: { declarations: "class A { int v = 1; int f(int v) { return this.v + v; } }", statements: "System.out.println(new A().f(4));", prints: "5" },
  SuperExpr: {
    declarations: "class A { public String toString() { return \"A\"; } }\nclass B extends A { public String toString() { return \"B\" + super.toString(); } }",
    statements: "System.out.println(new B());",
    prints: "BA",
  },
  ClassLiteralExpr: { statements: "System.out.println(String.class); // !", rejected: notSupported("'.class'") },
  ErrorNode: { statements: "int x = ; // !", rejected: "Syntaxfehler: Java erwartet hier einen Ausdruck." },
};

/** Forms the workshop cannot run although other programs with the same kind of node work. */
const REJECTED_FORMS: Record<string, Program> = {
  "an int that is too large": {
    statements: "long x = 3000000000; // !",
    rejected: "Die Zahl `3000000000` ist zu groß für `int`.",
  },
  "a text in single quotes": {
    statements: "char c = 'ab'; // !",
    rejected: "Zwischen einfachen Anführungszeichen darf nur ein Zeichen stehen.",
  },
  "a hexadecimal double": {
    statements: "double d = 0x1p3; // !",
    rejected: "Die Werkstatt unterstützt die Schreibweise `0x1p3` nicht.",
  },
  "byte": { statements: "byte b = 127; b++; b -= 1.5; System.out.println(b + \" \" + (byte) 200);", prints: "127 -56" },
  "short": { statements: "short[] s = { 32767, (short) 40000 }; s[0] += 1; System.out.println(s[0] + s[1]);", prints: "-58304" },
  "a byte that needs a cast": { statements: "byte b = 1; b = b + 1; // !", rejected: "Typfehler: 'int' passt nicht zu erwartetem Typ 'byte'." },
  "float": { statements: "float f = 1; // !", rejected: notSupported("den Typ 'float'") },
  "a float literal": { statements: "double d = 1.5f; // !", rejected: notSupported("Zahlen vom Typ 'float'") },
  "a class in a method": {
    statements: "class A { } // !",
    rejected: notSupported("Klassen, Interfaces, Records und Enums innerhalb einer Methode"),
  },
  "a record in a method": {
    statements: "record A(int x) { } // !",
    rejected: notSupported("Klassen, Interfaces, Records und Enums innerhalb einer Methode"),
  },
  "a class without a name": {
    declarations: "class A { }",
    statements: "A a = new A() { }; // !",
    rejected: notSupported("Klassen ohne Namen (new ... { ... })"),
  },
  "an enum constant with a body": {
    declarations: "enum E { X { } } // !",
    rejected: notSupported("eigene Methoden für einzelne Enum-Konstanten"),
  },
  "a constructor with a type parameter": {
    declarations: "class A {\n<T> A(T t) { } // !\n}",
    rejected: notSupported("Konstruktoren mit eigenem Typparameter (<T>)"),
  },
  "a type parameter with two bounds": {
    declarations: "class A<T extends Number & Comparable<T>> { } // !",
    rejected: notSupported("mehrere Schranken für einen Typparameter (&)"),
  },
  "an own annotation": { declarations: "@interface A { } // !", rejected: notSupported("eigene Annotationen (@interface)") },
  "new after an object": {
    declarations: "class A { class B { } }",
    statements: "A a = new A(); Object b = a.new B(); // !",
    rejected: notSupported("'new' hinter einem Objekt (objekt.new Klasse())"),
  },
  "a cast to several types": {
    declarations: "interface I { }\ninterface J { }",
    statements: "Object o = null; Object p = (I & J) o; // !",
    rejected: notSupported("die Umwandlung in mehrere Typen zugleich (&)"),
  },
  "a type after case": {
    statements: "Object o = 1;\nswitch (o) {\ncase String s -> { } // !\ndefault -> { }\n}",
    rejected: notSupported("Typen hinter 'case'"),
  },
  "case null": {
    statements: "String s = null;\nswitch (s) {\ncase null -> { } // !\ndefault -> { }\n}",
    rejected: notSupported("'case null'"),
  },
  "a class with the name of a built-in class": {
    declarations: "class Integer { int v; } // !",
    rejected: notSupported("eine eigene Klasse mit dem Namen 'Integer'"),
  },
  "a block in an interface": {
    declarations: "interface I {\n{ } // !\n}",
    rejected: "Ein Block in geschweiften Klammern darf nicht direkt im Interface stehen.",
  },
  "a local variable without a name": { statements: "int _ = args.length; // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "a second variable without a name": { statements: "int a = 1, _ = 2; // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "a loop variable without a name": { statements: "for (int _ : new int[] {1, 2}) { } // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "a counting variable without a name": { statements: "for (int _ = 0; ; ) { break; } // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "an exception without a name": { statements: "try { }\ncatch (RuntimeException _) { } // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "a pattern variable without a name": { statements: "Object o = 1; if (o instanceof String _) { } // !", rejected: notSupported("Variablen ohne Namen (_)") },
  "a statement in front of super": {
    declarations: "class A { A(int x) { } A() { } }\nclass B extends A {\nB() {\nint y = 4;\nsuper(y); // !\n} }",
    rejected: notSupported("'super(...)' an dieser Stelle"),
  },
  "a statement in front of this": {
    declarations: "class A { A(int x) { }\nA() {\nint y = 4;\nthis(y); // !\n} }",
    rejected: notSupported("'this(...)' an dieser Stelle"),
  },
  "System.out as a value": {
    statements: "Object o = System.out; // !",
    rejected: notSupported("'System.out' als Wert"),
  },
  "System.out as an argument": {
    statements: "System.out.println((System.out)); // !",
    rejected: notSupported("'System.out' als Wert"),
  },
  "super without a dot": {
    declarations: "class A {\nObject f() { return super; } // !\n}",
    rejected: notSupported("'super' ohne einen Punkt dahinter"),
  },
  "a switch in front of a dot": {
    statements: 'String s = switch (1) { default -> "a"; }.trim(); // !',
    rejected: notSupported("'switch' direkt vor einem Punkt oder einer eckigen Klammer"),
  },
  "the object of an outer class": {
    declarations: "class A { int v; class B {\nint f() { return A.this.v; } // !\n} }",
    rejected: notSupported("'A.this' an dieser Stelle"),
  },
};

/** Programs Java rejects as well, because a part is missing or in the wrong place. */
const INCOMPLETE_PROGRAMS: Record<string, Program> = {
  "an assignment to the length of an array": {
    statements: "int[] a = {1}; a.length = 5; // !",
    rejected: "Diese Stelle kann keinen neuen Wert bekommen.",
  },
  "++ in front of a call": {
    statements: "++Math.abs(1); // !",
    rejected: "Diese Stelle kann keinen neuen Wert bekommen.",
  },
  "a value as a statement": { statements: "int x = 1; x + 1; // !", rejected: "Das ist keine Anweisung." },
  "a variable behind case": {
    statements: "int x = 1;\nswitch (1) {\ncase x: // !\n}",
    rejected: "Hinter 'case' muss ein fester Wert stehen.",
  },
  "return in the short constructor of a record": {
    declarations: "record P(int x) {\nP { if (x < 0) return; } // !\n}",
    rejected: "'return' ist in einem Record-Konstruktor ohne Parameterliste nicht erlaubt.",
  },
  "this.x = … in the short constructor of a record": {
    declarations: "record P(int x) {\nP { this.x = 1; } // !\n}",
    rejected: "Konstante 'x' (final) darf nicht neu zugewiesen werden.",
  },
  "an unknown label": { statements: "while (true) { break aussen; } // !", rejected: "Die Sprungmarke 'aussen' gibt es hier nicht." },
  "yield outside of a switch": { statements: "yield 5; // !", rejected: "'yield' ist nur in einem 'switch' erlaubt, der einen Wert liefert." },
  "return inside a switch expression": {
    statements: "int x = switch (1) {\ncase 1: return; // !\ndefault: yield 1; };",
    rejected: "'return' darf nicht aus einem 'switch' herausspringen, der einen Wert liefert.",
  },
  "a switch expression without default": { statements: "int x = switch (1) { case 1 -> 2; }; // !", rejected: "Dieser 'switch' liefert nicht für jeden Fall einen Wert." },
  "a switch expression with a case without value": {
    statements: "int x = switch (1) {\ncase 1 -> { } // !\ndefault -> 2; };",
    rejected: "In diesem Fall liefert der 'switch' keinen Wert.",
  },
  "a missing method of an interface": {
    declarations: "interface I { int f(int x); }\nclass A implements I { } // !",
    rejected: "In der Klasse 'A' fehlt die Methode 'f(int)' aus 'I'.",
  },
  "two default methods with the same head": {
    declarations:
      "interface I { default int f() { return 1; } }\ninterface J { default int f() { return 2; } }\nclass A implements I, J { } // !",
    rejected: "'A' erbt die Methode 'f()' aus mehreren Interfaces und muss sie selbst festlegen.",
  },
  "a parameter without a name": {
    declarations: "class A {\nstatic void f(int _) { } // !\n}",
    rejected: notSupported("Variablen ohne Namen (_)"),
  },
  "a field without a name": { declarations: "class A {\nint _ = 1; // !\n}", rejected: notSupported("Variablen ohne Namen (_)") },
  "a private field of another class": {
    declarations: "class A { private int x; }",
    statements: "System.out.println(new A().x); // !",
    rejected: "Das Attribut 'x' ist in 'A' 'private'.",
  },
  "a private method of another class": {
    declarations: "class A { private int f() { return 1; } }",
    statements: "System.out.println(new A().f()); // !",
    rejected: "Die Methode 'f' ist in 'A' 'private'.",
  },
  "a static method of an interface on an object": {
    declarations: "interface I { static int f() { return 1; } }\nclass A implements I { }",
    statements: "I i = new A(); i.f(); // !",
    rejected: "'f' ist eine statische Methode des Interfaces 'I'.",
  },
  "a method that does not fit the inherited one": {
    declarations: "class A { int f() { return 1; } }\nclass B extends A {\ndouble f() { return 2; } // !\n}",
    rejected: "Die Methode 'f()' in 'B' passt nicht zu der aus 'A'.",
  },
  "a constructor without super": {
    declarations: "class A { A(int x) { } }\nclass B extends A {\nB() { } // !\n}",
    rejected: "Im Konstruktor von 'B' fehlt der Aufruf 'super(...)'.",
  },
  "a constant that exists twice": {
    declarations: "interface I { int X = 1; }\ninterface J { int X = 2; }\nclass A implements I, J {\nint f() { return X; } // !\n}",
    rejected: "'X' gibt es sowohl in 'I' als auch in 'J'.",
  },
  "a constant without a value": { declarations: "interface I {\nint X; // !\n}", rejected: "Der Konstanten 'X' fehlt ein Wert." },
  "a class name as a value": { statements: "System.out.println(Character); // !", rejected: "Unbekanntes Symbol: Variable 'Character' wurde nicht gefunden." },
  "a method without body": { declarations: "class A {\nint f(); // !\n}", rejected: "Die Methode 'f' hat keinen Inhalt." },
  "new with an abstract class": { declarations: "abstract class A { }", statements: "new A(); // !", rejected: "Von 'A' kann kein Objekt mit 'new' erzeugt werden." },
  "super for a method without body": {
    declarations: "abstract class A { abstract int f(); }\nclass B extends A {\nint f() { return super.f(); } // !\n}",
    rejected: "Die Methode 'f()' hat in 'A' keinen Inhalt.",
  },
  "too few types in angle brackets": {
    statements: "var a = args.length > 0 ? new HashMap<String, Integer>() :\nnew HashMap<String>(); // !",
    rejected: "'HashMap' braucht 2 Typen in spitzen Klammern, hier steht einer.",
  },
  "types for a class that has none": { statements: "String<Integer> s = null; // !", rejected: "'String' hat keine Typen in spitzen Klammern." },
  "a list of int": {
    statements: "ArrayList<int> l = new ArrayList<>(); // !",
    rejected: "Typfehler: In spitzen Klammern muss 'Integer' statt 'int' stehen.",
  },
  "a box of double": {
    declarations: "class A extends\nBox<double> { } // !\nclass Box<T> { }",
    rejected: "Typfehler: In spitzen Klammern muss 'Double' statt 'double' stehen.",
  },
  "instanceof int": { statements: "Object o = 5;\nif (o instanceof int n) System.out.println(n); // !", rejected: notSupported("'instanceof int'") },
  "a condition behind a fixed case": {
    statements: "switch (2) {\ncase 1 when 2: System.out.println(1); // !\n}",
    rejected: "'when' passt nicht zu einem festen Wert.",
  },
  "a value for the constructor of Object": {
    declarations: "class A {\nA() { super(1); } // !\n}",
    rejected: "Typfehler: '(int)' passt nicht zu erwartetem Typ '()'.",
  },
  "two bounds for a type parameter": {
    declarations: "interface I { }\nclass A { }\nclass Box<T extends A & I> { } // !",
    rejected: notSupported("mehrere Schranken für einen Typparameter (&)"),
  },
  "a second superclass": { declarations: "class A { }\nclass B { }\nclass C extends A, B { } // !", rejected: "Eine Klasse kann nur eine Oberklasse haben." },
  "implements for an interface": {
    declarations: "interface I { }\ninterface J implements I { } // !",
    rejected: "Ein Interface erweitert andere mit 'extends'.",
  },
  "a private class outside of all classes": {
    declarations: "private class A { } // !",
    rejected: "'private' ist vor 'class' außerhalb anderer Klassen nicht erlaubt.",
  },
  "the same word twice": { statements: "switch (1) { case 1:\nfinal final int x = 1; // !\n}", rejected: "'final' steht hier doppelt." },
  "two words for who can see a method": {
    declarations: "class A {\npublic private void f() { } // !\n}",
    rejected: "'public' und 'private' passen nicht zusammen.",
  },
  "an abstract method with body": {
    declarations: "abstract class A {\nabstract void f() { } // !\n}",
    rejected: "Eine Methode mit 'abstract' hat keinen Inhalt.",
  },
  "a method with body in an interface": {
    declarations: "interface I {\nint f() { return 1; } // !\n}",
    rejected: "In einem Interface braucht eine Methode mit Inhalt das Wort 'default'.",
  },
  "a constructor without parentheses": { declarations: "class A {\nA { } // !\n}", rejected: "Hinter dem Namen des Konstruktors fehlen runde Klammern." },
  "an attribute of type void": { declarations: "class A {\nvoid x; // !\n}", rejected: "Ein Attribut kann nicht den Typ 'void' haben." },
  "an unknown annotation": {
    declarations: "class A {\n@Overide public String toString() { return \"\"; } // !\n}",
    rejected: "Die Werkstatt unterstützt '@Overide' nicht.",
  },
  "an annotation of JUnit that is missing here": {
    declarations: "class A {\n@BeforeAll static void f() { } // !\n}",
    rejected: "Die Werkstatt unterstützt '@BeforeAll' nicht.",
  },
  "a class that no `permits` names": {
    declarations: "sealed class A permits B { }\nfinal class B extends A { }\nfinal class C extends A { } // !",
    rejected: "'C' darf 'A' nicht erweitern.",
  },
  "a subclass of a sealed class that does not say if it is open": {
    declarations: "sealed class A { }\nclass B extends A { } // !",
    rejected: "Vor 'B' fehlt 'final', 'sealed' oder 'non-sealed'.",
  },
  "two methods in a functional interface": {
    declarations: "@FunctionalInterface\ninterface I { int f(); int g(); } // !",
    rejected: "'I' passt nicht zu '@FunctionalInterface'.",
  },
  "an import that Java does not have": { declarations: "import java.util.Arraylist; // !", rejected: "'java.util.Arraylist' gibt es in Java nicht." },
  "an import below a class": { declarations: "class A { }\nimport java.util.*; // !", rejected: "'import' steht vor allen Klassen." },
  "a list for a single value": { statements: "int x = {1}; // !", rejected: "Eine Liste in geschweiften Klammern passt nur zu einem Array." },
  "a variable as the only statement of if": {
    statements: "if (args.length == 0)\nint x = 1; // !",
    rejected: "An dieser Stelle kann keine Variable angelegt werden.",
  },
  "an array without size": { statements: "int[] a = new int[]; // !", rejected: "Hier fehlt die Größe des Arrays." },
  "an array with size and values": {
    statements: "int[] a = new int[2] {1, 2}; // !",
    rejected: "Vor einer Liste in geschweiften Klammern steht keine Größe.",
  },
  "a comma behind the last value": { statements: "System.out.println(Math.max(1, 2, )); // !", rejected: "Hinter dem Komma fehlt etwas." },
  "one > too many": {
    declarations: "class Box<T> { }",
    statements: "Box<String> b = new Box<String>>(); // !",
    rejected: "Syntaxfehler: Java erwartet hier weniger `>`.",
  },
  "another value for a final variable behind instanceof": {
    statements: "Object o = 5;\nif (o instanceof final Integer n) n = 4; // !",
    rejected: "Konstante 'n' (final) darf nicht neu zugewiesen werden.",
  },
};

/** Forms that share their kind of node with another program but once gave a wrong result. */
const VARIANTS: Record<string, Program> = {
  "a text block with indentation": {
    statements: 'System.out.println("""\n    a\n      b\n    """ + """\n    c\\\n    d""" + \'\\s\' + \'\\61\');',
    prints: "a   b cd 1",
  },
  "a field of an interface without modifiers": {
    declarations: "interface I { int X = 5; default int f() { return X; } }\nclass A implements I { int y = 99; }",
    statements: "System.out.println(new A().f() + I.X + A.X);",
    prints: "15",
  },
  "a start value of an interface with a call": {
    declarations:
      "interface I { int X = Main.twice(4); default int f() { return X; } }\nclass A implements I { }",
    statements: "System.out.println(new A().f());\n}\nstatic int twice(int x) {\nSystem.out.println(x);\nreturn x * 2;",
    prints: "4 8",
  },
  "private and static methods of an interface": {
    declarations:
      "interface I { static int s(int x) { return x; } private int p() { return s(2); } default int f() { return p(); } }\nclass A implements I { double s(double x) { return x / 2; } double g() { return s(5); } }",
    statements: "System.out.println(new A().f() + new A().g());",
    prints: "4.5",
  },
  "a cast in front of a switch and yield in front of ++": {
    statements:
      "int x = 1; System.out.println((int) switch (x) { default -> 'a'; }); System.out.println(switch (x) { case 1: yield ++x; default: yield --x; });",
    prints: "97 2",
  },
  "constants of other classes behind case": {
    declarations: "class A { static final int N = B.M + 1; }\nclass B { static final int M = 2 * 3; static final String S = \"a\" + 1; }",
    statements:
      'switch (7) { case A.N: System.out.println(1); } switch ("a1") { case B.S -> System.out.println(2); } switch (args.length) { case true ? 0 : 1 -> System.out.println(3); }',
    prints: "1 2 3",
  },
  "toString() declared in an interface": {
    declarations: "interface I { String toString(); }\nclass A implements I { }",
    statements: "I i = new A(); System.out.println(i.toString().startsWith(\"A@\"));",
    prints: "true",
  },
  "an enum without constants": { declarations: "enum E { }", statements: "System.out.println(E.values().length);", prints: "0" },
  "an enum without constants nobody uses": { declarations: "enum E { }", statements: "System.out.println(1);", prints: "1" },
  "a method with a type parameter": {
    declarations: "class A {\n<T> T f(T t) { return t; }\nstatic <K, V extends Comparable<V>> V g(K k, V a, V b) { return a.compareTo(b) > 0 ? a : b; }\n}",
    statements: 'int i = new A().f(5); String s = new A().f("a"); System.out.println(i + s + A.g(1, 2.5, 1.0) + A.<Integer, String>g(1, "x", "y"));',
    prints: "5a2.5y",
  },
  "a method with any number of arguments": {
    declarations: "class A {\nstatic int f(int... v) { return v.length; }\nstatic String f(String s, Object... v) { return s + v.length; }\n}",
    statements: 'System.out.println(A.f() + A.f(1, 2) + A.f(new int[5]) + A.f("a", 1, "b", 2.0));',
    prints: "7a3",
  },
  "a record with any number of values": {
    declarations: "record A(int... v) { }",
    statements: "System.out.println(new A(4, 5).v()[1] + new A().v().length);",
    prints: "5",
  },
  "a loop over an own class": {
    declarations:
      "import java.util.Iterator;\nclass A implements Iterable<Integer>, Iterator<Integer> {\nint i;\npublic Iterator<Integer> iterator() { return this; }\npublic boolean hasNext() { return i < 3; }\npublic Integer next() { return i++; }\n}",
    statements: "for (int x : new A()) System.out.println(x);",
    prints: "0 1 2",
  },
  "a switch between numbers of two types": {
    statements: "int k = 1; Object o = switch (k) { case 1 -> 1; default -> 2.0; }; double d = k == 1 ? 1 : 2.0; System.out.println(o + \" \" + d + (k == 1 ? 1 : 2.0));",
    prints: "1 1.01.0",
  },
  "super with a type argument": {
    declarations: `${BOX}\nclass W extends Box<String> { W() { super("ab"); } int f() { return super.get().length() + v.length(); } }`,
    statements: "System.out.println(new W().f());",
    prints: "4",
  },
};

function kindsIn(node: SyntaxNode, found = new Set<SyntaxKind>()): Set<SyntaxKind> {
  found.add(node.kind);
  for (const child of node.children()) kindsIn(child, found);
  return found;
}

describe("every kind of syntax runs like Java or is rejected", () => {
  it("has a program for each kind the parser knows", () => {
    expect(Object.keys(PROGRAMS).sort()).toEqual(Object.keys(SyntaxKind).sort());
  });

  for (const [name, program] of Object.entries(PROGRAMS)) {
    it(name, () => {
      const { root } = parseJava(sourceOf(program), { uri: "ws:///Main.java", compilationMode: "standard" });
      expect(kindsIn(root)).toContain(SyntaxKind[name as keyof typeof SyntaxKind]);
      expectOutcome(program);
    });
  }

  for (const [name, program] of Object.entries(VARIANTS)) {
    it(name, () => expectOutcome(program));
  }

  for (const [name, program] of Object.entries(REJECTED_FORMS)) {
    it(`rejects ${name}`, () => expectOutcome(program));
  }

  for (const [name, program] of Object.entries(INCOMPLETE_PROGRAMS)) {
    it(`rejects ${name}`, () => expectOutcome(program));
  }

  const repeat = (count: number, code: (i: number) => string): string => Array.from({ length: count }, (_, i) => code(i)).join("");
  it.each([
    ["variables", "", repeat(300, (i) => `int v${i} = ${i};\n`), /^Zeile (?:2[5-9]|30)\d: Die Werkstatt unterstützt so viele Variablen und Werte in einer Methode nicht\.$/],
    ["static fields", `class A { ${repeat(300, (i) => `static int s${i};`)} }`, "", /^Zeile 3: Die Werkstatt unterstützt so große Programme nicht\.$/],
    ["statements in a branch", "", `int x = 0;\nif (x == 0) {\n${repeat(12_000, (i) => `x = x + ${i};\n`)}}`, /^Zeile 3: Die Werkstatt unterstützt so große Programme nicht\.$/],
  ])("rejects too many %s with a line", (_name, declarations, statements, message) => {
    const res = compileAndRunJavaWithStdlib(sourceOf({ declarations, statements, prints: "" }));
    expect(res.exitStatus).toBe("compile_error");
    expect(res.diagnostics.map((d) => `Zeile ${d.lineCol.start.line}: ${d.headline}`)).toEqual([expect.stringMatching(message)]);
  });

  it("names the line even if the analyzer misses something", () => {
    const model = analyzeProgram([{ uri: "ws:///Main.java", source: sourceOf({ statements: "int x = 1;\nx = 2;", prints: "" }) }]);
    const isTranslated = (): unknown => compileToBytecode({ ...model, resolvedSymbols: new Map() });
    expect(isTranslated).toThrow(UntranslatableProgramError);
    expect(isTranslated).toThrow("Zeile 5: Die Werkstatt unterstützt diese Stelle nicht.");
  });

  it("points out that assert is not checked", () => {
    const res = compileAndRunJavaWithStdlib(sourceOf({ statements: "assert 1 > 2;", prints: "" }));
    expect(res.exitStatus).toBe("ok");
    expect(res.diagnostics.map((d) => `${d.severity} ${d.lineCol.start.line}: ${d.headline}`)).toEqual([
      "warning 4: 'assert' wird beim Ausführen übersprungen.",
    ]);
  });
});

// Expected values from the launcher of OpenJDK 25 (JLS §12.1.4)
describe("the start of the program", () => {
  const print = (text: string): string => `System.out.print(${text});`;
  const NO_MAIN = "Es gibt keine main-Methode, mit der das Programm beginnen kann.";
  const NO_OBJECT = "Java kann die main-Methode von 'Main' nicht starten:";

  it.each([
    ["main(int) next to it", `class Main { static void main(int x) { ${print("x")} } public static void main(String[] a) { ${print('"start"')} } }`, "start"],
    ["main(String) next to it", `class Main { static void main(String x) { ${print("x")} } public static void main(String[] a) { ${print('"start"')} } }`, "start"],
    ["main() next to it", `class Main { static void main() { ${print('"none"')} } public static void main(String... a) { ${print("a.length")} } }`, "0"],
    ["main(java.lang.String...)", `class Main { static void main() { ${print('"none"')} } public static void main(final java.lang.String... a) { ${print("a.length")} } }`, "0"],
    ["main(String[]) of an object next to a static main()", `class Main { static void main() { ${print('"none"')} } void main(String[] a) { ${print('"object"')} } }`, "object"],
    ["main(String[]) that gives a value", `class Main { static int main(String[] a) { return 1; } static void main() { ${print('"none"')} } }`, "none"],
    ["a private main(String[])", `class Main { private static void main(String[] a) { ${print('"private"')} } static void main() { ${print('"none"')} } }`, "none"],
    [
      "an inherited main",
      `class Base { static { ${print('"Base "')} } public static void main(String[] a) { ${print('"start"')} } } class Main extends Base { static { ${print('"Main "')} } static void main() { } }`,
      "Base Main start",
    ],
    [
      "an inherited main that calls a method of the class",
      `abstract class Base { void main() { ${print("number()")} } abstract int number(); } class Other extends Base { int number() { return 1; } } class Main extends Base { int k; Main() { k = 7; } int number() { return k; } }`,
      "7",
    ],
    ["a default method", `interface Start { default void main() { ${print('"default"')} } } class Main implements Start { }`, "default"],
    ["another class if Main has no main", `class Main { static void main(int x) { } } class Other { public static void main(String[] a) { ${print('"other"')} } }`, "other"],
  ])("finds the right method: %s", (_name, source, stdout) => {
    const res = compileAndRunJavaWithStdlib(source, { compilationMode: "standard" });
    expect(res).toMatchObject({ exitStatus: "ok", stdout, diagnostics: [] });
  });

  it.each([
    ["only main(int)", `class Main { static void main(int x) { } }`, NO_MAIN],
    ["only main(String)", `class Main { static void main(String x) { } }`, NO_MAIN],
    ["only main(Object[])", `class Main { static void main(Object[] x) { } }`, NO_MAIN],
    ["only main(String[][])", `class Main { static void main(String[][] x) { } }`, NO_MAIN],
    ["only main(int...)", `class Main { static void main(int... x) { } }`, NO_MAIN],
    ["only main(int, String...)", `class Main { static void main(int x, String... a) { } }`, NO_MAIN],
    ["only main(String, String...)", `class Main { static void main(String x, String... a) { } }`, NO_MAIN],
    ["only main(String[]...)", `class Main { static void main(String[]... a) { } }`, NO_MAIN],
    ["only a private main", `class Main { private static void main(String[] a) { } }`, NO_MAIN],
    ["no constructor without parameters", `class Main { Main(int x) { } void main() { } }`, NO_OBJECT],
    ["a private constructor", `class Main { private Main() { } void main() { } }`, NO_OBJECT],
    ["an abstract class", `abstract class Main { void main() { } }`, NO_OBJECT],
  ])("starts nothing: %s", (_name, source, message) => {
    const res = compileAndRunJavaWithStdlib(source, { compilationMode: "standard" });
    expect(res.exitStatus).toBe("compile_error");
    expect(res.stderr).toContain(message);
  });

});
